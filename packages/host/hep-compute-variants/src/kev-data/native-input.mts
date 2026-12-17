import { createHash } from 'node:crypto'

export { KEV_COMMIT } from '../../contracts/kev-revision.ts'
export const IDENTITY_VERSION = 'kev-rendered-input/v1'

export type JsonRecord = Record<string, any>
export class BridgeError extends Error {
  readonly code: string
  constructor(code: string, message: string) {
    super(message)
    this.code = code
  }
}

export function requireValue(condition: unknown, code: string, message: string): asserts condition {
  if (!condition) throw new BridgeError(code, message)
}

export const object = (value: unknown): value is JsonRecord => value !== null && typeof value === 'object' && !Array.isArray(value)
export const sha = (value: string | Uint8Array) => createHash('sha256').update(value).digest('hex')
const order = new WeakMap<object, string[]>()
const numbers = new WeakMap<object, Record<string, string>>()
const pySpace = /^[\u0009-\u000d\u001c-\u0020\u0085\u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000]+/
const compare = (a: string, b: string) => Buffer.compare(Buffer.from(a), Buffer.from(b))
const tokens = /"(?:[^"\\]|\\.)*"|[{}[\]:,]|true|false|null|-?[0-9]+(?:\.[0-9]+)?(?:[eE][+-]?[0-9]+)?/gs

function parsedNumber(value: number, token: string, options: { losslessIntegers: boolean; retainFloatOverflow: boolean }, owner?: object, key?: string) {
  if (/^-?\d+$/.test(token) && !Number.isSafeInteger(value)) {
    if (options.losslessIntegers) {
      requireValue(token.replace(/^-/, '').length <= 4300, 'unsupported_number_precision', '整数超过可核对的数字位数')
      const exact = BigInt(token)
      if (owner && key !== undefined) (owner as JsonRecord)[key] = exact
      return exact
    }
    requireValue(Number.isFinite(value), 'nonfinite_number', 'JSON 数值必须有限')
    throw new BridgeError('unsupported_number_precision', '整数超过可无损核对的 JavaScript 范围')
  }
  requireValue(Number.isFinite(value) || options.retainFloatOverflow, 'nonfinite_number', 'JSON 数值必须有限')
  if (owner && key !== undefined) {
    const fields = numbers.get(owner) ?? Object.create(null)
    fields[key] = token
    numbers.set(owner, fields)
  }
  return value
}

export function readJson(raw: Buffer | string, { losslessIntegers = false, retainFloatOverflow = false } = {}): any {
  const source = typeof raw === 'string' ? raw : new TextDecoder('utf-8', { fatal: true }).decode(raw)
  let parsed: any
  try { parsed = JSON.parse(source) }
  catch (error) {
    const values = source.replace(/"(?:[^"\\]|\\.)*"/gs, '')
    requireValue(!/(?:^|[^A-Za-z])(?:NaN|-?Infinity)(?:[^A-Za-z]|$)/.test(values), 'nonfinite_number', 'JSON 不允许 NaN 或 Infinity')
    throw error
  }
  const iterator = source.matchAll(tokens)
  let current = iterator.next().value?.[0]
  function advance() { current = iterator.next().value?.[0] }
  function capture(value: any, owner?: object, key?: string) {
    const token = current!
    advance()
    if (token === '{') {
      const keys: string[] = []
      const seen = new Set<string>()
      while (current !== '}') {
        const name = JSON.parse(current!)
        requireValue(!seen.has(name), 'duplicate_json_key', 'JSON 对象含重复键')
        seen.add(name)
        keys.push(name)
        advance()
        advance()
        capture(value[name], value, name)
        if (current === ',') advance()
      }
      order.set(value, keys)
      advance()
    } else if (token === '[') {
      value.forEach((item: any, index: number) => {
        capture(item, value, String(index))
        if (current === ',') advance()
      })
      advance()
    } else if (typeof value === 'number') return parsedNumber(value, token, { losslessIntegers, retainFloatOverflow }, owner, key)
    return value
  }
  return capture(parsed)
}

export function entries(value: JsonRecord): Array<[string, any]> {
  return (order.get(value) ?? Object.keys(value)).map(key => [key, value[key]])
}

function carryNumberTokens(source: JsonRecord, result: JsonRecord, keys: string[]) {
  const originalNumbers = numbers.get(source)
  if (originalNumbers) numbers.set(result, Object.fromEntries(keys
    .filter(key => Object.is(result[key], source[key]) && Object.hasOwn(originalNumbers, key)).map(key => [key, originalNumbers[key]])))
}

export function projectJsonRecord(source: JsonRecord, fields: Array<[string, any]> = entries(source)) {
  const result = Object.fromEntries(fields), keys = [...new Set(fields.map(([key]) => key))]
  order.set(result, keys)
  carryNumberTokens(source, result, keys)
  return result
}

