import { createHash, randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join, relative } from 'node:path'

export class EvaluationError extends Error {}
export type EvaluationCase = { case_id: string; inputs: string[]; expected_behavior: string; [key: string]: unknown }
export type Executor = 'api' | 'browser'
type ExecutionStatus = 'completed' | 'error' | 'skipped'
type Verdict = 'passed' | 'failed' | 'inconclusive'
export type RuntimeRow = {
  case_id?: string; execution_status: ExecutionStatus; verdict: Verdict; observation: string;
  evidence_ref: string; failure_reason?: string;
}

const stopReasons = new Set(['identity-drift', 'evidence-cross-turn', 'case-hard-timeout'])
const statuses = new Set(['completed', 'error', 'skipped'])
const verdicts = new Set(['passed', 'failed', 'inconclusive'])
const requiredFields = ['execution_status', 'verdict', 'observation', 'evidence_ref'] as const

export function readJson(path: string) {
  return JSON.parse(readFileSync(path, 'utf8'))
}

export function writeJson(path: string, value: unknown) {
  mkdirSync(dirname(path), { recursive: true })
  const temporary = `${path}.${randomUUID()}.tmp`
  try {
    writeFileSync(temporary, JSON.stringify(value, null, 2) + '\n', { flag: 'wx' })
    renameSync(temporary, path)
  } finally {
    rmSync(temporary, { force: true })
  }
}

export function readJsonLines(path: string) {
  return readFileSync(path, 'utf8').split(/\r?\n/).filter(line => line.trim()).map(line => JSON.parse(line))
}

function validRuntimeRow(row: RuntimeRow, id: string, executor: Executor) {
  for (const field of requiredFields) {
    if (typeof row[field] !== 'string' || !row[field].trim()) throw new EvaluationError(`${executor} 评测的 ${id} 缺少 ${field}`)
  }
  if (!statuses.has(row.execution_status)) throw new EvaluationError(`${executor} 评测的 ${id} execution_status 无效`)
  if (!verdicts.has(row.verdict)) throw new EvaluationError(`${executor} 评测的 ${id} verdict 无效`)
  if (executor === 'browser' && row.verdict !== 'inconclusive') throw new EvaluationError(`browser 冒烟不能判定 ${id} 的业务语义`)
  if (row.execution_status !== 'completed' && row.verdict !== 'inconclusive') throw new EvaluationError(`${executor} 评测的 ${id} 状态与 verdict 冲突`)
  if (row.execution_status === 'error' && !String(row.failure_reason ?? '').trim()) throw new EvaluationError(`${executor} 评测的 ${id} 缺少 failure_reason`)
}

function validateReturnedCases(rows: Map<string, RuntimeRow>, expectedOrder: string[], executor: Executor, stopReason: string | null) {
  const returned = [...rows.keys()]
  const required = stopReason === null ? expectedOrder : expectedOrder.filter(id => rows.has(id))
  if (returned.length !== required.length || returned.some((id, index) => required[index] !== id)) {
    throw new EvaluationError(stopReason === null ? `${executor} 评测未覆盖全部用例` : `${executor} 停止前的 Case 顺序无效`)
  }
  if (stopReason === null) return
  if (!returned.length) throw new EvaluationError(`${executor} 停止前的 Case 顺序无效`)
  if (![...rows.values()].some(row => row.failure_reason === stopReason)) throw new EvaluationError(`${executor} 停止原因与 Case 不一致`)
}

export function normalizeRuntimeRows(value: { rows: RuntimeRow[]; stop_reason?: string }, cases: readonly EvaluationCase[], executor: Executor) {
  if (!Array.isArray(value?.rows)) throw new EvaluationError(`${executor} 评测缺少 rows`)
  const stopReason = value.stop_reason ?? null
  if (stopReason !== null && !stopReasons.has(stopReason)) throw new EvaluationError(`${executor} 评测返回未知 stop_reason`)
  const expectedOrder = cases.map(item => item.case_id)
  const expected = new Set(expectedOrder), normalized = new Map<string, RuntimeRow>()
  for (const row of value.rows) {
    if (!row || typeof row.case_id !== 'string') throw new EvaluationError(`${executor} 评测返回无效 Case`)
    const id = row.case_id
    if (!expected.has(id) || normalized.has(id)) throw new EvaluationError(`${executor} 评测返回未知或重复 Case`)
    validRuntimeRow(row, id, executor)
    normalized.set(id, row)
  }
  validateReturnedCases(normalized, expectedOrder, executor, stopReason)
  return { rows: normalized, stopReason }
}

export function writeUnfinishedEvidence(runDir: string, item: EvaluationCase, reason: string, status: 'error' | 'skipped'): RuntimeRow {
  const id = item.case_id
  const path = join(runDir, 'evidence', id)
  mkdirSync(path, { recursive: true })
  const response = join(path, 'response.json'), trace = join(path, 'trace.jsonl'), tools = join(path, 'tools.jsonl'), checks = join(path, 'checks.json')
  if (!existsSync(response)) writeJson(response, { schema_version: '1.0', case_id: id, response: null })
  for (const file of [trace, tools]) {
    if (!existsSync(file)) writeFileSync(file, '')
  }
  if (!existsSync(checks)) writeJson(checks, { schema_version: '1.0', case_id: id, completed: false,
    expected_behavior: item.expected_behavior, failure_reason: reason })
  writeJson(join(path, 'interruption.json'), { schema_version: '1.0', case_id: id, execution_status: status,
    failure_reason: reason, trace_available: statSync(trace).size > 0 })
  return { execution_status: status, verdict: 'inconclusive',
    observation: status === 'skipped' ? '评测已停止，该用例未执行。' : '运行基础设施未完成该用例，未产生语义结论。',
    evidence_ref: `evidence/${id}`, ...(status === 'error' ? { failure_reason: reason } : {}) }
}

