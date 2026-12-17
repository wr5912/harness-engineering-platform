import { entries, IDENTITY_VERSION, nativeFloatRecord, nativeJson, nativeRecordKey, object, projectJsonArray, projectJsonRecord, sha, type JsonRecord } from './native-input.mts'

export type Issue = { code: string; path: string; message: string; [key: string]: unknown }
export const blockedState = {
  supervision: ['verified_target', 'gold_label', 'gold_answer', 'ground_truth'],
  soft_supervision: ['soft_target', 'target_distribution', 'teacher_target'],
  observed_action: ['observed_action', 'observed_choice', 'executed_target'],
  annotation: ['annotation_note', 'annotation_certainty', 'label_status', 'label_source', 'label_evidence_refs'],
  future_outcome: ['future_outcome', 'post_decision_outcome', 'final_task_success', 'final_reward'],
  future_observation: ['future_tool_result', 'post_decision_result', 'future_events', 'post_action_state'],
  provenance: ['_meta', 'provenance', 'state_evidence_refs', 'candidate_evidence_refs'],
  partition_identity: ['split', 'dataset_split', 'sample_id', 'group_id', 'source_group_id', 'trace_sha256'],
}
const ambiguousState = ['label', 'labels', 'target', 'outcome', 'reward']
const hex = /^[0-9a-fA-F]{64}$/
export const nonempty = (value: unknown): value is string => typeof value === 'string' && value.trim() !== ''
const validHex = (value: unknown): value is string => typeof value === 'string' && hex.test(value)
const integer = (owner: JsonRecord, name: string, minimum = 0) =>
  typeof owner[name] === 'bigint' ? owner[name] >= minimum
    : typeof owner[name] === 'number' && owner[name] >= minimum && /^-?\d+$/.test(nativeJson(owner[name], false, owner, name))
const described = (value: unknown) => value === null || typeof value === 'string'
const canonical = (value: unknown) => nativeJson(value, true)
export const compare = (left: string, right: string) => Buffer.compare(Buffer.from(left), Buffer.from(right))
export const digest = (value: unknown) => sha(canonical(value))
export function issue(code: string, path: string, message: string, extra: Record<string, unknown> = {}): Issue {
  return { code, path, message, ...extra }
}

export function reviewable(value: unknown, issues: Issue[], path = '$', ancestors = new Set<object>()): unknown {
  if (value === null || ['string', 'boolean', 'bigint'].includes(typeof value)) return value
  if (typeof value === 'number') {
    if (Number.isFinite(value)) return value
    issues.push(issue('nonfinite_number', path, 'JSON numbers must be finite'))
    return { $invalid_number: Number.isNaN(value) ? 'nan' : value < 0 ? '-inf' : 'inf' }
  }
  if (value === undefined || typeof value !== 'object' || !(Array.isArray(value) || [null, Object.prototype].includes(Object.getPrototypeOf(value)))) {
    issues.push(issue('non_json_type', path, 'Unsupported JSON value type: ' + typeof value))
    return { $unsupported_type: typeof value }
  }
  if (ancestors.has(value)) {
    issues.push(issue('cyclic_value', path, 'JSON data cannot contain cycles'))
    return { $cycle: true }
  }
  ancestors.add(value)
  const previous = issues.length
  const result: unknown[] = Array.isArray(value)
    ? value.map((item, index) => reviewable(item, issues, `${path}[${index}]`, ancestors))
    : entries(value).map(([key, item]) => [key, reviewable(item, issues, `${path}.${key}`, ancestors)])
  ancestors.delete(value)
  if (issues.length === previous) return value
  return Array.isArray(value) ? projectJsonArray(value, result) : projectJsonRecord(value, result as Array<[string, unknown]>)
}

export function validateState(state: unknown, errors: Issue[], warnings: Issue[]) {
  if (!(nonempty(state) || object(state) && Object.keys(state).length)) {
    errors.push(issue('invalid_state', 'state', 'state must be a non-empty string or JSON object'))
  }
  stateInputFindings(state, errors, warnings)
}

