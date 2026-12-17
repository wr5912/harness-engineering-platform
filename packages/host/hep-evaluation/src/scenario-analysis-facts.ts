import { createHash } from 'node:crypto'
import { lstatSync, readFileSync, writeFileSync } from 'node:fs'
import { join, posix } from 'node:path'
import { isDeepStrictEqual } from 'node:util'

export type Fields = Record<string, any>
export type RowsByCase = Map<string, Fields[]>
export const VERDICTS = ['passed', 'failed', 'inconclusive']
export const CATEGORIES = new Set(['evaluation_method', 'environment', 'external_tool_data',
  'domain_knowledge', 'harness_mechanism', 'unknown'])
export const CASE_REVIEW_OUTPUT = {
  case_id: '逐一匹配 case_order 中的 Case ID，保持顺序',
  reviewed_verdict: VERDICTS.join('|'), reason: '基于证据的判定理由',
}
export const CASE_REVIEW_FIELDS_INVALID = 'analysis-case-review-fields-invalid'
export const SOURCE_DIAGNOSIS_MODES = ['always', 'on-failure'] as const
export const SOURCE_DIAGNOSIS_SKIPPED = '本次 Run 使用按失败诊断模式，全部已选用例的独立业务复核已通过。'
export const SOURCE_DIAGNOSIS_SKIPPED_FORMAT = '独立业务复核的回复未通过字段校验，业务效果仍未定。本次未启动源码诊断。'
export const SOURCE_DIAGNOSIS_SKIPPED_BEFORE_INPUT = '所有用例均在提交首条业务输入前被运行环境阻断。请处理各用例记录的原始错误后重试。'
export const EFFECT_REVIEW_RUNNING = 'full 证据复核正在执行。'
export const ANALYSIS_ROOT = '/work/evaluation-run'
export const equal = isDeepStrictEqual

export function object(value: unknown): value is Fields {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}
export const nonempty = (value: unknown): value is string => typeof value === 'string' && !!value.trim()
export const unique = <Item,>(values: Item[]) => [...new Set(values)]
export const sha256 = (value: Buffer | string) => createHash('sha256').update(value).digest('hex')
export const stat = (path: string) => lstatSync(path, { throwIfNoEntry: false })
export const decode = (content: Uint8Array) => new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(content)
export const readText = (path: string) => decode(readFileSync(path))
export function exact(value: unknown, keys: string[]): value is Fields {
  return object(value) && Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key))
}
export function safeJson(path: string): any {
  if (!stat(path)?.isFile()) throw new Error('missing-evidence-' + posix.basename(path))
  return JSON.parse(readText(path))
}
export function writeJson(path: string, value: unknown) {
  writeFileSync(path, JSON.stringify(value, null, 2) + '\n', 'utf8')
}
export function analysisRelative(value: unknown) {
  if (!nonempty(value) || value.includes('\0')) throw new Error('analysis-tool-path-invalid')
  let path = posix.normalize(value).replace(/\/$/, '')
  if (path.startsWith(ANALYSIS_ROOT + '/')) path = path.slice(ANALYSIS_ROOT.length + 1)
  else if (posix.isAbsolute(path)) throw new Error('analysis-tool-path-invalid')
  if (['', '.', '..'].includes(path) || path.startsWith('../')) throw new Error('analysis-tool-path-invalid')
  return path
}
export function materialRef(runDir: string, value: unknown) {
  try {
    const relative = analysisRelative(value)
    if (relative !== value) return false
    const parts = relative.split('/')
    return parts.every((_, index) => {
      const item = stat(join(runDir, ...parts.slice(0, index + 1)))
      return index === parts.length - 1 ? item?.isFile() : item?.isDirectory()
    })
  } catch { return false }
}
export function splitLines(text: string) {
  if (!text) return []
  const lines = text.split(/\r\n|[\n\r\v\f\x1c-\x1e\x85\u2028\u2029]/)
  if (!lines.at(-1)) lines.pop()
  return lines
}

export function caseOutcome(rows: Fields[] = []) {
  if (rows.length === 0) return 'not_executed'
  if (rows.some(row => row.verdict === 'failed')) return 'failed'
  return rows.some(row => row.verdict === 'inconclusive' || row.execution_status !== 'completed') ? 'inconclusive' : 'passed'
}

