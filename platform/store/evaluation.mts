import { createHash, randomUUID } from 'node:crypto'
import { constants } from 'node:fs'
import { chmod, copyFile, link, lstat, mkdir, open, rm } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { hostname } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { workspaceLocalPath } from '../paths.mts'
import { workspaceIdentity } from '../plugin/src/workspace.ts'
import { appendAuditEvent } from './audit.mts'
import { backupDigest, readCutoverTarget, reject } from './cutover-evidence.mts'
import { evaluationPath, evaluationSource, parseEvaluationDecision, readEvaluationRun, readEvaluationRunFiles, regularDigest, runIdPattern, shaPattern,
  type EvaluationDecision, type EvaluationJson, type EvaluationRun, type RunArtifact } from './evaluation-source.mts'
import { firstEvaluationLine } from './evaluation-bytes.mts'
import { createStore, readDatabaseUrl } from './store.mts'
import { withReadStore, type UseReadStore } from './read-pool.mts'

const { sql } = createRequire(new URL('../plugin/package.json', import.meta.url))('kysely') as typeof import('../plugin/node_modules/kysely/dist/index.js')
type Store = ReturnType<typeof createStore>
type Workspace = ReturnType<typeof workspaceIdentity>
export type EvaluationArtifactRow = { path: string; rel_path: string; sha256: string; bytes: string; mode: number }
type EvaluationRow = { run_key: string; agent_id: string; status: string; harness_commit: string | null; started_at: Date | null; finished_at: Date | null;
  pinned: boolean; manifest: EvaluationJson; dataset_ref: EvaluationJson; summary: EvaluationJson }
type DecisionRow = { decision_key: string; conclusion: EvaluationJson; exported_commit: string | null; runs: (string | null)[] }
type ImportReceipt = { source_digest: string; row_count: number; activated_at: Date | null }
type EvaluationCutover = { archive: string; program: string }
type EvaluationSource = ReturnType<typeof evaluationSource>

function key(workspace: Workspace, name: string): string {
  return workspace.id + ':' + name
}

function artifactRelative(workspace: Workspace, digest: string): string {
  if (!shaPattern.test(digest)) throw new Error('评测证据 SHA256 无效')
  return join('evaluation', workspace.id, digest)
}

async function withStore<T>(file: string, action: (db: Store) => Promise<T>): Promise<T> {
  const db = createStore(readDatabaseUrl(file))
  try { return await action(db) } finally { await db.destroy() }
}

async function registration(db: Store, workspace: Workspace) {
  const host = hostname()
  await sql`insert into hep.workspaces (id, root, host) values (${workspace.id}, ${workspace.root}, ${host})
    on conflict (id) do nothing`.execute(db)
  await assertOwner(db, workspace)
}

async function assertOwner(db: Store, workspace: Workspace) {
  const { rows: [actual] } = await sql<{ root: string; host: string }>`select root, host from hep.workspaces where id = ${workspace.id}`.execute(db)
  if (actual?.root !== workspace.root || actual.host !== hostname()) throw new Error('评测数据工作区与 PostgreSQL 归属不一致')
}

async function receipt(db: Store, workspace: Workspace) {
  return (await sql<ImportReceipt>`select source_digest, row_count, activated_at from hep.domain_imports
    where workspace_id = ${workspace.id} and domain = 'evaluation'`.execute(db)).rows[0]
}

async function assertActive(db: Store, workspace: Workspace) {
  await assertOwner(db, workspace)
  if (!(await receipt(db, workspace))?.activated_at) throw new Error('评测数据库尚未完成迁移和对账')
}

async function verifiedArtifact(workspace: Workspace, row: { rel_path: string; sha256: string; bytes: string | number }) {
  const expected = artifactRelative(workspace, row.sha256)
  if (row.rel_path !== expected) throw new Error('评测证据登记路径无效')
  const path = workspaceLocalPath(workspace.root, 'artifacts', expected)
  for (const directory of [workspaceLocalPath(workspace.root), workspaceLocalPath(workspace.root, 'artifacts'), dirname(dirname(path)), dirname(path)]) {
    if (!(await lstat(directory)).isDirectory()) throw new Error('评测 artifacts 根包含非目录或符号链接')
  }
  const info = await lstat(path)
  if (!info.isFile() || info.size !== Number(row.bytes)) throw new Error('评测证据文件大小或类型不符')
  const hash = createHash('sha256')
  const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW)
  try {
    for await (const chunk of handle.createReadStream({ autoClose: false })) hash.update(chunk)
  } finally { await handle.close() }
  if (hash.digest('hex') !== row.sha256) throw new Error('评测证据文件 SHA256 不符')
  return path
}

