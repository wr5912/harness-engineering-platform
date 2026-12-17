import { compare, nonempty } from './dataset-audit-records.mts'
import { boundReviews, evidenceRefs, groupFields, legacyGroups, legacyQuestionInput, partitions, type LegacyGroup } from './legacy-native-groups.mts'
import { checkNativeRecord, declaredLegacyKeys, finding, legacyDisplay, legacyEntries, legacyTarget, LIMITATIONS,
  MANIFEST_SCHEMA, RECORD_SCHEMA, type LegacyEntry, type LegacyFinding } from './legacy-native-records.mts'
import { carryNumberToken, entries, KEV_COMMIT, nativeJson, nativeQuestionKey, object, projectJsonRecord, sha, type JsonRecord } from './native-input.mts'
import { seededShuffle } from './seeded-shuffle.mts'

const acceptedStatuses = ['unreviewed', 'verified', 'ambiguous', 'invalid', 'unlabeled']
const certainty = new Set(['high', 'low', 'medium', '高', '低', '中', '高确定性', '低确定性', 'high certainty', 'low certainty', 'high confidence', 'low confidence'])
export const defaultFractions = { train: 0.7, development: 0.1, calibration: 0.1, test: 0.1 }
type Partition = (typeof partitions)[number]
type Accepted = { entry: LegacyEntry; record: JsonRecord; review: JsonRecord }
const count = (values: Map<string, number>, key: string, amount = 1) => values.set(key, (values.get(key) ?? 0) + amount)
const textStatus = (value: unknown) => typeof value === 'string' ? value : legacyDisplay(value)

function reviewEvidence(value: JsonRecord, id: string, reasons: LegacyFinding[]) {
  const verified = value.review_method === 'human' && nonempty(value.reviewer)
    || value.review_method === 'rule' && nonempty(value.rule_id) && nonempty(value.rule_version)
  if (!verified || !nonempty(value.source) || !nonempty(value.basis) || !evidenceRefs(value.evidence_refs)) {
    reasons.push(finding('missing_review_evidence', '复核通过须有实际人员或有标识和版本的独立规则，并提供标签来源、理由和非空证据引用。', { question: id }))
  }
  if (certainty.has(String(value.basis ?? '').trim().toLowerCase())) {
    reasons.push(finding('certainty_is_not_evidence', '旧确定性高低不是标签正确性的复核依据。', { question: id }))
  }
}

function reviewedQuestion(id: string, question: JsonRecord, review: unknown, reasons: LegacyFinding[]) {
  if (!object(review) || !acceptedStatuses.includes(review.status)) {
    reasons.push(finding('invalid_review_status', '复核状态无效。', { question: id }))
    return question
  }
  if (review.status !== 'verified') {
    reasons.push(finding('label_' + review.status, '该题尚无可确认的复核标签，整行隔离。', { question: id }))
    return question
  }
  reviewEvidence(review, id, reasons)
  const updated = projectJsonRecord(question, [...entries(question).filter(([key]) => key !== 'target'), ['label', review.label ?? null]])
  carryNumberToken(review, 'label', updated)
  if (review.target == null) return updated
  let target: Record<string, number> | undefined
  try { target = legacyTarget(review.target, updated) }
  catch (error) { reasons.push(finding('invalid_review_target', (error as Error).message, { question: id })) }
  if (!nonempty(review.target_semantics)) reasons.push(finding('missing_target_semantics', '复核概率分布须说明概率来源与语义。', { question: id }))
  return target ? projectJsonRecord(updated, [...entries(updated), ['target', target]]) : updated
}

function reviewedRecord(entry: LegacyEntry, review: JsonRecord | undefined) {
  const reasons = [...entry.input_errors, ...entry.problems.map(message => finding('invalid_native_record', message))]
  if (reasons.length || !object(entry.record)) return { reasons }
  if (!review) return { reasons: [finding('unreviewed', '该记录尚无绑定复核。')] }
  const original = entry.record, sourceQuestions = entries(original.questions), questions = review.questions
  if (!object(questions) || Object.keys(questions).length !== sourceQuestions.length
    || sourceQuestions.some(([qid]) => !Object.hasOwn(questions, qid))) {
    return { reasons: [finding('review_question_mismatch', '每个原题须有独立复核，不能增加或省略题目。')] }
  }
  if (!declaredLegacyKeys(original).length && !groupFields.some(key => review.grouping?.[key])) {
    reasons.push(finding('missing_source_group', '缺少真实来源组；请补来源家族或会话对应关系及依据，不能把逐行新编号当作独立来源。'))
  }
  const revised = projectJsonRecord(original.questions, sourceQuestions.map(([id, question]) => [id, reviewedQuestion(id, question, questions[id], reasons)]))
  const record = projectJsonRecord(original, [...entries(original), ['questions', revised]])
  reasons.push(...checkNativeRecord(record).map(message => finding('invalid_reviewed_label', message)))
  return { record: reasons.length ? undefined : record, reasons }
}

