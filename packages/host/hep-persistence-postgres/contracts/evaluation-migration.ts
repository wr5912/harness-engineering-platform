import { constants } from 'node:fs'
import { copyFile, mkdir } from 'node:fs/promises'
import { hostname } from 'node:os'
import { dirname, join } from 'node:path'
import { workspaceIdentity } from '@harness-engineering-platform/hep-context/workspace'
import { appendAuditEvent } from './audit.ts'
import { backupDigest, readCutoverTarget, reject } from './cutover-evidence.ts'
import { evaluationIndexFiles, listedEvaluationArtifacts as listedArtifacts,
  verifiedEvaluationArtifact as verifiedArtifact } from './evaluation-artifacts.ts'
import { decisionRow, selectedDecisions, storeDecision, type EvaluationDecisionPayload } from './evaluation-decisions.ts'
import { evaluationPath, regularDigest, runIdPattern } from './evaluation-format.ts'
import { assertEvaluationActive as assertActive, assertEvaluationOwner as assertOwner,
  evaluationImportReceipt as receipt, evaluationKey as key, selectedEvaluationRuns as selectedRuns,
  type EvaluationImportReceipt as ImportReceipt } from './evaluation-runs.ts'
import { reconcileEvaluationRun as reconcileRun, sameEvaluationValue as equivalent, storeEvaluationRun as storeRun,
  type EvaluationRun, type RunArtifact } from './evaluation-sealing.ts'
import { sql, withReadStore as withStore, type createStore } from './postgres-store.ts'

type Store = ReturnType<typeof createStore>
type Workspace = ReturnType<typeof workspaceIdentity>
type EvaluationSource = {
  workspace: Workspace
  runs: EvaluationRun[]
  decisions: EvaluationDecisionPayload[]
  issues: { path: string; reason: string }[]
  digest: string
  present: boolean
}
type EvaluationMigrationReaders = {
  evaluationSource(dataRoot: string): EvaluationSource
  readEvaluationRunFiles(files: RunArtifact[], id: string): EvaluationRun
  parseEvaluationDecision(value: unknown, id?: string): EvaluationDecisionPayload
}

export type EvaluationCutover = { archive: string; program: string }

async function registration(db: Store, workspace: Workspace) {
  const host = hostname()
  await sql`insert into hep.workspaces (id, root, host) values (${workspace.id}, ${workspace.root}, ${host})
    on conflict (id) do nothing`.execute(db)
  await assertOwner(db, workspace)
}

function checkedEvaluationSource(evaluationSource: EvaluationMigrationReaders['evaluationSource'], dataRoot: string, workspace: Workspace, digest: string, archived: boolean) {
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

async function migrateEvaluation(readers: EvaluationMigrationReaders, dataRoot: string, urlFile: string, digest: string, cutover: EvaluationCutover, activating: boolean) {
  const workspace = workspaceIdentity(dataRoot)
  return withStore(urlFile, db => db.transaction().execute(async transaction => {
    await sql`select pg_advisory_xact_lock(hashtextextended(${key(workspace, 'import:evaluation')},0))`.execute(transaction)
    const previous = await receipt(transaction, workspace)
    if (previous && previous.source_digest !== digest) throw new Error('评测域已有不同来源的导入回执')
    const state = { active: Boolean(previous?.activated_at), activating }
    const { approved, backup } = await evaluationCutoverBackup(transaction, workspace, digest, cutover, state)
    const source = checkedEvaluationSource(readers.evaluationSource, dataRoot, workspace, digest, state.active)
    if (!previous) await stageEvaluation(transaction, source)
    const report = await reconcileEvaluationSource(readers, transaction, source, previous)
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
    const current = checkedEvaluationSource(readers.evaluationSource, dataRoot, workspace, digest, state.active)
    if (current.present !== source.present) throw new Error('评测对账期间旧文件的归档状态发生变化')
    if (activating) return { ...report, active: true, ...backup }
    return { status: previous ? 'unchanged' : 'imported', workspace_id: workspace.id, source_digest: digest,
      runs: report.runs, decisions: report.decisions, ...backup }
  }))
}

async function reconcile(db: Store, source: EvaluationSource) {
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

async function reconcileEvaluation(readers: EvaluationMigrationReaders, dataRoot: string, file: string) {
  return withStore(file, db => db.transaction().setIsolationLevel('repeatable read').execute(async transaction => {
    const source = readers.evaluationSource(dataRoot)
    const imported = source.present ? undefined : await receipt(transaction, source.workspace)
    return reconcileEvaluationSource(readers, transaction, source, imported)
  }))
}

async function reconcileEvaluationSource(readers: EvaluationMigrationReaders, db: Store, source: EvaluationSource, imported?: ImportReceipt) {
  if (source.present || !imported?.activated_at) return reconcile(db, source)
  await assertOwner(db, source.workspace)
  return reconcileArchivedEvaluation(readers, db, source.workspace, imported)
}

async function reconcileArchivedEvaluation(readers: EvaluationMigrationReaders, db: Store, workspace: Workspace, imported: ImportReceipt) {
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
      run = readers.readEvaluationRunFiles(files, row.run_key)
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
      const decision = readers.parseEvaluationDecision(row.conclusion, row.decision_key)
      if (equivalent(decisionRow(decision), row) && decision.runs.every(run => verifiedRuns.has(run))) continue
    } catch { }
    issues.push({ path: 'evolution/decisions/' + row.decision_key, reason: 'Decision 结论、导出提交或 Run 关联不符' })
  }
  return { workspace_id: workspace.id, source_digest: imported.source_digest, runs: runs.length, decisions: decisions.length,
    artifacts, active: true, legacy_source: 'absent', issues }
}

export function createEvaluationMigration(readers: EvaluationMigrationReaders) {
  return {
    importEvaluation: (dataRoot: string, urlFile: string, digest: string, cutover: EvaluationCutover) =>
      migrateEvaluation(readers, dataRoot, urlFile, digest, cutover, false),
    activateEvaluation: (dataRoot: string, file: string, digest: string, cutover: EvaluationCutover) =>
      migrateEvaluation(readers, dataRoot, file, digest, cutover, true),
    reconcileEvaluation: (dataRoot: string, file: string) => reconcileEvaluation(readers, dataRoot, file),
  }
}

export async function assertEvaluationDatabase(dataRoot: string, file: string) {
  const workspace = workspaceIdentity(dataRoot)
  return withStore(file, db => assertActive(db, workspace))
}

export async function materializeEvaluation(dataRoot: string, file: string, target: string, selected: string[], listing = false) {
  const workspace = workspaceIdentity(dataRoot)
  const metadata = new Set(evaluationIndexFiles)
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
