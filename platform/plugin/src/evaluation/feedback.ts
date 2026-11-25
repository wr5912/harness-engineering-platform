import { createHash } from 'node:crypto'
import { Buffer } from 'node:buffer'
import { failure } from '../rpc-failure.ts'
import { createFeedbackStore, type FeedbackListFilter, type FeedbackRecord, type FeedbackRecordInput, type FeedbackState, type FeedbackStore } from '../../../store/feedback.mts'
import type { ConnectionRpcHandler, ConnectionRpcResult } from '@deepseek-ai/dsh-client-connection'
import type { InstanceBinding } from '../business-control/contracts.ts'
import { FeedbackCaptureError, type FeedbackSelectionRequest, type FeedbackSelection, type NativeFeedbackItem } from '../business-control/native-feedback.ts'
import { redactText } from '../redact.ts'
import { businessIdentity } from '../business-identity.ts'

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
    turn_evidence?: FeedbackRecord['turn_evidence']
    tool_evidence_digest?: string
    user_resolution?: FeedbackRecord['user_resolution']
    platform_verification: 'not-reviewed'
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
  if (typeof value !== 'string' || value.length > max || (name === 'note' ? Buffer.byteLength(value, 'utf8') > 8192 || /\u0000/.test(value) : /[\u0000\r\n]/.test(value))) {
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
  const source = requiredString(body, 'source_id', /^business:[a-z0-9-]+(?:@[A-Za-z0-9._/%-]+)?$/, 256)
  if (businessIdentity(source).id !== agent) throw new FeedbackError('invalid_request', '反馈来源不属于当前智能体')
  const note = optionalString(body, 'note', 8192)
  if (note !== undefined && !note.trim()) throw new FeedbackError('invalid_request', 'note 不能只有空白字符')
  return {
    idempotency_key: requiredString(body, 'idempotency_key', idempotency),
    agent_id: agent,
    source_id: source,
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
      turn_evidence: record.turn_evidence, tool_evidence_digest: record.tool_evidence_digest,
      user_resolution: record.user_resolution, platform_verification: 'not-reviewed',
    },
    write_requires_existing_case_flow: true,
  }
}

function result<T>(value: T): ConnectionRpcResult<T> { return { ok: true, value } }

function defaultFeedbackStore(assetRoot: string): FeedbackStore | undefined {
  try { return createFeedbackStore(assetRoot) }
  catch { return undefined }
}

function feedbackDraft(body: JsonMap, record: FeedbackRecord) {
  if (!record.turn_evidence?.length) throw new FeedbackError('source_unavailable', '缺少原生轮次证据，可保留为线索')
  if (body.source_digest !== record.source_digest) throw new FeedbackError('conflict', '反馈来源摘要已变化，请重新读取')
  const draft = object(body.draft)
  return { case_id: requiredString(draft, 'case_id', /^U-[A-Z0-9]+(?:-[A-Z0-9]+)*$/), title: draft.title, scene: draft.scene,
    inputs: draft.inputs, expected_behavior: draft.expected_behavior, fast: draft.fast, expected_sha256: draft.expected_sha256,
    experiment_id: `business:${record.agent_id}`, source_feedback_id: record.id, source_feedback_digest: record.source_digest }
}

/** 只在确定现有用例与已确认草稿一致时完成中断后的回执。 */
function sameCase(linked: JsonMap, draft: ReturnType<typeof feedbackDraft>): boolean {
  const normalize = (value: unknown) => typeof value === 'string' ? value.trim().replace(/\r\n?/g, '\n') : value
  return linked.id === draft.case_id && linked.title === normalize(draft.title) && linked.scene === normalize(draft.scene)
    && linked.fast === draft.fast && linked.expected_behavior === normalize(draft.expected_behavior)
    && Array.isArray(draft.inputs) && JSON.stringify(linked.inputs) === JSON.stringify(draft.inputs.map(normalize))
}

