import assert from 'node:assert/strict'
import { readFileSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import test from 'node:test'
import { runInNewContext } from 'node:vm'
import { temporaryDirectory } from '../../testkit/index.mts'
import { createFeedbackHandler, receiveNativeFeedback } from '../src/evaluation/feedback.ts'
import { feedbackSelectionRequest, projectFeedbackSelection, readNativeFeedback } from '../src/business-control/native-feedback.ts'

const binding = { workspaceId: 'workspace-fixture', agentId: 'agent-a', instanceId: 'agent-a-dev', runtimeGeneration: 'generation-1', sourceDigest: 'sha256:' + 'a'.repeat(64) }
const sourceId = 'business:agent-a'
const item = { messageId: 'reply-2', version: 'version-1', rating: 'negative', category: 'other', note: '正常反馈\n需要人工复核', createdAt: 1732500000000, updatedAt: 1732500001000 }

test('评测客户端随原生反馈弹窗登记和卸载，沿用该 Session 的原生控制器', async () => {
  const overlay = 'conversation.input.overlay', actions = 'conversation.chat.assistant-actions'
  const rows = new Map([[overlay, []], [actions, []]])
  const listeners = new Map()
  const notify = key => listeners.get(key)?.()
  const add = (name, entry) => { rows.get(name).push(entry); notify(name) }
  const remove = (name, entry) => { rows.set(name, rows.get(name).filter(row => row !== entry)); notify(name) }
  const slots = {
    entries: name => rows.get(name),
    subscribe(name, listener) { listeners.set(name, listener); return () => listeners.delete(name) },
    register({ name, inject, locale, ...options }, component) {
      const entry = { options, inject, locale, component }
      add(name, entry)
      return () => remove(name, entry)
    },
  }
  const require = createRequire(import.meta.url)
  const bundle = new URL('../business/feedback/client.js', import.meta.url)
  let client
  const loadModule = name => name === '@deepseek-ai/dsh-client-ui-primitives' ? {} : require(name)
  const loader = { load: ({ factory }) => { client = factory(loadModule) } }
  runInNewContext(readFileSync(bundle, 'utf8'), { window: { __ModuleLoader__: loader }, queueMicrotask })

  const state = {}, nativeSubmit = () => {}, currentFeedback = messageId => ({ messageId })
  const originalDialog = {
    options: { id: 'feedback-dialog', order: 2 }, locale: 'feedback', component: () => null,
    inject: sessionId => ({ hooks: { dialog: state }, submit: nativeSubmit, originalSessionId: sessionId }),
  }
  let dispose
  client.apply({ slots, effect: setup => { dispose = setup() } })
  add(overlay, originalDialog)
  await Promise.resolve()
  assert.deepEqual(rows.get(overlay), [originalDialog])

  const originalActions = { options: { id: 'feedback' }, locale: 'feedback', component: () => null, inject: () => ({ current: currentFeedback }) }
  add(actions, originalActions)
  await Promise.resolve()
  const extended = rows.get(overlay).find(entry => entry.options.priority === -1)
  assert.equal(extended.options.id, originalDialog.options.id)
  const session = extended.inject('session-fixture')
  assert.equal(session.originalSessionId, 'session-fixture')
  assert.equal(session.nativeState, state)
  assert.equal(session.submit, nativeSubmit)
  assert.equal(session.currentFeedback, currentFeedback)
  assert.deepEqual(rows.get(actions), [originalActions])

  remove(actions, originalActions)
  await Promise.resolve()
  assert.deepEqual(rows.get(overlay), [originalDialog])
  dispose()
})

function turn(turnNumber) {
  const seq = turnNumber * 10
  const message = (id, source, text) => ({ id, source: { kind: source }, content: [{ type: 'text', text }] })
  return [
    { type: 'turn/start', seq, data: { turn: turnNumber } },
    { type: 'user/message', seq: seq + 1, surfaceOp: 'append', data: message(`input-${turnNumber}`, 'user', '请核对示例表格') },
    { type: 'tool/call', seq: seq + 2, data: { turn: turnNumber, callId: 'tool-' + turnNumber, name: 'read-sample', arguments: '{}' } },
    { type: 'tool/result', seq: seq + 3, data: { turn: turnNumber, message: { toolCallId: 'tool-' + turnNumber, content: [{ type: 'text', text: '完成' }] } } },
    { type: 'assistant/message', seq: seq + 4, surfaceOp: 'append', data: { turn: turnNumber, message: message(`reply-${turnNumber}`, 'model', '示例表格有一行') } },
    { type: 'assistant/message', seq: seq + 5, surfaceOp: 'append', data: { turn: turnNumber, message: message(`later-${turnNumber}`, 'model', '之后的说明') } },
    { type: 'turn/end', seq: seq + 6, data: { turn: turnNumber } },
  ]
}

function fixture(t, cases) {
  const root = temporaryDirectory(t, 'hep-feedback-')
  const rows = new Map()
  const store = {
    async receive(input) {
      const previous = rows.get(input.idempotency_key)
      if (previous) {
        const { id, state, created_at, updated_at, ...prior } = previous
        if (JSON.stringify(prior) !== JSON.stringify(input)) throw Object.assign(new Error('幂等键冲突'), { code: 'feedback_idempotency_conflict' })
        return { status: 'duplicate', feedback: previous }
      }
      const timestamp = new Date().toISOString()
      const feedback = { ...input, id: 'feedback-00000000-0000-4000-8000-000000000001', state: 'received', created_at: timestamp, updated_at: timestamp }
      rows.set(input.idempotency_key, feedback)
      return { status: 'received', feedback }
    },
    async get(id) { return [...rows.values()].find(row => row.id === id) },
    async markPendingReview(id) { const row = await this.get(id); if (row?.state === 'received') row.state = 'pending-review'; return row },
    async applyCase(id, caseId, callback) {
      const row = await this.get(id)
      if (!row || row.state !== 'pending-review' && !(row.state === 'accepted' && row.applied_case_id === caseId)) return undefined
      const receipt = await callback(row)
      if (receipt.ok) Object.assign(row, { state: 'accepted', applied_case_id: caseId })
      return receipt
    },
    async list(filter = {}) { return [...rows.values()].filter(row => !filter.state || row.state === filter.state) },
  }
  const handler = createFeedbackHandler(root, store, cases), signal = new AbortController().signal
  const selection = projectFeedbackSelection([...turn(1), ...turn(2), ...turn(3)], item.messageId, 2)
  const request = feedbackSelectionRequest({ session_id: 'session-fixture', message_id: item.messageId, turn_count: 2, native_version: item.version, expected_selection_sha256: selection.selection_sha256 })
  const capture = (packet = { ...selection, item }) => receiveNativeFeedback(root, binding, sourceId, request, packet, store)
  const call = (endpoint, payload, principal = { kind: 'owner' }) => handler(endpoint, payload, signal, { principal })
  return { root, rows, capture, call, request, selection, signal }
}

test('旧回复只选同分支向前的连续完整轮次，排除锚点之后的回复及下一个轮次', t => {
  const { selection } = fixture(t)
  assert.deepEqual(selection.turns.map(value => value.id), ['turn-10', 'turn-20'])
  assert.deepEqual(selection.turns[1].replies.map(value => value.id), ['reply-2'])
  assert.equal(selection.turns[1].inputs[0].text, '请核对示例表格')
  assert.equal(selection.turns[1].tools[0].failed, false)
  assert.match(selection.tool_evidence_digest, /^sha256:[a-f0-9]{64}$/)
  assert.throws(() => projectFeedbackSelection(turn(2), item.messageId, 2), { status: 422 })
  assert.throws(() => projectFeedbackSelection(turn(2).slice(0, -1), item.messageId, 1), { status: 404 })
  assert.throws(() => projectFeedbackSelection(turn(2), 'reply-1', 1), { status: 404 })
  assert.equal(feedbackSelectionRequest({ session_id: 'session-fixture', message_id: item.messageId }).turn_count, 1)
})

test('读取原生反馈以持久化分支边界和当前原生版本为准', async t => {
  const f = fixture(t)
  let closed = 0, version = item.version
  const services = {
    persistence: { async open(id, access) {
      assert.equal(id, f.request.session_id); assert.equal(access, 'read')
      return { inheritedEventCount: 7, async read(offset) { assert.equal(offset, 7); return { events: [...turn(1), ...turn(2)] } }, async close() { closed++ } }
    } },
    feedback: { async list({ sessionId }) { assert.equal(sessionId, f.request.session_id); return { ok: true, value: { items: [{ ...item, version }] } } } },
  }
  assert.equal((await readNativeFeedback(services, f.request, f.signal)).item.version, item.version)
  version = 'version-2'
  await assert.rejects(readNativeFeedback(services, f.request, f.signal), { status: 409 })
  await assert.rejects(readNativeFeedback(services, { ...f.request, expected_selection_sha256: binding.sourceDigest }, f.signal), { status: 409 })
  assert.equal(closed, 3)
})

test('网关可信登记填入归属，重复投影只保存一条反馈并拒绝同版本不同内容', async t => {
  const f = fixture(t)
  const first = await f.capture()
  assert.equal(first.status, 'received')
  assert.equal(first.feedback.source_digest, binding.sourceDigest)
  assert.equal(first.feedback.runtime_generation, binding.runtimeGeneration)
  assert.equal(first.feedback.note, item.note)
  assert.equal((await f.capture()).status, 'duplicate')
  await assert.rejects(f.capture({ ...f.selection, item: { ...item, rating: 'positive' } }), { status: 409 })
  assert.equal(f.rows.size, 1)
})

test('公开管理 RPC 无法伪造原生回执，反馈证据只向管理身份提供', async t => {
  const f = fixture(t)
  assert.equal((await f.call('feedback/receive', { ...f.request, source_digest: binding.sourceDigest })).error.code, 'forbidden')
  assert.equal((await f.call('feedback/list', {}, { kind: 'harness-business' })).error.code, 'forbidden')
  assert.equal(f.rows.size, 0)
  assert.throws(() => feedbackSelectionRequest({ ...f.request, agent_id: 'fake' }), { status: 400 })
  await assert.rejects(f.capture({ ...f.selection, item: { ...item, note: '字'.repeat(4097) } }), { status: 422 })
  await assert.rejects(f.capture({ ...f.selection, item: { ...item, version: 'version-2' } }), { status: 409 })
  assert.equal(f.rows.size, 0)
})

test('反馈进入人工复核，候选预览显示轮次证据且不改写正式用例', async t => {
  const f = fixture(t), evaluation = join(f.root, 'evaluation.md')
  writeFileSync(evaluation, '# 现有用例')
  const { feedback } = await f.capture()
  const query = { feedback_id: feedback.id }
  assert.equal((await f.call('feedback/mark-pending-review', query)).value.feedback.state, 'pending-review')
  const preview = await f.call('feedback/candidate-preview', query)
  assert.equal(preview.value.feedback_state, 'pending-review')
  assert.equal(preview.value.candidate.rating, 'negative')
  assert.deepEqual(preview.value.candidate.turn_evidence, f.selection.turns)
  assert.equal(readFileSync(evaluation, 'utf8'), '# 现有用例')
})

test('反馈草稿独立确认预期，应用后断线重试回读同一用例', async t => {
  const sha256 = 'b'.repeat(64), path = 'agents/agent-a/evaluation.md'
  let linked, creates = 0
  const f = fixture(t, async (endpoint, data) => {
    assert.equal(data.experiment_id, sourceId)
    if (endpoint === 'cases/create-context') return { ok: true, value: { agent_id: binding.agentId, path, sha256, linked_case: linked,
      draft: { case_id: 'U-DEMO-001', scene: '演示', title: '', inputs: [''], expected_behavior: '', fast: false } } }
    if (endpoint === 'cases/create-preview') return { ok: true, value: { sha256, written: false } }
    assert.equal(endpoint, 'cases/create')
    assert.equal(data.expected_preview_sha256, sha256)
    creates++
    linked = { id: data.case_id, title: data.title, scene: data.scene, inputs: data.inputs, expected_behavior: data.expected_behavior, fast: data.fast, tier: 'full' }
    return { ok: true, value: { case: linked, sha256, path, written: true } }
  })
  const { feedback } = await f.capture()
  const request = { feedback_id: feedback.id }
  const { value } = await f.call('feedback/candidate-context', request)
  assert.equal(value.draft.expected_behavior, '')
  assert.deepEqual(value.draft.inputs, ['请核对示例表格', '请核对示例表格'])
  const body = { ...request, source_digest: binding.sourceDigest, draft: { ...value.draft, title: '演示记录', expected_behavior: '逐项核对记录。', expected_sha256: sha256 } }
  assert.equal((await f.call('feedback/candidate-preview', body)).ok, true)
  assert.equal((await f.call('feedback/candidate-apply', body)).error.code, 'invalid_request')
  const accepted = { ...body, confirm: true, expected_preview_sha256: sha256 }
  assert.equal((await f.call('feedback/candidate-apply', accepted)).value.written, true)
  assert.equal((await f.call('feedback/candidate-apply', accepted)).value.recovered, true)
  assert.equal(creates, 1)
})

test('反馈证据脱敏文本，附件仅记录类型', () => {
  const events = turn(2)
  events[1].data.content = [{ type: 'text', text: 'token=fixture-secret' }, { type: 'image' }]
  const evidence = projectFeedbackSelection(events, item.messageId, 1)
  assert.doesNotMatch(JSON.stringify(evidence), /fixture-secret/)
  assert.deepEqual(evidence.turns[0].inputs[0].other_blocks, ['image'])
  assert.equal(evidence.turns[0].inputs[0].excerpt, true)
})
