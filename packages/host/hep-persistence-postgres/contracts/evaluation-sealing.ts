import { randomUUID } from 'node:crypto'
import { constants } from 'node:fs'
import { chmod, copyFile, link, mkdir, rm } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { workspaceLocalPath } from '@harness-engineering-platform/hep-context/paths'
import { workspaceIdentity } from '@harness-engineering-platform/hep-context/workspace'
import { evaluationArtifactRelative as artifactRelative, listedEvaluationArtifacts as listedArtifacts,
  verifiedEvaluationArtifact as verifiedArtifact, type EvaluationArtifactRow } from './evaluation-artifacts.ts'
import { regularDigest, runIdPattern } from './evaluation-format.ts'
import { evaluationStaging } from './evaluation-registration.ts'
import { assertEvaluationActive as assertActive, evaluationKey as key, selectedEvaluationRuns as selectedRuns,
  type EvaluationRunRow as EvaluationRow } from './evaluation-runs.ts'
import { createStore, readDatabaseUrl, sql } from './postgres-store.ts'

type Store = ReturnType<typeof createStore>
type Workspace = ReturnType<typeof workspaceIdentity>

export type EvaluationJson = Record<string, unknown>
export type RunArtifact = { path: string; absolute: string; sha256: string; bytes: number; mode: number }
export type EvaluationCase = { id: string; attempt: number; verdict: string; score: number | null; payload: EvaluationJson; evidence: string }
export type EvaluationRun = { id: string; agent: string; commit: string | null; status: string; started: string | null; finished: string | null;
  pinned: boolean; manifest: EvaluationJson; dataset: EvaluationJson; summary: EvaluationJson; cases: EvaluationCase[]; files: RunArtifact[] }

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

export async function storeEvaluationRun(db: Store, workspace: Workspace, run: EvaluationRun) {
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

export function sameEvaluationValue(before: unknown, after: unknown): boolean {
  return isDeepStrictEqual(JSON.parse(JSON.stringify(before)), JSON.parse(JSON.stringify(after)))
}

export async function reconcileEvaluationRun(db: Store, workspace: Workspace, run: EvaluationRun, row?: EvaluationRow, verifiedFiles?: EvaluationArtifactRow[]) {
  const issues: { path: string; reason: string }[] = []
  const path = 'evolution/runs/' + run.id
  const expected = { run_key: run.id, agent_id: run.agent, status: run.status, harness_commit: run.commit, started_at: run.started,
    finished_at: run.finished, pinned: run.pinned, manifest: run.manifest, dataset_ref: run.dataset, summary: run.summary }
  if (!row || !sameEvaluationValue(expected, row)) issues.push({ path, reason: 'Run 结构化字段与来源不符' })
  const cases = (await sql<{ case_id: string; attempt: number }>`select case_id, attempt, verdict, score, payload from hep.run_cases
    where run_id = ${key(workspace, run.id)}`.execute(db)).rows
  const expectedCases = run.cases.map(item => ({ case_id: item.id, attempt: item.attempt, verdict: item.verdict, score: item.score, payload: item.payload }))
  const compare = (a: { case_id: string; attempt: number }, b: { case_id: string; attempt: number }) => a.case_id.localeCompare(b.case_id) || a.attempt - b.attempt
  if (!sameEvaluationValue(cases.sort(compare), expectedCases.sort(compare))) issues.push({ path: path + '/results.jsonl', reason: 'Case 行、结论、得分或尝试序号不符' })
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
  if (!sameEvaluationValue(actualLinks, expectedLinks)) issues.push({ path: path + '/results.jsonl', reason: 'Case 证据索引关联不符' })
  return issues
}

export async function saveSealedEvaluation(dataRoot: string, file: string, directory: string, runId: string,
  readRun: (directory: string, runId: string) => EvaluationRun) {
  const workspace = workspaceIdentity(dataRoot)
  const staging = join(evaluationStaging(workspace.root), runId)
  if (!runIdPattern.test(runId) || resolve(directory) !== staging) throw new Error('只允许提交本工作区的暂存 Run')
  const run = readRun(staging, runId)
  const db = createStore(readDatabaseUrl(file))
  try {
    return await db.transaction().execute(async transaction => {
      await assertActive(transaction, workspace)
      await sql`select pg_advisory_xact_lock(hashtextextended(${key(workspace, runId)},0))`.execute(transaction)
      const existing = (await selectedRuns(transaction, workspace)).find(row => row.run_key === runId)
      if (!existing) {
        await storeEvaluationRun(transaction, workspace, run)
        if (!sameEvaluationValue(run.files, readRun(staging, runId).files)) throw new Error('封存后暂存文件发生变化，事务已撤销')
      } else if ((await reconcileEvaluationRun(transaction, workspace, run, existing)).length) {
        throw new Error('该 Run 已封存且内容不同')
      }
      return { status: existing ? 'unchanged' : 'sealed', run_id: runId }
    })
  } finally { await db.destroy() }
}