export function projectJsonArray(source: unknown[], result: unknown[]) {
  carryNumberTokens(source, result, Object.keys(result))
  return result
}

export function carryNumberToken(source: JsonRecord, sourceKey: string, target: JsonRecord, targetKey = sourceKey) {
  const saved = numbers.get(source)?.[sourceKey], fields = numbers.get(target) ?? Object.create(null)
  if (saved !== undefined) fields[targetKey] = saved
  else delete fields[targetKey]
  numbers.set(target, fields)
}

export function nativeFloatRecord(fields: Array<[string, number]>): Record<string, number> {
  const result = projectJsonRecord({}, fields)
  numbers.set(result, Object.fromEntries(fields.map(([key]) => [key, '0.0'])))
  return result
}

function numericText(value: number, lexical?: string) {
  if (!lexical || /^-?\d+$/.test(lexical)) return String(value)
  if (value === 0) return Object.is(value, -0) ? '-0.0' : '0.0'
  if (Math.abs(value) < 1e-4 || Math.abs(value) >= 1e16) {
    const [mantissa, exponent] = value.toExponential().split('e')
    const n = Number(exponent)
    return mantissa + 'e' + (n < 0 ? '-' : '+') + String(Math.abs(n)).padStart(2, '0')
  }
  const formatted = String(value)
  return formatted.includes('.') ? formatted : formatted + '.0'
}

export function nativeJson(value: unknown, canonical = false, owner?: object, name?: string): string {
  const literal = owner && name !== undefined ? numbers.get(owner)?.[name] : undefined
  if (typeof value === 'bigint') return String(value)
  if (typeof value === 'number') return numericText(value, literal)
  if (Array.isArray(value)) return '[' + value.map((item, index) => nativeJson(item, canonical, value, String(index))).join(',') + ']'
  if (object(value)) {
    const pairs = entries(value)
    if (canonical) pairs.sort(([a], [b]) => compare(a, b))
    return '{' + pairs.map(([key, item]) => JSON.stringify(key) + ':' + nativeJson(item, canonical, value, key)).join(',') + '}'
  }
  return JSON.stringify(value) ?? 'null'
}

function render(value: unknown, indent = 0, owner?: object, name?: string): string {
  const pad = '  '.repeat(indent)
  if (value == null) return ''
  if (typeof value === 'string') return value
  if (typeof value === 'bigint') return String(value)
  if (typeof value === 'number') return numericText(value, owner && name !== undefined ? numbers.get(owner)?.[name] : undefined)
  if (typeof value === 'boolean') return value ? 'True' : 'False'
  if (Array.isArray(value)) return value.map((item, index) => pad + '- ' + render(item, indent + 1, value, String(index)).replace(pySpace, '')).join('\n')
  if (!object(value)) throw new TypeError('state or question content must be JSON')
  return entries(value).map(([key, item]) => Array.isArray(item) || object(item)
    ? pad + key + ':\n' + render(item, indent + 1, value, key)
    : pad + key + ': ' + render(item, 0, value, key)).join('\n')
}

export const renderNative = (value: unknown, owner?: object, key?: string) => render(value, 0, owner, key)
const describe = (name: string, description: unknown, owner: object | undefined, key: string) =>
  description == null || description === '' ? name : name + ': ' + render(description, 0, owner, key)
export const nativeStateKey = (state: unknown, owner?: object) => sha(nativeJson(render(state, 0, owner, 'state'), true))

export function questionForm(question: JsonRecord, canonicalChoices: boolean) {
  const { type, criteria, instructions } = question
  let options: Array<[string, string]>
  if (type === 'choice') {
    if (!object(criteria) || Object.keys(criteria).length === 0) throw new Error('choice criteria must be a non-empty object')
    const pairs = entries(criteria)
    if (canonicalChoices) pairs.sort(([a], [b]) => compare(a, b))
    options = pairs.map(([name, description]) => [name, describe(name, description, criteria, name)])
  } else if (type === 'noul') {
    if (criteria != null && !object(criteria)) throw new Error('noul criteria must be an object or null')
    options = [['false', describe('no', criteria?.false, criteria, 'false')], ['true', describe('yes', criteria?.true, criteria, 'true')]]
  } else if (type === 'score') {
    if (!Array.isArray(criteria) || !criteria.length) throw new Error('score criteria must be a non-empty list')
    options = criteria.map((value, index) => [String(index), render(value, 0, criteria, String(index))])
  } else throw new Error('unsupported native question type')
  return { type, instructions: render(instructions, 0, question, 'instructions'), options }
}

export const nativeQuestionKey = (state: unknown, question: JsonRecord, owner?: object) =>
  sha(nativeJson({ state: render(state, 0, owner, 'state'), question: questionForm(question, true) }, true))

export const nativeRecordKey = (record: JsonRecord) =>
  sha(nativeJson({ state: render(record.state, 0, record, 'state'), questions: entries(record.questions).map(([, question]) => questionForm(question, false)) }, true))
