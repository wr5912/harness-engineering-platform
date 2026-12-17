import { InputError } from './dataset-stage.mts'
import { diagnosticsFor, observeTraceEvent, openTraceSession, summarizeSession, validTraceSeq, type Session, type Snapshot } from './trace-audit-records.mts'
import { readTraceRows, traceAdapterVersion, traceData, traceInteger, traceLog, traceTuple, type TraceRow } from './trace-evidence.mts'
import { traceTiming } from './trace-timing.mts'
import type { JsonRecord } from './native-input.mts'

type Findings = Parameters<typeof diagnosticsFor>[1]
const limitations = ['Harness-neutral reconstruction; no claim of exact provider HTTP serialization.',
  'Unsupported mandatory events/projections block affected later snapshots; no plugin code is executed.',
  'Tool success, business result, and task success are separate signals.']

function beginSession(row: TraceRow, log: unknown, sessions: Map<string, Session>, active: Map<string, string>, issues: Findings) {
  const id = row.event.id
  if (typeof id !== 'string' || !id) throw new InputError('invalid_input', `line ${row.line}: session id required`)
  if (sessions.has(id)) throw new InputError('invalid_input', `line ${row.line}: duplicate session header ${id}`)
  const state = openTraceSession(id, row, log)
  sessions.set(id, state)
  active.set(traceTuple(log), id)
  const issue = diagnosticsFor(state, issues)
  if (row.event.version !== 4) issue('unsupported_session_version', row.line, row.event.version)
  if (row.event.isSeeded || row.event.parentSession) {
    issue('lineage_requires_group_review', row.line, 'Seeded/parent session: link all descendants to the same source family.', 'warning')
  }
}

export function auditTraceRows(rows: TraceRow[]) {
  const sessions = new Map<string, Session>(), active = new Map<string, string>(), eventCounts = new Map<string, number>()
  const issues: Findings = [], snapshots: Snapshot[] = [], timeline: JsonRecord[] = []
  for (const row of rows) {
    const event = row.event, type = event.type ?? null, log = traceLog(row.session_log), countKey = String(type)
    eventCounts.set(countKey, (eventCounts.get(countKey) ?? 0) + 1)
    if (type === 'session') { beginSession(row, log, sessions, active, issues); continue }
    const id = active.get(traceTuple(log)), session = id === undefined ? undefined : sessions.get(id)
    if (!session) throw new InputError('invalid_input', `line ${row.line}: no session header for this session_log`)
    const issue = diagnosticsFor(session, issues), seq = validTraceSeq(row, session, issue)
    if (seq === undefined) continue
    const data = traceData(event)
    timeline.push({ line: row.line, session_id: id, seq, type, turn: data.turn ?? null, step: data.step ?? null })
    const snapshot = observeTraceEvent(session, { row, data, seq, issue })
    if (snapshot) snapshots.push(snapshot)
  }
  const summary = [...sessions.values()].map(session => summarizeSession(session, diagnosticsFor(session, issues)))
  return { adapter_version: traceAdapterVersion, records: rows.length, event_counts: Object.fromEntries(eventCounts), sessions: summary,
    snapshots, timeline, issues, timing: traceTiming(rows), limitations }
}

export function parseTrace(file: string) {
  const { rows, source } = readTraceRows(file), audited = auditTraceRows(rows)
  return { ...audited, source, snapshots: audited.snapshots.map(snapshot => ({ ...snapshot, trace_sha256: source.sha256 })) }
}

export function traceSummary(audit: ReturnType<typeof parseTrace>) {
  const { snapshots, ...summary } = audit
  return { ...summary, decision_boundary_count: snapshots.length, decisions: snapshots.map(snapshot => ({ line: snapshot.decision_line,
    seq: snapshot.decision_seq, session_id: snapshot.session_id, turn: snapshot.turn, step: snapshot.step,
    visible_message_count: snapshot.surface.length, current_tool_count: snapshot.request_header?.tools.length ?? 0,
    observed_tool_names: snapshot.observed_action.tool_calls.map((call: JsonRecord) => call.name), blocking_issue_count: snapshot.blocking_issues.length })) }
}

export function traceUsage(audits: ReturnType<typeof parseTrace>[]) {
  const observed: JsonRecord[] = [], totals = new Map<string, bigint>()
  for (const snapshot of audits.flatMap(audit => audit.snapshots)) {
    for (const key of ['inputTokens', 'outputTokens', 'cacheReadTokens', 'totalTokens']) {
      const value = traceInteger(snapshot.usage, key)
      if (value !== undefined) totals.set(key, (totals.get(key) ?? 0n) + BigInt(value))
    }
    observed.push({ session_id: snapshot.session_id, line: snapshot.decision_line, step: snapshot.step, usage: snapshot.usage })
  }
  return { sum_of_recorded_fields: Object.fromEntries(totals), per_model_response: observed,
    interpretation: 'Canonical assistant.data.usage only; stream copies excluded. Provider-specific semantics, not an invoice or estimated savings.' }
}