/** 管理入口只读取已核验反馈和推动人工复核。 */
export function createFeedbackHandler(assetRoot: string, repository: FeedbackStore | undefined = defaultFeedbackStore(assetRoot), cases?: ConnectionRpcHandler): ConnectionRpcHandler {
  return async (endpoint, payload, signal, peer) => {
    try {
      if (peer?.principal.kind !== 'owner' || endpoint === 'feedback/receive') return failure('forbidden', '评测反馈接收仅允许已核验的实例原生回执')
      if (!repository) return failure('feedback_store_unavailable', '反馈存储未启用，请先完成评测 PostgreSQL 迁移')
      if (endpoint === 'feedback/list') {
        const items = await repository.list(filter(payload))
        return result({ items: items.map(({ turn_evidence, ...item }) => ({ ...item, evidence_available: !!turn_evidence?.length })) })
      }
      const body = object(payload)
      const id = feedbackId(body)
      if (endpoint === 'feedback/mark-pending-review') {
        const record = await repository.markPendingReview(id)
        if (!record) return failure('not_found', '未找到反馈记录')
        return result({ feedback: record })
      }
      const record = await repository.get(id)
      if (!record) return failure('not_found', '未找到反馈记录')
      if (endpoint === 'feedback/candidate-preview' && body.draft === undefined) return result(preview(record))
      if (!cases) return failure('feedback_case_unavailable', '反馈用例入口尚未就绪')
      const context = () => cases('cases/create-context', { experiment_id: `business:${record.agent_id}`, source_feedback_id: id }, signal, peer)
      if (endpoint === 'feedback/candidate-context' || endpoint === 'feedback/reject') {
        const file = await context()
        if (!file.ok) return file
        const value = object(file.value)
        if (endpoint === 'feedback/reject') {
          if (value.linked_case) return failure('conflict', '该反馈已有关联用例，请先核对用例回执')
          const updated = await repository.reject(id)
          return updated ? result({ feedback: updated }) : failure('conflict', '该反馈已处理，请刷新列表')
        }
        const review = await repository.markPendingReview(id)
        if (review?.state !== 'pending-review') return failure('conflict', '该反馈已处理，请刷新列表')
        const evidence = review.turn_evidence ?? []
        const inputs = evidence.map(turn => turn.inputs.map(input => input.text).join('\n')).filter(Boolean)
        const requiresInputReview = !inputs.length || evidence.some(turn => turn.inputs.some(item => item.excerpt || item.other_blocks?.length))
        const linked = value.linked_case === undefined ? undefined : object(value.linked_case)
        return result({ ...value, ...preview(review), requires_input_review: requiresInputReview,
          draft: linked ? { case_id: linked.id, title: linked.title, scene: linked.scene, fast: linked.fast, inputs: linked.inputs, expected_behavior: linked.expected_behavior }
            : { ...object(value.draft), inputs: inputs.length ? inputs : [''], expected_behavior: '' } })
      }
      if (endpoint === 'feedback/candidate-preview' || endpoint === 'feedback/candidate-apply') {
        const draft = feedbackDraft(body, record)
        if (endpoint === 'feedback/candidate-preview') {
          if (record.state !== 'pending-review') return failure('conflict', '请先打开反馈进入复核')
          const file = await context()
          if (!file.ok) return file
          const value = object(file.value)
          if (value.linked_case) return sameCase(object(value.linked_case), draft)
            ? result({ case: value.linked_case, sha256: value.sha256, path: value.path, diff: '', recovered: true, written: false })
            : failure('conflict', '该反馈已对应其他用例或内容，请核对当前文件')
          return cases('cases/create-preview', draft, signal, peer)
        }
        if (body.confirm !== true) return failure('invalid_request', '请确认预览后新增用例')
        const sha256 = requiredString(body, 'expected_preview_sha256', /^[a-f0-9]{64}$/)
        const receipt = await repository.applyCase(id, draft.case_id, async locked => {
          const current = feedbackDraft(body, locked)
          const file = await context()
          if (!file.ok) return file
          const value = object(file.value)
          if (value.linked_case) return sameCase(object(value.linked_case), current)
            ? result({ case: value.linked_case, sha256: value.sha256, path: value.path, recovered: true, written: false })
            : failure('conflict', '该反馈已对应其他用例或内容，请核对当前文件')
          if (locked.state === 'accepted') return failure('conflict', '已确认用例的来源记录已变化，请核对当前文件')
          return cases('cases/create', { ...current, expected_preview_sha256: sha256 }, signal, peer)
        })
        return receipt ?? failure('conflict', '反馈复核状态已变化，请重新读取')
      }
      return failure('not_found', '未知的反馈接口')
    } catch (error) {
      if (error instanceof FeedbackError) return failure(error.code, error.message, error.details)
      if ((error as { code?: string }).code === 'feedback_idempotency_conflict') return failure('feedback_idempotency_conflict', (error as Error).message)
      return failure('feedback_store_failed', '反馈记录失败')
    }
  }
}

/** 只由网关使用已解析实例的 Runtime 响应调用，实例和来源由网关填充。 */
export async function receiveNativeFeedback(assetRoot: string, binding: InstanceBinding, sourceId: string, request: FeedbackSelectionRequest,
  packet: FeedbackSelection & { item?: NativeFeedbackItem }, repository = defaultFeedbackStore(assetRoot)) {
  if (!repository) throw new FeedbackCaptureError(503, '评测反馈存储尚未就绪')
  if (!packet?.item || packet.item.version !== request.native_version || packet.item.messageId !== request.message_id
    || packet.selection_sha256 !== request.expected_selection_sha256 || !digest.test(packet.tool_evidence_digest)
    || !Array.isArray(packet.turns) || packet.turns.length !== request.turn_count) throw new FeedbackCaptureError(409, '原生反馈与已确认的选择不一致')
  const item = packet.item
  const key = 'native-' + createHash('sha256').update(JSON.stringify([binding.workspaceId, binding.agentId, binding.instanceId, request.session_id, item.messageId, item.version])).digest('hex')
  try {
    const input = receiveInput({ idempotency_key: key, agent_id: binding.agentId, source_id: sourceId,
      source_digest: binding.sourceDigest, instance_id: binding.instanceId, runtime_generation: binding.runtimeGeneration,
      session_id: request.session_id, message_id: item.messageId, selected_turn_ids: packet.turns.map(turn => turn.id),
      rating: item.rating, category: item.category, note: typeof item.note === 'string' ? redactText(item.note) : item.note, native_version: item.version,
      native_created_at: item.createdAt, native_updated_at: item.updatedAt })
    return await repository.receive({ ...input, turn_evidence: packet.turns, tool_evidence_digest: packet.tool_evidence_digest, user_resolution: request.user_resolution })
  } catch (error) {
    if (error instanceof FeedbackError) throw new FeedbackCaptureError(422, error.message)
    if ((error as { code?: string }).code === 'feedback_idempotency_conflict') throw new FeedbackCaptureError(409, '该原生评分已有不同的轮次回执')
    throw new FeedbackCaptureError(503, '评测反馈暂未保存，可凭原生评分版本重试')
  }
}
