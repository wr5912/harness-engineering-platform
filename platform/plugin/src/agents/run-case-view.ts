import { isDeepStrictEqual } from 'node:util'
import { assertCaseDirectory, caseFiles, invalidRun, recordObject, type RunFiles } from './run-record.ts'

type JsonMap = Record<string, any>
export type RunViewFiles = RunFiles & { inventory: Map<string, number> }
const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })

export function readJson(bytes: Buffer | undefined, name: string): JsonMap | null {
  if (!bytes) return null
  try {
    const value: unknown = JSON.parse(text.decode(bytes))
    if (recordObject(value)) return value
  } catch { /* 统一用固定文件名报告错误，避免回显证据正文。 */ }
  return invalidRun(name + ' 无法解析')
}

function parseRow(line: string, name: string): JsonMap {
  try {
    const value = JSON.parse(line)
    if (recordObject(value)) return value
  } catch { /* 原始行可能包含凭据。 */ }
  return invalidRun(name + ' 无法解析')
}

export function readRows(bytes: Buffer | undefined, name: string) {
  return bytes ? text.decode(bytes).split(/\r?\n/).filter(line => line.trim()).map(line => parseRow(line, name)) : []
}

export function picked(value: JsonMap, keys: readonly string[]) {
  return Object.fromEntries(keys.map(key => [key, value[key] ?? null]))
}

function callsFrom(rows: JsonMap[]) {
  const calls = new Map<unknown, { name: unknown; status: string; error_code?: unknown; origin?: 'native-command'; command_id?: string }>()
  for (const row of rows) {
    const event = row.event, data = event?.data ?? {}
    if (event?.type === 'tool/call') calls.set(data.callId, { name: data.name ?? null, status: 'no_result' })
    if (event?.type === 'plugin:hep-evaluation/command-tool-result') {
      if (typeof data.call_id !== 'string' || typeof data.name !== 'string' || typeof data.command_id !== 'string' || typeof data.is_error !== 'boolean') {
        invalidRun('原生命令工具回执字段无效')
      }
      calls.set(data.call_id, { name: data.name, origin: 'native-command', command_id: data.command_id, status: data.is_error ? 'error' : 'ok' })
    }
    if (event?.type !== 'tool/result') continue
    const message = data.message
    const call = calls.get(message?.source?.callId)
    if (!call) continue
    call.status = data.error || message?.isError ? 'error' : message && Object.keys(message).length ? 'ok' : 'unknown'
    call.error_code = data.error?.code ?? null
  }
  return [...calls.values()]
}

function sessionTimestamp(bytes?: Buffer) {
  if (!bytes?.length) return null
  const first = text.decode(bytes)
  if (!first.trim()) return null
  const created = parseRow(first, 'trace.jsonl').event?.createdAt
  if (typeof created !== 'number') return null
  const microseconds = Math.round(created * 1000)
  const seconds = Math.floor(microseconds / 1e6)
  const fraction = microseconds - seconds * 1e6
  const date = new Date(seconds * 1000).toISOString().slice(0, -5)
  return date + (fraction ? '.' + String(fraction).padStart(6, '0') : '') + '+00:00'
}

function material(files: RunViewFiles, ref: unknown): boolean {
  if (typeof ref !== 'string' || !ref.trim() || /[\\\0]/.test(ref) || ref.split('/').some(part => !part || part === '..' || part === '.')) return false
  if (files.inventory.has(ref)) return files.inventory.get(ref)! > 0
  for (const [path, size] of files.inventory) if (size > 0 && path.startsWith(ref + '/')) return true
  return false
}

export async function caseView(files: RunViewFiles, id: string, frozen: JsonMap | null, current: JsonMap | undefined,
  trials: JsonMap[], review: JsonMap | null, findings: JsonMap[], missing: string[]) {
  assertCaseDirectory(id)
  const dir = 'evidence/' + id + '/'
  const [responses, trace, checked, tools] = await Promise.all([
    files.read(dir + 'response.json'), files.firstLine(dir + 'trace.jsonl'), files.read(dir + 'checks.json'), files.read(dir + 'tools.jsonl'),
  ])
  const response = readJson(responses, 'response.json'), checks = readJson(checked, 'checks.json')
  const knownResponse = response && Object.keys(response).length ? response : undefined
  const refs = [...new Set([...trials.map(row => row.evidence_ref), ...(review?.evidence_refs ?? [])])]
  const evidence = refs.map(ref => {
    const present = material(files, ref)
    if (!present) missing.push(id + ': ' + ref)
    return { path: present ? files.path + '/' + ref : ref, present }
  })
  if (!trials.length) missing.push(id + ': results.jsonl')
  if (!checks) missing.push(id + ': checks.json')
  const turns = knownResponse?.turns ?? []
  return { case_id: id, frozen, current: current?.[id] ?? null,
    contract_changed: frozen && current ? !isDeepStrictEqual(current[id], frozen) : null,
    trials, output: knownResponse?.assistant_texts ?? null,
    actual_routes: knownResponse ? turns.map((row: JsonMap) => row.route ?? null) : null,
    registered_tools: knownResponse ? turns.map((row: JsonMap) => row.tool_names ?? null) : null,
    tool_calls: callsFrom(readRows(tools, 'tools.jsonl')), review,
    findings: findings.filter(item => item.support_case_ids?.includes(id) || item.counterexample_case_ids?.includes(id)),
    load_observation: checks && Object.keys(checks).length ? picked(checks, ['session_id', 'session_preset', 'session_workspace', 'preset_matches', 'workspace_matches', 'guard']) : null,
    session_created_at: sessionTimestamp(trace),
    raw_evidence: Object.fromEntries([...caseFiles].map(name => [name, { path: files.path + '/' + dir + name, present: files.inventory.has(dir + name) }])),
    evidence }
}
