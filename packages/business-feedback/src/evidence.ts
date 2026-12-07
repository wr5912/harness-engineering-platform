import { createHash } from 'node:crypto'
import type { SessionEvent, SessionId } from '@deepseek-ai/dsh-session/types'
export type RedactEvidence = (text: string) => string

export type FeedbackResolution = 'resolved' | 'unresolved' | 'unverified'
export interface FeedbackSelectionRequest {
  session_id: string
  message_id: string
  turn_count: number
  native_version?: string
  expected_selection_sha256?: string
  user_resolution?: FeedbackResolution
}
export interface FeedbackTurn {
  id: string
  inputs: FeedbackMessage[]
  replies: FeedbackMessage[]
  tools: { id: string; name: string; input_sha256: string; result_sha256?: string; failed?: boolean }[]
}
interface FeedbackMessage { id: string; text: string; sha256: string; excerpt?: true; other_blocks?: string[] }
export interface FeedbackSelection {
  turns: FeedbackTurn[]
  selection_sha256: string
  tool_evidence_digest: string
  selected_trace?: FeedbackTraceSnapshot
}
type FeedbackTraceEvent = { seq: number; type: string; id?: string; name?: string; text?: string; other_blocks?: string[]; failed?: boolean }
export interface FeedbackTraceSnapshot {
  schema_version: 1
  selection_sha256: string
  turns: Array<{ id: string; events: FeedbackTraceEvent[] }>
}
export const maxFeedbackTraceBytes = 96 * 1024
export interface NativeFeedbackItem {
  messageId: string
  rating: 'positive' | 'negative'
  version: string
  category?: string
  note?: string
  createdAt: number
  updatedAt: number
}
interface SessionReader {
  inheritedEventCount: number
  read(offset?: number, length?: number, options?: { signal?: AbortSignal }): Promise<{ events: readonly SessionEvent[] }>
  close(): Promise<void>
}
export interface NativeFeedbackServices {
  persistence?: { open(id: SessionId, access: 'read'): Promise<SessionReader> }
  feedback?: { list(request: { sessionId: SessionId }): Promise<{ ok: true; value: { items: readonly NativeFeedbackItem[] } } | { ok: false }> }
}

const identifier = /^[A-Za-z0-9][A-Za-z0-9._:@-]{0,511}$/
const hexDigest = /^sha256:[a-f0-9]{64}$/
const allowedFields = new Set(['session_id', 'message_id', 'turn_count', 'native_version', 'expected_selection_sha256', 'user_resolution'])
const digest = (value: unknown) => 'sha256:' + createHash('sha256').update(JSON.stringify(value)).digest('hex')

export class FeedbackCaptureError extends Error {
  readonly status: number
  constructor(status: number, message: string) {
    super(message)
    this.status = status
  }
}

export function feedbackSelectionRequest(value: unknown): FeedbackSelectionRequest {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new FeedbackCaptureError(400, '反馈选择参数无效')
  const { session_id, message_id, turn_count = 1, native_version, expected_selection_sha256, user_resolution } = value as Partial<FeedbackSelectionRequest>
  if (Object.keys(value).some(key => !allowedFields.has(key)) || typeof session_id !== 'string' || !identifier.test(session_id)
    || typeof message_id !== 'string' || !identifier.test(message_id) || !Number.isSafeInteger(turn_count) || turn_count < 1 || turn_count > 20
    || native_version !== undefined && (typeof native_version !== 'string' || !identifier.test(native_version)
      || typeof expected_selection_sha256 !== 'string' || !hexDigest.test(expected_selection_sha256))
    || native_version === undefined && (expected_selection_sha256 !== undefined || user_resolution !== undefined)
    || user_resolution !== undefined && !['resolved', 'unresolved', 'unverified'].includes(user_resolution)) throw new FeedbackCaptureError(400, '反馈选择参数无效')
  return { session_id, message_id, turn_count, native_version, expected_selection_sha256, user_resolution }
}

function textBlocks(content: readonly { type: string }[]): string {
  return content.flatMap(block => block.type === 'text' && 'text' in block && typeof block.text === 'string' ? [block.text] : []).join('\n')
}

