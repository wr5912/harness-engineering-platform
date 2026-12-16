import { legacyGroups } from './legacy-native-groups.mts'
import { canonical, finding, legacyDisplay, legacyEntries, LIMITATIONS, metadataContainers, REVIEW_SCHEMA, type LegacyEntry, type LegacyFinding } from './legacy-native-records.mts'
import { carryNumberToken, entries, KEV_COMMIT, nativeJson, object, projectJsonRecord, renderNative, sha, type JsonRecord } from './native-input.mts'

const questionNames: Record<string, string> = { choice: '选择题', noul: '判断题', score: '评分题' }
const signalNames = { annotation_certainty: '原标注确定性', certainty: '原标注确定性', label_status: '原标签状态', difficulty: '原难度标记' }
const stateNames: Record<string, string> = { request: '用户输入指令', query: '用户输入指令', user_input: '用户输入指令', prompt: '用户输入指令',
  instructions: '用户输入指令', instruction: '用户输入指令', context: '背景信息', background: '背景信息', background_info: '背景信息',
  previous: '此前状态', previous_step: '此前状态' }

function preview(value: unknown, limit = 220) {
  const text = typeof value === 'string' ? value : canonical(value)
  const points = Array.from(text.trim().replace(/\s+/gu, ' '))
  const shown = points.length > limit ? points.slice(0, limit).join('') + '…（仅预览截短，原数据未改）' : points.join('')
  return shown.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replace(/[\\`*_{}[\]()#+!|]/g, '\\$&')
}

function reviewSignals(record: unknown) {
  const priority = new Set<string>(), medium = new Set<string>()
  for (const container of metadataContainers(record)) {
    for (const [key, name] of Object.entries(signalNames)) {
      const value = typeof container[key] === 'string' ? container[key].trim().toLowerCase() : ''
      if (['uncertain', 'ambiguous', '不确定', '模糊'].includes(value)) priority.add(name + '为不确定或有歧义')
      else if (key !== 'difficulty' && ['low', '低', '低确定性'].includes(value)) priority.add(name + '为低')
      else if (key !== 'difficulty' && ['medium', '中', '中确定性'].includes(value)) medium.add(name + '为中')
    }
    if (container.uncertain === true || container.ambiguous === true) priority.add('原记录标记为不确定或有歧义')
  }
  return { priority: [...priority], medium: [...medium] }
}

function questionsFor(record: unknown, maximum?: number): Array<[string, JsonRecord]> {
  return object(record) && object(record.questions) ? entries(record.questions).slice(0, maximum).filter(([, question]) => object(question)) : []
}

function classify(entry: LegacyEntry) {
  const { priority, medium } = reviewSignals(entry.record)
  const first = priority.length || entry.problems.length || entry.input_errors.length
  const fallback = entry.input_errors.length ? ['模型输入含保留的监督或后续信息字段'] : entry.problems.length
    ? ['原生结构检查有问题'] : medium.length ? medium : ['普通未复核记录，补足预览']
  return { entry, rank: first ? 0 : medium.length ? 1 : 2, reasons: priority.length ? priority : fallback }
}

function formQuestion(q: JsonRecord) {
  return nativeJson(projectJsonRecord(q, [['type', q.type ?? null], ['instructions', q.instructions ?? null], ['criteria', q.criteria ?? null]]))
}

function queueDefinitions(selected: ReturnType<typeof classify>[]) {
  const definitions = new Map<string, { id: string; line: number; ref: string; question: JsonRecord }>()
  for (const { entry } of selected) for (const [id, question] of questionsFor(entry.record, 5)) {
    const form = formQuestion(question)
    if (!definitions.has(form)) definitions.set(form, { id, line: entry.line, ref: '题目' + (definitions.size + 1), question })
  }
  return definitions
}

function definitionPreview(definition: ReturnType<typeof queueDefinitions> extends Map<string, infer A> ? A : never) {
  const { question, ref, line, id } = definition
  const type = Object.hasOwn(questionNames, question.type) ? questionNames[question.type] : '题型待检查'
  const lines = [`### ${ref} · ${type}`, '', `首次定位：原文件第 ${line} 行，原题 ${preview(id, 80)}。`, '',
    '题干摘录：' + preview(renderNative(question.instructions ?? null, question, 'instructions'), 420), '']
  const criteria = question.criteria
  if (question.type === 'choice' && object(criteria)) lines.push('候选名称：' + entries(criteria).map(([name]) => preview(name, 100)).join('、') + '。', '')
  else if (question.type === 'noul') lines.push('判断选项：否（false）、是（true）；逐行保留原布尔标签。', '')
  else if (question.type === 'score' && Array.isArray(criteria)) lines.push('有序等级（原索引从 0 起）：' + criteria
    .map((value, index) => `${index}：${preview(renderNative(value, criteria, String(index)), 100)}`).join('；') + '。', '')
  return lines
}

function labelPreview(question: JsonRecord) {
  const { label, type, criteria } = question
  if (type === 'noul' && typeof label === 'boolean') return label ? '是（true）' : '否（false）'
  if (type === 'score' && Array.isArray(criteria) && Number.isInteger(label) && label >= 0 && label < criteria.length) {
    return `${label}（${preview(renderNative(criteria[label], criteria, String(label)), 100)}）`
  }
  return preview(label ?? null, 100)
}

function entryPreview(item: ReturnType<typeof classify>, definitions: ReturnType<typeof queueDefinitions>) {
  const { entry, reasons } = item, { record } = entry
  const lines = [`## 原文件第 ${entry.line} 行`, '', '优先理由：' + reasons.map(reason => preview(reason)).join('；') + '。', '']
  if (!object(record)) return [...lines, '原记录摘录：' + preview(record), '']
  const state = record.state ?? null
  const values = object(state) ? entries(state).map(([key, value]) =>
    '- ' + preview(Object.hasOwn(stateNames, key) ? stateNames[key] : key, 80) + '：' + preview(renderNative(value, state, key), 320))
    : ['- 输入：' + preview(renderNative(state, record, 'state'), 320)]
  lines.push('输入状态摘录：', '', ...values, '')
  if (!object(record.questions)) return lines
  for (const [id, question] of questionsFor(record, 5)) {
    lines.push(`- 原标签（${definitions.get(formQuestion(question))!.ref}，原题 ${preview(id, 80)}）：${labelPreview(question)}`)
  }
  const remaining = Object.keys(record.questions).length - 5
  if (remaining > 0) lines.push(`- 本记录另有 ${remaining} 题，见原文件和完整模板。`)
  return [...lines, '']
}

function queueReport(source: LegacyEntry[], filename: string) {
  const selected = source.map(classify).sort((left, right) => left.rank - right.rank || left.entry.line - right.entry.line).slice(0, 30)
  const definitions = queueDefinitions(selected)
  const lines = ['# 待复核记录预览', '', `原文件：${preview(filename)}。仅展示前 ${selected.length} 条（最多 30 条）；完整记录在原文件和 \`reviews.todo.jsonl\`。`, '',
    '排序只使用原有确定性、难度或未定标记，以及格式和输入边界检查结果；这些是复核线索，不是错标率。此预览不提供新答案，不把确定性换算为权重。原始数据和题目未截断，下面摘录仅供定位。', '']
  if (definitions.size) lines.push('## 题目说明', '', '相同定义只列一次。下列短引用仅用于本预览；可按原文件行号和原题名称定位完整题干及选项说明。', '')
  for (const value of definitions.values()) lines.push(...definitionPreview(value))
  for (const item of selected) lines.push(...entryPreview(item, definitions))
  return { queue: lines.join('\n'), previewCount: selected.length }
}

function reviewTemplate(entry: LegacyEntry, sourceSha: string) {
  const questions = projectJsonRecord({}, questionsFor(entry.record).map(([id, question]) => {
    const value = { status: 'unreviewed', label: null, source: null, reviewer: null, review_method: null, rule_id: null, rule_version: null,
      basis: null, evidence_refs: [], target: null, target_semantics: null, original_label: question.label ?? null, original_target: question.target ?? null }
    carryNumberToken(question, 'label', value, 'original_label')
    return [id, value]
  }))
  return { schema_version: REVIEW_SCHEMA, source_sha256: sourceSha, source_line: entry.line, record_sha256: entry.record_sha256,
    record_id: entry.record_id, grouping: { family_id: null, session_id: null, basis: null, evidence_refs: [] }, questions }
}

function countCertainty(record: unknown, counts: Map<string, number>) {
  for (const container of metadataContainers(record)) for (const key of ['certainty', 'annotation_certainty']) {
    if (Object.hasOwn(container, key)) {
      const value = typeof container[key] === 'string' ? container[key] : canonical(container[key])
      counts.set(value, (counts.get(value) ?? 0) + 1)
    }
  }
}

function inspectCounts(source: LegacyEntry[]) {
  const types = new Map<string, number>(), certainty = new Map<string, number>()
  let priority = 0, medium = 0
  const findings: LegacyFinding[] = [], warnings: LegacyFinding[] = []
  for (const { record, line, record_id, problems, input_errors, input_warnings } of source) {
    for (const [, question] of questionsFor(record)) {
      const type = typeof question.type === 'string' ? question.type : legacyDisplay(question.type)
      types.set(type, (types.get(type) ?? 0) + 1)
    }
    countCertainty(record, certainty)
    const signals = reviewSignals(record)
    priority += Number(signals.priority.length > 0)
    medium += Number(signals.medium.length > 0)
    findings.push(...problems.map(message => finding('invalid_native_record', message, { line, record_id })),
      ...input_errors.map(item => ({ ...item, line, record_id })))
    warnings.push(...input_warnings.map(item => ({ ...item, line, record_id })))
  }
  return { types, certainty, priority, medium, findings, warnings }
}

export function inspectLegacy(source: Uint8Array, filename: string) {
  const { entries: records, errors: parseErrors } = legacyEntries(source)
  const groups = legacyGroups(records), sourceSha = sha(source)
  const { types, certainty, priority, medium, findings, warnings } = inspectCounts(records)
  const { queue, previewCount } = queueReport(records, filename)
  const errors = [...parseErrors, ...findings, ...groups.errors]
  const report = { schema_version: 'kev-legacy-native-inspect/v1', source_format: 'legacy-native', status: errors.length ? 'blocked' : 'needs_review',
    source_sha256: sourceSha, source_filename: filename, kev_source_commit: KEV_COMMIT,
    input_records: records.length, native_valid_records: records.filter(entry => !entry.problems.length).length,
    question_types: Object.fromEntries(types), original_certainty_claims: Object.fromEntries(certainty), source_groups: groups.details.size,
    priority_review_records: priority, medium_certainty_records: medium, preview_records: previewCount,
    unreviewed_questions: [...types.values()].reduce((sum, count) => sum + count, 0), errors,
    warnings: [finding('unreviewed_labels', '所有原标签仅保留为历史声明，尚未完成独立复核。'), ...warnings],
    limitations: LIMITATIONS, token_budget: { status: 'not_checked' } }
  return { report, queue, todo: records.map(entry => reviewTemplate(entry, sourceSha)) }
}
