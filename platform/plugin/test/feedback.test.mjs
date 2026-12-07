import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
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
  const bundle = new URL('../business/feedback/dist/client.js', import.meta.url)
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
  assert.ok(rows.get(actions).includes(originalActions))
  assert.equal(rows.get(actions).find(entry => entry.options.id === 'hep-evaluation-feedback').inject('session-fixture').current, currentFeedback)

  remove(actions, originalActions)
  await Promise.resolve()
  assert.deepEqual(rows.get(overlay), [originalDialog])
  dispose()
})

test('原生提交后从独立面板保存所选轮次，取证与回传重试沿用一次评分', async () => {
  const target = { kind: 'message', messageId: 'reply-2', rating: 'negative' }
  let native = { target, category: null, text: '', submitting: false, failure: null, toast: 0 }, score, component
  const calls = [], dialogState = [], panelState = [], effects = []
  let slots = dialogState
  let cursor = 0, reads = 0, uploads = 0
  const react = {
    useState(initial) {
      const state = slots, index = cursor++
      if (!(index in state)) state[index] = initial
      return [state[index], value => { state[index] = typeof value === 'function' ? value(state[index]) : value }]
    },
    useRef(initial) {
      const index = cursor++
      return slots[index] ??= { current: initial }
    },
    useLayoutEffect(effect, deps) {
      const index = cursor++
      const old = slots[index]
      if (old && deps.every((value, i) => value === old.deps[i])) return
      effects.push(() => { old?.dispose?.(); slots[index] = { deps, dispose: effect() } })
    },
  }
  const require = createRequire(import.meta.url)
  const load = name => name === 'react' ? react
    : name === '@deepseek-ai/dsh-client-ui-primitives' ? { Button: 'button', Modal: 'dialog', Toast: 'output' } : require(name)
  const bundle = new URL('../business/feedback/dist/client.js', import.meta.url)
  const selectionSha = 'sha256:' + '2'.repeat(64)
  let client
  runInNewContext(readFileSync(bundle, 'utf8'), {
    window: { location: { pathname: '/agents/agent-a/instances/agent-a-dev/' }, __ModuleLoader__: { load: ({ factory }) => { client = factory(load) } } },
    queueMicrotask, AbortSignal,
    async fetch(_url, options) {
      const body = JSON.parse(options.body)
      if (body.native_version === undefined) {
        calls.push('取证')
        if (++reads === 1) return Response.json({ error: '原生会话记录暂不可读' }, { status: 503 })
        return Response.json({ selection_sha256: selectionSha, turns: [] })
      }
      calls.push('回传')
      assert.deepEqual(body, { session_id: 'session-fixture', message_id: 'reply-2', turn_count: 1, native_version: 'version-1', expected_selection_sha256: selectionSha })
      if (++uploads === 1) return Response.json({ error: '评测反馈存储暂不可用' }, { status: 503 })
      return Response.json({ status: 'duplicate', feedback_id: 'feedback-test', native_version: body.native_version })
    },
  })
  const props = {
    sessionId: 'session-fixture', useDialog: choose => choose(native), nativeState: { getSnapshot: () => native },
    currentFeedback: () => score, t: key => key, dismiss: () => {},
    async submit() { calls.push('原生评分'); score = { ...item }; native = { ...native, target: null, toast: 1 } },
  }
  const NativeDialog = () => null
  const entry = id => ({ options: { id }, locale: 'feedback', component: NativeDialog,
    inject: () => id === 'feedback' ? { current: props.currentFeedback } : { hooks: { dialog: props.nativeState } } })
  client.apply({ effect: prepare => prepare(), slots: {
    entries: name => [entry(name === 'conversation.input.overlay' ? 'feedback-dialog' : 'feedback')],
    subscribe: () => () => {}, register: (options, render) => { if (options.id === 'feedback-dialog') component = render(props).type; return () => {} },
  } })
  await Promise.resolve()
  function render(state, renderComponent) {
    cursor = 0
    slots = state
    const node = renderComponent()
    effects.splice(0).forEach(effect => effect())
    return node
  }
  const renderDialog = () => render(dialogState, () => component({ ...props, NativeDialog })).props.children
  function renderPanel() {
    const panel = renderDialog()[1]
    return render(panelState, () => panel.type(panel.props))
  }
  async function retry() {
    const [fields] = renderPanel().props.children
    const button = fields.type(fields.props).props.children.at(-1)
    assert.equal(button.props.children, '重试保存')
    button.props.onClick()
    await new Promise(resolve => setImmediate(resolve))
  }
  assert.equal(renderDialog()[1], null)
  await renderDialog()[0].props.submit()
  assert.deepEqual(calls, ['原生评分'])
  assert.equal(renderPanel().props.title, '评测反馈')
  renderPanel().props.footer.props.onClick()
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(calls, ['原生评分', '取证'])
  await retry()
  assert.deepEqual(calls, ['原生评分', '取证', '取证', '回传'])
  await retry()
  assert.deepEqual(calls, ['原生评分', '取证', '取证', '回传', '回传'])
  assert.equal(renderDialog()[1], null)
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

function fixture(t, cases, amend) {
  const root = temporaryDirectory(t, 'hep-feedback-')
  const rows = new Map()
  const drafts = new Map()
  const archives = new Map()
  const intents = new Map()
  const store = {
    async receive(input, archive) {
      const previous = rows.get(input.idempotency_key)
      if (previous) {
        const { id, state, created_at, updated_at, ...prior } = previous
        if (JSON.stringify(prior) !== JSON.stringify(input)) throw Object.assign(new Error('幂等键冲突'), { code: 'feedback_idempotency_conflict' })
        return { status: 'duplicate', feedback: previous }
      }
      const timestamp = new Date().toISOString()
      const feedback = { ...input, id: 'feedback-00000000-0000-4000-8000-000000000001', state: 'received', created_at: timestamp, updated_at: timestamp }
      rows.set(input.idempotency_key, feedback)
      if (archive) archives.set(feedback.id, archive)
      return { status: 'received', feedback }
    },
    async get(id) { return [...rows.values()].find(row => row.id === id) },
    async remove(id, checkCase) {
      const row = await this.get(id)
      if (!row) return 'missing'
      if (row.applied_case_id) return 'linked'
      if (intents.has(id)) return 'in-flight'
      await checkCase(row)
      rows.delete(row.idempotency_key)
      drafts.delete(id)
      archives.delete(id)
      return 'deleted'
    },
    async trace(id) { return archives.get(id) },
    async markPendingReview(id) { const row = await this.get(id); if (row?.state === 'received') row.state = 'pending-review'; return row },
    async caseInclusion(id) { return intents.get(id) },
    async applyCase(id, intent, callback) {
      const row = await this.get(id)
      const { caseId, kind } = intent
      const linkKind = kind === 'created' ? undefined : kind
      if (!row || row.state !== 'pending-review' && !(row.state === 'accepted' && row.applied_case_id === caseId && row.case_link_kind === linkKind)) return undefined
      const prior = intents.get(id)
      if (prior && JSON.stringify({ ...prior, baseSha256: intent.baseSha256 }) !== JSON.stringify(intent)) return undefined
      const receipt = await callback(row, async () => { intents.set(id, prior ?? intent); return true })
      if (receipt.ok) Object.assign(row, { state: 'accepted', applied_case_id: caseId, case_link_kind: linkKind })
      return receipt
    },
    async list(filter = {}) {
      const { feedback_id, case_id, case_association, after, limit, ...fields } = filter
      const sorted = [...rows.values()].reverse()
      const start = after ? sorted.findIndex(row => row.id === after) + 1 : 0
      return sorted.slice(start).filter(row => Object.entries(fields).every(([field, value]) => value === undefined || row[field] === value)
        && (!feedback_id || row.id === feedback_id) && (!case_id || row.applied_case_id === case_id)
        && (!case_association || Boolean(row.applied_case_id) === (case_association === 'linked'))).slice(0, limit ?? 100)
    },
    async instances(agentId) { return [...new Set([...rows.values()].filter(row => row.agent_id === agentId).map(row => row.instance_id))] },
    async caseDraft(id) { return drafts.get(id) },
    async saveCaseDraft(id, digest, draft) {
      const row = await this.get(id)
      if (row?.source_digest !== digest || !['received', 'pending-review'].includes(row?.state)) return false
      drafts.set(id, draft)
      return true
    },
  }
  const handler = createFeedbackHandler(root, store, cases, amend), signal = new AbortController().signal
  const selection = projectFeedbackSelection([...turn(1), ...turn(2), ...turn(3)], item.messageId, 2)
  const request = feedbackSelectionRequest({ session_id: 'session-fixture', message_id: item.messageId, turn_count: 2, native_version: item.version, expected_selection_sha256: selection.selection_sha256 })
  const capture = (packet = { ...selection, item }, captureRequest = request, selectedSource = sourceId) => receiveNativeFeedback(root, binding, selectedSource, captureRequest, packet, store)
  const call = (endpoint, payload, principal = { kind: 'owner' }) => handler(endpoint, payload, signal, { principal })
  return { root, rows, capture, call, request, selection, signal, archives, drafts }
}

test('删除反馈要求管理身份和确认，并保护已经写入文件的用例来源', async t => {
  let linkedCase
  const f = fixture(t, async endpoint => {
    assert.equal(endpoint, 'cases/create-context')
    return { ok: true, value: { linked_case: linkedCase } }
  })
  const { feedback } = await f.capture()
  const payload = { feedback_id: feedback.id, confirm: true }
  assert.equal((await f.call('feedback/delete', payload, { kind: 'business' })).error.code, 'forbidden')
  assert.equal((await f.call('feedback/delete', { feedback_id: feedback.id })).error.code, 'invalid_request')
  await f.call('feedback/mark-pending-review', { feedback_id: feedback.id })
  linkedCase = { id: 'U-RELATED' }
  assert.equal((await f.call('feedback/delete', payload)).error.code, 'conflict')
  linkedCase = undefined
  assert.deepEqual(await f.call('feedback/delete', payload), { ok: true, value: { deleted: true } })
  assert.deepEqual(await f.call('feedback/delete', payload), { ok: true, value: { deleted: true } })
  assert.equal((await f.call('feedback/selected-trace', { feedback_id: feedback.id })).error.code, 'not_found')
})

test('原生反馈登记实际固定变体，拒绝草稿或其他智能体来源', async t => {
  const { capture } = fixture(t)
  const draft = `${sourceId}/variants/VAR-sample`, fixed = `${draft}@${'a'.repeat(40)}`
  await assert.rejects(capture(undefined, undefined, draft), { status: 422 })
  await assert.rejects(capture(undefined, undefined, fixed.replace('agent-a', 'agent-b')), { status: 422 })
  assert.equal((await capture(undefined, undefined, fixed)).feedback.source_id, fixed)
})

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

test('仅管理方可按反馈 ID 读取封存原生轨迹，截止被评回复并校验摘要', async t => {
  const f = fixture(t)
  const events = [...turn(1), ...turn(2), ...turn(3)]
  const selection = projectFeedbackSelection(events, item.messageId, 2, true)
  const { feedback } = await f.capture({ ...selection, item })
  const args = { feedback_id: feedback.id }
  assert.equal((await f.call('feedback/selected-trace', args, { kind: 'agent' })).error.code, 'forbidden')
  assert.equal((await f.call('feedback/selected-trace', { ...args, session_id: 'other-session' })).error.code, 'invalid_request')
  const { value } = await f.call('feedback/selected-trace', args)
  assert.equal(value.status, 'archived')
  assert.match(value.trace_sha256, /^sha256:[a-f0-9]{64}$/)
  assert.deepEqual(value.trace.turns.map(turn => turn.id), ['turn-10', 'turn-20'])
  assert.equal(value.trace.turns[1].events.at(-1).id, item.messageId)
  assert.doesNotMatch(JSON.stringify(value), /later-2|reply-3/)
  assert.equal(JSON.stringify(await f.call('feedback/list', {})).includes('selected_trace'), false)
  const archive = f.archives.get(feedback.id)
  const original = archive.body
  archive.body += '\n'
  assert.equal((await f.call('feedback/selected-trace', args)).error.code, 'source_unavailable')
  const wrongAnchor = JSON.parse(original)
  wrongAnchor.turns.at(-1).events.at(-1).id = 'later-2'
  archive.body = JSON.stringify(wrongAnchor)
  archive.sha256 = 'sha256:' + createHash('sha256').update(archive.body).digest('hex')
  assert.match((await f.call('feedback/selected-trace', args)).error.message, /被评回复/)
  archive.body = original + ' '.repeat(96 * 1024)
  archive.sha256 = 'sha256:' + createHash('sha256').update(archive.body).digest('hex')
  assert.match((await f.call('feedback/selected-trace', args)).error.message, /大小/)
  f.archives.delete(feedback.id)
  assert.equal((await f.call('feedback/selected-trace', args)).value.status, 'unavailable')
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
  await assert.rejects(readNativeFeedback({ ...services, feedback: {} }, f.request, f.signal), { status: 503 })
  await assert.rejects(readNativeFeedback({ ...services, feedback: { list: async () => ({ ok: true, value: [] }) } }, f.request, f.signal), { status: 503 })
  await assert.rejects(readNativeFeedback({ ...services, feedback: { list: async () => { throw new Error('暂不可用') } } }, f.request, f.signal), { status: 503 })
  assert.equal(closed, 5)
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
  assert.equal(preview.value.candidate.session_id, f.request.session_id)
  assert.equal(preview.value.candidate.message_id, item.messageId)
  assert.equal(preview.value.candidate.native_version, item.version)
  assert.deepEqual(preview.value.candidate.selected_turn_ids, f.selection.turns.map(turn => turn.id))
  assert.deepEqual(preview.value.candidate.turn_evidence, f.selection.turns)
  assert.equal(readFileSync(evaluation, 'utf8'), '# 现有用例')
})

test('反馈按智能体翻页，历史详情与用例回链不依赖当前页', async t => {
  const f = fixture(t)
  const { feedback: oldest } = await f.capture()
  Object.assign(oldest, { state: 'accepted', applied_case_id: 'U-DEMO-001' })
  const newer = { ...oldest, id: 'feedback-00000000-0000-4000-8000-000000000002', state: 'received', applied_case_id: undefined }
  f.rows.set('newer', newer)
  const query = { agent_id: binding.agentId, limit: 1, include_instances: true }
  const { value: first } = await f.call('feedback/list', query)
  assert.deepEqual(first.items.map(row => row.id), [newer.id])
  assert.equal(first.next, newer.id)
  assert.deepEqual(first.instances, [binding.instanceId])
  const { value: second } = await f.call('feedback/list', { ...query, after: first.next })
  assert.deepEqual(second.items.map(row => row.id), [oldest.id])
  assert.equal(second.next, undefined)
  const linked = (await f.call('feedback/list', { ...query, case_association: 'linked' })).value
  assert.deepEqual(linked.items.map(row => row.id), [oldest.id])
  assert.equal(linked.next, undefined)
  assert.deepEqual((await f.call('feedback/list', { ...query, case_association: 'unlinked' })).value.items.map(row => row.id), [newer.id])
  for (const invalid of ['accepted', '', null, false]) {
    assert.equal((await f.call('feedback/list', { ...query, case_association: invalid })).error.code, 'invalid_request')
  }
  for (const lookup of [{ feedback_id: oldest.id }, { case_id: 'U-DEMO-001' }]) {
    const { value } = await f.call('feedback/list', { ...query, ...lookup })
    assert.deepEqual(value.items.map(row => row.id), [oldest.id])
    assert.equal(value.items[0].turn_evidence, undefined)
    assert.deepEqual((await f.call('feedback/list', { ...query, ...lookup, agent_id: 'agent-b' })).value.items, [])
  }
  assert.equal((await f.call('feedback/list', { ...query, limit: 101 })).error.code, 'invalid_request')
})

test('助手提炼只保存可编辑候选，校验来源且不修改正式用例', async t => {
  const f = fixture(t, () => { throw new Error('助手候选不得调用用例写入口') })
  const { feedback } = await f.capture()
  const draft = { title: '模拟台账核对', conditions: '保留固定样例数据', inputs: ['读取示例台账'],
    expected_behavior: '返回条目数量和核对依据。', basis: '所选轮次包含工具读取回执。' }
  const body = { feedback_id: feedback.id, source_digest: binding.sourceDigest, case_draft: draft }
  assert.equal((await f.call('feedback/draft-save', { ...body, source_digest: 'sha256:' + 'b'.repeat(64) })).error.code, 'conflict')
  assert.equal((await f.call('feedback/draft-save', { ...body, case_draft: { ...draft, expected_behavior: ' ' } })).error.code, 'invalid_request')
  assert.equal((await f.call('feedback/draft-save', body, { kind: 'harness-business' })).error.code, 'forbidden')
  const titled = { ...draft, conditions: `复测条件\r\n\r\n${draft.conditions}`, expected_behavior: `**预期行为**\n\n${draft.expected_behavior}` }
  assert.equal((await f.call('feedback/draft-save', { ...body, case_draft: { ...titled, conditions: '复测条件' } })).error.code, 'invalid_request')
  assert.equal((await f.call('feedback/draft-save', { ...body, case_draft: titled })).value.saved, true)
  assert.deepEqual(f.drafts.get(feedback.id), draft)
  f.drafts.set(feedback.id, titled)
  assert.deepEqual((await f.call('feedback/draft-read', { feedback_id: feedback.id })).value.draft, draft)
  assert.equal(feedback.state, 'received')
  assert.equal(feedback.applied_case_id, undefined)
})

test('已有用例证据关联只读正文，陈旧预览需复核且重复关联返回同一回执', async t => {
  const caseId = 'U-DEMO-001', expected = 'a'.repeat(64)
  let revision = expected
  const target = { id: caseId, title: '模拟台账核对', scene: '台账', inputs: ['读取示例台账'], expected_behavior: '展示固定数量。', tier: 'full' }
  const f = fixture(t, async (endpoint, data) => {
    if (endpoint === 'cases/create-context') return { ok: true, value: { agent_id: binding.agentId } }
    assert.equal(endpoint, 'cases/read')
    assert.equal(data.case_id, caseId)
    assert.equal(data.experiment_id, sourceId)
    return { ok: true, value: { case: target, sha256: revision } }
  })
  const { feedback } = await f.capture()
  const query = { feedback_id: feedback.id, case_id: caseId }
  const context = (await f.call('feedback/candidate-context', query)).value
  assert.deepEqual(context.original_case, target)
  const body = { feedback_id: feedback.id, source_digest: binding.sourceDigest, case_link_kind: 'evidence',
    draft: { ...context.draft, expected_sha256: expected } }
  assert.equal((await f.call('feedback/candidate-preview', body)).value.written, false)
  revision = 'b'.repeat(64)
  const confirmed = { ...body, confirm: true, expected_preview_sha256: expected }
  assert.equal((await f.call('feedback/candidate-apply', confirmed)).error.code, 'conflict')
  assert.equal(feedback.applied_case_id, undefined)
  revision = expected
  const accepted = await f.call('feedback/candidate-apply', confirmed)
  assert.equal(accepted.value.written, false)
  assert.equal(feedback.case_link_kind, 'evidence')
  assert.equal(feedback.applied_case_id, caseId)
  assert.equal((await f.call('feedback/candidate-apply', confirmed)).value.recovered, true)
})

test('反馈用例确认时需要复测条件，应用后断线重试回读同一用例', async t => {
  const sha256 = 'b'.repeat(64), path = 'agents/agent-a/evaluation.md'
  const expected = '复测条件\n\n示例表格固定为一行。\n\n预期行为\n\n逐项核对记录。'
  let linked, creates = 0, failReadback = false
  const f = fixture(t, async (endpoint, data) => {
    assert.equal(data.experiment_id, sourceId)
    if (endpoint === 'cases/create-context' && failReadback) {
      failReadback = false
      return { ok: false, error: { code: 'aborted', message: '响应中断' } }
    }
    if (endpoint === 'cases/create-context') return { ok: true, value: { agent_id: binding.agentId, path, sha256, linked_case: linked,
      draft: { case_id: 'U-DEMO-001', scene: '演示', title: '', inputs: [''], expected_behavior: '', fast: false } } }
    assert.equal(data.expected_behavior, expected)
    if (endpoint === 'cases/create-preview') return { ok: true, value: { sha256, written: false } }
    assert.equal(endpoint, 'cases/create')
    assert.equal(data.expected_preview_sha256, sha256)
    creates++
    linked = { id: data.case_id, title: data.title, scene: data.scene, inputs: data.inputs, expected_behavior: data.expected_behavior, fast: data.fast, tier: 'full' }
    failReadback = true
    return { ok: true, value: { case: linked, sha256, path, written: true } }
  })
  const { feedback } = await f.capture()
  const request = { feedback_id: feedback.id }
  const { value } = await f.call('feedback/candidate-context', request)
  assert.equal(value.draft.expected_behavior, '')
  assert.deepEqual(value.draft.inputs, ['请核对示例表格', '请核对示例表格'])
  assert.equal(value.requires_input_review, false)
  const body = { ...request, source_digest: binding.sourceDigest, draft: { ...value.draft, title: '演示记录',
    conditions: ' 复测条件\n\n示例表格固定为一行。 ', expected_behavior: '## 预期行为\n\n逐项核对记录。', expected_sha256: sha256 } }
  const withoutConditions = { ...body, draft: { ...body.draft, conditions: ' \n ' } }
  assert.match((await f.call('feedback/candidate-preview', withoutConditions)).error.message, /填写复测条件/)
  assert.equal((await f.call('feedback/candidate-apply', { ...withoutConditions, confirm: true, expected_preview_sha256: sha256 })).error.code, 'invalid_request')
  assert.equal(creates, 0)
  assert.equal((await f.call('feedback/candidate-preview', body)).ok, true)
  assert.equal((await f.call('feedback/candidate-apply', body)).error.code, 'invalid_request')
  const accepted = { ...body, confirm: true, expected_preview_sha256: sha256 }
  assert.equal((await f.call('feedback/candidate-apply', accepted)).error.code, 'aborted')
  assert.equal(feedback.state, 'pending-review')
  assert.equal((await f.call('feedback/delete', { ...request, confirm: true })).error.code, 'conflict')
  const changed = { ...accepted, draft: { ...accepted.draft, title: '另一份草稿' } }
  assert.equal((await f.call('feedback/candidate-apply', changed)).error.code, 'conflict')
  assert.equal((await f.call('feedback/candidate-apply', accepted)).value.recovered, true)
  assert.equal(feedback.state, 'accepted')
  const legacy = { ...accepted, draft: { ...accepted.draft, conditions: undefined, expected_behavior: expected } }
  assert.equal((await f.call('feedback/candidate-apply', legacy)).value.recovered, true)
  linked.expected_behavior = `复测条件\n\n${expected}`
  assert.equal((await f.call('feedback/candidate-apply', accepted)).value.recovered, true)
  assert.equal(creates, 1)
})

test('反馈草稿使用摘要验证无损的完整归档文本，保留无法恢复的原轮次位置', async t => {
  const long = '请核对示例表格，以下为完整说明。' + ' 示例条件'.repeat(410)
  const cases = [
    { label: '同摘要的长文本', content: [{ type: 'text', text: long }], archive: true, expected: long },
    { label: '旧反馈缺少归档', content: [{ type: 'text', text: long }], archive: false, expected: '' },
    { label: '损坏归档保留待补输入并拒绝取证', content: [{ type: 'text', text: long }], archive: true, corrupt: true, expected: '' },
    { label: '脱敏内容不能当作输入原文', content: [{ type: 'text', text: '示例连接配置 password=mock-only-value' }], archive: true, expected: '' },
    { label: '附件即使同轮有文字也需要补齐', content: [{ type: 'text', text: '请参考附件' }, { type: 'image' }], archive: true, expected: '' },
    { label: '附件占据一轮且不压缩后续轮次', content: [{ type: 'image' }], archive: true, expected: '' },
  ]
  for (const itemCase of cases) await t.test(itemCase.label, async subtest => {
    const f = fixture(subtest, async endpoint => {
      assert.equal(endpoint, 'cases/create-context')
      return { ok: true, value: { agent_id: binding.agentId, draft: { case_id: 'U-DEMO-001', scene: '演示' } } }
    })
    const first = turn(1)
    first[1].data.content = itemCase.content
    const selection = projectFeedbackSelection([...first, ...turn(2)], item.messageId, 2, itemCase.archive)
    const { feedback } = await f.capture({ ...selection, item }, { ...f.request, expected_selection_sha256: selection.selection_sha256 })
    const args = { feedback_id: feedback.id }
    if (itemCase.corrupt) {
      f.archives.get(feedback.id).body += '\n'
      assert.equal((await f.call('feedback/selected-trace', args)).error.code, 'source_unavailable')
    }
    const context = await f.call('feedback/candidate-context', args)
    assert.equal(context.ok, true, JSON.stringify(context))
    assert.deepEqual(context.value.draft.inputs, [itemCase.expected, '请核对示例表格'])
    assert.equal(context.value.requires_input_review, !itemCase.expected)
  })
})

test('反馈补充已有用例回填已有复测条件并共同预览、确认', async t => {
  const caseId = 'U-DEMO-001', sha256 = 'b'.repeat(64)
  const existing = { id: caseId, title: '核对台账', scene: '台账', inputs: ['读取示例台账'], fast: false, tier: 'full',
    expected_behavior: '复测条件\n\n复测条件\n\n台账固定为一行。\n\n预期行为\n\n说明条目数。' }
  let linked, updates = 0
  const f = fixture(t, async endpoint => {
    if (endpoint === 'cases/read') return { ok: true, value: { case: existing, sha256 } }
    assert.equal(endpoint, 'cases/create-context')
    return { ok: true, value: { agent_id: binding.agentId, sha256, linked_case: linked } }
  }, async (data, source) => {
    assert.equal(data.expected_behavior, '复测条件\n\n台账固定为一行。\n\n预期行为\n\n说明条目数和来源。')
    const proposed = { ...existing, expected_behavior: data.expected_behavior }
    if (!source.expectedPreview) return { ok: true, value: { case: proposed, sha256, written: false } }
    assert.equal(source.expectedPreview, sha256)
    updates++
    linked = proposed
    return { ok: true, value: { case: linked, sha256, written: true } }
  })
  const { feedback } = await f.capture()
  const context = (await f.call('feedback/candidate-context', { feedback_id: feedback.id, case_id: caseId })).value
  assert.equal(context.draft.conditions, '台账固定为一行。')
  assert.equal(context.draft.expected_behavior, '说明条目数。')
  assert.deepEqual(context.original_case, existing)
  const body = { feedback_id: feedback.id, source_digest: binding.sourceDigest, case_link_kind: 'amended',
    draft: { ...context.draft, expected_behavior: '说明条目数和来源。', expected_sha256: sha256 } }
  const without = { ...body, draft: { ...body.draft, conditions: undefined } }
  assert.equal((await f.call('feedback/candidate-preview', without)).error.code, 'invalid_request')
  assert.equal((await f.call('feedback/candidate-preview', body)).value.written, false)
  const moved = { ...body, draft: { ...body.draft, scene: '其他场景' }, confirm: true, expected_preview_sha256: sha256 }
  assert.equal((await f.call('feedback/candidate-apply', moved)).error.code, 'conflict')
  assert.equal(updates, 0)
  assert.equal((await f.call('feedback/candidate-apply', { ...body, confirm: true, expected_preview_sha256: sha256 })).value.written, true)
  assert.equal((await f.call('feedback/candidate-apply', { ...body, confirm: true, expected_preview_sha256: sha256 })).value.recovered, true)
  assert.equal(updates, 1)
})

test('反馈证据脱敏文本，附件仅记录类型', () => {
  const events = turn(2)
  events[1].data.content = [{ type: 'text', text: 'token=fixture-secret' }, { type: 'image', url: 'figure-secret' }]
  const evidence = projectFeedbackSelection(events, item.messageId, 1, true)
  assert.doesNotMatch(JSON.stringify(evidence), /fixture-secret|figure-secret/)
  assert.deepEqual(evidence.turns[0].inputs[0].other_blocks, ['image'])
  assert.equal(evidence.turns[0].inputs[0].excerpt, true)
  assert.deepEqual(evidence.selected_trace.turns[0].events[1].other_blocks, ['image'])
  events[1].data.content = [{ type: 'text', text: 'x'.repeat(100_000) }]
  const large = projectFeedbackSelection(events, item.messageId, 1, true)
  assert.equal(large.selected_trace, undefined)
  assert.ok(large.turns[0].inputs[0].excerpt, '原始证据过大时仍可保留反馈摘要')
})