function summarize(redactText: RedactEvidence, { id, content }: { id: string; content: readonly { type: string }[] }): FeedbackMessage {
  const text = textBlocks(content)
  const safe = redactText(text), other = [...new Set(content.filter(block => block.type !== 'text').map(block => block.type))]
  return { id, text: safe.slice(0, 1600), sha256: digest(content),
    ...(safe !== text || safe.length > 1600 ? { excerpt: true } : {}), ...(other.length ? { other_blocks: other } : {}) }
}

function traceSlice(redactText: RedactEvidence, events: readonly SessionEvent[], start: number, stop: number, turn: number): FeedbackTraceEvent[] | undefined {
  const visible: FeedbackTraceEvent[] = []
  for (let index = start; index <= stop; index++) {
    const event = events[index]
    const base = { seq: event.seq, type: event.type }
    const content = (value: readonly { type: string }[]) => ({ text: redactText(textBlocks(value)),
      other_blocks: [...new Set(value.filter(block => block.type !== 'text' && block.type !== 'thinking' && block.type !== 'reasoning').map(block => block.type))] })
    if (event.type === 'turn/start' || event.type === 'turn/end') visible.push(base)
    else if (event.type === 'user/message' && event.surfaceOp === 'append' && event.data.source.kind === 'user') {
      visible.push({ ...base, id: event.data.id, ...content(event.data.content) })
    } else if (event.type === 'assistant/message' && event.surfaceOp === 'append' && event.data.turn === turn && event.data.message.content.length) {
      visible.push({ ...base, id: event.data.message.id, ...content(event.data.message.content) })
    } else if (event.type === 'tool/call' && event.data.turn === turn) {
      visible.push({ ...base, id: event.data.callId, name: event.data.name, text: redactText(JSON.stringify(event.data.arguments ?? null)) })
    } else if (event.type === 'tool/result' && event.data.turn === turn) {
      visible.push({ ...base, id: event.data.message.toolCallId, ...content(event.data.message.content), failed: event.data.message.isError === true })
    }
    if (visible.length > 512) return undefined
  }
  return visible
}

interface OpenTurn { turn: number; value: FeedbackTurn; start: number; anchored?: { value: FeedbackTurn; stop: number } }
interface CompletedTurn { value: FeedbackTurn; turn: number; start: number; stop: number }

function collectTurnEvent(redactText: RedactEvidence, open: OpenTurn, event: SessionEvent, index: number, target: string) {
  switch (event.type) {
    case 'user/message':
      if (event.surfaceOp === 'append' && event.data.source.kind === 'user') open.value.inputs.push(summarize(redactText, event.data))
      break
    case 'assistant/message':
      if (event.surfaceOp === 'append' && event.data.turn === open.turn && event.data.message.content.length) {
        open.value.replies.push(summarize(redactText, event.data.message))
        if (event.data.message.id === target) open.anchored = { value: structuredClone(open.value), stop: index }
      }
      break
    case 'tool/call':
      if (event.data.turn === open.turn) open.value.tools.push({ id: event.data.callId, name: event.data.name, input_sha256: digest(event.data.arguments) })
      break
    case 'tool/result': {
      const call = event.data.turn === open.turn && open.value.tools.find(item => item.id === event.data.message.toolCallId)
      if (call) Object.assign(call, { result_sha256: digest(event.data.message.content), failed: event.data.message.isError === true })
      break
    }
  }
}

function selectedTurns(redactText: RedactEvidence, completed: CompletedTurn[], events: readonly SessionEvent[], target: string, count: number, archive: boolean): FeedbackSelection {
  const turns = completed.map(item => item.value)
  if (turns.length !== count || turns.some(item => !item.inputs.length || !item.replies.length)) throw new FeedbackCaptureError(422, '同一分支内的连续完整交互轮次不足')
  const selection_sha256 = digest([target, turns])
  const selection: FeedbackSelection = { turns, selection_sha256, tool_evidence_digest: digest(turns.map(item => item.tools)) }
  if (!archive) return selection
  const slices = completed.map(({ value, turn, start, stop }) => ({ id: value.id, events: traceSlice(redactText, events, start, stop, turn) }))
  if (slices.every(slice => slice.events !== undefined)) {
    const trace: FeedbackTraceSnapshot = { schema_version: 1, selection_sha256, turns: slices as FeedbackTraceSnapshot['turns'] }
    if (Buffer.byteLength(JSON.stringify(trace)) <= maxFeedbackTraceBytes) selection.selected_trace = trace
  }
  return selection
}

