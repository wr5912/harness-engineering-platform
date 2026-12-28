import { isDeepStrictEqual } from 'node:util'
import { decisionSourceGroup } from '@harness-engineering-platform/hep-evaluation/decision-source-group'
import { BridgeError, nativeJson, object, readJson, requireValue, sha, type JsonRecord } from './native-input.mts'

export const PARTITIONS = ['train', 'development', 'calibration', 'test'] as const
export type Partition = typeof PARTITIONS[number]
export const modeFor = (partition: Partition) => partition === 'train' ? 'training' : partition
export const SCHEMA = 'kev-platform-export-manifest/v1'
export const DATASET = /^decision-dataset-[0-9a-f-]{36}$/
const RUN = /^run-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
const RECORD = /^decision-[0-9a-f]{32}$/
const QUESTION = /^[A-Za-z0-9][A-Za-z0-9_-]{0,79}$/
const DIGEST = /^[0-9a-f]{64}$/
const RESERVED = ['__proto__', 'prototype', 'constructor']
const EXTRACTION = 'decision-sample-extraction'
const model = (value: unknown) => object(value) && text(value.provider) && text(value.model)
const equal = isDeepStrictEqual
export const text = (value: unknown): value is string => typeof value === 'string' && value.trim().length > 0
export const matches = (pattern: RegExp, value: unknown): value is string => typeof value === 'string' && value.trim() === value && pattern.test(value)
export const isSha = (value: unknown): value is string => matches(DIGEST, value)
export const has = (value: JsonRecord, keys: readonly string[]) => keys.every(key => Object.hasOwn(value, key))
const only = (value: JsonRecord, keys: readonly string[]) => Object.keys(value).every(key => keys.includes(key))
export const exact = (value: unknown, keys: readonly string[]): value is JsonRecord => object(value) && Object.keys(value).length === keys.length && has(value, keys)
const empty = (value: unknown) => Array.isArray(value) && value.length === 0
const sameSet = (left: Iterable<unknown>, right: Iterable<unknown>) => equal(new Set(left), new Set(right))
const integer = (value: JsonRecord, name: string) => Number.isSafeInteger(value[name]) && /^-?\d+$/.test(nativeJson(value[name], false, value, name))
const timestamp = (value: unknown) => matches(/^(?!0000)\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/, value)
  && Number.isFinite(Date.parse(value)) && new Date(value).toISOString() === value

export function normalize(value: any): any {
  if (typeof value === 'string') return value.normalize('NFKC').replace(/\s+/g, ' ').trim()
  if (Array.isArray(value)) return value.map(normalize)
  if (object(value)) return Object.fromEntries(Object.keys(value).sort().map(key => [key, normalize(value[key])]))
  return value
}

function validateExtractor(value: unknown) {
  requireValue(object(value) && text(value.session_id), 'invalid_extractor', '缺少真实抽取 Session')
  requireValue(model(value.model), 'invalid_extractor', '缺少真实抽取模型')
  const skill = 'skills/' + EXTRACTION + '/SKILL.md'
  requireValue(value.skill === EXTRACTION && [skill, '.agents/' + skill].includes(value.skill_path) && isSha(value.skill_sha256)
    && value.format === 'decision-dataset-v2', 'invalid_extractor', '抽取 Skill 身份、摘要或格式无效')
  const paths = ['AGENTS.md', value.skill_path, 'docs/harness-research/decision-samples.md']
  const harness = value.harness_sources
  requireValue(object(harness) && Array.isArray(harness.files) && harness.files.length === paths.length,
    'invalid_harness_receipt', '抽取 Harness 来源清单无效')
  requireValue(harness.files.every((entry, i) => exact(entry, ['path', 'source_sha256']) && entry.path === paths[i]
    && (entry.source_sha256 === null || isSha(entry.source_sha256))), 'invalid_harness_receipt', '抽取 Harness 来源条目无效')
  requireValue(harness.sha256 === sha(JSON.stringify(harness.files)) && harness.skill_path === value.skill_path
    && harness.skill_sha256 === harness.files[1].source_sha256 && harness.skill_sha256 === value.skill_sha256,
    'harness_hash_mismatch', '抽取 Harness 清单或 Skill 摘要不一致')
}