export function verdictFromCounts(counts: Record<string, number>) {
  if (counts.failed) return 'failed'
  return counts.inconclusive || !Object.values(counts).some(Boolean) ? 'inconclusive' : 'passed'
}

export function rowsByCase(rows: Fields[]) {
  const groups: RowsByCase = new Map()
  for (const row of rows) {
    const group = groups.get(row.input_id)
    if (group) group.push(row)
    else groups.set(row.input_id, [row])
  }
  return groups
}

export function evidenceRefs(id: string, groups: RowsByCase) {
  return unique((groups.get(id) ?? []).map(row => row.evidence_ref))
}

export function emptySourceDiagnosis(status: string, reason: string): Fields {
  return { status, conclusion: 'inconclusive', reason, scope: [], findings: [], analysis_session: null, diagnostic: null }
}

export function baseAnalysis(rows: Fields[], inputs: Fields, reviewStatus: string, reason: string): Fields {
  const selected = new Set((inputs.evaluation_cases ?? []).map((item: Fields) => item.case_id))
  const groups = rowsByCase(rows)
  const catalog: Fields[] = inputs.case_catalog ?? []
  const scenes = unique(catalog.map(item => item.scene)).map(scene => {
    const members = catalog.filter(item => item.scene === scene).map(item => item.case_id)
    const selectedIds = members.filter(id => selected.has(id))
    const outcomes = selectedIds.map(id => caseOutcome(groups.get(id)))
    return { scene, case_ids: members, selected_case_ids: selectedIds,
      machine_counts: Object.fromEntries([...VERDICTS, 'not_executed'].map(key => [key, outcomes.filter(value => value === key).length])),
      review_status: selectedIds.length ? reviewStatus : 'not_evaluated',
      review_reason: selectedIds.length ? reason : '',
      case_reviews: [], findings: [], analysis_session: null, diagnostic: null }
  })
  const separated = Object.hasOwn(inputs, 'review_contract')
  return { schema_version: separated ? '3.0' : '2.0', run_id: inputs.run_id, review_status: reviewStatus,
    review_reason: reason, reviewed_case_count: 0, scenes,
    ...(separated ? { source_diagnosis: emptySourceDiagnosis(reviewStatus === 'not_requested' ? 'not_requested' : 'incomplete', reason) } : {}) }
}

export function diagnostic(analysis: Fields, stage: string, reason: string, evidenceRef: string | null = null) {
  analysis.review_status = 'failed'
  analysis.review_reason = `证据复核失败（${stage}）：${reason}`
  for (const scene of analysis.scenes) {
    if (scene.selected_case_ids.length && scene.review_status !== 'completed') {
      Object.assign(scene, { review_status: 'failed', review_reason: analysis.review_reason,
        diagnostic: { stage, reason, evidence_ref: evidenceRef } })
    }
  }
}

export function effectiveReviewMode(inputs: Fields) {
  return Object.hasOwn(inputs, 'review_mode') ? inputs.review_mode : inputs.selection_mode === 'full' ? 'ai' : 'none'
}

export function analyze(_runDir: string, rows: Fields[], inputs: Fields, options: { status: string }) {
  if (effectiveReviewMode(inputs) !== 'ai') return baseAnalysis(rows, inputs, 'not_requested', '本次 Run 未请求证据复核。')
  const reason = options.status === 'completed' ? '证据复核尚未执行。' : 'Run 未完成，未执行证据复核。'
  const analysis = baseAnalysis(rows, inputs, 'failed', reason)
  diagnostic(analysis, 'not-run', reason)
  return analysis
}

export function sourceDiagnosisMode(value: unknown, options: { executor: unknown, reviewMode: string }) {
  if (value === 'always') return value
  if (value !== 'on-failure') throw new Error('源码诊断策略须为 always 或 on-failure')
  if (options.executor !== 'api' || options.reviewMode !== 'ai') {
    throw new Error('--source-diagnosis on-failure 仅用于 API 执行与 AI 业务复核')
  }
  return value
}