function countReviewStatuses(entry: LegacyEntry, review: JsonRecord | undefined, statuses: Map<string, number>) {
  if (!object(review?.questions)) {
    const questions = object(entry.record) && object(entry.record.questions) ? Object.keys(entry.record.questions).length : 0
    count(statuses, 'unreviewed', questions)
    return
  }
  for (const question of Object.values(review.questions).filter(object)) {
    count(statuses, textStatus(Object.hasOwn(question, 'status') ? question.status : 'invalid'))
  }
}

function collectReviews(source: LegacyEntry[], reviews: Map<string, JsonRecord>, groupOf: Map<string, string>) {
  const eligible: Accepted[] = [], quarantine: JsonRecord[] = [], statuses = new Map<string, number>()
  for (const entry of source) {
    const review = reviews.get(entry.record_id)
    countReviewStatuses(entry, review, statuses)
    const { record, reasons } = reviewedRecord(entry, review)
    if (record && review) eligible.push({ entry, record, review })
    else quarantine.push({ record_id: entry.record_id, source_line: entry.line, record_sha256: entry.record_sha256,
      group_id: groupOf.get(entry.record_id), reasons, record: entry.record, review: review ?? null })
  }
  return { eligible, quarantine, statuses }
}

function conflictingLabels(eligible: Accepted[]) {
  const conflicts = new Map<string, Map<string, Array<{ record_id: string; question: string }>>>()
  for (const { entry, record } of eligible) for (const [qid, question] of entries(record.questions)) {
    const keys = ['canonical:' + legacyQuestionInput(record, question), 'native-render:' + nativeQuestionKey(record.state, question, record)]
    for (const key of keys) {
      const labels = conflicts.get(key) ?? new Map(), label = nativeJson(question.label, true, question, 'label')
      const members = labels.get(label) ?? []
      members.push({ record_id: entry.record_id, question: qid })
      labels.set(label, members)
      conflicts.set(key, labels)
    }
  }
  return [...conflicts].flatMap(([key, labels]) => {
    const [identity_kind, input_sha256] = key.split(':')
    return labels.size > 1 ? [finding('conflicting_verified_labels', '相同逐题模型输入的已复核标签互相冲突，须先裁决。',
      { input_sha256, identity_kind, labels: Object.fromEntries(labels) })] : []
  })
}

function groupedReviews(eligible: Accepted[], groupOf: Map<string, string>) {
  const grouped = new Map<string, Accepted[]>()
  for (const item of eligible) {
    const group = groupOf.get(item.entry.record_id)!, rows = grouped.get(group) ?? []
    rows.push(item)
    grouped.set(group, rows)
  }
  return grouped
}

function legacyFractions(value: unknown) {
  let values: unknown[]
  if (typeof value === 'string' && value.split(',').every(item => item.trim() !== '')) values = value.split(',').map(item => Number(item))
  else if (object(value) && partitions.every(name => Object.hasOwn(value, name))) values = partitions.map(name => value[name])
  else throw new Error('fractions 顺序为 train,development,calibration,test，例如 0.7,0.1,0.1,0.1。')
  if (values.length !== 4 || values.some(item => typeof item !== 'number' || !Number.isFinite(item) || item <= 0)
    || Math.abs((values as number[]).reduce((sum, item) => sum + item, 0) - 1) > 1e-9) {
    throw new Error('四分区比例须有限、均大于零且总和为 1。')
  }
  return Object.fromEntries(partitions.map((name, index) => [name, values[index]])) as Record<Partition, number>
}

function assignLegacyGroups(grouped: Map<string, Accepted[]>, details: Map<string, LegacyGroup>, fractions: Record<Partition, number>,
  seed: bigint, size: number, errors: LegacyFinding[]) {
  const assignment = new Map([...grouped.keys()].flatMap(id => {
    const fixed = details.get(id)!.existing_split as Partition | null
    return fixed ? [[id, fixed] as const] : []
  }))
  const free = [...grouped.keys()].filter(id => !assignment.has(id)).sort(compare)
  const shuffle = seededShuffle(seed)
  shuffle(free)
  free.sort((left, right) => grouped.get(right)!.length - grouped.get(left)!.length)
  const missing = partitions.filter(name => ![...assignment.values()].includes(name))
  if (grouped.size < 4 || free.length < missing.length) errors.push(finding('insufficient_independent_groups',
    '需要至少四个复核合格、保留真实来源边界且能填满四分区的来源组。', { eligible_groups: grouped.size, missing_partitions: missing.sort(compare) }))
  if (errors.length) return assignment
  const counts = new Map<string, number>(), order = [...partitions]
  for (const [id, name] of assignment) count(counts, name, grouped.get(id)!.length)
  shuffle(order)
  const deficit = (name: Partition) => fractions[name] * size - (counts.get(name) ?? 0)
  free.forEach((id, index) => {
    const empty = partitions.filter(name => !counts.has(name))
    const choices = free.length - index === empty.length ? empty : partitions
    const name = choices.reduce((best, candidate) => {
      const distance = deficit(candidate) - deficit(best)
      return distance > 0 || distance === 0 && order.indexOf(candidate) < order.indexOf(best) ? candidate : best
    })
    assignment.set(id, name)
    count(counts, name, grouped.get(id)!.length)
  })
  return assignment
}