async function linkArtifact(source: string, destination: string) {
  try { await link(source, destination) }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
  }
}

async function storeArtifact(db: Store, workspace: Workspace, file: RunArtifact) {
  const relative = artifactRelative(workspace, file.sha256)
  const path = workspaceLocalPath(workspace.root, 'artifacts', relative)
  const temp = path + '.' + randomUUID()
  await mkdir(dirname(path), { recursive: true, mode: 0o700 })
  try {
    await verifiedArtifact(workspace, { rel_path: relative, ...file })
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    try {
      await copyFile(file.absolute, temp, constants.COPYFILE_EXCL)
      await chmod(temp, 0o400)
      if (regularDigest(temp).sha256 !== file.sha256) throw new Error('评测证据在存储时变化')
      await linkArtifact(temp, path)
      await verifiedArtifact(workspace, { rel_path: relative, ...file })
    } finally { await rm(temp, { force: true }) }
  }
  const id = key(workspace, 'evaluation-artifact:' + file.sha256)
  await sql`insert into hep.artifacts (id, sha256, rel_path, bytes, retention_class, owner_kind, owner_id)
    values (${id}, ${file.sha256}, ${relative}, ${file.bytes}, 'evaluation', 'evaluation_workspace', ${workspace.id})
    on conflict (id) do nothing`.execute(db)
  return id
}

async function storeRun(db: Store, workspace: Workspace, run: EvaluationRun) {
  const id = key(workspace, run.id)
  await sql`insert into hep.runs (id, workspace_id, run_key, agent_id, harness_commit, dataset_ref, status, started_at, finished_at, summary, pinned, manifest)
    values (${id}, ${workspace.id}, ${run.id}, ${run.agent}, ${run.commit}, ${JSON.stringify(run.dataset)}::jsonb, ${run.status},
      ${run.started}, ${run.finished}, ${JSON.stringify(run.summary)}::jsonb, ${run.pinned}, ${JSON.stringify(run.manifest)}::jsonb)`.execute(db)
  const artifacts = new Map<string, string>()
  for (const file of run.files) {
    const artifact = await storeArtifact(db, workspace, file)
    artifacts.set(file.path, artifact)
    await sql`insert into hep.evaluation_run_files (run_id, path, artifact_id, mode) values (${id}, ${file.path}, ${artifact}, ${file.mode})`.execute(db)
  }
  for (const item of run.cases) {
    await sql`insert into hep.run_cases (run_id, case_id, attempt, verdict, score, payload)
      values (${id}, ${item.id}, ${item.attempt}, ${item.verdict}::hep.case_verdict, ${item.score}, ${JSON.stringify(item.payload)}::jsonb)`.execute(db)
    const evidence = new Set([...artifacts].filter(([path]) => path === item.evidence || path.startsWith(item.evidence + '/')).map(([, artifact]) => artifact))
    for (const artifact of evidence) await sql`insert into hep.run_case_artifacts (run_id, case_id, attempt, artifact_id)
      values (${id}, ${item.id}, ${item.attempt}, ${artifact})`.execute(db)
  }
}

async function storeDecision(db: Store, workspace: Workspace, decision: EvaluationDecision) {
  const id = key(workspace, decision.id)
  await sql`insert into hep.decisions (id, workspace_id, decision_key, conclusion, exported_commit)
    values (${id}, ${workspace.id}, ${decision.id}, ${JSON.stringify(decision.value)}::jsonb, ${decision.exported})`.execute(db)
  for (const run of decision.runs) await sql`insert into hep.decision_runs (decision_id, run_id) values (${id}, ${key(workspace, run)})`.execute(db)
}

function decisionRow(decision: Omit<EvaluationDecision, 'sha256'>): DecisionRow {
  return { decision_key: decision.id, conclusion: decision.value, exported_commit: decision.exported, runs: [...decision.runs].sort() }
}

