import { createHash } from 'node:crypto'
import type { SessionEvent, SessionId } from '@deepseek-ai/dsh-session/types'
import { redactText } from '../redact.ts'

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
}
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

function summarize({ id, content }: { id: string; content: readonly { type: string }[] }): FeedbackMessage {
  const text = content.flatMap(block => block.type === 'text' && 'text' in block && typeof block.text === 'string' ? [block.text] : []).join('\n')
  const safe = redactText(text), other = [...new Set(content.filter(block => block.type !== 'text').map(block => block.type))]
  return { id, text: safe.slice(0, 1600), sha256: digest(content),
    ...(safe !== text || safe.length > 1600 ? { excerpt: true } : {}), ...(other.length ? { other_blocks: other } : {}) }
}

/** 按原生日志的起止事件取完整轮次，继承前缀由 Session 持久化元数据提供。 */
export function projectFeedbackSelection(events: readonly SessionEvent[], target: string, count: number): FeedbackSelection {
  const completed: FeedbackTurn[] = []
  let open: { turn: number; value: FeedbackTurn; anchored?: FeedbackTurn } | undefined
  for (const event of events) {
    if (event.type === 'turn/start') {
      open = { turn: event.data.turn, value: { id: `turn-${event.seq}`, inputs: [], replies: [], tools: [] } }
      continue
    }
    if (!open) continue
    if (event.type === 'turn/end') {
      const { turn, value, anchored } = open
      open = undefined
      if (turn !== event.data.turn) continue
      completed.push(anchored ?? value)
      if (completed.length > count) completed.shift()
      if (!anchored) continue
      const turns = completed
      if (turns.length !== count || turns.some(item => !item.inputs.length || !item.replies.length)) throw new FeedbackCaptureError(422, '同一分支内的连续完整交互轮次不足')
      return { turns, selection_sha256: digest([target, turns]), tool_evidence_digest: digest(turns.map(item => item.tools)) }
    }
    switch (event.type) {
      case 'user/message':
        if (event.surfaceOp === 'append' && event.data.source.kind === 'user') open.value.inputs.push(summarize(event.data))
        break
      case 'assistant/message':
        if (event.surfaceOp === 'append' && event.data.turn === open.turn && event.data.message.content.length) {
          open.value.replies.push(summarize(event.data.message))
          if (event.data.message.id === target) open.anchored = structuredClone(open.value)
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
  throw new FeedbackCaptureError(404, '本分支没有该已完成回复')
}

/** 平台只投影 DSH 已持久化评分。重试只读原生事实。 */
export async function readNativeFeedback(services: NativeFeedbackServices, request: FeedbackSelectionRequest, signal: AbortSignal) {
  if (!services.persistence || !services.feedback) throw new FeedbackCaptureError(503, '原生反馈服务尚未就绪')
  const sessionId = request.session_id as SessionId
  let reader: SessionReader
  try { reader = await services.persistence.open(sessionId, 'read') }
  catch (error) {
    if ((error as { name?: string }).name === 'SessionPersistenceNotFoundError') throw new FeedbackCaptureError(404, '本分支没有该已完成回复')
    throw new FeedbackCaptureError(503, '原生会话记录暂不可读')
  }
  let selection: FeedbackSelection
  try {
    const { events } = await reader.read(reader.inheritedEventCount, undefined, { signal })
    selection = projectFeedbackSelection(events, request.message_id, request.turn_count)
  } finally { await reader.close() }
  if (request.expected_selection_sha256 && request.expected_selection_sha256 !== selection.selection_sha256) throw new FeedbackCaptureError(409, '所选轮次已变化，请重新预览')
  const native = await services.feedback.list({ sessionId })
  if (!native.ok) throw new FeedbackCaptureError(404, '原生 Session 不存在')
  const item = native.value.items.find(value => value.messageId === request.message_id)
  if (request.native_version !== undefined && item?.version !== request.native_version) throw new FeedbackCaptureError(409, '原生评分版本已变化，请重新读取')
  return { ...selection, item: item ? { ...item, ...(item.note ? { note: redactText(item.note) } : {}) } : undefined }
}