function aiActor(value: JsonRecord) {
  requireValue(text(value.session_id) && model(value.model) && value.purpose === 'functional_validation',
    'invalid_ai_review', 'AI 委托身份必须包含真实 Session、模型和功能验证用途')
}

function provenance(value: unknown, row: JsonRecord, origin = false) {
  requireValue(object(value), 'invalid_provenance', '缺少标签来源')
  const meta = row._meta, semantics = row.task.semantics, extractor = meta.extractor
  switch (value.kind) {
    case 'model_suggestion':
      requireValue((origin || semantics === 'recommended_decision') && value.session_id === extractor.session_id
        && equal(value.model, extractor.model) && value.skill_sha256 === extractor.skill_sha256 && value.calibration === 'uncalibrated',
      'provenance_mismatch', '模型建议来源与实际抽取回执不一致')
      break
    case 'observed_action':
      requireValue((origin || semantics === 'observed_action') && value.run_id === meta.run_id && value.decision_id === meta.decision_id
        && value.trace_sha256 === meta.trace_sha256 && equal(value.ref, meta.cutoff), 'provenance_mismatch', '观察动作来源与决策锚点不一致')
      break
    case 'human_annotation':
    case 'ai_annotation':
      requireValue(timestamp(value.annotated_at), 'invalid_provenance', '标注时间无效')
      if (value.kind === 'ai_annotation') aiActor(value)
      if (Object.hasOwn(value, 'origin')) provenance(value.origin, row, true)
      break
    default: throw new BridgeError('unsupported_provenance', '平台当前不支持此标签来源；不得自动升级教师或旧标签')
  }
}

function reviewInput(value: unknown, review: JsonRecord, row: JsonRecord) {
  const meta = row._meta
  const bindings = { session_id: review.session_id, dataset_id: meta.dataset_id, record_id: meta.id, run_id: meta.run_id,
    path: meta.trace_path, trace_sha256: meta.trace_sha256, source_bundle_sha256: meta.source_bundle_sha256,
    state_sha256: sha(JSON.stringify(row.state)) }
  const required = ['schema_version', ...Object.keys(bindings), 'read_method', 'receipt_refs']
  requireValue(object(value) && has(value, required) && only(value, [...required, 'content_sha256', 'source_identity_sha256'])
    && value.schema_version === 1 && integer(value, 'schema_version') && ['datasets/read', 'datasets/source', 'datasets/source-fragments'].includes(value.read_method),
  'invalid_review_input', 'AI 复核缺少完整决策输入阅读证据')
  requireValue(Object.entries(bindings).every(([key, expected]) => text(expected) && expected === expected.trim() && value[key] === expected),
    'review_input_mismatch', 'AI 阅读证据与复核会话、批次或固定决策输入不一致')
  const hashes = ['trace_sha256', 'source_bundle_sha256', 'state_sha256', 'content_sha256', 'source_identity_sha256']
  requireValue(hashes.every(key => !Object.hasOwn(bindings, key) && !Object.hasOwn(value, key) && value.read_method !== 'datasets/source-fragments'
    || isSha(value[key])), 'invalid_review_input', 'AI 阅读证据摘要无效')
  requireValue(Array.isArray(value.receipt_refs) && value.receipt_refs.length, 'invalid_review_input', 'AI 阅读证据缺少实际工具定位')
  const calls = new Set<string>(), results = new Set<number>()
  for (const ref of value.receipt_refs) {
    requireValue(exact(ref, ['call_id', 'call_seq', 'result_seq']) && text(ref.call_id) && integer(ref, 'call_seq') && integer(ref, 'result_seq')
      && 0 <= ref.call_seq && ref.call_seq < ref.result_seq && !calls.has(ref.call_id) && !results.has(ref.result_seq),
    'invalid_review_input', 'AI 阅读工具回执定位无效或重复')
    calls.add(ref.call_id)
    results.add(ref.result_seq)
  }
}

