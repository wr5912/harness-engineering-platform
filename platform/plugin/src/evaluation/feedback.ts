import { createHash } from 'node:crypto'
import { Buffer } from 'node:buffer'
import { failure } from '../rpc-failure.ts'
import { createFeedbackStore, type FeedbackCaseDraft, type FeedbackCaseLink, type FeedbackListFilter, type FeedbackRecord, type FeedbackRecordInput, type FeedbackState, type FeedbackStore } from '../../../store/feedback.mts'
import type { ConnectionRpcHandler, ConnectionRpcResult } from '@deepseek-ai/dsh-client-connection'
import type { InstanceBinding } from '../business-control/contracts.ts'
import { FeedbackCaptureError, maxFeedbackTraceBytes, type FeedbackSelectionRequest, type FeedbackSelection,
  type FeedbackTraceSnapshot, type NativeFeedbackItem } from '../business-control/native-feedback.ts'
import { redactText } from '../redact.ts'
import { readBusinessIdentity } from '../business-identity.ts'

type JsonMap = Record<string, unknown>
type AmendCase = (payload: JsonMap, source: { id: string; expectedPreview?: string }, signal: AbortSignal) => Promise<ConnectionRpcResult<unknown>>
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
    session_id: string
    message_id: string
    native_version: string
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
const traceDigest = (body: string) => 'sha256:' + createHash('sha256').update(body).digest('hex')
const caseIdPattern = /^U-[A-Z0-9]+(?:-[A-Z0-9]+)*$/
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
  const source = requiredString(body, 'source_id', /^business:/, 512)
  if (readBusinessIdentity(source)?.id !== agent) throw new FeedbackError('invalid_request', '反馈来源不属于当前智能体')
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

function filter(body: JsonMap): FeedbackListFilter {
  const state = optionalString(body, 'state', 32)
  if (state && !['received', 'pending-review', 'accepted', 'rejected', 'retryable', 'missing'].includes(state)) throw new FeedbackError('invalid_request', 'state 无效')
  const rating = optionalString(body, 'rating', 16)
  if (rating !== undefined && rating !== 'positive' && rating !== 'negative') throw new FeedbackError('invalid_request', 'rating 无效')
  const association = body.case_association
  if (association !== undefined && association !== 'linked' && association !== 'unlinked') throw new FeedbackError('invalid_request', 'case_association 无效')
  const limit = body.limit
  if (limit !== undefined && (typeof limit !== 'number' || !Number.isInteger(limit) || limit < 1 || limit > 100)) {
    throw new FeedbackError('invalid_request', 'limit 须为 1 至 100 的整数')
  }
  return {
    agent_id: body.agent_id === undefined ? undefined : requiredString(body, 'agent_id', agentIdentifier, 128),
    feedback_id: body.feedback_id === undefined ? undefined : feedbackId(body),
    case_id: body.case_id === undefined ? undefined : requiredString(body, 'case_id', caseIdPattern, 128),
    case_association: association,
    instance_id: body.instance_id === undefined ? undefined : requiredString(body, 'instance_id', identifier, 256),
    rating,
    state: state as FeedbackListFilter['state'],
    after: body.after === undefined ? undefined : requiredString(body, 'after', /^feedback-[0-9a-f-]{36}$/, 64),
    limit: typeof limit === 'number' ? limit + 1 : undefined,
  }
}

function preview(record: FeedbackRecord): Preview {
  return {
    feedback_id: record.id,
    feedback_state: record.state,
    candidate: {
      state: 'pending-review', source: 'native-feedback', agent_id: record.agent_id, source_id: record.source_id,
      source_digest: record.source_digest, instance_id: record.instance_id, runtime_generation: record.runtime_generation,
      session_id: record.session_id, message_id: record.message_id, native_version: record.native_version,
      selected_turn_ids: record.selected_turn_ids, rating: record.rating, category: record.category, note: record.note,
      turn_evidence: record.turn_evidence, tool_evidence_digest: record.tool_evidence_digest,
      user_resolution: record.user_resolution, platform_verification: 'not-reviewed',
    },
    write_requires_existing_case_flow: true,
  }
}

function result<T>(value: T): ConnectionRpcResult<T> { return { ok: true, value } }

