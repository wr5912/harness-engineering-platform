import { createHash } from 'node:crypto'
import { businessIdentityPath, readBusinessIdentity } from '@harness-engineering-platform/hep-assets/business-identity'
import { runIdPattern } from '@harness-engineering-platform/hep-persistence-postgres/evaluation-format'
import { assertFrozenSourceIdentity, frozenBusinessRunIdentity } from './run-identity.ts'
import { openRunFiles, RunFileError } from './run-files.ts'

type JsonMap = Record<string, unknown>
export type RunFiles = Awaited<ReturnType<typeof openRunFiles>>
const statuses = new Set(['planned', 'running', 'completed', 'failed', 'cancelled'])
export const caseFiles = new Set(['response.json', 'trace.jsonl', 'tools.jsonl', 'judge.json', 'judge-trace.jsonl', 'checks.json'])

export function invalidRun(reason: string): never {
  throw new RunFileError('run_read_failed', 'Run 查询失败', { reason })
}

export function recordObject(value: unknown): value is JsonMap {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value))
}

export function parseOptionalObject(bytes?: Buffer): JsonMap | undefined {
  if (!bytes) return
  try {
    const value: unknown = JSON.parse(bytes.toString('utf8'))
    if (recordObject(value)) return value
  } catch {   }
}

function flatManifest(bytes: Buffer): Record<string, string> {
  const entries = new Map<string, string>()
  for (const line of bytes.toString('utf8').split('\n')) {
    const text = line.trim(), colon = text.indexOf(':')
    if (text.startsWith('#') || colon < 0) continue
    const key = text.slice(0, colon), raw = text.slice(colon + 1).trim()
    if (entries.has(key)) invalidRun('run.yaml 存在重复字段')
    let value = raw
    if (raw.startsWith('"') && raw.endsWith('"')) {
      try { value = JSON.parse(raw) } catch { invalidRun('run.yaml 的字符串无效') }
    }
    entries.set(key, value)
  }
  return Object.fromEntries(entries)
}

export async function openRunRecord(root: string, runId: string, signal?: AbortSignal) {
  let files: RunFiles
  try { files = await openRunFiles(root, runId, signal) }
  catch (error) {
    if (error instanceof RunFileError && error.code === 'not_found') invalidRun('unknown run: ' + runId)
    throw error
  }
  const { manifest, bytes } = await readManifestRecord(files)
  if (awaitingArchive(files, manifest)) invalidRun('Run 已在本地封存，等待提交至 PostgreSQL')
  return { files, manifest, manifestSha256: createHash('sha256').update(bytes).digest('hex'), inputs: await readRecordInputs(files, manifest) }
}

export function awaitingArchive(files: RunFiles, manifest: JsonMap) {
  return files.pending && ['completed', 'failed', 'cancelled'].includes(String(manifest.status))
}

export async function readRecordManifest(files: RunFiles) {
  return (await readManifestRecord(files)).manifest
}

async function readManifestRecord(files: RunFiles) {
  const bytes = await files.read('run.yaml')
  if (!bytes) invalidRun('Run 缺少 run.yaml')
  const manifest = flatManifest(bytes)
  if (!runIdPattern.test(files.id) || !statuses.has(manifest.status)) invalidRun('run.yaml 的 run_id 或 status 无效')
  const identity = frozenBusinessRunIdentity(files.id, manifest, invalidRun)
  checkVariant(identity.experiment_id, manifest, false)
  return { manifest, bytes }
}

export async function readRecordInputs(files: RunFiles, manifest: Record<string, string>) {
  const inputs = parseOptionalObject(await files.read('inputs.lock.json'))
  if (inputs) {
    assertFrozenSourceIdentity(inputs, { agent_id: manifest.agent_id, run_id: files.id, experiment_id: manifest.source_id }, invalidRun)
    checkVariant(manifest.source_id, inputs, true)
  }
  return inputs
}

function checkVariant(selector: string, value: JsonMap, required: boolean) {
  const source = readBusinessIdentity(selector)!
  if (!source.variantId) return
  const expected = { variant_id: source.variantId, source_ref: 'git:' + source.tag, source_path: businessIdentityPath(source) }
  for (const [key, fixed] of Object.entries(expected)) {
    if ((required || Object.hasOwn(value, key)) && value[key] !== fixed) invalidRun('变体 Run 缺少匹配的冻结来源记录')
  }
}

export function selectedCaseIds(inputs?: JsonMap): string[] | undefined {
  if (Array.isArray(inputs?.evaluation_cases)) {
    return inputs.evaluation_cases.filter(recordObject).map(item => item.case_id).filter((id): id is string => typeof id === 'string')
  }
  const selection = inputs?.evaluation_selection
  if (recordObject(selection) && Array.isArray(selection.case_ids)) return selection.case_ids.filter((id): id is string => typeof id === 'string')
}

export async function readCaseEvidence(root: string, runId: string, caseId: string, filename: string, signal?: AbortSignal) {
  const { files, inputs } = await openRunRecord(root, runId, signal)
  if (!selectedCaseIds(inputs)?.includes(caseId)) invalidRun('Run 未选择该 Case')
  assertCaseDirectory(caseId)
  const missing = () => new RunFileError('not_found', '该 Run/Case 没有此轨迹或证据文件')
  if (!caseFiles.has(filename)) throw missing()
  try { return await files.preview('evidence/' + caseId + '/' + filename) }
  catch (error) {
    if (error instanceof RunFileError && error.code === 'not_found') throw missing()
    throw error
  }
}

export function assertCaseDirectory(caseId: string) {
  if (!caseId || caseId === '.' || caseId === '..' || /[/\\\0]/.test(caseId)) throw new RunFileError('path_rejected', 'Case 必须是 Run 内的单个目录')
}