export function stateInputFindings(state: unknown, errors: Issue[], warnings: Issue[]) {
  if (!object(state)) return
  for (const [category, fields] of Object.entries(blockedState)) for (const name of fields) {
    if (Object.hasOwn(state, name)) errors.push(issue('input_leakage', 'state.' + name,
      'A reserved supervision/audit/future field is inside model-visible state', { category }))
  }
  for (const name of ambiguousState) if (Object.hasOwn(state, name)) warnings.push(issue('ambiguous_business_field', 'state.' + name,
    'This business field is allowed; its pre-decision meaning must be justified by the decision contract'))
}

function questionKeys(question: JsonRecord) {
  if (question.type === 'choice' && object(question.criteria)) return entries(question.criteria).map(([key]) => key)
  if (question.type === 'noul') return ['false', 'true']
  if (question.type === 'score' && Array.isArray(question.criteria)) return question.criteria.map((_value, index) => String(index))
  return []
}

export function hardLabelKey(question: JsonRecord, owner: JsonRecord, field: string) {
  const value = owner[field]
  const keys = questionKeys(question)
  if (question.type === 'choice' && typeof value === 'string' && keys.includes(value)) return value
  if (question.type === 'noul' && typeof value === 'boolean') return String(value)
  if (question.type === 'score' && integer(owner, field) && value < keys.length) return String(value)
  return undefined
}

function validateChoice(criteria: unknown, path: string, errors: Issue[]) {
  if (!object(criteria) || !Object.keys(criteria).length || Object.keys(criteria).length > 255) {
    errors.push(issue('invalid_criteria', path, 'choice criteria must contain 1..255 candidate names'))
    return false
  }
  for (const [key, description] of entries(criteria)) {
    if (!nonempty(key)) errors.push(issue('invalid_candidate_id', path, 'Candidate IDs must be non-empty strings'))
    if (!described(description)) errors.push(issue('invalid_candidate_description', path + '.' + key, 'Candidate descriptions must be strings or null'))
  }
  return true
}

function validNoulCriteria(criteria: unknown) {
  return criteria == null || object(criteria) && entries(criteria).every(([key, value]) => ['false', 'true'].includes(key) && described(value))
}

export function validateQuestion(question: unknown, path: string, errors: Issue[], compiled = true): string[] {
  if (!object(question)) {
    errors.push(issue('invalid_question', path, 'A question object is required'))
    return []
  }
  const allowed = ['type', 'instructions', 'criteria', ...(compiled ? ['label', 'target', 'src'] : [])]
  const extra = Object.keys(question).filter(key => !allowed.includes(key)).sort(compare)
  const { type, criteria } = question
  if (extra.length) errors.push(issue('unknown_question_fields', path,
    'Unsupported question fields: [' + extra.map(key => JSON.stringify(key).replace(/^"|"$/g, "'")).join(', ') + ']'))
  if (!nonempty(question.instructions)) errors.push(issue('invalid_instructions', path + '.instructions', 'instructions must be a non-empty string'))
  if (type === 'choice') return validateChoice(criteria, path + '.criteria', errors) ? questionKeys(question) : []
  if (type === 'noul') {
    if (!validNoulCriteria(criteria)) {
      errors.push(issue('invalid_criteria', path + '.criteria', 'noul criteria may only describe false/true with strings or null'))
    }
    return questionKeys(question)
  }
  if (type === 'score') {
    if (Array.isArray(criteria) && criteria.length >= 2 && criteria.length <= 255 && criteria.every(nonempty)) return questionKeys(question)
    errors.push(issue('invalid_criteria', path + '.criteria', 'score criteria must contain 2..255 ordered non-empty level descriptions'))
  } else errors.push(issue('unsupported_question_type', path + '.type', 'Expected choice, noul or score'))
  return []
}

function sumAuditWeights(values: readonly number[]): number {
  // 先按双精度最小单位精确求和，再舍入到最接近的双精度，保留旧 math.fsum 的结果。
  const view = new DataView(new ArrayBuffer(8))
  const fraction = (1n << 52n) - 1n
  let units = 0n
  for (const value of values) {
    view.setFloat64(0, value)
    const bits = view.getBigUint64(0)
    const exponent = (bits >> 52n) & 2047n
    const mantissa = bits & fraction
    units += exponent === 0n ? mantissa : (mantissa | (1n << 52n)) << (exponent - 1n)
  }
  const shift = Math.max(0, units.toString(2).length - 53)
  let rounded = units >> BigInt(shift)
  if (shift) {
    const remainder = units - (rounded << BigInt(shift)), halfway = 1n << BigInt(shift - 1)
    if (remainder > halfway || remainder === halfway && (rounded & 1n) === 1n) rounded++
  }
  return Number(rounded) * 2 ** (shift - 1074)
}

