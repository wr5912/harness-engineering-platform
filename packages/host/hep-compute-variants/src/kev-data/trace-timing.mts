import { object, type JsonRecord } from './native-input.mts'
import { traceData, traceLog, traceTuple, type TraceRow } from './trace-evidence.mts'

const categories = ['model_step', 'tool', 'compaction', 'retry_wait'] as const
type Category = typeof categories[number]
type Turn = {
  session_id: string; turn: unknown; user_event_seqs: unknown[]; user_time: number | null; end_time: number | null; reason: unknown;
  missing_timestamps: number; model_steps: Array<{ step: unknown; duration_ms: number | null; output_chars: number }>;
  tool_calls: number; retry_count: number; incomplete_intervals: number; spans: Record<Category, Array<[number, number]>>;
}
type Interval = { turn: Turn; start: number | null }
type Timing = {
  sessions: Map<string, JsonRecord>; active: Map<string, string>; knownTurns: Map<string, unknown>;
  turns: Map<string, Turn>; steps: Map<string, Interval>; calls: Map<string, Interval>; overhead: Map<string, Interval>;
}

function newTurn(session_id: string, turn: unknown): Turn {
  return { session_id, turn, user_event_seqs: [], user_time: null, end_time: null, reason: null, missing_timestamps: 0, model_steps: [],
    tool_calls: 0, retry_count: 0, incomplete_intervals: 0, spans: { model_step: [], tool: [], compaction: [], retry_wait: [] } }
}

function elapsed(start: number | null, end: number | null) {
  return start !== null && end !== null && end >= start ? end - start : null
}

function recordInterval(kind: Category, { turn, start }: Interval, end: number | null) {
  if (start === null || end === null || end < start) turn.incomplete_intervals++
  else turn.spans[kind].push([start, end])
}

function union(spans: Array<[number, number]>) {
  let total = 0, boundary = -Infinity
  for (const [start, end] of spans.sort(([left, leftEnd], [right, rightEnd]) => left - right || leftEnd - rightEnd)) {
    if (end > boundary) total += end - Math.max(start, boundary)
    boundary = Math.max(boundary, end)
  }
  return Number(total.toFixed(3))
}

function openedTurn(timing: Timing, sid: string, event: JsonRecord, data: JsonRecord) {
  if (event.type === 'turn/start') timing.knownTurns.set(sid, data.turn)
  const turn = Object.hasOwn(data, 'turn') ? data.turn : timing.knownTurns.get(sid)
  if (turn == null) return undefined
  const key = traceTuple(sid, turn), existing = timing.turns.get(key)
  if (existing) return existing
  const opened = newTurn(sid, turn)
  timing.turns.set(key, opened)
  return opened
}

const charCount = (value: unknown) => typeof value === 'string' ? Array.from(value).length : 0

function modelTiming(timing: Timing, turn: Turn, type: string, data: JsonRecord, time: number | null) {
  const key = traceTuple(turn.session_id, turn.turn, data.step), step = timing.steps.get(key)
  if (type === 'step/start') { timing.steps.set(key, { turn, start: time }); return }
  if (type === 'assistant/attempt') {
    if (!step) timing.steps.set(key, { turn, start: null })
    return
  }
  timing.steps.delete(key)
  const start = step?.start ?? null
  recordInterval('model_step', { turn, start }, time)
  const blocks = data.message?.content
  const count = Array.isArray(blocks) ? blocks.reduce((sum, block) => object(block) && typeof (block.arguments ?? '') === 'string'
    ? sum + charCount(block.text) + charCount(block.arguments) : sum, 0) : charCount(blocks)
  turn.model_steps.push({ step: data.step ?? null, duration_ms: elapsed(start, time), output_chars: count })
}

function toolTiming(timing: Timing, turn: Turn, type: string, data: JsonRecord, time: number | null) {
  const key = traceTuple(turn.session_id, turn.turn, data.step, type === 'tool/call' ? data.callId : data.message?.toolCallId)
  if (type === 'tool/call') {
    if (!timing.calls.has(key)) { timing.calls.set(key, { turn, start: time }); turn.tool_calls++ }
    return
  }
  const found = timing.calls.get(key)
  if (found) recordInterval('tool', found, time)
  timing.calls.delete(key)
}

function overheadTiming(timing: Timing, turn: Turn, type: string, data: JsonRecord, time: number | null) {
  const kind = type.startsWith('compaction/') ? 'compaction' : 'retry_wait'
  const key = traceTuple(turn.session_id, kind, kind === 'compaction' ? data.compactionId : data.retryId)
  if (type === 'compaction/start' || type === 'llm/retry') {
    timing.overhead.set(key, { turn, start: time })
    if (type === 'llm/retry') turn.retry_count++
    return
  }
  const found = timing.overhead.get(key)
  if (found) recordInterval(kind, found, time)
  timing.overhead.delete(key)
}

function observeTime(timing: Timing, row: TraceRow) {
  const event = row.event, type = event.type, log = traceTuple(traceLog(row.session_log))
  if (type === 'session') {
    const sid = event.id
    timing.active.set(log, sid)
    timing.sessions.set(sid, { session_id: sid, parent_session: event.parentSession ?? null, is_seeded: event.isSeeded ?? false })
    return
  }
  const sid = timing.active.get(log)
  if (sid === undefined) return
  const data = traceData(event), turn = openedTurn(timing, sid, event, data)
  if (!turn) return
  const time = typeof event.time === 'number' && event.time >= 0 ? event.time : null
  if (time === null) turn.missing_timestamps++
  switch (type) {
    case 'user/message':
      if (data.source?.kind === 'user' && !event.sourceEventSeqs?.length) {
        turn.user_event_seqs.push(event.seq ?? null)
        if (turn.user_event_seqs.length === 1) turn.user_time = time
      }
      break
    case 'turn/end': turn.end_time = time; turn.reason = data.reason ?? null; break
    case 'step/start': case 'assistant/message': case 'assistant/attempt': modelTiming(timing, turn, type, data, time); break
    case 'tool/call': case 'tool/result': toolTiming(timing, turn, type, data, time); break
    case 'compaction/start': case 'compaction/end': case 'llm/retry': case 'llm/retry-started': overheadTiming(timing, turn, type, data, time); break
  }
}

export function traceTiming(rows: TraceRow[]) {
  const timing: Timing = { sessions: new Map(), active: new Map(), knownTurns: new Map(), turns: new Map(),
    steps: new Map(), calls: new Map(), overhead: new Map() }
  for (const row of rows) observeTime(timing, row)
  for (const interval of [...timing.steps.values(), ...timing.calls.values(), ...timing.overhead.values()]) interval.turn.incomplete_intervals++
  const turns = [...timing.turns.values()].map(({ user_time, end_time, spans, ...turn }) => ({ ...turn,
    wall_ms: elapsed(user_time, end_time), completed: turn.reason != null,
    interval_union_ms: Object.fromEntries(categories.map(kind => [kind, union(spans[kind])])) }))
  return { sessions: [...timing.sessions.values()], turns, limitations: [
    'Wall time starts at the actual user event and ends at native turn/end; missing boundaries remain unknown.',
    'Model step spans include provider latency, streaming and native retries; they do not measure pure thinking.',
    'Each category uses interval union; categories may overlap and must not be added. Child sessions remain separate.',
    'Timing does not imply successful request reconstruction or business acceptance.',
  ] }
}