function questionKeys(question: JsonRecord) {
  const { type, criteria } = question
  if (type === 'choice') {
    requireValue(object(criteria), 'invalid_criteria', 'choice 需要 2–32 个名称、说明不同且有效的选项')
    const keys = Object.keys(criteria), values = Object.values(criteria)
    requireValue(keys.length >= 2 && keys.length <= 32 && keys.every(key => text(key) && !RESERVED.includes(key))
      && values.every(text) && new Set(values).size === keys.length, 'invalid_criteria', 'choice 需要 2–32 个名称、说明不同且有效的选项')
    return keys
  }
  if (type === 'noul') {
    requireValue(criteria == null || exact(criteria, ['false', 'true']) && Object.values(criteria).every(text),
      'invalid_criteria', 'noul 只允许 false/true 说明')
    return ['false', 'true']
  }
  if (type === 'score') {
    requireValue(Array.isArray(criteria) && criteria.length >= 2 && criteria.length <= 32 && criteria.every(text)
      && new Set(criteria).size === criteria.length, 'invalid_criteria', 'score 需要 2–32 个不同的有序等级')
    return criteria.map((_item, index) => String(index))
  }
  throw new BridgeError('unsupported_question_type', '仅支持平台及 Kev 共同支持的 choice、noul、score')
}

function validateQuestion(name: string, question: unknown, target: unknown, row: JsonRecord) {
  requireValue(matches(QUESTION, name) && !RESERVED.includes(name), 'invalid_question', '问题名称无效')
  requireValue(object(question) && only(question, ['type', 'instructions', 'criteria']), 'input_target_leakage', '平台输入题目含监督或不支持的字段')
  requireValue(text(question.instructions), 'invalid_question', '题目说明不能为空')
  const keys = questionKeys(question), kind = question.type
  requireValue(object(target) && only(target, ['label', 'probabilities', 'provenance', 'basis', 'status', 'decision_time_reviewed', 'reviewed_at', 'review']),
    'invalid_target', '监督字段无效')
  requireValue(target.status === 'reviewed' && target.decision_time_reviewed === true && timestamp(target.reviewed_at),
    'unreviewed_target', '每题必须已复核并完成决策时点核对')
  const review = target.review
  if (review != null) {
    const minimum = ['kind', 'session_id', 'model', 'reviewed_at', 'purpose']
    requireValue(object(review) && has(review, minimum) && only(review, [...minimum, 'input_evidence'])
      && review.kind === 'ai_delegated' && timestamp(review.reviewed_at) && review.reviewed_at === target.reviewed_at,
    'invalid_ai_review', 'AI 委托复核记录无效或时间不一致')
    aiActor(review)
    reviewInput(review.input_evidence, review, row)
  }
  requireValue(text(target.basis), 'invalid_target', '缺少标签依据')
  const { label, probabilities } = target
  const valid = kind === 'choice' ? typeof label === 'string' && keys.includes(label)
    : kind === 'noul' ? typeof label === 'boolean' : integer(target, 'label') && 0 <= label && label < keys.length
  requireValue(valid, 'invalid_label', '标签与题型或候选键不一致')
  provenance(target.provenance, row)
  if (Object.hasOwn(target, 'probabilities')) {
    requireValue(exact(probabilities, keys), 'invalid_probabilities', '软标签必须覆盖全部候选')
    const values = Object.values(probabilities)
    requireValue(values.every(value => typeof value === 'number' && Number.isFinite(value) && 0 <= value && value <= 1)
      && Math.abs(values.reduce((sum, value) => sum + value, 0) - 1) <= 1e-5, 'invalid_probabilities', '软标签概率必须有限、非负并归一')
    requireValue(probabilities[String(label)] >= Math.max(...values) - 1e-9, 'invalid_label', 'label 必须属于最大概率候选')
  }
  if (row.task.semantics === 'observed_action') requireValue(kind === 'choice' && label === row._meta.observed_action.name && probabilities == null,
    'observed_action_mismatch', '观察动作只能保留真实动作名的 choice 硬标签')
}

