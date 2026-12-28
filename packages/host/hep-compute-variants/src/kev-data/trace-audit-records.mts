import { isDeepStrictEqual } from 'node:util'
import { object, type JsonRecord } from './native-input.mts'
import { messageText, strictTraceJson, traceAdapterVersion, traceDigest, traceInteger, traceMessage, traceReference,
  traceTuple, type Seq, type TraceRow } from './trace-evidence.mts'

const messageTypes = new Set(['system/message', 'developer/message', 'user/message', 'assistant/message', 'tool/result'])
const logOnly = new Set(['permission/preset', 'sandbox/mode', 'approval/policy', 'session/title', 'agent/inbox/spliced',
  'turn/start', 'turn/end', 'step/start', 'step/end', 'request/header', 'request/context', 'tool/call'])
const supportedBlocks = new Set(['text', 'tool-call', 'tool-removal', 'tool-addition'])
type TraceIssue = { code: string; line: number; detail: unknown; severity: 'error' | 'warning'; session_id: string }
export type SurfaceNode = { seq: Seq; line: number; event_type: string; message: JsonRecord }
type Call = { line: number; seq: Seq; name: unknown; call_id: unknown; arguments: unknown }
type Emitted = { block: JsonRecord; line: number }
type CallResult = { line: number; is_error: unknown }
type ToolHeader = { line: number; seq: Seq; tool_count: number; tool_names: unknown[]; sha256: string }
export type Session = {
  id: string; header: JsonRecord; session_log: unknown; header_line: number; lastSeq: bigint; seen: Set<bigint>; messageCount: number;
  surface: SurfaceNode[]; blocking: TraceIssue[]; toolHeaders: ToolHeader[]; requestHeader: JsonRecord | null; headerRow: TraceRow | null;
  calls: Map<string, Call>; choices: Map<string, Emitted>; results: Map<string, CallResult>;
  knownTurns: Set<unknown>; finishedTurns: Set<unknown>; priorModels: number; priorAssistants: number; priorTools: number; latestUser: Seq | null;
}
type Issue = (code: string, line: number, detail: unknown, severity?: TraceIssue['severity']) => void
type Step = { row: TraceRow; data: JsonRecord; seq: Seq; issue: Issue }

export function openTraceSession(id: string, row: TraceRow, log: unknown): Session {
  return { id, header: row.event, session_log: log, header_line: row.line, lastSeq: -1n, seen: new Set(), messageCount: 0,
    surface: [], blocking: [], toolHeaders: [], requestHeader: null, headerRow: null,
    calls: new Map(), choices: new Map(), results: new Map(), knownTurns: new Set(), finishedTurns: new Set(),
    priorModels: 0, priorAssistants: 0, priorTools: 0, latestUser: null }
}

export function diagnosticsFor(session: Session, issues: TraceIssue[]): Issue {
  return (code, line, detail, severity = 'error') => {
    const issue = { code, line, detail: detail ?? null, severity, session_id: session.id } as const
    issues.push(issue)
    if (severity === 'error') session.blocking.push(issue)
  }
}

export function validTraceSeq(row: TraceRow, session: Session, issue: Issue) {
  const { event, line } = row, seq = traceInteger(event, 'seq')
  if (seq === undefined) { issue('invalid_seq', line, 'Integer event seq required'); return undefined }
  const actual = BigInt(seq), expected = session.lastSeq + 1n
  if (actual !== expected) issue('seq_gap_or_reorder', line, { expected, actual: seq })
  session.lastSeq = actual
  if (Object.hasOwn(event, 'sourceEventSeqs')) validateSources(session, row, actual, issue)
  if (logOnly.has(event.type) && (Object.hasOwn(event, 'surfaceOp') || Object.hasOwn(event, 'sourceEventSeqs'))) {
    issue('log_only_surface_metadata', line, event.type)
  }
  session.seen.add(actual)
  return seq
}

function sourceSequences(event: JsonRecord): bigint[] {
  const source = event.sourceEventSeqs
  if (!Array.isArray(source)) return []
  return source.flatMap((_value, index) => {
    const seq = traceInteger(source, String(index))
    return seq === undefined ? [] : [BigInt(seq)]
  })
}

function validateSources(session: Session, row: TraceRow, seq: bigint, issue: Issue) {
  const { event, line } = row, source = event.sourceEventSeqs, seen = sourceSequences(event)
  if (!Array.isArray(source) || !source.length || seen.length !== source.length || new Set(seen).size !== seen.length
    || seen.some(value => value >= seq || !session.seen.has(value))) issue('invalid_source_event_seqs', line, source)
  if (event.type === 'assistant/message') issue('assistant_source_refs_forbidden', line, 'Assistant response embeds its provider stream')
}