const sha256 = (value: Buffer) => createHash('sha256').update(value).digest('hex')

function* textBlocks(content: unknown): Generator<string> {
  if (!Array.isArray(content)) return
  for (const block of content) {
    if (!block || typeof block !== 'object') continue
    if (block.type === 'text' && typeof block.text === 'string') yield block.text
    if (Array.isArray(block.content)) yield* textBlocks(block.content)
  }
}

function toolMarkdown(text: string) {
  let value
  try { value = JSON.parse(text) } catch { return }
  if (value?.completed !== true || typeof value.markdown !== 'string' || !value.markdown.trim()
    || !Object.hasOwn(value, 'report_sha256')) return
  const content = Buffer.from(value.markdown)
  if (value.report_sha256 !== sha256(content)) throw new EvaluationError('tool-artifact-digest-mismatch')
  return { content, tool_run_id: value.run_id ?? null, source_kind: value.source_kind ?? null }
}

function exportedToolMarkdown(runDir: string, id: string) {
  const evidence = join(runDir, 'evidence', id), tools = join(evidence, 'tools.jsonl')
  const log = readJson(join(evidence, 'checks.json')).root_session_log
  if (typeof log !== 'string' || !existsSync(tools) || !statSync(tools).isFile()) return
  const bytes = readFileSync(tools)
  const calls = new Map<string, string>(), source = { origin: 'tool-result', source_evidence: relative(runDir, tools), source_sha256: sha256(bytes) }
  let selected
  for (const [offset, line] of bytes.toString('utf8').split(/\r?\n/).entries()) {
    if (!line.trim()) continue
    const row = JSON.parse(line), data = row.event?.data ?? {}, message = data.message ?? {}
    if (row.session_log !== log) continue
    if (row.event?.type === 'tool/call' && typeof data.callId === 'string') calls.set(data.callId, data.name)
    const callId = message.source?.callId
    if (row.event?.type !== 'tool/result' || !calls.has(callId) || data.error || message.isError) continue
    const artifact = Array.from(textBlocks(message.content), toolMarkdown).filter(Boolean).at(-1)
    if (artifact) selected = { ...source, ...artifact, source_line: offset + 1, source_call_id: callId, tool_name: calls.get(callId) ?? null }
  }
  return selected
}

export function exportResponseArtifacts(runDir: string, cases: readonly EvaluationCase[], rows: Map<string, RuntimeRow>, filename: string) {
  const artifacts = []
  for (const { case_id: id } of cases) {
    if (rows.get(id)?.execution_status !== 'completed') continue
    const responsePath = join(runDir, 'evidence', id, 'response.json')
    const responseBytes = readFileSync(responsePath), texts = JSON.parse(responseBytes.toString('utf8')).assistant_texts ?? []
    const text = texts.at?.(-1), tool = exportedToolMarkdown(runDir, id)
    if (!tool && (typeof text !== 'string' || !text.trim())) continue
    const { content, ...provenance } = tool ?? { content: Buffer.from(text), origin: 'assistant-response',
      source_evidence: relative(runDir, responsePath), source_sha256: sha256(responseBytes), message_index: texts.length - 1 }
    const path = join('artifacts', id, filename), output = join(runDir, path)
    mkdirSync(dirname(output), { recursive: true })
    writeFileSync(output, content)
    artifacts.push({ path, media_type: 'text/markdown', case_id: id, sha256: sha256(content), size: content.byteLength, ...provenance })
  }
  writeJson(join(runDir, 'artifacts', 'index.json'), { schema_version: '1.0', artifacts })
}

export function resultPayload(repo: string, experimentId: string | null, total: number, options: {
  runId?: string; summaryPath?: string; instanceStopped?: boolean; instanceOwned?: boolean; cleanupComplete?: boolean;
  verdict?: string; executor?: Executor; cancelled?: boolean;
} = {}) {
  let counts = { total, passed: 0, failed: 0, inconclusive: total }
  let reviewStatus = null, reviewedCases = null, summaryRef = null, reportRef = null
  let verdict = options.verdict
  if (options.summaryPath && existsSync(options.summaryPath) && statSync(options.summaryPath).isFile()) {
    const summary = readJson(options.summaryPath)
    verdict ??= summary.effective_verdict ?? summary.overall_verdict
    const values = summary.machine_trial_verdict_counts ?? summary.verdict_counts
    const { passed, failed, inconclusive } = values
    counts = { total: passed + failed + inconclusive, passed, failed, inconclusive }
    reviewStatus = summary.review_status ?? null
    const reviewed = summary.reviewed_case_verdict_counts
    if (reviewed) reviewedCases = { total: reviewed.passed + reviewed.failed + reviewed.inconclusive, ...reviewed }
    summaryRef = relative(repo, options.summaryPath)
    const report = join(dirname(options.summaryPath), 'report.md')
    if (existsSync(report) && statSync(report).isFile()) reportRef = relative(repo, report)
  }
  const instanceStopped = options.instanceStopped ?? true
  return { run_id: options.runId ?? null, experiment_id: experimentId, executor: options.executor ?? null, verdict: verdict ?? 'inconclusive',
    cases: counts, review_status: reviewStatus, reviewed_cases: reviewedCases, summary: summaryRef, report: reportRef,
    instance_stopped: instanceStopped, instance_owned: options.instanceOwned ?? true,
    cleanup_complete: options.cleanupComplete ?? instanceStopped, cancelled: options.cancelled ?? false }
}