export function normalizeTarget(target: unknown, keys: string[], errors: Issue[], path: string) {
  if (!object(target) || !Object.keys(target).length) {
    errors.push(issue('invalid_soft_target', path, 'target must be a non-empty map of candidate names to weights'))
    return undefined
  }
  if (Object.keys(target).some(key => !keys.includes(key))) {
    errors.push(issue('unknown_target_key', path, 'Every target key must be one of the current candidates'))
    return undefined
  }
  const weights: number[] = []
  for (const key of keys) {
    const value = Object.hasOwn(target, key) ? target[key] : 0
    const number = typeof value === 'bigint' ? Number(value) : value
    if (typeof number !== 'number') errors.push(issue('invalid_target_weight', path + '.' + key, 'Target weights must be real numbers, excluding booleans'))
    else if (!Number.isFinite(number) || number < 0) errors.push(issue('invalid_target_weight', path + '.' + key, 'Target weights must be finite and nonnegative'))
    else weights.push(number)
  }
  if (weights.length !== keys.length) return undefined
  const total = sumAuditWeights(weights)
  if (!Number.isFinite(total) || total <= 0) {
    errors.push(issue('invalid_target_total', path, 'Target total mass must be finite and strictly positive'))
    return undefined
  }
  return nativeFloatRecord(keys.map((key, index) => [key, weights[index] / total]))
}

function validateContractReference(ref: JsonRecord, path: string, slot: string, version: unknown, errors: Issue[]) {
  if (slot !== 'candidate_evidence_refs') errors.push(issue('invalid_contract_evidence', path, 'Static contract references are only allowed for candidates'))
  if (!nonempty(ref.contract_version)) errors.push(issue('invalid_contract_evidence', path, 'A static candidate reference requires contract_version'))
  else if (ref.contract_version !== version) errors.push(issue('contract_version_mismatch', path, 'Candidate contract_version must match the record contract_version'))
  if (Object.hasOwn(ref, 'contract_sha256') && !validHex(ref.contract_sha256)) {
    errors.push(issue('invalid_contract_sha256', path, 'contract_sha256 must be a 64-digit hexadecimal SHA-256'))
  }
}

function validateEventReference(ref: JsonRecord, path: string, provenance: JsonRecord, errors: Issue[]) {
  if (Object.hasOwn(ref, 'kind') && !nonempty(ref.kind)) {
    errors.push(issue('unsupported_evidence_kind', path, 'Evidence kind, when supplied, must be a non-empty string'))
    return
  }
  if (!integer(ref, 'seq')) errors.push(issue('invalid_evidence_seq', path + '.seq', 'Event evidence requires an integer seq, excluding bool'))
  else if (integer(provenance, 'decision_seq') && ref.seq >= provenance.decision_seq) {
    errors.push(issue('future_visible_evidence', path + '.seq', 'Model-visible event evidence must have seq strictly below decision_seq'))
  }
  if (!integer(ref, 'line', 1)) errors.push(issue('invalid_evidence_line', path + '.line', 'Event evidence requires a positive source line number'))
  if (Object.hasOwn(ref, 'session_id') && ref.session_id !== provenance.session_id) {
    errors.push(issue('cross_session_seq', path, 'Event seq order cannot be compared across different sessions'))
  }
  if (Object.hasOwn(ref, 'trace_sha256') && ref.trace_sha256 !== provenance.trace_sha256) {
    errors.push(issue('cross_trace_evidence', path, 'A trace evidence reference must identify this provenance trace'))
  }
}

function validateReferences(provenance: JsonRecord, version: unknown, slot: string, errors: Issue[]) {
  const refs: unknown = provenance[slot]
  if (!Array.isArray(refs) || !refs.length) {
    errors.push(issue('missing_visible_evidence', 'provenance.' + slot, 'Non-empty visible-input evidence references are required'))
    return
  }
  refs.forEach((ref, index) => {
    const path = 'provenance.' + slot + '[' + index + ']'
    if (!object(ref)) errors.push(issue('invalid_evidence_ref', path, 'An evidence reference must be an object'))
    else if (ref.kind === 'contract') validateContractReference(ref, path, slot, version, errors)
    else validateEventReference(ref, path, provenance, errors)
  })
}

