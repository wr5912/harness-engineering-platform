import { createHash } from 'node:crypto'
import { Buffer } from 'node:buffer'
import { failure } from '../rpc-failure.ts'
import { createFeedbackStore, type FeedbackListFilter, type FeedbackRecord, type FeedbackRecordInput, type FeedbackState, type FeedbackStore } from '../../../store/feedback.mts'
import type { ConnectionRpcHandler, ConnectionRpcResult } from '@deepseek-ai/dsh-client-connection'

type JsonMap = Record<string, unknown>
type Preview = {
  feedback_id: string
  feedback_state: FeedbackState
  candidate: {
    state: 'pending-review'
    source: 'native-feedback'
    agent_id: string
    source_id: string
    source_digest: string
    instance_id: string
    runtime_generation: string
    selected_turn_ids: string[]
    rating: FeedbackRecord['rating']
    category?: string
    note?: string
  }
  write_requires_existing_case_flow: true
}

class FeedbackError extends Error {
  readonly code: string
  readonly details: JsonMap
  constructor(code: string, message: string, details: JsonMap = {}) {
    super(message)
    this.code = code
    this.details = details
  }
}

function object(payload: unknown): JsonMap {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) throw new FeedbackError('invalid_request', '请求参数必须是对象')
  return payload as JsonMap
}

function requiredString(body: JsonMap, name: string, pattern: RegExp, max = 512): string {
  const value = body[name]
  if (typeof value !== 'string' || !value.trim() || value.length > max || !pattern.test(value)) {
    throw new FeedbackError('invalid_request', `${name} 格式无效`, { field: name })
  }
  return value
}

function optionalString(body: JsonMap, name: string, max = 512): string | undefined {
  const value = body[name]
  if (value === undefined || value === null || value === '') return undefined
  if (typeof value !== 'string' || value.length > max || (name === 'note' && Buffer.byteLength(value, 'utf8') > 8192) || /[\u0000\r\n]/.test(value)) {
    throw new FeedbackError('invalid_request', `${name} 格式无效`, { field: name })
  }
  return value
}

const identifier = /^[A-Za-z0-9][A-Za-z0-9._:@-]*$/
const agentIdentifier = /^[a-z0-9][a-z0-9-]*$/
const digest = /^sha256:[a-f0-9]{64}$/
const idempotency = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,511}$/

function turns(body: JsonMap): string[] {
  const value = body.selected_turn_ids
  if (!Array.isArray(value) || value.length < 1 || value.length > 128 || value.some(item => typeof item !== 'string' || !identifier.test(item) || item.length > 512)) {
    throw new FeedbackError('invalid_request', 'selected_turn_ids 必须包含 1 至 128 个合法消息标识')
  }
  return [...new Set(value)] as string[]
}

function rating(body: JsonMap): FeedbackRecordInput['rating'] {
  if (body.rating !== 'positive' && body.rating !== 'negative') throw new FeedbackError('invalid_request', 'rating 必须是 positive 或 negative')
  return body.rating
}

function timestamp(body: JsonMap, name: string): number | undefined {
  const value = body[name]
  if (value === undefined || value === null) return undefined
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) throw new FeedbackError('invalid_request', `${name} 必须是非负安全整数`)
  return value
}

function receiveInput(payload: unknown): FeedbackRecordInput {
  const body = object(payload)
  const agent = requiredString(body, 'agent_id', agentIdentifier, 128)
  const note = optionalString(body, 'note', 8192)
  if (note !== undefined && !note.trim()) throw new FeedbackError('invalid_request', 'note 不能只有空白字符')
  return {
    idempotency_key: requiredString(body, 'idempotency_key', idempotency),
    agent_id: agent,
    source_id: requiredString(body, 'source_id', identifier, 256),
    source_digest: requiredString(body, 'source_digest', digest, 71),
    instance_id: requiredString(body, 'instance_id', identifier, 256),
    runtime_generation: requiredString(body, 'runtime_generation', identifier, 256),
    session_id: requiredString(body, 'session_id', identifier, 512),
    message_id: requiredString(body, 'message_id', identifier, 512),
    selected_turn_ids: turns(body),
    rating: rating(body),
    category: optionalString(body, 'category', 128),
    note,
    native_version: requiredString(body, 'native_version', identifier, 256),
    native_created_at: timestamp(body, 'native_created_at'),
    native_updated_at: timestamp(body, 'native_updated_at'),
  }
}