async function selectedDecisions(db: Store, workspace: Workspace, ids?: string[]) {
  const scope = ids ? sql`and decision.decision_key = any(${ids}::text[])` : sql``
  return (await sql<DecisionRow>`select decision.decision_key, decision.conclusion, decision.exported_commit,
      array(select case when runs.workspace_id = decision.workspace_id then runs.run_key end
        from hep.decision_runs linked join hep.runs runs on runs.id = linked.run_id
        where linked.decision_id = decision.id order by runs.run_key) as runs
    from hep.decisions decision where decision.workspace_id = ${workspace.id} ${scope} order by decision.decision_key`.execute(db)).rows
}

export async function recordEvaluationDecision(dataRoot: string, file: string, decision: EvaluationDecision) {
  const workspace = workspaceIdentity(dataRoot)
  return withStore(file, db => db.transaction().execute(async transaction => {
    await assertActive(transaction, workspace)
    await sql`select pg_advisory_xact_lock(hashtextextended(${key(workspace, 'decision:' + decision.id)},0))`.execute(transaction)
    const [existing] = await selectedDecisions(transaction, workspace, [decision.id])
    if (existing) {
      if (!equivalent(decisionRow(decision), existing)) throw new Error('该 Decision 已登记且内容不同')
    } else {
      const { rows } = await sql`select run_key from hep.runs where workspace_id = ${workspace.id}
        and run_key = any(${decision.runs}::text[]) and status in ('completed', 'failed', 'cancelled')`.execute(transaction)
      if (rows.length !== decision.runs.length) throw new Error('Decision 引用的 Run 未封存或不属于当前工作区')
      await storeDecision(transaction, workspace, decision)
    }
    return { status: existing ? 'unchanged' : 'recorded', decision_id: decision.id, run_ids: decision.runs }
  }))
}

function checkedEvaluationSource(dataRoot: string, workspace: Workspace, digest: string, archived: boolean) {
  const actual = evaluationSource(dataRoot)
  if (actual.workspace.id !== workspace.id || actual.workspace.root !== workspace.root || actual.issues.length
    || (actual.present || !archived) && actual.digest !== digest) {
    reject('cutover_source_changed', '评测对账报告有错误或旧文件已变化，请重新预览')
  }
  return actual
}

async function evaluationCutoverBackup(db: Store, workspace: Workspace, digest: string, cutover: EvaluationCutover,
  { active, activating }: { active: boolean; activating: boolean }) {
  const { rows: [approval] } = await sql<{ sha256: string; audit_id: string }>`select
    detail->>'backup_sha256' as sha256, detail->>'backup_audit_id' as audit_id
    from hep.audit_events where detail->>'workspaceId' = ${workspace.id}
      and actor = 'local-operator' and action = 'migrate' and object_kind = 'evaluation-domain'
      and object_id = ${digest} and outcome in ('imported', 'adopted') and detail ? 'backup_audit_id'
    order by at, id limit 1`.execute(db)
  if (!approval && (activating || active)) {
    reject('cutover_apply_required', '评测域缺少正式导入证据，请先以相同来源和备份执行 --apply，已激活的旧回执请使用对账')
  }
  const sha256 = backupDigest(cutover.archive)
  if (approval && approval.sha256 !== sha256) reject('cutover_backup_changed', '评测导入和激活必须使用同一份备份')
  const target = await readCutoverTarget(db, workspace, 'evaluation', cutover.program, sha256,
    { replay: active, backupAuditId: approval?.audit_id })
  return { approved: Boolean(approval), backup: { backup_sha256: sha256, backup_audit_id: target.backup_audit_id } }
}

async function stageEvaluation(db: Store, source: EvaluationSource) {
  const { workspace, digest, runs, decisions } = source
  await registration(db, workspace)
  for (const run of runs) await storeRun(db, workspace, run)
  for (const decision of decisions) await storeDecision(db, workspace, decision)
  await sql`insert into hep.domain_imports (workspace_id, domain, source_digest, row_count)
    values (${workspace.id}, 'evaluation', ${digest}, ${runs.length + decisions.length})`.execute(db)
}