function exportRecord(item: Accepted, groupId: string, split: Partition, sourceSha: string, reviewsSha: string) {
  const { entry, record, review } = item, meta = object(record._meta) ? record._meta : {}
  const legacy = { schema_version: RECORD_SCHEMA, record_id: entry.record_id, source_sha256: sourceSha,
    source_line: entry.line, record_sha256: entry.record_sha256, reviews_sha256: reviewsSha, review_status: 'verified', review,
    original_meta_present: Object.hasOwn(record, '_meta'), original_meta: record._meta ?? null, id_generated: true, variant_scope: 'derived-reviewed-export' }
  carryNumberToken(record, '_meta', legacy, 'original_meta')
  const metadata = projectJsonRecord(meta, [...entries(meta), ['id', entry.record_id], ['group_id', groupId], ['split', split], ['variant', 'clean'], ['legacy', legacy]])
  return projectJsonRecord(record, [...entries(record), ['_meta', metadata]])
}

export function prepareLegacy(source: Uint8Array, reviewed: Uint8Array, seed: unknown = 0, fractions: unknown = defaultFractions) {
  if (!(typeof seed === 'bigint' || Number.isSafeInteger(seed))) throw new Error('seed 必须是整数，不能是 bool。')
  const weights = legacyFractions(fractions), sourceSha = sha(source), reviewsSha = sha(reviewed)
  const read = legacyEntries(source), bound = boundReviews(reviewed, read.entries, sourceSha)
  const { groupOf, details, errors: groupErrors } = legacyGroups(read.entries, bound.reviews)
  const { eligible, quarantine, statuses } = collectReviews(read.entries, bound.reviews, groupOf)
  const errors = [...read.errors, ...bound.errors, ...groupErrors, ...conflictingLabels(eligible)]
  const grouped = groupedReviews(eligible, groupOf)
  const assignment = assignLegacyGroups(grouped, details, weights, BigInt(seed as number | bigint), eligible.length, errors)
  const partitionRows = Object.fromEntries(partitions.map(name => [name, [] as JsonRecord[]])) as Record<Partition, JsonRecord[]>
  if (!errors.length) for (const item of eligible) {
    const id = groupOf.get(item.entry.record_id)!, name = assignment.get(id)!
    partitionRows[name].push(exportRecord(item, id, name, sourceSha, reviewsSha))
  }
  const warnings = [finding('review_claim_only', LIMITATIONS[0]), finding('undeclared_ancestry', LIMITATIONS[1])]
  warnings.push(...read.entries.flatMap(entry => entry.input_warnings.map(issue => ({ ...issue, line: entry.line, record_id: entry.record_id }))))
  if (assignment.size) warnings.push(finding('existing_splits_preserved', '已有明确 split 固定保留；仅未分配组按目标比例分配。',
    { fixed_groups: [...grouped.keys()].filter(id => details.get(id)!.existing_split).length }))
  const quarantineReasons = new Map<string, number>()
  for (const { reasons } of quarantine) for (const reason of reasons) count(quarantineReasons, reason.code)
  const report = { schema_version: MANIFEST_SCHEMA, source_format: 'legacy-native', status: errors.length ? 'blocked' : 'ready',
    source_sha256: sourceSha, reviews_sha256: reviewsSha, seed, fractions: weights, kev_source_commit: KEV_COMMIT,
    input_records: read.entries.length, eligible_records: eligible.length, quarantined_records: quarantine.length,
    exported_records: Object.values(partitionRows).reduce((sum, rows) => sum + rows.length, 0), source_groups: details.size,
    eligible_groups: grouped.size, review_question_statuses: Object.fromEntries(statuses),
    partition_records: Object.fromEntries(partitions.map(name => [name, partitionRows[name].length])) as Record<Partition, number>,
    partition_groups: Object.fromEntries(partitions.map(name => [name, new Set(partitionRows[name].map(row => row._meta.group_id)).size])) as Record<Partition, number>,
    partition_question_types: Object.fromEntries(partitions.map(name => {
      const types = new Map<string, number>()
      for (const row of partitionRows[name]) for (const [, q] of entries(row.questions)) count(types, q.type)
      return [name, Object.fromEntries(types)]
    })), quarantine_by_reason: Object.fromEntries(quarantineReasons), group_partition: errors.length ? {} : Object.fromEntries(assignment),
    groups: Object.fromEntries(details), errors, warnings, limitations: LIMITATIONS, token_budget: { status: 'not_checked' } }
  return { partitions: partitionRows, quarantine, report }
}