async function readSelectedTrace(repository: FeedbackStore, record: FeedbackRecord) {
  const archive = await repository.trace(record.id)
  if (!archive) return undefined
  if (Buffer.byteLength(archive.body) > maxFeedbackTraceBytes || traceDigest(archive.body) !== archive.sha256) {
    throw new FeedbackError('source_unavailable', '已封存轨迹大小或摘要不符')
  }
  let trace: FeedbackTraceSnapshot
  try { trace = JSON.parse(archive.body) }
  catch { throw new FeedbackError('source_unavailable', '已封存轨迹无法读取') }
  if (trace?.schema_version !== 1 || !digest.test(trace.selection_sha256) || !Array.isArray(trace.turns)
    || trace.turns.length !== record.selected_turn_ids.length || trace.turns.some((turn, index) =>
      turn?.id !== record.selected_turn_ids[index] || !Array.isArray(turn.events) || !turn.events.length)) {
    throw new FeedbackError('source_unavailable', '已封存轨迹与反馈范围不符')
  }
  let lastSeq = -1
  for (const turn of trace.turns) {
    for (const event of turn.events) {
      if (!event || !Number.isSafeInteger(event.seq) || event.seq <= lastSeq || typeof event.type !== 'string') {
        throw new FeedbackError('source_unavailable', '已封存轨迹的事件顺序无效')
      }
      lastSeq = event.seq
    }
  }
  const anchor = trace.turns.at(-1)?.events.at(-1)
  if (anchor?.type !== 'assistant/message' || anchor.id !== record.message_id) {
    throw new FeedbackError('source_unavailable', '已封存轨迹未止于被评回复')
  }
  return { trace_sha256: archive.sha256, trace }
}

async function prepareFeedbackInputs(repository: FeedbackStore, record: FeedbackRecord) {
  const turns = record.turn_evidence ?? []
  let archive: Awaited<ReturnType<typeof readSelectedTrace>>
  if (turns.some(turn => turn.inputs.some(input => input.excerpt && !input.other_blocks?.length))) {
    try { archive = await readSelectedTrace(repository, record) }
    catch (error) {
      if (!(error instanceof FeedbackError) || error.code !== 'source_unavailable') throw error
      // 封存不可用时保留已核实的轮次，把缺失输入留给复核人员补齐。
    }
  }
  const inputs = turns.map((turn, index) => {
    const texts = turn.inputs.map(input => {
      if (input.other_blocks?.length) return undefined
      if (!input.excerpt) return input.text.trim() ? input.text : undefined
      const event = archive?.trace.turns[index]?.events.find(item => item.type === 'user/message' && item.id === input.id)
      const text = event?.text
      // 归档仅保留文本投影。只有原内容摘要能证明其完整且未脱敏时，才恢复该文字输入。
      return typeof text === 'string' && text.trim() && !event?.other_blocks?.length
        && traceDigest(JSON.stringify([{ type: 'text', text }])) === input.sha256 ? text : undefined
    })
    return texts.length && texts.every(text => text !== undefined) ? texts.join('\n') : ''
  })
  return { inputs: inputs.length ? inputs : [''], requiresInputReview: !inputs.length || inputs.some(input => !input) }
}

function defaultFeedbackStore(assetRoot: string): FeedbackStore | undefined {
  try { return createFeedbackStore(assetRoot) }
  catch { return undefined }
}

const conditionsLabel = '复测条件'
const expectationLabel = '预期行为'
const conditionsHeading = `${conditionsLabel}\n\n`
const expectationHeading = `\n\n${expectationLabel}\n\n`

function sectionBody(value: string, label: string): string {
  // 草稿字段只保存正文，写入用例时由平台添加标题。
  const headings = new RegExp(`^(?:(?:#{1,6}[ \\t]+)?(?:\\*\\*${label}[：:]?\\*\\*|${label})[：:]?[ \\t]*(?:\\n\\s*|$))+`)
  return value.trim().replace(/\r\n?/g, '\n').replace(headings, '')
}

function splitFeedbackExpectation(expectedBehavior: unknown) {
  const text = typeof expectedBehavior === 'string' ? expectedBehavior.replace(/\r\n?/g, '\n') : ''
  const boundary = text.indexOf(expectationHeading, conditionsHeading.length)
  if (text.startsWith(conditionsHeading) && boundary > conditionsHeading.length) {
    return { conditions: sectionBody(text.slice(conditionsHeading.length, boundary), conditionsLabel),
      expected_behavior: sectionBody(text.slice(boundary + expectationHeading.length), expectationLabel) }
  }
  return { expected_behavior: expectedBehavior }
}