export function validateProvenance(provenance: unknown, version: unknown, errors: Issue[]) {
  if (!object(provenance)) {
    errors.push(issue('invalid_provenance', 'provenance', 'A provenance object is required'))
    return
  }
  for (const name of ['session_id', 'source_group_id', 'state_builder_version', 'candidate_builder_version']) {
    if (!nonempty(provenance[name])) errors.push(issue('missing_provenance', 'provenance.' + name, name + ' must be non-empty'))
  }
  if (!validHex(provenance.trace_sha256)) errors.push(issue('invalid_trace_sha256', 'provenance.trace_sha256', 'trace_sha256 must be a 64-digit hexadecimal SHA-256'))
  if (!integer(provenance, 'decision_seq')) errors.push(issue('invalid_decision_seq', 'provenance.decision_seq', 'decision_seq must be a nonnegative integer, excluding bool'))
  if (!integer(provenance, 'decision_line', 1)) errors.push(issue('invalid_decision_line', 'provenance.decision_line', 'decision_line must be a positive 1-based line number'))
  for (const slot of ['state_evidence_refs', 'candidate_evidence_refs']) validateReferences(provenance, version, slot, errors)
}

export function validateLabel(label: unknown, question: JsonRecord, errors: Issue[], warnings: Issue[], allowWeak: boolean) {
  if (!object(label)) {
    errors.push(issue('missing_label', 'label', 'A label object is required; observed_action is never a substitute'))
    return undefined
  }
  const { status, source, evidence_refs: evidence } = label
  if (['unlabeled', 'ambiguous', 'invalid'].includes(status)) {
    errors.push(issue('label_' + status, 'label.status', 'This label status is not eligible for training export'))
    return undefined
  }
  if (status !== 'verified' && status !== 'weak') {
    errors.push(issue('invalid_label_status', 'label.status', 'Unknown label status'))
    return undefined
  }
  if (status === 'weak' && !allowWeak) {
    errors.push(issue('weak_label_not_enabled', 'label.status', 'Weak labels require explicit allow_weak_train=True'))
    return undefined
  }
  const hard = hardLabelKey(question, label, 'value')
  if (hard === undefined) errors.push(issue('invalid_hard_label', 'label.value', 'A valid typed hard label is required even when a soft target is supplied'))
  if (!nonempty(source)) errors.push(issue('missing_label_source', 'label.source', 'An explicit label source is required'))
  if (!Array.isArray(evidence) || !evidence.length || evidence.some(ref => !(nonempty(ref) || object(ref) && Object.keys(ref).length))) {
    errors.push(issue('missing_label_evidence', 'label.evidence_refs', 'Non-empty label evidence references are required'))
  }
  if (!Object.hasOwn(label, 'target')) {
    if (label.target_semantics) warnings.push(issue('unused_target_semantics', 'label.target_semantics', 'No soft target is present'))
    return undefined
  }
  const target = normalizeTarget(label.target, questionKeys(question), errors, 'label.target')
  if (!nonempty(label.target_semantics)) errors.push(issue('missing_target_semantics', 'label.target_semantics', 'A soft target requires an explicit meaning/source description'))
  if (target && hard !== undefined && target[hard] < Math.max(...Object.values(target))) warnings.push(issue('hard_soft_disagreement', 'label.target',
    'The hard gold label differs from a soft-target mode; retain only when that disagreement is intentional and reviewed'))
  return target
}

function auditQuestion(questions: unknown, errors: Issue[]) {
  if (!object(questions) || Object.keys(questions).length !== 1) {
    errors.push(issue('invalid_compiled_questions', 'questions', 'This compiler emits exactly one decision question per record'))
    return
  }
  const [[id, question]] = entries(questions)
  if (!nonempty(id)) errors.push(issue('invalid_question_id', 'questions', 'Question IDs must be non-empty strings'))
  const path = 'questions.' + id
  if (!object(question)) errors.push(issue('invalid_question', path, 'A question object is required'))
  else {
    const keys = validateQuestion(question, path, errors)
    if (hardLabelKey(question, question, 'label') === undefined) errors.push(issue('invalid_hard_label', path + '.label', 'Hard label must match the current question type'))
    if (!nonempty(question.src)) errors.push(issue('missing_question_source', path + '.src', 'A stable decision-site src is required'))
    if (Object.hasOwn(question, 'target')) normalizeTarget(question.target, keys, errors, path + '.target')
  }
  return { question }
}