function validateState(state: unknown) {
  requireValue(exact(state, ['messages', 'available_tools']) && Array.isArray(state.messages) && state.messages.length,
    'input_target_leakage', 'state 只允许平台的决策前 messages 和 available_tools')
  for (const message of state.messages) {
    requireValue(object(message) && has(message, ['role', 'content']) && only(message, ['role', 'content', 'name', 'tool_call_id', 'tool_calls', 'source'])
      && text(message.role), 'input_target_leakage', '消息外壳含监督、后果或不支持的字段')
    if (Object.hasOwn(message, 'source')) requireValue(object(message.source) && text(message.source.kind)
      && ['replayState', 'label', 'targets', 'basis', 'probabilities', 'provenance', 'review', 'outcome_refs'].every(name => !Object.hasOwn(message.source, name)),
    'input_target_leakage', '消息来源必须保留实际 kind，不包含模型内部状态或监督字段')
  }
}

function validateChronology(meta: JsonRecord) {
  const cutoff = meta.cutoff
  const sameTrace = (ref: JsonRecord) => ref.path === meta.trace_path && ref.source_sha256 === meta.trace_sha256 && isSha(ref.line_sha256)
  requireValue(object(cutoff) && sameTrace(cutoff) && integer(cutoff, 'line') && cutoff.line >= 1 && (cutoff.seq == null || integer(cutoff, 'seq')),
    'invalid_cutoff', '决策锚点与轨迹来源不一致')
  requireValue(cutoff.session_log == null || text(cutoff.session_log), 'invalid_cutoff', 'Session 定位无效')
  const refs = meta.evidence_refs
  requireValue(Array.isArray(refs) && refs.length, 'invalid_visible_evidence', '决策前证据定位不能为空')
  requireValue(refs.every(ref => object(ref) && sameTrace(ref) && (ref.session_log ?? null) === (cutoff.session_log ?? null)
    && integer(ref, 'line') && 1 <= ref.line && ref.line < cutoff.line
    && (ref.seq == null || integer(ref, 'seq') && (cutoff.seq == null || ref.seq < cutoff.seq))),
  'future_visible_evidence', '输入证据不在同一固定来源的决策之前')
  return cutoff
}

function validateRow(row: unknown, partition: Partition): asserts row is JsonRecord {
  requireValue(exact(row, ['schema_version', 'state', 'workflow', 'task', 'questions', 'targets', '_meta']) && row.schema_version === 2,
    'invalid_platform_row', '需要完整的平台 v2 导出行')
  const { state, task, questions, targets, _meta: meta } = row
  validateState(state)
  requireValue(text(row.workflow) && exact(task, ['id', 'semantics']) && text(task.id) && ['recommended_decision', 'observed_action'].includes(task.semantics),
    'invalid_task', '业务流程、任务身份或监督语义无效')
  requireValue(object(questions) && Object.keys(questions).length >= 1 && Object.keys(questions).length <= 32 && exact(targets, Object.keys(questions)),
    'question_target_mismatch', '输入题目与监督题目必须精确对应')
  requireValue(object(meta) && matches(RECORD, meta.id) && matches(RUN, meta.run_id), 'invalid_source_identity', '缺少合法记录 ID 或 Run ID')
  requireValue(meta.split === partition, 'split_mismatch', '只能保留平台显式用途，不能把 unassigned 或其他用途改入此分区')
  requireValue(meta.variant === 'clean' && meta.source === 'dsh_run', 'invalid_source_identity', '不是平台 clean DSH Run 样本')
  requireValue(['content_sha256', 'source_record_content_sha256', 'trace_sha256'].every(key => isSha(meta[key])),
    'invalid_source_hash', '缺少导出投影或来源摘要')
  requireValue(meta.content_sha256 === sha(JSON.stringify(normalize([state, task.semantics, questions]))),
    'content_hash_mismatch', '导出投影摘要与输入、题目或语义不一致')
  requireValue(text(meta.decision_id) && text(meta.trace_path) && ['actual_request', 'reconstructed'].includes(meta.context_mode),
    'invalid_source_identity', '缺少决策来源或上下文不可用')
  const cutoff = validateChronology(meta)
  requireValue(object(meta.observed_action) && text(meta.observed_action.name) && Array.isArray(meta.outcome_refs) && Array.isArray(meta.limitations),
    'invalid_source_identity', '观察动作及来源限制不完整')
  requireValue(text(meta.group_id) && meta.source_group_id === decisionSourceGroup(state, cutoff.session_log),
    'source_group_mismatch', '固定来源组与任务输入不一致')
  const history = meta.group_history
  requireValue(Array.isArray(history) && history.every(text) && history.includes(meta.group_id) && history.includes(meta.source_group_id),
    'invalid_group_history', '不能丢弃原来源组或人工关联组')
  validateExtractor(meta.extractor)
  for (const [name, question] of Object.entries(questions)) validateQuestion(name, question, targets[name], row)
}

