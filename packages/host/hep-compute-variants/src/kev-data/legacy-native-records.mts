import { digest, nonempty, normalizeTarget, stateInputFindings, type Issue } from './dataset-audit-records.mts'
import { entries, nativeJson, object, readJson, sha, type JsonRecord } from './native-input.mts'

export type LegacyFinding = { code: string; message: string; [key: string]: unknown }
export const finding = (code: string, message: string, details: Record<string, unknown> = {}): LegacyFinding => ({ code, message, ...details })
export const canonical = (value: unknown) => nativeJson(value, true)
export const REVIEW_SCHEMA = 'kev-legacy-native-review/v1'
export const RECORD_SCHEMA = 'kev-legacy-native-record/v1'
export const MANIFEST_SCHEMA = 'kev-legacy-native-split/v1'
export const LIMITATIONS = [
  'verified 是复核者的可追溯主张；脚本不证明标签语义正确，也不认证复核者身份。',
  '连通分组只覆盖已声明的 group/family/session、相同状态和逐题输入；未声明的同源关系仍须人工核对。',
  '未测 tokenizer 长度、模型效果、校准效果；格式与审计通过不代表训练完成。',
  '本路径不创建 DSH trace/session/provenance；原有来源字段只是原始声明。',
]
export const GROUP_FIELDS = { group_id: 'group', source_group_id: 'group', family_id: 'family',
  task_family_id: 'family', source_family_id: 'family', session_id: 'session' }
const kinds = ['noul', 'choice', 'score']

export function strictLegacyJson(text: string | Uint8Array): unknown {
  const source = typeof text === 'string' ? text : new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(text)
  return readJson(source, { losslessIntegers: true })
}

function asInteger(owner: JsonRecord, key: string) {
  const value = owner[key]
  return typeof value === 'bigint' || typeof value === 'number' && /^-?\d+$/.test(nativeJson(value, false, owner, key))
}

export function legacyDisplay(value: unknown, owner?: JsonRecord, key?: string): string {
  if (value == null) return 'None'
  if (typeof value === 'boolean') return value ? 'True' : 'False'
  if (typeof value === 'string') {
    const quote = value.includes("'") && !value.includes('"') ? '"' : "'"
    return quote + value.replaceAll('\\', '\\\\').replaceAll(quote, '\\' + quote)
      .replaceAll('\n', '\\n').replaceAll('\r', '\\r').replaceAll('\t', '\\t') + quote
  }
  if (Array.isArray(value)) return '[' + value.map((item, index) => legacyDisplay(item, value, String(index))).join(', ') + ']'
  if (object(value)) return '{' + entries(value).map(([name, item]) => legacyDisplay(name) + ': ' + legacyDisplay(item, value, name)).join(', ') + '}'
  return nativeJson(value, false, owner, key)
}

function keysFor(question: JsonRecord) {
  if (question.type === 'noul') return ['false', 'true']
  if (question.type === 'choice' && object(question.criteria)) return entries(question.criteria).map(([key]) => key)
  if (question.type === 'score' && Array.isArray(question.criteria)) return question.criteria.map((_item, index) => String(index))
  return []
}

export function legacyTarget(value: unknown, question: JsonRecord) {
  const errors: Issue[] = []
  const result = normalizeTarget(value, keysFor(question), errors, 'target')
  if (result) return result
  if (errors[0]?.code === 'invalid_target_weight') throw new Error('soft target 权重须有限非负，bool 不能冒充数字。')
  if (errors[0]?.code === 'invalid_target_total') throw new Error('soft target 总权重须有限且大于零。')
  throw new Error('soft target 必须是非空选项权重映射，且不得含未知选项。')
}

function legacyFormProblems(question: JsonRecord, problems: string[], prefix: string) {
  const { type, criteria, label } = question
  if (type === 'noul') {
    if (typeof label !== 'boolean') problems.push(prefix + 'noul label must be true or false, got ' + legacyDisplay(label, question, 'label'))
    if (criteria != null && (!object(criteria) || Object.keys(criteria).some(key => !['true', 'false'].includes(key)))) {
      problems.push(prefix + 'noul criteria may only describe "true" and "false"')
    }
  } else if (type === 'choice') {
    if (!object(criteria) || Object.keys(criteria).length < 1 || Object.keys(criteria).length > 255) {
      problems.push(prefix + 'choice criteria must be an object with 1..255 options')
    } else if (typeof label !== 'string' || !Object.hasOwn(criteria, label)) {
      problems.push(prefix + 'label ' + legacyDisplay(label, question, 'label') + ' is not one of the criteria ' + legacyDisplay(keysFor(question)))
    }
  } else if (!Array.isArray(criteria) || criteria.length < 2 || criteria.length > 255) {
    problems.push(prefix + 'score criteria must be a list of 2..255 ordered levels')
  } else if (!asInteger(question, 'label') || label < 0 || label >= criteria.length) {
    problems.push(prefix + 'score label must be a level index 0..' + (criteria.length - 1) + ', got ' + legacyDisplay(label, question, 'label'))
  }
}