/** 轮次必须以同一编号的结束事件闭合。选中的回复仅纳入该回复之前的事件。 */
export function projectFeedbackSelection(redactText: RedactEvidence, events: readonly SessionEvent[], target: string, count: number, archive = false): FeedbackSelection {
  const completed: CompletedTurn[] = []
  let open: OpenTurn | undefined
  for (const [index, event] of events.entries()) {
    if (event.type === 'turn/start') {
      open = { turn: event.data.turn, start: index, value: { id: `turn-${event.seq}`, inputs: [], replies: [], tools: [] } }
      continue
    }
    if (!open) continue
    if (event.type !== 'turn/end') {
      collectTurnEvent(redactText, open, event, index, target)
      continue
    }
    const { turn, start, value, anchored } = open
    open = undefined
    if (turn !== event.data.turn) continue
    completed.push({ turn, start, value: anchored?.value ?? value, stop: anchored?.stop ?? index })
    if (completed.length > count) completed.shift()
    if (anchored) return selectedTurns(redactText, completed, events, target, count, archive)
  }
  throw new FeedbackCaptureError(404, '本分支没有该已完成回复')
}

async function readBranchSelection(redactText: RedactEvidence, persistence: NonNullable<NativeFeedbackServices['persistence']>, request: FeedbackSelectionRequest, signal: AbortSignal) {
  let reader: SessionReader
  try { reader = await persistence.open(request.session_id as SessionId, 'read') }
  catch (error) {
    if ((error as { name?: string }).name === 'SessionPersistenceNotFoundError') throw new FeedbackCaptureError(404, '本分支没有该已完成回复')
    throw new FeedbackCaptureError(503, '原生会话记录暂不可读')
  }
  if (typeof reader?.close !== 'function') throw new FeedbackCaptureError(503, '原生会话读取接口不兼容')
  try {
    if (typeof reader.read !== 'function') throw new FeedbackCaptureError(503, '原生会话读取接口不兼容')
    const result = await reader.read(reader.inheritedEventCount, undefined, { signal }).catch(() => {
      throw new FeedbackCaptureError(503, '原生会话记录暂不可读')
    })
    const events = result?.events
    if (!Array.isArray(events)) throw new FeedbackCaptureError(503, '原生会话事件格式不兼容')
    return projectFeedbackSelection(redactText, events, request.message_id, request.turn_count, request.native_version !== undefined)
  } finally {
    await reader.close().catch(() => { throw new FeedbackCaptureError(503, '原生会话读取未完成') })
  }
}

/** 平台只投影 DSH 已持久化评分。重试只读原生事实。 */
export async function readNativeFeedback(redactText: RedactEvidence, services: NativeFeedbackServices, request: FeedbackSelectionRequest, signal: AbortSignal) {
  if (typeof services.persistence?.open !== 'function' || typeof services.feedback?.list !== 'function') throw new FeedbackCaptureError(503, '原生反馈服务尚未就绪')
  const selection = await readBranchSelection(redactText, services.persistence, request, signal)
  const sessionId = request.session_id as SessionId
  if (request.expected_selection_sha256 && request.expected_selection_sha256 !== selection.selection_sha256) throw new FeedbackCaptureError(409, '所选轮次已变化，请重新预览')
  const native = await services.feedback.list({ sessionId }).catch(() => {
    throw new FeedbackCaptureError(503, '原生评分记录暂不可读')
  })
  if (native?.ok === false) throw new FeedbackCaptureError(404, '原生 Session 不存在')
  if (native?.ok !== true || !Array.isArray(native.value?.items)) throw new FeedbackCaptureError(503, '原生评分接口不兼容')
  const item = native.value.items.find(value => value.messageId === request.message_id)
  if (request.native_version !== undefined && item?.version !== request.native_version) throw new FeedbackCaptureError(409, '原生评分版本已变化，请重新读取')
  return { ...selection, item: item ? { ...item, ...(item.note ? { note: redactText(item.note) } : {}) } : undefined }
}