function feedbackId(body: JsonMap): string {
  return requiredString(body, 'feedback_id', /^feedback-[0-9a-f-]{36}$/, 64)
}

function filter(payload: unknown): FeedbackListFilter {
  const body = object(payload)
  const state = optionalString(body, 'state', 32)
  if (state && !['received', 'pending-review', 'accepted', 'rejected', 'retryable'].includes(state)) throw new FeedbackError('invalid_request', 'state 无效')
  return {
    agent_id: body.agent_id === undefined ? undefined : requiredString(body, 'agent_id', agentIdentifier, 128),
    instance_id: body.instance_id === undefined ? undefined : requiredString(body, 'instance_id', identifier, 256),
    state: state as FeedbackState | undefined,
  }
}

function preview(record: FeedbackRecord): Preview {
  return {
    feedback_id: record.id,
    feedback_state: record.state,
    candidate: {
      state: 'pending-review', source: 'native-feedback', agent_id: record.agent_id, source_id: record.source_id,
      source_digest: record.source_digest, instance_id: record.instance_id, runtime_generation: record.runtime_generation,
      selected_turn_ids: record.selected_turn_ids, rating: record.rating, category: record.category, note: record.note,
    },
    write_requires_existing_case_flow: true,
  }
}

function result<T>(value: T): ConnectionRpcResult<T> { return { ok: true, value } }

function defaultFeedbackStore(assetRoot: string): FeedbackStore | undefined {
  try { return createFeedbackStore(assetRoot) }
  catch { return undefined }
}

/** Native DSH feedback is the source fact. This handler only records a projection and previews a candidate. */
export function createFeedbackHandler(assetRoot: string, repository: FeedbackStore | undefined = defaultFeedbackStore(assetRoot)): ConnectionRpcHandler {
  return async (endpoint, payload) => {
    try {
      if (!repository) return failure('feedback_store_unavailable', '反馈存储未启用，请先完成评测 PostgreSQL 迁移')
      if (endpoint === 'feedback/receive') {
        const received = await repository.receive(receiveInput(payload))
        return result(received)
      }
      if (endpoint === 'feedback/list') return result({ items: await repository.list(filter(payload)) })
      if (endpoint === 'feedback/mark-pending-review') {
        const record = await repository.markPendingReview(feedbackId(object(payload)))
        if (!record) return failure('not_found', '未找到反馈记录')
        return result({ feedback: record })
      }
      if (endpoint === 'feedback/candidate-preview') {
        const record = await repository.get(feedbackId(object(payload)))
        if (!record) return failure('not_found', '未找到反馈记录')
        return result(preview(record))
      }
      return failure('not_found', '未知的反馈接口')
    } catch (error) {
      if (error instanceof FeedbackError) return failure(error.code, error.message, error.details)
      if ((error as { code?: string }).code === 'feedback_idempotency_conflict') return failure('feedback_idempotency_conflict', (error as Error).message)
      return failure('feedback_store_failed', '反馈记录失败')
    }
  }
}

/** 供客户端生成稳定幂等键，内容来自 DSH 原生条目而不是 UI 状态。 */
export function nativeFeedbackIdempotency(sessionId: string, messageId: string, nativeVersion: string): string {
  return 'native-' + createHash('sha256').update(`${sessionId}\0${messageId}\0${nativeVersion}`).digest('hex')
}
