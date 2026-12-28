import { compare, digest, nonempty } from './dataset-audit-records.mts'
import { connectedRecords, requiredDatasetPartitions } from './dataset-partitions.mts'
import { canonical, declaredLegacyKeys, finding, GROUP_FIELDS, legacyJsonl, metadataContainers, REVIEW_SCHEMA,
  type LegacyEntry, type LegacyFinding } from './legacy-native-records.mts'
import { legacyStateKey } from './legacy-state-key.mts'
import { entries, nativeJson, nativeQuestionKey, nativeStateKey, object, projectJsonRecord, type JsonRecord } from './native-input.mts'

export const partitions = requiredDatasetPartitions
export const groupFields = ['family_id', 'session_id'] as const
export type LegacyGroup = { source_records: number; record_ids: string[]; existing_split: string | null }

export function evidenceRefs(value: unknown) {
  return Array.isArray(value) && value.length > 0 && value.every(item => nonempty(item) || object(item) && Object.keys(item).length)
}

function invalidReview(entry: LegacyEntry, review: JsonRecord, line: number, sourceSha: string) {
  const record_id = entry.record_id, grouping = Object.hasOwn(review, 'grouping') ? review.grouping : {}
  if (review.schema_version !== REVIEW_SCHEMA || review.source_sha256 !== sourceSha || review.record_sha256 !== entry.record_sha256
    || review.source_line !== entry.line || nativeJson(review.source_line, false, review, 'source_line') !== String(entry.line)) {
    return finding('review_binding_mismatch', '复核未绑定当前原文件及当前记录。', { line, record_id })
  }
  if (!object(grouping) || groupFields.some(key => grouping[key] != null && !nonempty(grouping[key]))) {
    return finding('invalid_review_grouping', '复核来源映射无效。', { record_id })
  }
  if (groupFields.some(key => grouping[key]) && !(nonempty(grouping.basis) && evidenceRefs(grouping.evidence_refs))) {
    return finding('unsupported_review_grouping', '新增 family/session 映射须有真实依据和证据引用。', { record_id })
  }
  return undefined
}

export function boundReviews(bytes: Uint8Array, sourceEntries: LegacyEntry[], sourceSha: string) {
  const { rows, errors } = legacyJsonl(bytes, 'reviews.jsonl')
  const byId = new Map(sourceEntries.map(entry => [entry.record_id, entry])), reviews = new Map<string, JsonRecord>()
  for (const [line, review] of rows) {
    if (!object(review) || typeof review.record_id !== 'string') {
      errors.push(finding('invalid_review', '复核行必须有 record_id。', { line }))
      continue
    }
    const record_id = review.record_id, source = byId.get(record_id)
    if (!source || reviews.has(record_id)) {
      errors.push(finding('unbound_or_duplicate_review', '复核身份未知或重复。', { line, record_id }))
      continue
    }
    const failure = invalidReview(source, review, line, sourceSha)
    if (failure) errors.push(failure)
    else reviews.set(record_id, review)
  }
  return { reviews, errors }
}

export function legacyQuestionInput(record: JsonRecord, question: JsonRecord) {
  const form = projectJsonRecord(question, [['type', question.type ?? null], ['instructions', question.instructions ?? null], ['criteria', question.criteria ?? null]])
  return digest(projectJsonRecord(record, [['state', record.state ?? null], ['question', form]]))
}

function sourceGroupKeys(entry: LegacyEntry, review: JsonRecord | undefined) {
  const { record } = entry
  const keys = declaredLegacyKeys(record), grouping = review?.grouping
  for (const key of groupFields) if (grouping?.[key]) keys.push(`${GROUP_FIELDS[key]}:${canonical(grouping[key])}`)
  if (!object(record) || !Object.hasOwn(record, 'state')) return keys
  keys.push('state:' + legacyStateKey(record.state, record), 'rendered_state:' + nativeStateKey(record.state, record))
  for (const [, question] of object(record.questions) ? entries(record.questions) : []) if (object(question)) {
    keys.push('question_input:' + legacyQuestionInput(record, question))
    try { keys.push('rendered_question_input:' + nativeQuestionKey(record.state, question, record)) }
    catch { /* 原始记录的其余来源关系仍需参加分组。 */ }
  }
  return keys
}

function recordedPartitions(group: LegacyEntry[], errors: LegacyFinding[]) {
  const names = new Set<string>()
  for (const entry of group) for (const values of metadataContainers(entry.record)) {
    if (values.split == null) continue
    if (partitions.includes(values.split)) names.add(values.split)
    else errors.push(finding('unknown_existing_split', '已有 split 不能猜测重映射；请先明确来源切分语义。', { line: entry.line }))
  }
  return [...names].sort(compare)
}

export function legacyGroups(sourceEntries: LegacyEntry[], reviews = new Map<string, JsonRecord>()) {
  const components = connectedRecords(sourceEntries, entry => sourceGroupKeys(entry, reviews.get(entry.record_id)))
  const groupOf = new Map<string, string>(), details = new Map<string, LegacyGroup>(), errors: LegacyFinding[] = []
  for (const group of components.values()) {
    const ids = group.map(entry => entry.record_id)
    const group_id = 'legacy-group-' + digest([...ids].sort(compare)).slice(0, 24)
    for (const id of ids) groupOf.set(id, group_id)
    const splits = recordedPartitions(group, errors)
    if (splits.length > 1) errors.push(finding('existing_split_conflict', '同源闭包横跨已有分区，禁止静默重切。', { group_id, splits }))
    details.set(group_id, { source_records: group.length, record_ids: ids, existing_split: splits.length === 1 ? splits[0] : null })
  }
  return { groupOf, details, errors }
}
