import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { runInNewContext } from 'node:vm'
import { buildBusinessFeedbackClient } from '../../../packages/tooling/hep-deploy/build/business-packages.mts'
import manifest from '../../../packages/client/hep-business-feedback-client/package.json' with { type: 'json' }

const require = createRequire(new URL('../../../packages/tooling/hep-deploy/platform-support/plugin/package.json', import.meta.url))
const { build } = require('esbuild')
const program = fileURLToPath(new URL('../../../', import.meta.url))
const { outputFiles } = await buildBusinessFeedbackClient(program, options => build({ ...options, write: false }), 'client.js', manifest.name)
const browserScript = outputFiles[0].text

test('浏览器按独立包标识装载并释放两个原生反馈 slot', async () => {
  const rows = new Map(), listeners = new Map(), removed = []
  const dialog = 'conversation.input.overlay', actions = 'conversation.chat.assistant-actions'
  const slots = {
    entries: key => rows.get(key) ?? [],
    subscribe(key, listener) { listeners.set(key, listener); return () => listeners.delete(key) },
    register(row) { return () => removed.push(row.id) },
  }
  let client, cleanup
  runInNewContext(browserScript, { queueMicrotask, window: { __ModuleLoader__: {
    load({ id, factory }) {
      assert.equal(id, '@harness-engineering-platform/hep-business-feedback-client')
      client = factory(() => ({}))
    },
  } } })
  assert.deepEqual(Array.from(client.inject), ['slots', 'feedbackUi'])
  client.apply({ slots, effect(setup) { cleanup = setup() } })
  await Promise.resolve()
  assert.equal(removed.length, 0)
  for (const [key, id] of [[dialog, 'feedback-dialog'], [actions, 'feedback']]) {
    rows.set(key, [{ options: { id }, locale: 'feedback', inject: () => ({}), component: () => null }])
    listeners.get(key)()
  }
  await Promise.resolve()
  cleanup()
  assert.deepEqual(removed, ['hep-evaluation-feedback', 'feedback-dialog'])
  assert.equal(listeners.size, 0)
})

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
  let client
  const loadModule = name => name === '@deepseek-ai/dsh-client-ui-primitives' ? {} : require(name)
  const loader = { load: ({ factory }) => { client = factory(loadModule) } }
  runInNewContext(browserScript, { window: { __ModuleLoader__: loader }, queueMicrotask })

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
  const load = name => name === 'react' ? react
    : name === '@deepseek-ai/dsh-client-ui-primitives' ? { Button: 'button', Modal: 'dialog', Toast: 'output' } : require(name)
  const selectionSha = 'sha256:' + '2'.repeat(64)
  let client
  runInNewContext(browserScript, {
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
    async submit() {
      calls.push('原生评分')
      score = { messageId: target.messageId, version: 'version-1', rating: target.rating }
      native = { ...native, target: null, toast: 1 }
    },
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