export function receiptRows(wrapper: unknown, entry: JsonRecord, partition: Partition): JsonRecord[] {
  requireValue(exact(wrapper, ['dataset_id', 'read_sha256', 'mode', 'export']),
    'invalid_receipt', '需要带原批次 ID、回读摘要和模式的完整导出回执')
  requireValue(wrapper.dataset_id === entry.dataset_id && wrapper.read_sha256 === entry.read_sha256,
    'receipt_identity_mismatch', '回执批次身份或回读摘要与 manifest 不一致')
  const mode = modeFor(partition)
  requireValue(wrapper.mode === mode, 'mode_mismatch', '导出模式与显式分区不一致')
  const result = wrapper.export
  requireValue(object(result) && result.schema_version === 2 && empty(result.blocked) && result.filename === `${entry.dataset_id}-reviewed-${mode}.jsonl`,
    'blocked_export', '必须保存无阻断的平台 v2 合格导出回执，不能使用候选下载')
  requireValue(text(result.content), 'empty_export', '导出内容为空')
  const rows: JsonRecord[] = result.content.split(/[\r\n]+/).filter(line => line.trim()).map(line => readJson(line))
  requireValue(rows.length > 0 && integer(result, 'count') && result.count === rows.length, 'export_count_mismatch', '导出行数不一致或为空')
  const eligibility = result.eligibility
  requireValue(object(eligibility) && empty(eligibility.blocked) && Array.isArray(eligibility.records)
    && object(eligibility.counts) && eligibility.counts[mode] === rows.length, 'invalid_eligibility', '缺少无阻断的服务器导出资格回执')
  const eligible = new Map<string, JsonRecord>()
  for (const item of eligibility.records) {
    requireValue(object(item) && text(item.record_id) && !eligible.has(item.record_id),
      'invalid_eligibility', '资格回执存在重复或缺失记录身份')
    eligible.set(item.record_id, item)
  }
  const candidates = (row: JsonRecord) => Array.isArray(row.export_modes) && row.export_modes.includes(mode)
  for (const row of rows) {
    validateRow(row, partition)
    requireValue(!Object.hasOwn(row._meta, 'dataset_id') || row._meta.dataset_id === wrapper.dataset_id,
      'receipt_identity_mismatch', '导出行批次身份与回执不一致')
    const item = eligible.get(row._meta.id)
    const names = Object.keys(row.questions)
    requireValue(item && item.legacy === false && empty(item.reasons) && candidates(item)
      && Array.isArray(item.eligible_questions) && item.eligible_questions.length === names.length && sameSet(item.eligible_questions, names)
      && names.every(name => empty(item.question_reasons?.[name])), 'eligibility_mismatch', '导出题目与服务器合格题清单不一致')
  }
  requireValue(sameSet([...eligible.values()].filter(candidates).map(item => item.record_id), rows.map(row => row._meta.id)),
    'eligibility_mismatch', '导出行与该用途的合格记录清单不一致')
  const signatures = new Set(rows.map(row => nativeJson(['run_id', 'trace_path', 'trace_sha256', 'extractor'].map(key => row._meta[key]), true)))
  requireValue(signatures.size === 1, 'mixed_source_receipt', '同一批次导出不能混入其他 Run、轨迹或抽取来源')
  requireValue(result.question_count === rows.reduce((count, row) => count + Object.keys(row.questions).length, 0)
    && integer(result, 'omitted_question_count') && result.omitted_question_count >= 0, 'export_count_mismatch', '导出题目数或省略数无效')
  return rows
}