async function migrateEvaluation(dataRoot: string, urlFile: string, digest: string, cutover: EvaluationCutover, activating: boolean) {
  const workspace = workspaceIdentity(dataRoot)
  return withStore(urlFile, db => db.transaction().execute(async transaction => {
    await sql`select pg_advisory_xact_lock(hashtextextended(${key(workspace, 'import:evaluation')},0))`.execute(transaction)
    const previous = await receipt(transaction, workspace)
    if (previous && previous.source_digest !== digest) throw new Error('评测域已有不同来源的导入回执')
    const state = { active: Boolean(previous?.activated_at), activating }
    const { approved, backup } = await evaluationCutoverBackup(transaction, workspace, digest, cutover, state)
    const source = checkedEvaluationSource(dataRoot, workspace, digest, state.active)
    if (!previous) await stageEvaluation(transaction, source)
    const report = await reconcileEvaluationSource(transaction, source, previous)
    if (report.issues.length) throw new Error('评测域数据库、来源或证据对账失败，请运行 hep data reconcile evaluation')

    const outcome = activating ? 'activated' : previous ? 'adopted' : 'imported'
    if (activating && !state.active) {
      await sql`update hep.domain_imports set activated_at = now()
        where workspace_id = ${workspace.id} and domain = 'evaluation'`.execute(transaction)
    }
    if (activating ? !state.active : !approved) {
      await appendAuditEvent(transaction, workspace.id, { actor: 'local-operator', action: 'migrate',
        objectKind: 'evaluation-domain', objectId: digest, outcome, detail: { runs: report.runs, decisions: report.decisions, ...backup } })
    }
    const current = checkedEvaluationSource(dataRoot, workspace, digest, state.active)
    if (current.present !== source.present) throw new Error('评测对账期间旧文件的归档状态发生变化')
    if (activating) return { ...report, active: true, ...backup }
    return { status: previous ? 'unchanged' : 'imported', workspace_id: workspace.id, source_digest: digest,
      runs: report.runs, decisions: report.decisions, ...backup }
  }))
}

export function importEvaluation(dataRoot: string, urlFile: string, digest: string, cutover: EvaluationCutover) {
  return migrateEvaluation(dataRoot, urlFile, digest, cutover, false)
}

async function selectedRuns(db: Store, workspace: Workspace) {
  return (await sql<EvaluationRow>`select run_key, agent_id, status, harness_commit, started_at, finished_at, pinned, manifest, dataset_ref, summary
    from hep.runs where workspace_id = ${workspace.id} order by run_key`.execute(db)).rows
}

async function listedArtifacts(db: Store, workspace: Workspace, run: string) {
  return (await sql<EvaluationArtifactRow>`select files.path, files.mode, artifacts.rel_path, artifacts.sha256, artifacts.bytes::text as bytes
    from hep.evaluation_run_files files join hep.artifacts artifacts on artifacts.id = files.artifact_id
    where files.run_id = ${key(workspace, run)} order by files.path`.execute(db)).rows
}

function equivalent(before: unknown, after: unknown): boolean {
  return isDeepStrictEqual(JSON.parse(JSON.stringify(before)), JSON.parse(JSON.stringify(after)))
}