export function frozenDiagnosisMode(inputs: Fields, reviewMode: string) {
  const mode = sourceDiagnosisMode(Object.hasOwn(inputs, 'source_diagnosis_mode') ? inputs.source_diagnosis_mode : 'always',
    { executor: inputs.executor, reviewMode })
  if (mode === 'on-failure' && !Object.hasOwn(inputs, 'review_contract')) throw new Error('source-diagnosis-review-contract-missing')
  return mode
}

export function effectReviewPassed(scenes: Fields[], selected: Set<string>, groups: RowsByCase) {
  const reviewed = new Set<string>()
  for (const scene of scenes) {
    if (!scene.selected_case_ids.length) continue
    if (scene.review_status !== 'completed' || scene.diagnostic !== null || !scene.analysis_session) return false
    for (const review of scene.case_reviews) {
      const id = review.case_id
      const rows = groups.get(id) ?? []
      if (reviewed.has(id) || review.reviewed_verdict !== 'passed' || !review.evidence_refs.length ||
        !rows.length || rows.some(row => row.execution_status !== 'completed')) return false
      reviewed.add(id)
    }
  }
  return selected.size > 0 && equal(reviewed, selected)
}

function requestedAction(data: Fields, hasActions: boolean): unknown {
  let args = data.arguments
  if (hasActions && typeof args === 'string') {
    try { args = JSON.parse(args) } catch { return undefined }
  }
  return hasActions && object(args) ? args.action ?? null : null
}

function observeToolReceipt(line: string, tool: string, actions: number, remaining: Set<unknown>, calls: Map<string, unknown>) {
  const { session_log: log, event } = JSON.parse(line)
  const data = event.data
  if (!nonempty(log) || !object(data)) throw new Error('invalid-tools')
  if (event.type === 'tool/call' && data.name === tool) {
    const action = requestedAction(data, actions > 0)
    if (action !== undefined && remaining.has(action)) calls.set(JSON.stringify([log, data.callId]), action)
  }
  if (event.type !== 'tool/result') return
  const message = data.message
  const key = JSON.stringify([log, message.toolCallId || message.source?.callId])
  if (!calls.has(key)) return
  const action = calls.get(key)
  calls.delete(key)
  if (message.isError === false && !data.error) remaining.delete(action)
}

export function missingToolReceipt(runDir: string, item: Fields): string | null {
  const requirement = item.required_tool_result
  if (!requirement) return null
  const actions: (string | null)[] = requirement.actions.length ? requirement.actions : [null]
  const remaining = new Set<unknown>(actions)
  const calls = new Map<string, unknown>()
  try {
    const file = join(runDir, 'evidence', item.case_id, 'tools.jsonl')
    if (!/^[A-Z0-9][A-Z0-9-]*$/.test(item.case_id) || !materialRef(runDir, `evidence/${item.case_id}/tools.jsonl`)) {
      throw new Error('missing-tools')
    }
    for (const line of splitLines(readText(file))) if (line.trim()) {
      observeToolReceipt(line, requirement.tool, requirement.actions.length, remaining, calls)
    }
  } catch { for (const action of actions) remaining.add(action) }
  if (!remaining.size) return null
  const names = requirement.actions.filter((action: string) => remaining.has(action)).join('、')
  return `缺少 ${requirement.tool}${names ? '/' + names : ''} 的成功工具回执，结果为未定。`
}

export function summarizeReview(analysis: Fields) {
  const reviews: Fields[] = (analysis.scenes ?? []).flatMap((scene: Fields) => scene.case_reviews ?? [])
  const counts = Object.fromEntries(VERDICTS.map(name => [name, reviews.filter(item => item.reviewed_verdict === name).length]))
  return { status: analysis.review_status ?? 'legacy', case_count: reviews.length,
    verdict_counts: reviews.length ? counts : null, overall_verdict: reviews.length ? verdictFromCounts(counts) : null }
}

export function summarizeSourceDiagnosis(analysis: Fields) {
  const value = analysis.source_diagnosis
  if (!value) return null
  return { status: value.status, conclusion: value.conclusion, reason: value.reason,
    required_parts: value.scope.length, read_parts: value.scope.filter((item: Fields) => item.complete).length }
}