function toolEntries(session: Session, { row, data, seq, issue }: Step) {
  const h = data.header
  if (!object(h) || !Array.isArray(h.tools)) { issue('invalid_request_header', row.line, 'Expected header.config/tools'); return }
  const tools = h.tools, names = tools.filter(object).map(tool => tool.name ?? null)
  if (names.length !== tools.length || new Set(names).size !== names.length || names.some(name => !name)) {
    issue('duplicate_or_invalid_tools', row.line, names)
  }
  session.requestHeader = h
  session.headerRow = row
  session.toolHeaders.push({ line: row.line, seq, tool_count: tools.length, tool_names: names, sha256: traceDigest(tools) })
}

function argsOf(value: unknown) {
  return typeof value === 'string' ? strictTraceJson(value) : value
}

function toolCall(session: Session, { row, data, seq, issue }: Step) {
  const id = data.callId, key = traceTuple(data.turn, data.step, id), selected = session.choices.get(key)
  if (!id || session.calls.has(key)) issue('invalid_or_duplicate_call', row.line, id)
  if (!selected) issue('call_without_model_selection', row.line, id)
  else try {
    if (selected.block.name !== data.name || !isDeepStrictEqual(argsOf(selected.block.arguments), argsOf(data.arguments))) {
      issue('call_differs_from_selection', row.line, id)
    }
  } catch (error) { issue('invalid_tool_arguments', row.line, (error as Error).message) }
  session.calls.set(key, { line: row.line, seq, name: data.name ?? null, call_id: id ?? null, arguments: data.arguments ?? null })
}

function toolResult(session: Session, { row, data, issue }: Step) {
  const message = data.message ?? {}, id = message.toolCallId, key = traceTuple(data.turn, data.step, id), call = session.calls.get(key)
  if (!call) issue('orphan_tool_result', row.line, id)
  else {
    if (!sourceSequences(row.event).includes(BigInt(call.seq))) issue('result_source_mismatch', row.line, id)
    if ((message.source?.callId ?? null) !== (id ?? null)) issue('result_call_id_mismatch', row.line, id)
  }
  if (session.results.has(key)) issue('duplicate_tool_result', row.line, id)
  session.results.set(key, { line: row.line, is_error: message.isError })
}

function selectedTool(session: Session, step: Step, block: JsonRecord) {
  const { row, data, issue } = step, id = block.id, key = traceTuple(data.turn, data.step, id)
  if (typeof id !== 'string' || !id) issue('invalid_selection_call_id', row.line, id)
  try {
    if (!object(argsOf(block.arguments))) throw new Error('Tool arguments must be an object')
  } catch (error) { issue('invalid_tool_arguments', row.line, (error as Error).message) }
  if (session.choices.has(key)) issue('duplicate_selection_call_id', row.line, id)
  session.choices.set(key, { block, line: row.line })
  if (session.requestHeader && !session.requestHeader.tools.some((tool: unknown) => object(tool) && tool.name === block.name)) {
    issue('selected_tool_not_in_header', row.line, block.name)
  }
}

const meaningful = (value: unknown) => Array.isArray(value) ? Boolean(value.length) : Boolean(value)

function observeAssistant(session: Session, step: Step) {
  const { row, data, seq, issue } = step, message = data.message ?? {}
  if (message.source?.kind !== 'model') {
    issue('assistant_source_not_model', row.line, 'Not emitted as a training decision boundary', 'warning')
    return undefined
  }
  if (!session.requestHeader) issue('missing_request_header', row.line, 'Cannot recover current candidate tool set')
  const header = session.requestHeader, surface = session.surface.filter(node => meaningful(node.message.content))
  const observed = Array.isArray(message.content) ? message.content.filter((block: unknown) => object(block) && block.type === 'tool-call') : []
  for (const block of observed) selectedTool(session, step, block)
  const prefix = { prior_model_response_count: session.priorModels, prior_assistant_message_count: session.priorAssistants,
    prior_tool_activity_count: session.priorTools, latest_actual_user_seq: session.latestUser,
    session_has_inherited_context: Boolean(session.header.isSeeded || session.header.parentSession) }
  session.priorModels++
  return { session_id: session.id, session_log: session.session_log, turn: data.turn ?? null, step: data.step ?? null,
    decision_line: row.line, decision_seq: seq, visible_event_seqs: surface.map(node => node.seq), surface,
    request_header: header, request_header_ref: session.headerRow ? traceReference(session.headerRow) : null, prefix_context: prefix,
    prefix_digest: traceDigest({ surface, header }), visibility: 'reconstructed_provider_neutral_input', adapter_version: traceAdapterVersion,
    blocking_issues: [...session.blocking], observed_action: { tool_calls: observed, text: messageText(message) }, usage: data.usage ?? {} }
}