async function reconcileRun(db: Store, workspace: Workspace, run: EvaluationRun, row?: EvaluationRow, verifiedFiles?: EvaluationArtifactRow[]) {
  const issues: { path: string; reason: string }[] = []
  const path = 'evolution/runs/' + run.id
  const expected = { run_key: run.id, agent_id: run.agent, status: run.status, harness_commit: run.commit, started_at: run.started,
    finished_at: run.finished, pinned: run.pinned, manifest: run.manifest, dataset_ref: run.dataset, summary: run.summary }
  if (!row || !equivalent(expected, row)) issues.push({ path, reason: 'Run 结构化字段与来源不符' })
  const cases = (await sql<{ case_id: string; attempt: number }>`select case_id, attempt, verdict, score, payload from hep.run_cases
    where run_id = ${key(workspace, run.id)}`.execute(db)).rows
  const expectedCases = run.cases.map(item => ({ case_id: item.id, attempt: item.attempt, verdict: item.verdict, score: item.score, payload: item.payload }))
  const compare = (a: { case_id: string; attempt: number }, b: { case_id: string; attempt: number }) => a.case_id.localeCompare(b.case_id) || a.attempt - b.attempt
  if (!equivalent(cases.sort(compare), expectedCases.sort(compare))) issues.push({ path: path + '/results.jsonl', reason: 'Case 行、结论、得分或尝试序号不符' })
  const files = new Map((verifiedFiles ?? await listedArtifacts(db, workspace, run.id)).map(entry => [entry.path, entry]))
  if (files.size !== run.files.length) issues.push({ path, reason: '证据登记数量不一致' })
  for (const file of run.files) {
    const stored = files.get(file.path)
    try {
      if (!stored || stored.sha256 !== file.sha256 || Number(stored.bytes) !== file.bytes || stored.mode !== file.mode) throw new Error('证据登记不符')
      if (!verifiedFiles) await verifiedArtifact(workspace, stored)
    } catch (error) { issues.push({ path: path + '/' + file.path, reason: (error as Error).message }) }
  }
  const links = (await sql<{ case_id: string; attempt: number; sha256: string }>`
    select linked.case_id, linked.attempt, artifact.sha256 from hep.run_case_artifacts linked
      join hep.artifacts artifact on artifact.id = linked.artifact_id where linked.run_id = ${key(workspace, run.id)}
  `.execute(db)).rows
  const actualLinks = links.map(link => JSON.stringify([link.case_id, link.attempt, link.sha256])).sort()
  const expectedLinks = run.cases.flatMap(item => [...new Set(run.files
    .filter(file => file.path === item.evidence || file.path.startsWith(item.evidence + '/')).map(file => file.sha256))]
    .map(digest => JSON.stringify([item.id, item.attempt, digest]))).sort()
  if (!equivalent(actualLinks, expectedLinks)) issues.push({ path: path + '/results.jsonl', reason: 'Case 证据索引关联不符' })
  return issues
}

async function reconcile(db: Store, source: ReturnType<typeof evaluationSource>) {
  const { workspace, runs, decisions, issues, digest } = source
  const previous = await receipt(db, workspace)
  if (previous) await assertOwner(db, workspace)
  if (!previous || previous.source_digest !== digest || previous.row_count !== runs.length + decisions.length) {
    issues.push({ path: 'evolution', reason: 'PG 导入回执缺失或源摘要不一致' })
  }
  const rows = new Map((await selectedRuns(db, workspace)).map(row => [row.run_key, row]))
  for (const run of runs) issues.push(...await reconcileRun(db, workspace, run, rows.get(run.id)))
  if (!previous?.activated_at && rows.size !== runs.length) issues.push({ path: 'evolution/runs', reason: '迁移前后 Run 数量不一致' })
  const actual = await selectedDecisions(db, workspace, previous?.activated_at ? decisions.map(decision => decision.id) : undefined)
  const expected = decisions.map(decisionRow)
  if (!equivalent(expected, actual)) issues.push({ path: 'evolution/decisions', reason: 'Decision 结论、导出提交或 Run 关联不符' })
  return { workspace_id: workspace.id, source_digest: digest, runs: runs.length, decisions: decisions.length,
    artifacts: runs.reduce((count, run) => count + run.files.length, 0), active: Boolean(previous?.activated_at), issues }
}

export async function reconcileEvaluation(dataRoot: string, file: string) {
  return withStore(file, db => db.transaction().setIsolationLevel('repeatable read').execute(async transaction => {
    const source = evaluationSource(dataRoot)
    const imported = source.present ? undefined : await receipt(transaction, source.workspace)
    return reconcileEvaluationSource(transaction, source, imported)
  }))
}

async function reconcileEvaluationSource(db: Store, source: EvaluationSource, imported?: ImportReceipt) {
  if (source.present || !imported?.activated_at) return reconcile(db, source)
  await assertOwner(db, source.workspace)
  return reconcileArchivedEvaluation(db, source.workspace, imported)
}