function sameWeights(actual: unknown, expected: Record<string, number>) {
  return object(actual) && Object.keys(actual).length === Object.keys(expected).length
    && Object.entries(expected).every(([key, value]) => Object.hasOwn(actual, key) && actual[key] === value)
}

function auditMetadata(meta: JsonRecord, found: { question: unknown } | undefined, errors: Issue[], warnings: Issue[]) {
  for (const name of ['id', 'group_id', 'decision_site_id', 'contract_version']) {
    if (!nonempty(meta[name])) errors.push(issue('missing_compiled_identity', '_meta.' + name, name + ' must be non-empty'))
  }
  if (meta.source !== 'dsh-trace' || meta.variant !== 'clean') errors.push(issue('invalid_metric_metadata', '_meta',
    'Expected source=dsh-trace and variant=clean; other variants can disappear from Kev gold metrics'))
  if (!['verified', 'weak'].includes(meta.label_status)) errors.push(issue('unreviewed_compiled_label', '_meta.label_status',
    'Only verified or explicitly enabled weak labels are exportable'))
  if (meta.label_status === 'weak' && meta.training_only !== true) errors.push(issue('weak_not_train_only', '_meta.training_only', 'Weak labels must remain train-only'))
  validateProvenance(meta.provenance, meta.contract_version, errors)
  if (!found || !object(meta.label)) {
    errors.push(issue('missing_audited_label', '_meta.label', 'The original reviewed label object is required'))
    return
  }
  const question = object(found.question) ? found.question : undefined
  const target = validateLabel(meta.label, question ?? {}, errors, warnings, true)
  if (meta.label.status !== meta.label_status) errors.push(issue('label_status_mismatch', '_meta.label_status', 'Compiled label status differs from its audited label object'))
  if (!question) return
  if (meta.label.value !== question.label) errors.push(issue('label_metadata_mismatch', '_meta.label.value', 'Compiled label no longer matches audited hard label'))
  if (Boolean(target) !== Object.hasOwn(question, 'target')) errors.push(issue('target_metadata_mismatch', '_meta.label.target', 'Compiled soft-target presence differs from audited label'))
  else if (target && !sameWeights(question.target, target)) errors.push(issue('target_metadata_mismatch', '_meta.label.target', 'Compiled target must equal normalized audited weights'))
}

export function modelInput(record: JsonRecord) {
  const forms = entries(record.questions).map(([, question]) =>
    ({ type: question.type ?? null, instructions: question.instructions ?? null, criteria: question.criteria ?? null }))
  forms.sort((left, right) => compare(canonical(left), canonical(right)))
  return { state: record.state, questions: forms }
}

export function auditCompiledRecord(record: unknown) {
  const errors: Issue[] = [], warnings: Issue[] = []
  reviewable(record, errors)
  if (!object(record)) return { errors: [...errors, issue('invalid_compiled_record', '$', 'Compiled record must be an object')], warnings }
  validateState(record.state, errors, warnings)
  const found = auditQuestion(record.questions, errors)
  const meta = record._meta
  if (!object(meta)) errors.push(issue('missing_compiled_metadata', '_meta', 'Compiler provenance metadata is required'))
  else auditMetadata(meta, found, errors, warnings)
  if (errors.length) return { errors, warnings }
  if (meta.input_sha256 !== digest(modelInput(record))) errors.push(issue('input_hash_mismatch', '_meta.input_sha256', 'Input changed after compilation or hash protocol differs'))
  if (meta.native_input_hash_algorithm !== IDENTITY_VERSION || meta.native_input_sha256 !== nativeRecordKey(record)) {
    errors.push(issue('native_input_hash_mismatch', '_meta.native_input_sha256', 'Rendered input or its physical order changed after compilation'))
  }
  return { errors, warnings }
}
