import { basename } from 'node:path'
import { redactText } from '@harness-engineering-platform/hep-context/redaction'
import { InputError, readDatasetFile } from './dataset-stage.mts'
import { entries, nativeJson, object, projectJsonArray, projectJsonRecord, readJson, sha, type JsonRecord } from './native-input.mts'

export const traceAdapterVersion = 'dsh-v4-subset/1.0.0'
export type TraceRow = { line: number; session_log: unknown; event: JsonRecord }
export type Seq = number | bigint
export const traceDigest = (value: unknown) => sha(nativeJson(value, true))

export function strictTraceJson(text: string): unknown {
  return readJson(text, { losslessIntegers: true })
}

export function readTraceRows(file: string) {
  const bytes = readDatasetFile(file), text = new TextDecoder('utf-8', { fatal: true }).decode(bytes)
  const rows: TraceRow[] = []
  text.split(/\r\n|[\n\r\v\f\u001c-\u001e\u0085\u2028\u2029]/u).forEach((value, index) => {
    if (!value.trim()) return
    const line = index + 1
    try {
      const row = strictTraceJson(value)
      if (!object(row)) throw new Error('JSON object required')
      const event = Object.hasOwn(row, 'event') ? row.event : row
      if (!object(event)) throw new Error('event object required')
      rows.push({ line, session_log: row.session_log ?? null, event })
    } catch (error) {
      const message = (error as Error).message
      const diagnostic = error instanceof SyntaxError ? 'JSON 格式无效' : message
      throw new InputError('invalid_input', `${file}:${line}: ${diagnostic}`, { cause: error })
    }
  })
  return { rows, source: { filename: basename(file), sha256: sha(bytes), bytes: bytes.length } }
}

export function traceInteger(owner: JsonRecord, field: string): Seq | undefined {
  const value = owner[field]
  if (typeof value === 'bigint') return value
  if (typeof value === 'number' && Number.isSafeInteger(value) && /^-?\d+$/.test(nativeJson(value, false, owner, field))) return value
  return undefined
}

export function traceData(event: JsonRecord) {
  if (!Object.hasOwn(event, 'data')) return {}
  if (!object(event.data)) throw new InputError('invalid_input', 'Expected an event data object')
  return event.data
}

export const traceMessage = (event: JsonRecord, data = traceData(event)) => event.type === 'user/message' ? data : data.message

export function messageText(message: JsonRecord) {
  const content = message.content ?? []
  if (typeof content === 'string') return content
  return Array.isArray(content) ? content.filter(block => object(block) && block.type === 'text').map(block => String(block.text ?? '')).join('\n') : ''
}

export const traceReference = ({ event, line }: TraceRow, pointer?: string) =>
  ({ kind: 'event', line, seq: event.seq, ...(pointer ? { pointer } : {}) })
export const traceTuple = (...values: unknown[]) => nativeJson(values, true)
export const traceLog = (value: unknown) => value || '<unwrapped>'

const redaction = '[REDACTED]'

export function redactTraceArtifacts() {
  const fields = new Map<string, boolean>()
  function sensitive(key: string) {
    const saved = fields.get(key)
    if (saved !== undefined) return saved
    const marker = Object.fromEntries([[key, 'trace-field']])
    const redacted = JSON.parse(redactText(JSON.stringify(marker)))[key] === redaction
    fields.set(key, redacted)
    return redacted
  }
  function redact(value: unknown): unknown {
    if (typeof value === 'string') return JSON.parse(redactText(JSON.stringify(value)))
    if (Array.isArray(value)) return projectJsonArray(value, value.map(redact))
    if (object(value)) return projectJsonRecord(value, entries(value).map(([key, item]) => [key, sensitive(key) ? redaction : redact(item)]))
    return value
  }
  return redact
}