function feedbackDraft(body: JsonMap, record: FeedbackRecord) {
  if (!record.turn_evidence?.length) throw new FeedbackError('source_unavailable', '缺少原生轮次证据，可保留为线索')
  if (body.source_digest !== record.source_digest) throw new FeedbackError('conflict', '反馈来源摘要已变化，请重新读取')
  const draft = object(body.draft)
  const conditions = typeof draft.conditions === 'string' ? sectionBody(draft.conditions, conditionsLabel) : ''
  const expectation = typeof draft.expected_behavior === 'string' ? sectionBody(draft.expected_behavior, expectationLabel) : draft.expected_behavior
  const expectedBehavior = conditions && typeof expectation === 'string' && expectation
    ? conditionsHeading + conditions + expectationHeading + expectation : expectation
  return { case_id: requiredString(draft, 'case_id', caseIdPattern, 128), title: draft.title, scene: draft.scene,
    inputs: draft.inputs, expected_behavior: expectedBehavior, conditions, fast: draft.fast, expected_sha256: draft.expected_sha256,
    experiment_id: `business:${record.agent_id}`, source_feedback_id: record.id, source_feedback_digest: record.source_digest }
}

function requireFeedbackConditions(draft: ReturnType<typeof feedbackDraft>) {
  if (!draft.conditions) throw new FeedbackError('invalid_request', '请填写复测条件，明确复测所需的数据、服务状态或其他前提')
}

function feedbackCaseLink(body: JsonMap): FeedbackCaseLink | undefined {
  if (body.case_link_kind === undefined) return undefined
  if (body.case_link_kind === 'evidence' || body.case_link_kind === 'amended') return body.case_link_kind
  throw new FeedbackError('invalid_request', '反馈关联方式无效')
}

async function evidenceLink(read: () => ReturnType<ConnectionRpcHandler>, feedback: FeedbackRecord,
  expectedCaseSha: unknown, expectedPreview?: string) {
  const current = await read()
  if (!current.ok) return current
  const value = object(current.value)
  if (feedback.state !== 'accepted' && value.sha256 !== expectedCaseSha
    || expectedPreview !== undefined && value.sha256 !== expectedPreview) {
    return failure('conflict', '用例文件已变化，请重新核对关联')
  }
  return result({ ...value, case_link_kind: 'evidence', diff: '仅关联本条反馈证据，用例正文保持原样。', written: false,
    recovered: feedback.state === 'accepted' })
}

function suggestedCase(value: unknown): FeedbackCaseDraft {
  const draft = object(value)
  const text = (field: string, limit: number) => redactText(requiredString(draft, field, /^[^\u0000]+$/, limit).trim())
  const conditions = sectionBody(text('conditions', 4000), conditionsLabel)
  const expectation = sectionBody(text('expected_behavior', 8000), expectationLabel)
  if (!conditions || !expectation) throw new FeedbackError('invalid_request', '请填写复测条件和预期行为的正文')
  const inputs = draft.inputs
  if (!Array.isArray(inputs) || !inputs.length || inputs.length > 20 || inputs.some(input => typeof input !== 'string' || !input.trim() || input.length > 8000 || input.includes('\u0000'))) {
    throw new FeedbackError('invalid_request', '草稿需要 1 至 20 轮可重复执行的输入')
  }
  return { title: redactText(requiredString(draft, 'title', /^[^\u0000\r\n]+$/, 128).trim()), conditions,
    inputs: inputs.map(input => redactText(input.trim())), expected_behavior: expectation, basis: text('basis', 4000) }
}

function caseContent(draft: JsonMap) {
  const normalize = (value: unknown) => typeof value === 'string' ? value.trim().replace(/\r\n?/g, '\n') : value
  return { title: normalize(draft.title), scene: normalize(draft.scene), fast: draft.fast,
    inputs: Array.isArray(draft.inputs) ? draft.inputs.map(normalize) : draft.inputs,
    ...splitFeedbackExpectation(normalize(draft.expected_behavior)) }
}

/** 只在确定现有用例与已确认草稿一致时完成中断后的回执。 */
function sameCase(linked: JsonMap, draft: ReturnType<typeof feedbackDraft>): boolean {
  return linked.id === draft.case_id && JSON.stringify(caseContent(linked)) === JSON.stringify(caseContent(draft))
}

function caseInputDigest(record: FeedbackRecord, draft?: JsonMap): string {
  return traceDigest(JSON.stringify([record.source_digest, draft ? caseContent(draft) : null]))
}