function replaceSurface(session: Session, row: TraceRow, op: JsonRecord, node: SurfaceNode) {
  if (Object.keys(op).length !== 3 || !['op', 'startSeq', 'endSeq'].every(key => Object.hasOwn(op, key))) throw new Error('Unknown surface replace keys')
  const start = session.surface.findIndex(item => item.seq === op.startSeq), end = session.surface.findIndex(item => item.seq === op.endSeq)
  if (start < 0 || end < 0) throw new Error(`${start < 0 ? op.startSeq : op.endSeq} is not in list`)
  if (start > end) throw new Error('reversed surface endpoints')
  if (start === 0 && session.surface[0].event_type === 'system/message' && (node.event_type !== 'system/message' || end !== 0)) {
    throw new Error('Leading system node may only be replaced by a single system node')
  }
  const sources = new Set(sourceSequences(row.event))
  if (session.surface.slice(start, end + 1).some(item => !sources.has(BigInt(item.seq)))) throw new Error('sourceEventSeqs missing replaced surface nodes')
  session.surface.splice(start, end - start + 1, node)
}

const typeName = (value: unknown) => value == null ? 'NoneType' : typeof value === 'boolean' ? 'bool'
  : typeof value === 'number' ? Number.isInteger(value) ? 'int' : 'float' : object(value) ? 'dict' : 'str'

function validateContent(content: unknown, line: number, issue: Issue) {
  if (typeof content === 'string') return true
  if (!Array.isArray(content)) {
    issue('unsupported_content_shape', line, typeName(content))
    return false
  }
  for (const block of content) {
    if (!object(block)) issue('unsupported_content_block', line, Array.isArray(block) ? 'list' : typeName(block))
    else if (!supportedBlocks.has(block.type)) issue('unsupported_content_block', line, block.type)
  }
  return true
}

function messageSurface(session: Session, { row, data, seq, issue }: Step) {
  const type = row.event.type, message = traceMessage(row.event, data), op = row.event.surfaceOp
  if (!object(message)) { issue('missing_message', row.line, type); return }
  const content = Object.hasOwn(message, 'content') ? message.content : []
  if (!validateContent(content, row.line, issue)) return
  const node: SurfaceNode = { seq, line: row.line, event_type: type, message }
  if (op === 'append') session.surface.push(node)
  else if (object(op) && op.op === 'replace') {
    try { replaceSurface(session, row, op, node) }
    catch (error) { issue('invalid_surface_replace', row.line, (error as Error).message) }
  } else issue('unsupported_surface_operation', row.line, op)
  session.messageCount++
}

export function observeTraceEvent(session: Session, step: Step) {
  const { row, data, seq, issue } = step, type = row.event.type
  let snapshot: ReturnType<typeof observeAssistant>
  switch (type) {
    case 'turn/start': session.knownTurns.add(data.turn ?? null); break
    case 'turn/end': session.finishedTurns.add(data.turn ?? null); break
    case 'request/header': toolEntries(session, step); break
    case 'tool/call': toolCall(session, step); session.priorTools++; break
    case 'tool/result': toolResult(session, step); session.priorTools++; break
    case 'assistant/message': snapshot = observeAssistant(session, step); session.priorAssistants++; break
    case 'user/message': if (data.source?.kind === 'user') session.latestUser = seq; break
  }
  if (messageTypes.has(type)) messageSurface(session, step)
  else if (!logOnly.has(type)) {
    if (row.event.ignorable === true) issue('ignored_extension_event', row.line, type, 'warning')
    else issue('unsupported_event', row.line, type)
  }
  return snapshot
}

export function summarizeSession(session: Session, issue: Issue) {
  for (const [key, call] of session.calls) if (!session.results.has(key)) issue('missing_tool_result', call.line, call.call_id, 'warning')
  for (const [key, chosen] of session.choices) if (!session.calls.has(key)) issue('selection_not_executed', chosen.line, chosen.block.id, 'warning')
  if ([...session.knownTurns].some(turn => !session.finishedTurns.has(turn))) issue('unfinished_turn', session.header_line, 'Turn end absent', 'warning')
  return { session_id: session.id, session_log: session.session_log, header: session.header, message_count: session.messageCount,
    tool_call_count: session.calls.size, tool_result_count: session.results.size, tool_error_count: [...session.results.values()].filter(result => result.is_error === true).length,
    tool_headers: session.toolHeaders, turn_count: session.knownTurns.size,
    calls: [...session.calls].map(([key, call]) => ({ ...call, result_line: session.results.get(key)?.line ?? null })) }
}

export type Snapshot = NonNullable<ReturnType<typeof observeTraceEvent>>