function upstreamQuestion(id: string, value: unknown) {
  const header = 'question ' + legacyDisplay(id), prefix = header + ': '
  if (!object(value)) return [header + ' is not an object']
  if (!kinds.includes(value.type)) return [prefix + "type must be one of ('noul', 'choice', 'score'), got " + legacyDisplay(value.type)]
  const problems: string[] = []
  if (value.instructions == null || value.instructions === '') problems.push(prefix + 'instructions are missing')
  if (!Object.hasOwn(value, 'label')) return [...problems, prefix + 'no label']
  legacyFormProblems(value, problems, prefix)
  if (value.target != null && !upstreamTarget(value.target, keysFor(value))) problems.push(prefix + 'target must map option keys to nonnegative weights with positive total')
  return problems
}

function upstreamTarget(target: unknown, keys: string[]) {
  if (!object(target) || Object.keys(target).some(key => !keys.includes(key))) return false
  const values = Object.values(target)
  return values.every(value => ['boolean', 'number', 'bigint'].includes(typeof value) && Number(value) >= 0)
    && values.some(value => Number(value) > 0)
}

function strictQuestion(id: string, question: unknown) {
  if (!object(question)) return []
  const prefix = 'question ' + legacyDisplay(id) + ': ', checks = []
  if (question.type === 'choice' && typeof question.label !== 'string') checks.push(prefix + 'choice label 必须是字符串。')
  if (question.type === 'noul' && typeof question.label !== 'boolean') checks.push(prefix + 'noul label 必须是 bool。')
  if (question.type === 'score' && !asInteger(question, 'label')) checks.push(prefix + 'score label 必须是整数且不能是 bool。')
  if (question.target != null) try { legacyTarget(question.target, question) }
  catch (error) { checks.push(prefix + (error as Error).message) }
  return checks
}

export function checkNativeRecord(record: unknown, strict = true) {
  if (!object(record) || !Object.hasOwn(record, 'state')) return ['record needs a state']
  const problems = record.state == null || record.state === '' ? ['state is empty'] : []
  if (!object(record.questions) || !Object.keys(record.questions).length) return [...problems, 'record needs a non-empty questions object']
  const questions = entries(record.questions)
  problems.push(...questions.flatMap(([id, value]) => upstreamQuestion(id, value)))
  if (strict) problems.push(...questions.flatMap(([id, value]) => strictQuestion(id, value)))
  return problems
}

export function legacyInputFindings(record: unknown) {
  const errors: Issue[] = [], warnings: Issue[] = []
  if (object(record)) stateInputFindings(record.state, errors, warnings)
  return {
    errors: errors.map(item => ({ ...item, message: '模型可见状态的顶层含有保留的监督、审计或后续信息字段；保留原文并隔离，不能直接训练。' })),
    warnings: warnings.map(item => ({ ...item, message: '该业务字段可以保留，但须依据业务合同核对它在决策前已可见的含义。' })),
  }
}

export function legacyJsonl(data: Uint8Array, file: string) {
  const rows: Array<[number, unknown]> = [], errors: LegacyFinding[] = []
  let body: string
  try { body = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(data) }
  catch { return { rows, errors: [finding('invalid_utf8', '文件不是合法 UTF-8。', { file })] } }
  body.split(/\r\n|[\n\r\v\f\u001c-\u001e\u0085\u2028\u2029]/u).forEach((text, index) => {
    if (!nonempty(text)) return
    try { rows.push([index + 1, strictLegacyJson(text)]) }
    catch (error) { errors.push(finding('invalid_json', (error as Error).message, { file, line: index + 1 })) }
  })
  if (!rows.length && !errors.length) errors.push(finding('empty_input', '文件没有 JSONL 记录。', { file }))
  return { rows, errors }
}

export function legacyEntries(source: Uint8Array) {
  const { rows, errors } = legacyJsonl(source, 'source.jsonl'), sourceSha = sha(source)
  return { errors, entries: rows.map(([line, record]) => {
    const input = legacyInputFindings(record), record_sha256 = digest(record)
    return { line, record, record_sha256, record_id: 'legacy-' + digest([sourceSha, line, record_sha256]).slice(0, 24),
      problems: checkNativeRecord(record), input_errors: input.errors, input_warnings: input.warnings }
  }) }
}

export type LegacyEntry = ReturnType<typeof legacyEntries>['entries'][number]

export function metadataContainers(record: unknown): JsonRecord[] {
  if (!object(record)) return []
  const containers = object(record._meta) ? [record, record._meta] : [record]
  return [...containers, ...containers.flatMap(value => object(value.provenance) ? [value.provenance] : [])]
}

export function declaredLegacyKeys(record: unknown) {
  return metadataContainers(record).flatMap(container => Object.entries(GROUP_FIELDS).flatMap(([field, category]) =>
    nonempty(container[field]) || asInteger(container, field) ? [`${category}:${canonical(container[field])}`] : []))
}