async function reconcileArchivedEvaluation(db: Store, workspace: Workspace, imported: ImportReceipt) {
  const runs = await selectedRuns(db, workspace)
  const decisions = await selectedDecisions(db, workspace)
  const issues: { path: string; reason: string }[] = []
  if (runs.length + decisions.length < imported.row_count) {
    issues.push({ path: 'hep.domain_imports', reason: '当前评测登记数量少于导入回执' })
  }
  const verifiedRuns = new Set<string>()
  let artifacts = 0
  for (const row of runs) {
    const indexed = await listedArtifacts(db, workspace, row.run_key)
    artifacts += indexed.length
    let run: EvaluationRun
    try {
      const files: RunArtifact[] = []
      for (const item of indexed) {
        const path = evaluationPath(item.path)
        files.push({ path, absolute: await verifiedArtifact(workspace, item), sha256: item.sha256, bytes: Number(item.bytes), mode: item.mode })
      }
      run = readEvaluationRunFiles(files, row.run_key)
    } catch (error) {
      issues.push({ path: 'evolution/runs/' + row.run_key, reason: (error as Error).message })
      continue
    }
    const differences = await reconcileRun(db, workspace, run, row, indexed)
    if (differences.length) issues.push(...differences)
    else verifiedRuns.add(run.id)
  }
  for (const row of decisions) {
    try {
      const decision = parseEvaluationDecision(row.conclusion, row.decision_key)
      if (equivalent(decisionRow(decision), row) && decision.runs.every(run => verifiedRuns.has(run))) continue
    } catch { /* 已登记的 Decision 必须符合可从 PostgreSQL 独立核对的结构。 */ }
    issues.push({ path: 'evolution/decisions/' + row.decision_key, reason: 'Decision 结论、导出提交或 Run 关联不符' })
  }
  return { workspace_id: workspace.id, source_digest: imported.source_digest, runs: runs.length, decisions: decisions.length,
    artifacts, active: true, legacy_source: 'absent', issues }
}

export function activateEvaluation(dataRoot: string, file: string, digest: string, cutover: EvaluationCutover) {
  return migrateEvaluation(dataRoot, file, digest, cutover, true)
}

export async function saveSealedEvaluation(dataRoot: string, file: string, directory: string, runId: string) {
  const workspace = workspaceIdentity(dataRoot)
  const staging = workspaceLocalPath(workspace.root, 'evaluation-staging', runId)
  if (!runIdPattern.test(runId) || resolve(directory) !== staging) throw new Error('只允许提交本工作区的暂存 Run')
  const run = readEvaluationRun(staging, runId)
  return withStore(file, db => db.transaction().execute(async transaction => {
    await assertActive(transaction, workspace)
    await sql`select pg_advisory_xact_lock(hashtextextended(${key(workspace, runId)},0))`.execute(transaction)
    const existing = (await selectedRuns(transaction, workspace)).find(row => row.run_key === runId)
    if (!existing) {
      await storeRun(transaction, workspace, run)
      if (!equivalent(run.files, readEvaluationRun(staging, runId).files)) throw new Error('封存后暂存文件发生变化，事务已撤销')
    }
    else if ((await reconcileRun(transaction, workspace, run, existing)).length) throw new Error('该 Run 已封存且内容不同')
    return { status: existing ? 'unchanged' : 'sealed', run_id: runId }
  }))
}

export async function evaluationRunArtifacts(dataRoot: string, file: string, runId: string) {
  if (!runIdPattern.test(runId)) throw new Error('Run ID 无效')
  const workspace = workspaceIdentity(dataRoot)
  return withStore(file, async db => {
    await assertActive(db, workspace)
    const files = await listedArtifacts(db, workspace, runId)
    if (!files.length) {
      const { rows } = await sql`select 1 from hep.runs where workspace_id = ${workspace.id} and run_key = ${runId}`.execute(db)
      if (rows.length) throw new Error('已封存 Run 缺少证据登记')
    }
    return files
  })
}

const indexFiles = ['run.yaml', 'run.json', 'inputs.lock.json', 'results.jsonl', 'summary.json', 'analysis.json']

/** 一次读取当前工作区的 Run 索引文件登记，不枚举逐例证据或复制整个归档。 */
export async function evaluationIndexArtifacts(dataRoot: string, file: string) {
  const workspace = workspaceIdentity(dataRoot)
  return withReadStore(file, async db => {
    await assertActive(db, workspace)
    return (await sql<(EvaluationArtifactRow | { path: null }) & { run_key: string }>`select runs.run_key, files.path, files.mode,
      artifacts.rel_path, artifacts.sha256, artifacts.bytes::text as bytes
      from hep.runs runs left join hep.evaluation_run_files files on files.run_id = runs.id and files.path = any(${indexFiles}::text[])
      left join hep.artifacts artifacts on artifacts.id = files.artifact_id
      where runs.workspace_id = ${workspace.id}
      order by runs.run_key, files.path`.execute(db)).rows
  })
}

