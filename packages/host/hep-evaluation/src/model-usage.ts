import type { ModelAttempt, ModelRole } from '../contracts/model-attempt.ts'
import { isLocalModelRoute, MODEL_DELIVERY_RECEIPT, modelInvocationEvidence, normalizeTokenUsage } from '../contracts/model-attempts.ts'
import { parseLocalCapabilities, type LocalModelRoute } from '@harness-engineering-platform/hep-assets/local-capabilities'
import { createHash } from 'node:crypto'
import { existsSync, lstatSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
export { normalizeTokenUsage } from '../contracts/model-attempts.ts'
export type { ModelAttempt } from '../contracts/model-attempt.ts'
type Event = { type: string; seq?: number; data?: Record<string, any>; [key: string]: any }
type Role = ModelRole
export type UsageTrace = { path: string; rows: { session_log?: string; event?: Event }[] }
type Session = { id: string; seeded: boolean; role: Role; events: Map<number, Event> }
type ReadModelEvidence = (path: 'evidence/managed/role-tool-matrix.yaml' | 'evidence/analysis/harness.json') => Buffer | undefined
type Step = { turn: number; step: number; startSeq: number; state: 'open' | 'message' | 'attempt' | 'retry';
  headers: any[]; receipts: Record<string, any>[]; localOutputs: Event[] }

export const MODEL_LOCAL_OUTPUT_RECEIPT = 'plugin:hep-model-meter/local-output'
export type ModelLocalOutputReceipt = { turn: number; step: number; provider: string; model: string; reply_sha256: string }

function hasValidLocalOutputFacts(data: Record<string, any>) {
  if (('model_invocation' in data && typeof data.model_invocation !== 'boolean')
    || ('usage' in data && normalizeTokenUsage(data.usage) === null)) return false
  if (!('stream' in data)) return true
  return Array.isArray(data.stream) && data.stream.every((record: any) => {
    if (record?.type !== 'chunk') {
      return ['text-chunks', 'reasoning-chunks', 'tool-call-chunks'].includes(record?.type) && !('chunk' in record)
    }
    const chunk = record.chunk
    return typeof chunk?.type === 'string' && (chunk.type !== 'usage' || normalizeTokenUsage(chunk.usage) !== null)
  })
}

function matchesLocalOutput(event: Event, receipts: Event[]) {
  const settled = event.data
  if (event.type !== 'assistant/message' || event.surfaceOp !== 'append' || !settled || typeof settled !== 'object'
    || (settled.interrupted !== undefined && settled.interrupted !== false) || receipts.length !== 1
    || !hasValidLocalOutputFacts(settled)) return false
  const [receipt] = receipts
  const data = receipt.data, message = settled.message, source = message?.source
  if (receipt.ignorable !== true || !data || data.turn !== settled.turn || data.step !== settled.step
    || !Number.isSafeInteger(data.turn) || data.turn < 1 || !Number.isSafeInteger(data.step) || data.step < 1
    || message?.role !== 'assistant' || typeof message.id !== 'string' || !message.id
    || source?.kind !== 'model' || typeof source.provider !== 'string' || !source.provider
    || typeof source.model !== 'string' || !source.model || data.provider !== source.provider || data.model !== source.model
    || !Array.isArray(message.content) || !message.content.every((part: any) => part?.type === 'text' && typeof part.text === 'string')) return false
  const text = message.content.map((part: { text: string }) => part.text).join('\n')
  return !!text.trim() && data.reply_sha256 === createHash('sha256').update(text).digest('hex')
}

function lockedLocalModelRoutes(inputs: Record<string, any>, read: ReadModelEvidence): LocalModelRoute[] {
  const managed = inputs.harness_trees?.managed
  if (!managed || !Array.isArray(managed.files) || managed.files.some((item: any) => !item || typeof item !== 'object'))
    throw new Error('local-model-routes-lock-missing')
  const declarations = managed.files.filter((item: any) => item.path === 'role-tool-matrix.yaml')
  const marked = Object.hasOwn(inputs, 'managed_role_snapshot')
  if (!declarations.length && !marked) return []
  if (declarations.length !== 1) throw new Error('local-model-routes-lock-invalid')
  const declaration = declarations[0]
  if (!/^[0-9a-f]{64}$/.test(declaration.sha256 ?? '') || !Number.isSafeInteger(declaration.size)
    || declaration.size < 0 || declaration.size > 64 * 1024) throw new Error('local-model-routes-lock-invalid')
  let bytes: Buffer
  if (marked) {
    if (inputs.managed_role_snapshot !== 'evidence/managed/role-tool-matrix.yaml')
      throw new Error('local-model-routes-snapshot-invalid')
    const snapshot = read(inputs.managed_role_snapshot)
    if (!snapshot) throw new Error('local-model-routes-snapshot-missing')
    bytes = snapshot
  } else {
    const historical = read('evidence/analysis/harness.json')
    if (!historical) throw new Error('local-model-routes-legacy-missing')
    let harness: Record<string, any>
    try { harness = JSON.parse(historical.toString('utf8')) } catch { throw new Error('local-model-routes-legacy-invalid') }
    const sources = Array.isArray(harness?.files) ? harness.files.filter((item: any) => item?.tree === 'managed'
      && item.path === 'role-tool-matrix.yaml') : []
    if (sources.length !== 1 || typeof sources[0].content !== 'string' || sources[0].sha256 !== declaration.sha256)
      throw new Error('local-model-routes-legacy-invalid')
    bytes = Buffer.from(sources[0].content, 'utf8')
  }
  if (bytes.length !== declaration.size || createHash('sha256').update(bytes).digest('hex') !== declaration.sha256)
    throw new Error('local-model-routes-digest-mismatch')
  const content = bytes.toString('utf8')
  if (!Buffer.from(content, 'utf8').equals(bytes)) throw new Error('local-model-routes-invalid')
  try { return parseLocalCapabilities(content).localModelRoutes }
  catch { throw new Error('local-model-routes-invalid') }
}

function readLocalModelEvidence(run: string, file: Parameters<ReadModelEvidence>[0]) {
  const parent = file.startsWith('evidence/managed/') ? 'evidence/managed' : 'evidence/analysis'
  if (['evidence', parent].some(name => !existsSync(join(run, name)) || !lstatSync(join(run, name)).isDirectory())) {
    if (parent === 'evidence/managed') throw new Error('local-model-routes-snapshot-invalid')
    return
  }
  const path = join(run, file)
  if (existsSync(path) && lstatSync(path).isFile()) return readFileSync(path)
}

export function measureRunModelUsage(run: string, inputs: Record<string, any>, files: UsageTrace[],
  read: ReadModelEvidence = file => readLocalModelEvidence(run, file)) {
  try {
    const localModelRoutes = lockedLocalModelRoutes(inputs, read)
    return { ...measureModelUsage(files, { localModelRoutes }), local_model_routes_verification: 'verified' as const }
  } catch (error) {
    const measured = measureModelUsage(files)
    const reason = error instanceof Error && /^local-model-routes-[a-z-]+$/.test(error.message)
      ? error.message : 'local-model-routes-invalid'
    return { ...measured, actual_model_calls: null, observed_model_calls: null,
      failed_model_calls: null, observed_failed_model_calls: null, auxiliary_model_calls: null,
      auxiliary_requests_observed: null, model_calls_by_role: null, model_calls_by_model_role: null,
      model_calls_complete: false, local_model_routes_verification: 'unverified' as const,
      model_calls_unknown_reasons: [...new Set([...measured.model_calls_unknown_reasons, reason])],
      model_calls_basis: '本 Run 的本地能力声明尚未核对，实际模型调用及可核验下界未知；不从当前 Candidate 回填，也不把原记录数解释为真实 LLM 下界。',
      token_usage: null, observed_token_usage: null, token_usage_complete: false,
      token_usage_note: '本 Run 的本地能力声明尚未核对，总 Token 与可核验用量下界未知。' }
  }
}

export function extractGraphExecutions(rows: UsageTrace['rows']) {
  const sessionIds = new Map<string, string>(), calls = new Map<string, string>()
  const seeded = new Set<string>(), seedEnds = new Map<string, number>()
  const executions = new Map<string, Record<string, any>>(), unknown = new Set<string>()
  function visit(execution: any, session: string | undefined, callId: string | undefined, knownCall: boolean, ancestors = new Set<string>()) {
    if (!execution || typeof execution !== 'object' || typeof execution.execution_id !== 'string' || !Array.isArray(execution.model_attempts)) {
      unknown.add('graph-execution-invalid'); return
    }
    if (!session || !callId || !knownCall || execution.session_id !== session || execution.tool_call_id !== callId) {
      unknown.add('graph-execution-association-invalid'); return
    }
    if (ancestors.has(execution.execution_id)) { unknown.add('graph-execution-cycle'); return }
    if (execution.complete !== true) unknown.add('graph-execution-incomplete')
    if (execution.model_attempts.some((attempt: ModelAttempt) => !attempt || typeof attempt !== 'object' || attempt.execution_id !== execution.execution_id
      || attempt.session_id !== session || attempt.tool_call_id !== callId)) {
      unknown.add('graph-attempt-association-invalid'); return
    }
    const previous = executions.get(execution.execution_id)
    if (previous && JSON.stringify(previous) !== JSON.stringify(execution)) unknown.add('graph-execution-conflict')
    else executions.set(execution.execution_id, execution)
    if (execution.trace !== undefined && !Array.isArray(execution.trace)) { unknown.add('graph-execution-trace-invalid'); return }
    for (const child of execution.trace ?? []) {
      if (!child || typeof child !== 'object') continue
      const nested = [child.meta?.graph_execution, child.result?.graph_execution].filter(value => value !== undefined)
      for (const value of nested) visit(value, session, child.call_id, typeof child.call_id === 'string', new Set([...ancestors, execution.execution_id]))
    }
  }
  for (const row of rows) {
    const log = row.session_log ?? '', event = row.event
    if (event?.type === 'session' && typeof event.id === 'string') {
      sessionIds.set(log, event.id)
      if (event.isSeeded === true) seeded.add(log)
    }
    if (event?.type === 'session/end-seed' && event.data?.inherited === true && Number.isSafeInteger(event.seq) && event.seq! >= 0) {
      seedEnds.set(log, Math.min(seedEnds.get(log) ?? event.seq!, event.seq!))
    }
  }
  for (const log of seeded) if (!seedEnds.has(log)) unknown.add('seed-boundary-missing')
  for (const row of rows) {
    const log = row.session_log ?? '', event = row.event, data = event?.data ?? {}, session = sessionIds.get(log)
    if (seeded.has(log) && !seedEnds.has(log) || seedEnds.has(log) && event?.seq! <= seedEnds.get(log)!) continue
    if (event?.type === 'tool/call' && typeof data.callId === 'string' && session) calls.set(`${session}:${data.callId}`, data.name)
    if (event?.type !== 'tool/result') continue
    const callId = data.message?.source?.callId ?? data.message?.toolCallId ?? data.callId
    const candidates: any[] = [data.meta?.graph_execution, data.message?.structuredContent?.graph_execution, data.structuredContent?.graph_execution]
    for (const block of Array.isArray(data.message?.content) ? data.message.content : []) if (block?.type === 'text' && typeof block.text === 'string') {
      try { candidates.push(JSON.parse(block.text)?.graph_execution) } catch {   }
    }
    for (const execution of candidates.filter(value => value !== undefined)) visit(execution, session, callId, calls.has(`${session}:${callId}`))
  }
  return { executions: [...executions.values()], attempts: [...executions.values()].flatMap(value => value.model_attempts) as ModelAttempt[], unknown_reasons: [...unknown] }
}

type NativeStep = {
  turn: number
  step: number
  startSeq: number
  state: 'open' | 'message' | 'attempt' | 'retry'
  headers: unknown[]
  receipts: Record<string, any>[]
  localOutputs: Event[]
}
type SettleNativeEvent = (event: Event, route: unknown, reason: string, localOutput?: boolean) => ReturnType<typeof modelInvocationEvidence>

function mergeSessionRows(path: string, rows: UsageTrace['rows'], sessions: Map<string, Session>, unknown: Set<string>) {
  const header = rows.find(row => row.event?.type === 'session')?.event
  if (typeof header?.id !== 'string') { unknown.add('session-header-missing'); return }
  const session: Session = sessions.get(header.id) ?? { id: header.id, seeded: header.isSeeded === true,
    role: path.includes('/analysis/') ? 'analysis' : path.endsWith('/judge-trace.jsonl') ? 'judge' : 'target', events: new Map<number, Event>() }
  for (const row of rows) {
    const event = row.event!
    if (event.type === 'session') continue
    if (!Number.isSafeInteger(event.seq) || event.seq! < 0) { unknown.add('session-event-sequence-missing'); continue }
    const previous = session.events.get(event.seq!)
    if (previous && JSON.stringify(previous) !== JSON.stringify(event)) unknown.add('session-event-conflict')
    session.events.set(event.seq!, event)
  }
  sessions.set(header.id, session)
}

function traceSessions(files: UsageTrace[], unknown: Set<string>) {
  const sessions = new Map<string, Session>()
  for (const file of files) {
    if (!file.rows.length) unknown.add('session-trace-empty')
    const logs = new Map<string, UsageTrace['rows']>()
    for (const row of file.rows) {
      if (typeof row.session_log !== 'string' || !row.event) { unknown.add('trace-envelope-missing'); continue }
      const rows = logs.get(row.session_log) ?? []
      rows.push(row)
      logs.set(row.session_log, rows)
    }
    for (const rows of logs.values()) mergeSessionRows(file.path, rows, sessions, unknown)
  }
  return sessions
}

function sampleOf(data: Event['data']) {
  return data?.usage ?? [...(Array.isArray(data?.stream) ? data.stream : [])].reverse()
    .find(item => item?.chunk?.type === 'usage')?.chunk?.usage
}

function settledNativeRoute(data: Record<string, any>, headers: unknown[], previous: unknown, hasGraphExecutions: boolean) {
  const source = data.message?.source
  if (source?.kind === 'model' && typeof source.provider === 'string' && source.provider
    && typeof source.model === 'string' && source.model) return { provider: source.provider, model: source.model }
  if (hasGraphExecutions) return undefined
  const candidates = [...new Map(headers.map(route => [JSON.stringify(route), route])).values()]
  if (candidates.length === 1) return candidates[0]
  return candidates.length === 0 ? previous : undefined
}

function matchingDelivery(event: Event, step: NativeStep, deliveries: ReadonlyMap<number, number>): number | undefined {
  if (step.receipts.length !== 1) return undefined
  const receipt = step.receipts[0]!, throughSeq = deliveries.get(receipt.delivery_seq)
  if (throughSeq === undefined || throughSeq < 0 || throughSeq >= receipt.delivery_seq || receipt.delivery_seq < step.startSeq) return undefined
  const source = event.data?.message?.source
  if (source?.kind !== 'model' || !source.provider || !source.model
    || receipt.provider !== source.provider || receipt.model !== source.model) return undefined
  const usage = normalizeTokenUsage(sampleOf(event.data))
  if (usage?.input == null || usage.total == null || usage.input !== receipt.usage?.input
    || usage.output !== receipt.usage?.output || usage.total !== receipt.usage?.total) return undefined
  return receipt.delivery_seq
}

function createNativeStepEvidence(sessionId: string, unknown: Set<string>) {
  const deliveries = new Map<number, number>()

  function observe(step: NativeStep | undefined, event: Event, data: Record<string, any>) {
    switch (event.type) {
      case 'request/header':
        if (step?.state === 'open') step.headers.push(data.header?.config)
        break
      case 'session-log-deepseek/delivery-accepted':
        if (data.sessionId === sessionId && data.sessionFormatVersion === 4 && Number.isSafeInteger(data.throughSeq)) {
          deliveries.set(event.seq!, data.throughSeq)
        }
        break
      case MODEL_DELIVERY_RECEIPT:
        if (step?.state === 'open' && event.ignorable === true) step.receipts.push(data)
        break
      case MODEL_LOCAL_OUTPUT_RECEIPT:
        if (step?.state === 'open') step.localOutputs.push(event)
        else unknown.add('local-output-receipt-boundary-invalid')
        break
      default: return false
    }
    return true
  }
  return { deliveries, observe }
}

function trackNativeSteps(sessionId: string, hasGraphExecutions: boolean, unknown: Set<string>, settle: SettleNativeEvent) {
  let turn: number | undefined, step: NativeStep | undefined, nativeRoute: unknown
  const { deliveries, observe: observeEvidence } = createNativeStepEvidence(sessionId, unknown)

  function matchesStep(candidate: NativeStep | undefined, data: Record<string, any>, state?: NativeStep['state']): candidate is NativeStep {
    return !!candidate && candidate.turn === data.turn && candidate.step === data.step && (state === undefined || candidate.state === state)
  }

  function settleOpenStep(open: NativeStep, event: Event, data: Record<string, any>) {
    const route = settledNativeRoute(data, open.headers, nativeRoute, hasGraphExecutions)
    const local = matchesLocalOutput(event, open.localOutputs)
    const deliveryInStep = local && (open.receipts.length > 0 || [...deliveries.keys()].some(seq => seq >= open.startSeq))
    const evidence = settle(event, route, 'attempt-invocation-unproven', local && !deliveryInStep)
    if (open.localOutputs.length && !local) unknown.add('local-output-receipt-unproven')
    if (local && (deliveryInStep || evidence === 'invoked')) unknown.add('model-invocation-evidence-conflict')
    if (event.type === 'assistant/message' && evidence === 'invoked') {
      const matched = matchingDelivery(event, open, deliveries)
      if (matched !== undefined) deliveries.delete(matched)
    }
    nativeRoute = route
    open.state = event.type === 'assistant/message' ? 'message' : 'attempt'
  }

  function observeStep(event: Event, data: Record<string, any>) {
    switch (event.type) {
      case 'step/start':
        if (step || turn !== data.turn) unknown.add('step-boundary-invalid')
        step = { turn: data.turn, step: data.step, startSeq: event.seq!, state: 'open', headers: [], receipts: [], localOutputs: [] }
        break
      case 'assistant/message':
      case 'assistant/attempt':
        if (!matchesStep(step, data, 'open')) {
          unknown.add('attempt-boundary-invalid')
          break
        }
        settleOpenStep(step, event, data)
        break
      case 'llm/retry':
        if (!matchesStep(step, data, 'attempt')) {
          unknown.add('retry-boundary-invalid')
          break
        }
        step.state = 'retry'
        break
      case 'llm/retry-started':
        if (!matchesStep(step, data, 'retry')) {
          unknown.add('retry-boundary-invalid')
          break
        }
        step = { ...step, state: 'open', startSeq: event.seq!, headers: [], receipts: [], localOutputs: [] }
        break
      case 'step/end':
        if (!matchesStep(step, data) || step.state === 'open') unknown.add('attempt-settlement-missing')
        step = undefined
        break
      default: return false
    }
    return true
  }

  function observe(event: Event, data: Record<string, any>) {
    if (event.type === 'turn/start') {
      if (turn !== undefined || step) unknown.add('turn-boundary-invalid')
      turn = data.turn
      return true
    }
    if (event.type === 'turn/end') {
      if (turn !== data.turn || step) unknown.add('turn-boundary-invalid')
      turn = undefined
      return true
    }
    return observeEvidence(step, event, data) || observeStep(event, data)
  }

  return {
    observe,
    hasUnassociatedDelivery: () => deliveries.size > 0,
    inProgress: () => step !== undefined || turn !== undefined,
  }
}

export function measureModelUsage(files: UsageTrace[], options: { attempts?: ModelAttempt[]; requireSessionTrace?: boolean; localModelRoutes?: readonly LocalModelRoute[] } = {}) {
  const unknown = new Set<string>()
  const byRole: Partial<Record<Role, number>> & Record<'target' | 'judge' | 'analysis', number> = { target: 0, judge: 0, analysis: 0 }
  const byModelRole = { language: 0, decision: 0 }
  let failed = 0, tokensKnown = true, tokenSamples = 0, auxiliary = 0, auxiliaryRequests = 0
  const tokens = { input_tokens: 0, output_tokens: 0, total_tokens: 0 }
  const graphs = files.map(file => extractGraphExecutions(file.rows))
  for (const graph of graphs) graph.unknown_reasons.forEach(reason => unknown.add(reason))
  const sessions = traceSessions(files, unknown)
  function addUsage(sample: any) {
    const value = normalizeTokenUsage(sample)
    if (!value || value.input === null || value.total === null) { tokensKnown = false; return }
    tokens.input_tokens += value.input
    tokens.output_tokens += value.output
    tokens.total_tokens += value.total
    tokenSamples++
  }
  function factsOf(data: any) {
    const stream = Array.isArray(data?.stream) ? data.stream : []
    return [{ model_invocation: data?.model_invocation },
    ...[data?.usage, ...stream.filter((item: any) => item?.chunk?.type === 'usage').map((item: any) => item.chunk.usage)]
      .filter(usage => usage !== undefined).map(usage => ({ usage }))]
  }
  function count(session: Session, event: Event) {
    byRole[session.role] = (byRole[session.role] ?? 0) + 1
    if (event.type === 'assistant/attempt' || event.data?.interrupted === true) { failed++; tokensKnown = false }
    addUsage(sampleOf(event.data))
  }
  function settle(session: Session, event: Event, route: unknown, reason: string, localOutput = false) {
    const evidence = modelInvocationEvidence(route, factsOf(event.data))
    if (localOutput && evidence === 'unknown') return 'none'
    if (evidence === 'invoked') count(session, event)
    else if (evidence !== 'none') {
      unknown.add(evidence === 'conflict' ? 'model-invocation-evidence-conflict' : reason)
      tokensKnown = false
    }
    return evidence
  }
  const sessionsWithGraphs = new Set(graphs.flatMap(graph => graph.executions.map(execution => execution.session_id)))
  for (const session of sessions.values()) {
    const all = [...session.events].sort(([a], [b]) => a - b).map(([, event]) => event)
    const marker = all.find(event => event.type === 'session/end-seed' && event.data?.inherited === true)
    if (session.seeded && !marker) { unknown.add('seed-boundary-missing'); continue }
    const events = marker ? all.filter(event => event.seq! > marker.seq!) : all
    let previousSeq = marker?.seq ?? -1
    const native = trackNativeSteps(session.id, sessionsWithGraphs.has(session.id), unknown,
      (event, route, reason, localOutput) => settle(session, event, route, reason, localOutput))
    const compacting = new Map<string, boolean>()
    const titleRequests = new Map<string, { count: number; controlled: boolean }>()
    let automaticTitlePending = false
    for (const event of events) {
      if (event.seq !== previousSeq + 1) unknown.add('session-events-incomplete')
      previousSeq = event.seq!
      const data = event.data ?? {}
      if (native.observe(event, data)) continue
      if (event.type === 'session/title' && data.source?.kind === 'fallback') {
        automaticTitlePending = true
      } else if (event.type === 'session/title' && data.source?.kind === 'user') {
        automaticTitlePending = false
      } else if (event.type === 'session/title-llm-request') {
        const controlled = isLocalModelRoute(data.route)
        if (controlled) automaticTitlePending = false
        else auxiliaryRequests++
        const key = JSON.stringify([data.titleProvider, data.messageSeqs, data.route?.provider, data.route?.model])
        const previous = titleRequests.get(key)
        titleRequests.set(key, { count: (previous?.count ?? 0) + 1, controlled })
      } else if (event.type === 'session/title' && data.source?.kind === 'provider') {
        automaticTitlePending = false
        if (!data.source.model) continue
        const key = JSON.stringify([data.source.provider, data.messageSeqs, data.source.model.provider, data.source.model.model])
        const pending = titleRequests.get(key)
        if (!pending?.count) unknown.add('auxiliary-title-request-boundary-missing')
        else {
          pending.count--
          if (settle(session, event, data.source.model, 'auxiliary-title-invocation-unproven') === 'invoked') auxiliary++
        }
      } else if (event.type === 'compaction/start') compacting.set(data.compactionId, false)
      else if (event.type === 'compaction/summary') {
        settle(session, event, data, 'compaction-request-count-unknown')
        if (!compacting.has(data.compactionId)) unknown.add('compaction-boundary-missing')
        compacting.set(data.compactionId, true)
      } else if (event.type === 'compaction/end') {
        if (!compacting.get(data.compactionId) || data.error !== undefined) unknown.add('compaction-request-count-unknown')
        compacting.delete(data.compactionId)
      }
    }
    if (native.hasUnassociatedDelivery()) unknown.add('delivery-request-association-unproven')
    if (native.inProgress() || compacting.size) unknown.add('request-lifecycle-in-progress')
    if ([...titleRequests.values()].some(item => item.count > 0 && !item.controlled)) unknown.add('auxiliary-title-request-outcome-missing')
    if (automaticTitlePending) unknown.add('auxiliary-title-generation-unsettled')
  }
  const attempts = new Map<string, ModelAttempt[]>()
  for (const attempt of [...graphs.flatMap(graph => graph.attempts), ...(options.attempts ?? [])]) {
    if (!attempt || typeof attempt.attempt_id !== 'string' || !attempt.attempt_id || typeof attempt.execution_id !== 'string' || !attempt.execution_id
      || !Number.isFinite(attempt.time) || !['preparing', 'started', 'completed', 'failed', 'cancelled', 'local'].includes(attempt.status)) {
      unknown.add('graph-attempt-invalid'); continue
    }
    const rows = attempts.get(attempt.attempt_id) ?? []
    if (!rows.some(row => JSON.stringify(row) === JSON.stringify(attempt))) rows.push(attempt)
    attempts.set(attempt.attempt_id, rows)
  }
  for (const rows of attempts.values()) {
    const identity = (row: ModelAttempt) => JSON.stringify([row.execution_id, row.role ?? 'target', row.parent_run_id, row.case_id, row.session_id, row.tool_call_id,
      row.model_role, row.kind, row.checkpoint_sha256, row.state_constructor_sha256, row.calibration_sha256])
    if (rows.some(row => identity(row) !== identity(rows[0]))) { unknown.add('graph-attempt-identity-conflict'); continue }
    const ordered = [...rows].sort((a, b) => a.time - b.time)
    const terminal = ordered.filter(row => ['completed', 'failed', 'cancelled', 'local'].includes(row.status))
    const last = terminal.at(-1)
    const started = ordered.some(row => row.status === 'started')
    const role = rows[0].role ?? 'target'
    if (!['target', 'judge', 'analysis', 'generation'].includes(role)) { unknown.add('graph-attempt-role-invalid'); continue }
    const modelRole = rows[0].model_role
    if (modelRole !== undefined && !['language', 'decision'].includes(modelRole)
      || rows[0].kind !== undefined && rows[0].kind !== 'typed_decision'
      || modelRole === 'decision' && rows[0].kind !== 'typed_decision'
      || rows[0].kind === 'typed_decision' && (modelRole !== 'decision'
        || ['checkpoint_sha256', 'state_constructor_sha256', 'calibration_sha256'].some(key => !/^[0-9a-f]{64}$/.test((rows[0] as any)[key] ?? '')))) {
      unknown.add('graph-attempt-model-role-invalid'); continue
    }
    const evidence = modelInvocationEvidence(last ?? ordered.at(-1), ordered.map(row => ({ ...row,
      model_invocation: ['preparing', 'started'].includes(row.status) ? undefined : row.model_invocation })))
    if (evidence === 'none') continue
    if (evidence !== 'invoked') {
      unknown.add(evidence === 'conflict' ? 'model-invocation-evidence-conflict' : 'graph-attempt-invocation-unproven')
      tokensKnown = false
      if (!last) unknown.add('graph-attempt-unsettled')
      continue
    }
    if (!started) unknown.add('graph-attempt-start-missing')
    byRole[role] = (byRole[role] ?? 0) + 1
    if (modelRole) byModelRole[modelRole]++
    if (!last) { unknown.add('graph-attempt-unsettled'); tokensKnown = false; continue }
    if (last.status !== 'completed') { failed++; tokensKnown = false }
    if (terminal.some(row => row.status !== last.status || row.provider !== last.provider || row.model !== last.model || JSON.stringify(row.usage) !== JSON.stringify(last.usage))) unknown.add('graph-attempt-settlement-conflict')
    addUsage(last.usage)
  }
  if (options.requireSessionTrace !== false && (!files.length || !sessions.size)) unknown.add('session-trace-missing')
  const observed = Object.values(byRole).reduce((sum, value) => sum + value, 0)
  return { actual_model_calls: unknown.size ? null : observed, observed_model_calls: observed,
    failed_model_calls: unknown.size ? null : failed, observed_failed_model_calls: failed,
    auxiliary_model_calls: auxiliary, auxiliary_requests_observed: auxiliaryRequests,
    model_calls_by_role: byRole, model_calls_by_model_role: byModelRole, model_calls_complete: unknown.size === 0,
    model_calls_basis: '按实际调用标记与正向供应商用量核对根/子请求、压缩、标题和图尝试。用同一步的原生正文凭据确认本机输出。按 Session/seq 和 attempt 去重，注册位置不证明零推理，重试、HTTP错误或未归属HTTP记录不补调用。',
    model_calls_unknown_reasons: [...unknown], token_usage: tokensKnown && !unknown.size ? tokens : null,
    observed_token_usage: tokenSamples ? tokens : null,
    token_usage_complete: tokensKnown && !unknown.size,
    token_usage_note: tokensKnown && !unknown.size
      ? '当前已采集请求的供应商 Token 用量；未核算实际费用。'
      : '总 Token 未知；observed_token_usage 仅为已采集且有供应商结算的用量下界，辅助标题不保存 Token 结算，在途或缺失用量不按零计。',
    hard_cap_supported: false }
}
