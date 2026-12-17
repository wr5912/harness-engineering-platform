import { createHash } from 'node:crypto'
import { constants } from 'node:fs'
import { lstat, open } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { workspaceLocalPath } from '@harness-engineering-platform/hep-context/paths'
import { workspaceIdentity } from '@harness-engineering-platform/hep-context/workspace'
import { firstEvaluationLine, runIdPattern, shaPattern } from './evaluation-format.ts'
import { assertEvaluationActive, evaluationKey } from './evaluation-runs.ts'
import { sql, withReadStore, type createStore } from './postgres-store.ts'

type Store = ReturnType<typeof createStore>
type Workspace = ReturnType<typeof workspaceIdentity>
export type EvaluationArtifactRow = { path: string; rel_path: string; sha256: string; bytes: string; mode: number }
export const evaluationIndexFiles: readonly string[] = ['run.yaml', 'run.json', 'inputs.lock.json', 'results.jsonl', 'summary.json', 'analysis.json']

export function evaluationArtifactRelative(workspace: Workspace, digest: string): string {
  if (!shaPattern.test(digest)) throw new Error('评测证据 SHA256 无效')
  return join('evaluation', workspace.id, digest)
}

export async function verifiedEvaluationArtifact(workspace: Workspace, row: { rel_path: string; sha256: string; bytes: string | number }) {
  const expected = evaluationArtifactRelative(workspace, row.sha256)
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

export async function listedEvaluationArtifacts(db: Store, workspace: Workspace, run: string) {
  return (await sql<EvaluationArtifactRow>`select files.path, files.mode, artifacts.rel_path, artifacts.sha256, artifacts.bytes::text as bytes
    from hep.evaluation_run_files files join hep.artifacts artifacts on artifacts.id = files.artifact_id
    where files.run_id = ${evaluationKey(workspace, run)} order by files.path`.execute(db)).rows
}

export async function evaluationRunArtifacts(dataRoot: string, file: string, runId: string) {
  if (!runIdPattern.test(runId)) throw new Error('Run ID 无效')
  const workspace = workspaceIdentity(dataRoot)
  return withReadStore(file, async db => {
    await assertEvaluationActive(db, workspace)
    const files = await listedEvaluationArtifacts(db, workspace, runId)
    if (!files.length) {
      const { rows } = await sql`select 1 from hep.runs where workspace_id = ${workspace.id} and run_key = ${runId}`.execute(db)
      if (rows.length) throw new Error('已封存 Run 缺少证据登记')
    }
    return files
  })
}

export async function evaluationIndexArtifacts(dataRoot: string, file: string) {
  const workspace = workspaceIdentity(dataRoot)
  return withReadStore(file, async db => {
    await assertEvaluationActive(db, workspace)
    return (await sql<(EvaluationArtifactRow | { path: null }) & { run_key: string }>`select runs.run_key, files.path, files.mode,
      artifacts.rel_path, artifacts.sha256, artifacts.bytes::text as bytes
      from hep.runs runs left join hep.evaluation_run_files files on files.run_id = runs.id and files.path = any(${evaluationIndexFiles}::text[])
      left join hep.artifacts artifacts on artifacts.id = files.artifact_id
      where runs.workspace_id = ${workspace.id}
      order by runs.run_key, files.path`.execute(db)).rows
  })
}

export async function readEvaluationArtifact(dataRoot: string, row: EvaluationArtifactRow, maxBytes?: number, signal?: AbortSignal, firstLine = false) {
  if (maxBytes !== undefined && Number(row.bytes) > maxBytes) throw new Error('证据超出读取上限')
  const path = await verifiedEvaluationArtifact(workspaceIdentity(dataRoot), row)
  const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW)
  try {
    if (firstLine) return await firstEvaluationLine(handle, signal, row.sha256)
    const data = await handle.readFile({ signal })
    if (createHash('sha256').update(data).digest('hex') !== row.sha256) throw new Error('评测证据在读取期间发生变化')
    return data
  } finally { await handle.close() }
}

export async function sampleEvaluationArtifact(dataRoot: string, row: EvaluationArtifactRow) {
  const path = await verifiedEvaluationArtifact(workspaceIdentity(dataRoot), row)
  const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW)
  try {
    const sample = Buffer.alloc(Math.min(8192, Number(row.bytes)))
    await handle.read(sample, 0, sample.length, 0)
    return sample
  } finally { await handle.close() }
}