/** 管理入口读取已核验反馈、推进人工复核和处理反馈删除。 */
export function createFeedbackHandler(assetRoot: string, repository: FeedbackStore | null | undefined = defaultFeedbackStore(assetRoot),
  cases?: ConnectionRpcHandler, amend?: AmendCase): ConnectionRpcHandler {
  return async (endpoint, payload, signal, peer) => {
    try {
      if (peer?.principal.kind !== 'owner' || endpoint === 'feedback/receive') return failure('forbidden', '评测反馈接收仅允许已核验的实例原生回执')
      if (!repository) return failure('feedback_store_unavailable', '反馈存储未启用，请先完成评测 PostgreSQL 迁移')
      if (endpoint === 'feedback/list') {
        const body = object(payload)
        const query = filter(body)
        const [rows, instances] = await Promise.all([repository.list(query),
          body.include_instances === true && query.agent_id ? repository.instances(query.agent_id) : undefined])
        const items = query.limit === undefined ? rows : rows.slice(0, query.limit - 1)
        const next = rows.length > items.length ? items.at(-1)?.id : undefined
        return result({ items: items.map(({ turn_evidence, ...item }) => ({ ...item, evidence_available: !!turn_evidence?.length })),
          ...(next ? { next } : {}), ...(instances ? { instances } : {}) })
      }
      const body = object(payload)
      const id = feedbackId(body)
      const context = (agentId: string) => cases!('cases/create-context',
        { experiment_id: `business:${agentId}`, source_feedback_id: id }, signal, peer)
      const readCase = (agentId: string, caseId: string) => cases!('cases/read', { experiment_id: `business:${agentId}`, case_id: caseId }, signal, peer)
      const recover = async (record: FeedbackRecord) => {
        const intent = await repository.caseInclusion(id, record.agent_id)
        if (!intent) return undefined
        if (!cases) return failure('feedback_case_unavailable', '无法核对反馈关联的用例')
        return await repository.applyCase(id, intent, async locked => {
          if (intent.kind === 'evidence') return evidenceLink(() => readCase(locked.agent_id, intent.caseId), locked, intent.baseSha256, intent.previewSha256)
          const file = await context(locked.agent_id)
          if (!file.ok) return file
          const value = object(file.value)
          if (!value.linked_case && value.sha256 === intent.baseSha256 && locked.state === 'pending-review') {
            return failure('feedback_inclusion_pending', '用例文件仍为原版本，可重新提交原纳入请求')
          }
          const linked = value.linked_case ? object(value.linked_case) : undefined
          if (!linked || linked.id !== intent.caseId || value.sha256 !== intent.previewSha256 || caseInputDigest(locked, linked) !== intent.inputSha256) {
            return failure('conflict', '当前用例或文件摘要与原纳入记录不一致')
          }
          return result({ case: linked, sha256: value.sha256, path: value.path, recovered: true, written: false,
            case_link_kind: intent.kind === 'amended' ? intent.kind : undefined })
        }) ?? failure('conflict', '反馈复核状态已变化，请重新读取')
      }
      if (endpoint === 'feedback/delete') {
        if (body.confirm !== true) return failure('invalid_request', '请确认删除反馈')
        const current = await repository.get(id)
        if (current?.state === 'pending-review') await recover(current)
        const removed = await repository.remove(id, async record => {
          if (record.state === 'pending-review' || record.state === 'rejected') {
            if (!cases) throw new FeedbackError('feedback_case_unavailable', '无法核对反馈关联的用例')
            const file = await context(record.agent_id)
            if (!file.ok) throw new FeedbackError(file.error.code, file.error.message)
            if (object(file.value).linked_case) throw new FeedbackError('conflict', '该反馈已关联用例，不能删除')
          }
          if (signal.aborted) throw new FeedbackError('aborted', '已取消删除反馈')
        })
        if (removed === 'in-flight') return failure('conflict', '用例纳入尚待确认，请先恢复原纳入操作')
        return removed === 'linked' ? failure('conflict', '该反馈已关联用例，不能删除') : result({ deleted: true })
      }
      if (endpoint === 'feedback/mark-pending-review') {
        const record = await repository.markPendingReview(id)
        if (!record) return failure('not_found', '未找到反馈记录')
        return result({ feedback: record })
      }
      const record = await repository.get(id)
      if (!record) return failure('not_found', '未找到反馈记录')
      if (endpoint === 'feedback/selected-trace') {
        if (Object.keys(body).length !== 1) return failure('invalid_request', '仅可按反馈 ID 回查已选范围')
        const archive = await readSelectedTrace(repository, record)
        return result(archive ? { feedback_id: id, status: 'archived', ...archive } : { feedback_id: id, status: 'unavailable' })
      }
      if (endpoint === 'feedback/candidate-preview' && body.draft === undefined) return result(preview(record))
      if (endpoint === 'feedback/draft-read') {
        const draft = await repository.caseDraft(id)
        return result({ draft: draft && { ...draft, conditions: sectionBody(draft.conditions, conditionsLabel),
          expected_behavior: sectionBody(draft.expected_behavior, expectationLabel) } })
      }
      if (endpoint === 'feedback/draft-save') {
        const sourceDigest = requiredString(body, 'source_digest', digest, 71)
        if (!record.turn_evidence?.length || sourceDigest !== record.source_digest) return failure('conflict', '反馈证据不可用或来源已变化')
        const draft = suggestedCase(body.case_draft)
        return await repository.saveCaseDraft(id, sourceDigest, draft)
          ? result({ feedback_id: id, saved: true }) : failure('conflict', '反馈已处理，请刷新后核对')
      }
      if (!cases) return failure('feedback_case_unavailable', '反馈用例入口尚未就绪')
      const read = (caseId: string) => readCase(record.agent_id, caseId)
      if (endpoint === 'feedback/candidate-recover') {
        const receipt = await recover(record)
        if (receipt?.ok || receipt && receipt.error.code !== 'feedback_inclusion_pending') return receipt
        if (record.state === 'accepted' && record.applied_case_id) {
          const previous = await read(record.applied_case_id)
          if (!previous.ok) return previous
          return result({ ...object(previous.value), recovered: true, written: false, case_link_kind: record.case_link_kind })
        }
        return result({ recovered: false, written: false })
      }
      if (endpoint === 'feedback/case-options') return cases('cases/list', { agent_id: record.agent_id }, signal, peer)
      if (endpoint === 'feedback/candidate-context' || endpoint === 'feedback/reject') {
        if (endpoint === 'feedback/reject' && record.state === 'pending-review') await recover(record)
        const file = await context(record.agent_id)
        if (!file.ok) return file
        const value = object(file.value)
        if (endpoint === 'feedback/reject') {
          if (value.linked_case) return failure('conflict', '该反馈已有关联用例，请先核对用例回执')
          const updated = await repository.reject(id)
          return updated ? result({ feedback: updated }) : failure('conflict', '该反馈已处理，请刷新列表')
        }
        const review = await repository.markPendingReview(id)
        if (review?.state !== 'pending-review') return failure('conflict', '该反馈已处理，请刷新列表')
        const linked = value.linked_case === undefined ? undefined : object(value.linked_case)
        if (!linked && body.case_id !== undefined) {
          const current = await read(requiredString(body, 'case_id', caseIdPattern, 128))
          if (!current.ok) return current
          const existing = object(current.value), selected = object(existing.case)
          return result({ ...value, ...preview(review), sha256: existing.sha256, original_case: selected,
            requires_input_review: false, draft: { ...selected, ...splitFeedbackExpectation(selected.expected_behavior), case_id: selected.id, fast: selected.tier === 'fast' } })
        }
        if (linked) return result({ ...value, ...preview(review), requires_input_review: false,
          draft: { case_id: linked.id, title: linked.title, scene: linked.scene, fast: linked.fast, inputs: linked.inputs,
            ...splitFeedbackExpectation(linked.expected_behavior) } })
        const { inputs, requiresInputReview } = await prepareFeedbackInputs(repository, review)
        return result({ ...value, ...preview(review), requires_input_review: requiresInputReview,
          draft: { ...object(value.draft), inputs, expected_behavior: '' } })
      }
      if (endpoint === 'feedback/candidate-preview' || endpoint === 'feedback/candidate-apply') {
        const draft = feedbackDraft(body, record)
        const kind = feedbackCaseLink(body)
        if (kind === 'amended' && !amend) return failure('feedback_case_unavailable', '用例维护入口尚未就绪')
        if (endpoint === 'feedback/candidate-preview') {
          if (record.state !== 'pending-review') return failure('conflict', '请先打开反馈进入复核')
          if (kind === 'evidence') return evidenceLink(() => read(draft.case_id), record, draft.expected_sha256)
          const file = await context(record.agent_id)
          if (!file.ok) return file
          const value = object(file.value)
          if (value.linked_case) return sameCase(object(value.linked_case), draft)
            ? result({ case: value.linked_case, sha256: value.sha256, path: value.path, diff: '', recovered: true, written: false })
            : failure('conflict', '该反馈已对应其他用例或内容，请核对当前文件')
          requireFeedbackConditions(draft)
          return kind === 'amended' ? amend!(draft, { id }, signal) : cases('cases/create-preview', draft, signal, peer)
        }
        if (body.confirm !== true) return failure('invalid_request', '请确认预览后新增用例')
        const sha256 = requiredString(body, 'expected_preview_sha256', /^[a-f0-9]{64}$/)
        const expectedBase = draft.expected_sha256
        if (expectedBase !== null && (typeof expectedBase !== 'string' || !/^[a-f0-9]{64}$/.test(expectedBase))) {
          return failure('invalid_request', 'expected_sha256 格式无效')
        }
        const intent = { caseId: draft.case_id, kind: kind ?? 'created' as const, baseSha256: expectedBase, previewSha256: sha256,
          inputSha256: caseInputDigest(record, kind === 'evidence' ? undefined : draft) }
        const receipt = await repository.applyCase(id, intent, async (locked, persist) => {
          const current = feedbackDraft(body, locked)
          const reserve = async () => {
            if (signal.aborted) throw new FeedbackError('aborted', '已取消确认反馈纳入')
            if (!await persist()) throw new FeedbackError('conflict', '反馈复核状态已变化，请重新读取')
          }
          if (kind === 'evidence') {
            const verified = await evidenceLink(() => read(current.case_id), locked, current.expected_sha256, sha256)
            if (!verified.ok) return verified
            await reserve()
            return evidenceLink(() => read(current.case_id), locked, current.expected_sha256, sha256)
          }
          const readBack = (value: JsonMap, applied?: JsonMap) => value.linked_case && value.sha256 === sha256
            && sameCase(object(value.linked_case), current)
            ? result({ ...applied, case: value.linked_case, sha256: value.sha256, path: value.path, recovered: !applied,
              written: !!applied, case_link_kind: kind })
            : failure('conflict', '无法核对已确认的用例与文件摘要，请恢复原纳入操作')
          const file = await context(locked.agent_id)
          if (!file.ok) return file
          const value = object(file.value)
          if (value.linked_case) {
            const verified = readBack(value)
            if (verified.ok) await reserve()
            return verified
          }
          if (locked.state === 'accepted') return failure('conflict', '已确认用例的来源记录已变化，请核对当前文件')
          requireFeedbackConditions(current)
          const verified = kind === 'amended' ? await amend!(current, { id }, signal) : await cases('cases/create-preview', current, signal, peer)
          if (!verified.ok) return verified
          const freshPreview = object(verified.value)
          if (freshPreview.sha256 !== sha256 || freshPreview.case && !sameCase(object(freshPreview.case), current)) {
            return failure('conflict', '预览摘要或用例内容已变化，请重新预览')
          }
          await reserve()
          const applied = kind === 'amended' ? await amend!(current, { id, expectedPreview: sha256 }, signal)
            : await cases('cases/create', { ...current, expected_preview_sha256: sha256 }, signal, peer)
          if (!applied.ok) return applied
          const saved = await context(locked.agent_id)
          return saved.ok ? readBack(object(saved.value), object(applied.value)) : saved
        })
        return receipt ?? failure('conflict', '反馈复核状态或已确认的纳入内容有变化，请核对原操作')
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
  packet: FeedbackSelection & { item?: NativeFeedbackItem }, repository: FeedbackStore | null | undefined = defaultFeedbackStore(assetRoot)) {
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
    const trace = packet.selected_trace
    const traceBody = trace?.schema_version === 1 && trace.selection_sha256 === packet.selection_sha256 && Array.isArray(trace.turns)
      && trace.turns.length === input.selected_turn_ids.length && trace.turns.every((turn, index) => turn.id === input.selected_turn_ids[index])
      ? JSON.stringify(trace) : undefined
    return await repository.receive({ ...input, turn_evidence: packet.turns, tool_evidence_digest: packet.tool_evidence_digest, user_resolution: request.user_resolution },
      traceBody && Buffer.byteLength(traceBody) <= maxFeedbackTraceBytes ? { body: traceBody, sha256: traceDigest(traceBody) } : undefined)
  } catch (error) {
    if (error instanceof FeedbackError) throw new FeedbackCaptureError(422, error.message)
    if ((error as { code?: string }).code === 'feedback_idempotency_conflict') throw new FeedbackCaptureError(409, '该原生评分已有不同的轮次回执')
    throw new FeedbackCaptureError(503, '评测反馈暂未保存，可凭原生评分版本重试')
  }
}