export async function evaluationInventory(dataRoot: string, file: string) {
  const workspace = workspaceIdentity(dataRoot)
  return withStore(file, async db => {
    await assertActive(db, workspace)
    return (await selectedRuns(db, workspace)).map(run => ({ id: run.run_key, experiment_id: String(run.manifest.source_id),
      path: 'evolution/runs/' + run.run_key }))
  })
}

export type RecentEvaluationRun = { id: string; agent_id: string; experiment_id: string; status: string | null;
  created_at: string | null; finished_at: string | null; effective_verdict: string | null }

export async function recentEvaluationRuns(dataRoot: string, file: string, agents: string[], limit: number, read: UseReadStore = withReadStore) {
  const workspace = workspaceIdentity(dataRoot)
  return read(file, async db => {
    await assertActive(db, workspace)
    return (await sql<RecentEvaluationRun>`select run_key as id, agent_id, manifest->>'source_id' as experiment_id, status,
    manifest->>'created_at' as created_at, manifest->>'finished_at' as finished_at,
    case when status = 'completed' then coalesce(summary->>'effective_verdict',
      summary->>'machine_overall_verdict', summary->>'overall_verdict') end as effective_verdict
    from hep.runs where workspace_id = ${workspace.id} and agent_id = any(${agents}::text[])
    order by coalesce(manifest->>'created_at', '') collate "C" desc, array_position(${agents}::text[], agent_id),
      (manifest->>'source_id') collate "C", run_key collate "C" limit ${limit}`.execute(db)).rows
  })
}

export async function readEvaluationArtifact(dataRoot: string, row: EvaluationArtifactRow, maxBytes?: number, signal?: AbortSignal, firstLine = false) {
  if (maxBytes !== undefined && Number(row.bytes) > maxBytes) throw new Error('证据超出读取上限')
  const path = await verifiedArtifact(workspaceIdentity(dataRoot), row)
  const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW)
  try {
    if (firstLine) return await firstEvaluationLine(handle, signal, row.sha256)
    const data = await handle.readFile({ signal })
    if (createHash('sha256').update(data).digest('hex') !== row.sha256) throw new Error('评测证据在读取期间发生变化')
    return data
  } finally { await handle.close() }
}

export async function sampleEvaluationArtifact(dataRoot: string, row: EvaluationArtifactRow) {
  const path = await verifiedArtifact(workspaceIdentity(dataRoot), row)
  const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW)
  try {
    const sample = Buffer.alloc(Math.min(8192, Number(row.bytes)))
    await handle.read(sample, 0, sample.length, 0)
    return sample
  } finally { await handle.close() }
}

export async function assertEvaluationDatabase(dataRoot: string, file: string) {
  const workspace = workspaceIdentity(dataRoot)
  return withStore(file, db => assertActive(db, workspace))
}

export async function materializeEvaluation(dataRoot: string, file: string, target: string, selected: string[], listing = false) {
  const workspace = workspaceIdentity(dataRoot)
  const metadata = new Set(indexFiles)
  return withStore(file, async db => {
    await assertActive(db, workspace)
    const available = (await selectedRuns(db, workspace)).map(row => row.run_key)
    const missing = []
    for (const run of selected.length ? selected : available) {
      if (!runIdPattern.test(run)) throw new Error('Run ID 无效')
      if (!available.includes(run)) { missing.push(run); continue }
      for (const row of await listedArtifacts(db, workspace, run)) {
        if (listing && !metadata.has(row.path)) continue
        const destination = join(target, 'evolution', 'runs', run, evaluationPath(row.path))
        const source = await verifiedArtifact(workspace, row)
        await mkdir(dirname(destination), { recursive: true, mode: 0o700 })
        await copyFile(source, destination, constants.COPYFILE_EXCL)
        if (regularDigest(destination).sha256 !== row.sha256) throw new Error('证据读取时发生变化')
      }
    }
    return { missing, available }
  })
}

export async function readEvaluationDecision(dataRoot: string, file: string, id: string) {
  const workspace = workspaceIdentity(dataRoot)
  return withStore(file, async db => {
    await assertActive(db, workspace)
    const decision = (await sql<{ conclusion: EvaluationJson }>`select conclusion from hep.decisions
      where workspace_id = ${workspace.id} and decision_key = ${id}`.execute(db)).rows[0]
    if (!decision) throw new Error('未在 PostgreSQL 中找到 Decision')
    return decision.conclusion
  })
}
