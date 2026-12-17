import assert from 'node:assert/strict'
import { webcrypto } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import vm from 'node:vm'
import test from 'node:test'

import { build, browserTestRequire } from './browser-test-runtime.mjs'

const require = browserTestRequire
const bundled = await build({ stdin: { contents: 'export { SdkDebugDialog } from "./sdk-client.tsx"; export { SdkEnrollmentForm } from "./sdk-enrollment.tsx"; export { SdkRebindForm } from "./sdk-rebind.tsx"',
  resolveDir: fileURLToPath(new URL('../src/agents/', import.meta.url)) },
  bundle: true, write: false, platform: 'node', format: 'cjs', external: ['react', 'react/jsx-runtime', '@deepseek-ai/dsh-client-ui-primitives'] })
const source = bundled.outputFiles[0].text
const version = 'experiment:EXP-sdk-demo-001'
const guide = { workspace_id: 'workspace-one', markdown: '# 接入说明\n\n通过官方 SDK 调用。', example: 'new DeepSeekHarness({ profile: "sdk" })' }
const operation = { id: 'operation-one', workspace_id: guide.workspace_id, source: version, instance_id: 'sdk-demo-sdk', status: 'completed', final_response: '已完成', session_id: 'session-one', events: [{ method: 'session.event' }] }

function ui({ stored = new Map(), intercept, active = true, initialTab = 'debug', initialInstance, selectedSource = version, enrollment, rebind } = {}) {
  const states = [], dependencies = [], cleanups = [], calls = [], timers = new Map()
  let cursor = 0, effects = [], changed = false, tree, timerId = 0
  const react = { ...require('react'),
    useState(initial) { const at = cursor++; if (!(at in states)) states[at] = initial; return [states[at], value => { const next = typeof value === 'function' ? value(states[at]) : value; if (!Object.is(next, states[at])) { states[at] = next; changed = true } }] },
    useRef(initial) { const at = cursor++; if (!(at in states)) states[at] = { current: initial }; return states[at] },
    useEffect(effect, deps) { const at = cursor++; if (!dependencies[at] || deps.some((value, index) => !Object.is(value, dependencies[at][index]))) { dependencies[at] = deps; effects.push(() => { cleanups[at]?.(); cleanups[at] = effect() }) } },
  }
  const module = { exports: {} }, localStorage = { getItem: key => stored.get(key) ?? null, setItem: (key, value) => stored.set(key, value) }
  const modal = { open: false, showModal() { this.open = true }, close() { this.open = false } }
  vm.runInNewContext(source, { module, exports: module.exports, require: name => name === 'react' ? react : name === '@deepseek-ai/dsh-client-ui-primitives' ? { MarkdownText: () => null } : require(name), localStorage, crypto: webcrypto, Uint8Array, setTimeout: callback => { const id = ++timerId; timers.set(id, callback); return id }, clearTimeout: id => timers.delete(id) })
  const props = { active, source: selectedSource, agentId: 'sdk-demo', label: 'SDK 示例', initialTab, initialInstance, onClose() { props.active = false; changed = true }, rpc: { async call(channel, endpoint, payload) {
    calls.push({ channel, endpoint, payload })
    const result = intercept?.(endpoint, payload)
    if (result !== undefined) return await result
    if (endpoint === 'agents/sdk/guide') return { ok: true, value: guide }
    if (endpoint === 'agents/sdk/list') return { ok: true, value: [] }
    if (endpoint === 'instances/list') return { ok: true, value: { instances: [] } }
    if (endpoint === 'agents/sdk/status') return { ok: true, value: { ...operation, id: payload.operation_id } }
    if (endpoint === 'agents/sdk/start') return { ok: true, value: { ...operation, id: payload.request_id, instance_id: payload.instance_id } }
    if (endpoint === 'agents/sdk/stop') return { ok: true, value: { ...operation, id: payload.operation_id, status: 'stopped' } }
    throw new Error(`Unexpected endpoint: ${endpoint}`)
  } } }
  function nodes(value) { if (!arguments.length) value = tree; if (Array.isArray(value)) return value.flatMap(item => nodes(item)); if (!value || typeof value !== 'object') return [];
    if (['SdkEnrollmentProviders', 'SdkProviderChangeActions', 'SdkBindingStatus'].includes(value.type?.name)) return nodes(value.type(value.props))
    return [value, ...nodes(value.props?.children)] }
  function text(value) { if (!arguments.length) value = tree; if (Array.isArray(value)) return value.map(item => text(item)).join(''); if (value?.type?.name === 'SdkBindingStatus') return text(value.type(value.props)); if (value && typeof value === 'object') return text(value.props?.children); return typeof value === 'boolean' ? '' : String(value ?? '') }
  function render() {
    let count = 0
    do {
      if (++count > 30) throw new Error('render loop')
      cursor = 0; effects = []; changed = false
      tree = enrollment ? module.exports.SdkEnrollmentForm({ ...props, ...enrollment }) : rebind
        ? module.exports.SdkRebindForm({ ...props, ...rebind }) : module.exports.SdkDebugDialog(props)
      if (tree.ref) tree.ref.current = modal
      effects.forEach(effect => effect())
    } while (changed)
    return tree
  }
  async function settle() { for (let index = 0; index < 8; index++) { await new Promise(resolve => setImmediate(resolve)); render() } }
  function button(name) { return nodes().find(item => item.type === 'button' && text(item) === name) }
  const input = () => nodes().find(item => item.type === 'textarea')
  function submit() { nodes().find(item => item.type === 'form').props.onSubmit({ preventDefault() {} }); render() }
  function cleanup() { cleanups.forEach(fn => fn?.()) }
  render()
  return { calls, props, render, settle, nodes, text, button, input, submit, stored, modal, timers, cleanup }
}

test('SDK调试恢复草稿和既有操作，只查询状态而不重放任务', async t => {
  const stored = new Map([[`harness-sdk:${guide.workspace_id}:${version}:`, JSON.stringify({ input: '保留的输入', instance: 'sdk-existing', operation_id: 'operation-one' })]])
  const page = ui({ stored }); t.after(page.cleanup); await page.settle()
  assert.equal(page.input().props.value, '保留的输入')
  assert.match(page.text(), /执行完成.*已完成/s)
  assert.equal(page.calls.some(item => item.endpoint === 'agents/sdk/start'), false)
  page.button('用于继续会话').props.onClick(); page.render()
  assert.equal(page.nodes().find(item => item.type === 'input' && item.props.placeholder === '留空创建新会话').props.value, 'session-one')
  assert.equal(page.calls.some(item => item.endpoint === 'agents/sdk/start'), false)
  page.button('关闭').props.onClick(); page.render()
  assert.equal(page.modal.open, false)
  assert.match(stored.get(`harness-sdk:${guide.workspace_id}:${version}:`), /保留的输入/)
})

test('只在固定 Git 提交的未登记 SDK 实例上显示登记入口，回执选中实例', async t => {
  const selectedSource = 'business:sdk-demo@' + 'a'.repeat(40)
  const ordinary = ui()
  const page = ui({ selectedSource, initialInstance: 'sdk-new' })
  const existing = ui({ selectedSource, initialInstance: 'sdk-existing', intercept(endpoint) {
    if (endpoint === 'instances/list') return { ok: true, value: { instances: [{ name: 'sdk-existing', source_id: selectedSource, profile: 'sdk' }] } }
  } })
  for (const dialog of [ordinary, page, existing]) t.after(dialog.cleanup)
  await Promise.all([ordinary.settle(), page.settle(), existing.settle()])
  assert.equal(ordinary.button('登记受控 SDK 实例'), undefined)
  assert.equal(existing.button('登记受控 SDK 实例'), undefined)
  page.button('登记受控 SDK 实例').props.onClick()
  page.render()
  const form = page.nodes().find(item => item.props?.onRegistered)
  assert.equal(form.props.name, 'sdk-new')
  assert.equal(form.props.source, selectedSource)
  form.props.onRegistered('sdk-new')
  page.render()
  assert.match(page.text(), /已登记受控 SDK 实例。仍需派发授权。/)
  assert.equal(page.nodes().find(item => item.props?.['aria-label'] === '实例名称').props.value, 'sdk-new')
  assert.equal(page.button('登记受控 SDK 实例'), undefined)
  assert.ok(page.button('启动并调试'))
})

test('受控 SDK 登记预览锁定来源与提供方，变更选择须重新预览才可登记', async t => {
  const commit = 'a'.repeat(40), selectedSource = 'business:sdk-demo@' + commit
  const digest = 'sha256:' + 'b'.repeat(64), revision = 'sha256:' + 'c'.repeat(64)
  const name = 'sdk-controlled', registered = []
  const page = ui({ selectedSource, enrollment: { name, onRegistered: value => registered.push(value), onCancel() {} }, intercept(endpoint, payload) {
    if (endpoint === 'instances/sources') return { ok: true, value: { provider_registrations: [
      { id: 'auth-one', kind: 'authentication' }, { id: 'trust-one', kind: 'identityTrust' },
      { id: 'risk-one', kind: 'riskAssessment', modes: ['sdk'] }, { id: 'policy-one', kind: 'accessAuthorization', modes: ['sdk'] },
      { id: 'web-only-policy', kind: 'accessAuthorization', modes: ['web'] },
    ] } }
    if (endpoint === 'instances/sdk-enrollment/preview') return { ok: true, value: { ...payload, source_ref: 'git:' + commit,
      source_digest: digest, provider_binding_revision: revision, preview_token: 'fixture-preview-token' } }
    if (endpoint === 'instances/sdk-enrollment/register') return { ok: true, value: {
      name, source_id: selectedSource, agent_id: 'sdk-demo', profile: 'sdk', status: 'stopped' } }
  } })
  t.after(page.cleanup)
  await page.settle()
  const change = (type, value, label) => {
    page.nodes().find(item => item.type === type && (!label || item.props['aria-label'] === label)).props.onChange({ target: { value } })
    page.render()
  }
  change('input', 'service-machine')
  change('select', 'auth-one', '身份认证服务')
  change('select', 'trust-one', '身份信任服务')
  page.submit()
  await page.settle()
  const preview = page.nodes().find(item => item.type?.name === 'SdkEnrollmentDetails')
  const previewText = page.text(preview.type(preview.props))
  assert.match(previewText, new RegExp('git:' + commit))
  assert.match(previewText, new RegExp(digest))
  assert.match(previewText, /动态风险评估服务未绑定.*动态防护策略服务未绑定/s)
  assert.ok(page.button('确认登记'))
  assert.equal(page.calls.filter(item => item.endpoint.endsWith('/register')).length, 0)
  assert.equal(page.nodes().some(item => item.type === 'option' && item.props.value === 'web-only-policy'), false)
  const initialBindings = page.calls.find(item => item.endpoint.endsWith('/preview')).payload.provider_bindings
  assert.deepEqual(JSON.parse(JSON.stringify(initialBindings)), { authentication: 'auth-one', identityTrust: 'trust-one' })
  change('select', 'risk-one', '动态风险评估服务')
  change('select', 'policy-one', '动态防护策略服务')
  assert.equal(page.button('确认登记'), undefined)
  page.submit()
  await page.settle()
  const protectedPreview = page.nodes().find(item => item.type?.name === 'SdkEnrollmentDetails')
  assert.match(page.text(protectedPreview.type(protectedPreview.props)), /动态风险评估服务risk-one.*动态防护策略服务policy-one/s)
  assert.ok(page.button('确认登记'))
  page.submit()
  await page.settle()
  assert.deepEqual(registered, [name])
  const submitted = page.calls.find(item => item.endpoint === 'instances/sdk-enrollment/register').payload
  assert.deepEqual(JSON.parse(JSON.stringify(submitted)), { name, source: selectedSource, subject_id: 'service-machine',
    provider_bindings: { authentication: 'auth-one', identityTrust: 'trust-one', riskAssessment: 'risk-one', accessAuthorization: 'policy-one' },
    preview_token: 'fixture-preview-token' })
})

test('SDK 登记只确认冻结发布组，回执用同一组集合核对', async t => {
  const commit = 'a'.repeat(40), selectedSource = 'business:sdk-demo@' + commit
  const name = 'sdk-controlled', groupIds = ['asset-read', 'case-summary']
  const cases = [
    { label: '同组不同顺序', previewIds: groupIds, receiptIds: [...groupIds].reverse(), registered: true },
    { label: '回执扩大范围', previewIds: groupIds, receiptIds: [...groupIds, 'other-group'] },
    { label: '旧回执遗漏预览组选项', previewIds: groupIds, receiptIds: undefined },
    { label: '无组选项回执可省略', previewIds: [], receiptIds: undefined, registered: true },
    { label: '预览组出现重复', previewIds: [groupIds[0], groupIds[0]], previewInvalid: true },
    { label: '预览组不是数组', previewIds: groupIds[0], previewInvalid: true },
  ]
  for (const scenario of cases) await t.test(scenario.label, async subtest => {
    const registered = []
    const page = ui({ selectedSource, enrollment: { name, onRegistered: value => registered.push(value), onCancel() {} }, intercept(endpoint, payload) {
      if (endpoint === 'instances/sources') return { ok: true, value: { provider_registrations: [
        { id: 'auth-one', kind: 'authentication' }, { id: 'trust-one', kind: 'identityTrust' },
      ] } }
      if (endpoint === 'instances/sdk-enrollment/preview') return { ok: true, value: { ...payload, source_ref: 'git:' + commit,
        source_digest: 'sha256:' + 'b'.repeat(64), provider_binding_revision: 'sha256:' + 'c'.repeat(64),
        preview_token: 'fixture-preview-token', native_mcp_group_ids: scenario.previewIds } }
      if (endpoint === 'instances/sdk-enrollment/register') return { ok: true, value: {
        name, source_id: selectedSource, agent_id: 'sdk-demo', profile: 'sdk', status: 'stopped',
        ...(scenario.receiptIds === undefined ? {} : { native_mcp_group_ids: scenario.receiptIds }) } }
    } })
    subtest.after(page.cleanup)
    await page.settle()
    page.nodes().find(item => item.type === 'input').props.onChange({ target: { value: 'service-machine' } })
    page.render()
    for (const [label, value] of [['身份认证服务', 'auth-one'], ['身份信任服务', 'trust-one']]) {
      page.nodes().find(item => item.type === 'select' && item.props['aria-label'] === label).props.onChange({ target: { value } })
      page.render()
    }
    page.submit(); await page.settle()
    if (scenario.previewInvalid) {
      assert.equal(page.button('确认登记'), undefined)
      assert.match(page.text(page.nodes().find(item => item.props.role === 'alert')), /登记预览与当前选择不一致/)
      assert.equal(page.calls.filter(item => item.endpoint.endsWith('/register')).length, 0)
      return
    }
    const preview = page.nodes().find(item => item.type?.name === 'SdkEnrollmentDetails')
    const previewText = page.text(preview.type(preview.props))
    if (scenario.previewIds.length) assert.match(previewText, /冻结来源声明的 MCP 发布组asset-read、case-summary/)
    else assert.doesNotMatch(previewText, /MCP 发布组/)
    assert.ok(page.button('确认登记'))
    page.submit(); await page.settle()
    const calls = page.calls.filter(item => item.endpoint.endsWith('/register'))
    assert.equal(calls.length, 1)
    assert.equal(calls[0].payload.preview_token, 'fixture-preview-token')
    assert.equal(Object.hasOwn(calls[0].payload, 'native_mcp_group_ids'), false)
    assert.deepEqual(registered, scenario.registered ? [name] : [])
    if (scenario.registered) return
    assert.match(page.text(page.nodes().find(item => item.props.role === 'alert')), /登记结果待核对/)
    assert.equal(page.button('查看登记预览').props.disabled, true)
    page.submit(); await page.settle()
    assert.equal(page.calls.filter(item => item.endpoint.endsWith('/register')).length, 1)
  })
})

const binding = {
  bindings: { authentication: 'auth-one', identityTrust: 'trust-one' },
  configuration_revision: 'sha256:' + 'f'.repeat(64),
  operation_id: 'previous-run',
  status: 'acknowledged',
}

test('SDK 对话以权威登记开放改绑，保存显示待核验，刷新后才显示新代次', async t => {
  const name = 'sdk-controlled', selectedSource = 'business:sdk-demo@' + 'a'.repeat(40)
  const pending = { bindings: { ...binding.bindings, accessAuthorization: 'next-policy' },
    configuration_revision: 'sha256:' + '1'.repeat(64), status: 'pending' }
  let row = { name, profile: 'sdk', source_id: selectedSource, sdk_provider_binding: binding, provider_rebind_available: false }
  const page = ui({ selectedSource, initialInstance: name, intercept(endpoint) {
    if (endpoint === 'instances/list') return { ok: true, value: { workspace_id: guide.workspace_id, instances: [row] } }
  } })
  t.after(page.cleanup)
  async function refresh() {
    page.button('刷新 SDK 绑定状态').props.onClick()
    await page.settle()
  }
  await page.settle()
  assert.match(page.text(), /已核验提供方绑定.*previous-run/s)
  assert.equal(page.button('修改 SDK 提供方绑定'), undefined)
  row = { ...row, provider_rebind_available: true }
  await refresh()
  page.button('修改 SDK 提供方绑定').props.onClick()
  page.render()
  const editor = page.nodes().find(item => item.type?.name === 'SdkRebindForm')
  assert.equal(editor.props.name, name)
  editor.props.onSaved(pending)
  page.render()
  assert.match(page.text(), /提供方绑定待下次运行核验/)
  assert.doesNotMatch(page.text(), /previous-run/)
  row = { ...row, sdk_provider_binding: { ...pending, status: 'acknowledged', operation_id: 'new-run' } }
  await refresh()
  assert.match(page.text(), /已核验提供方绑定.*new-run/s)
  assert.equal(page.calls.some(item => item.endpoint === 'agents/sdk/start'), false)
})

test('SDK 改绑要求选项与预览一致，确认只发送当前摘要', async t => {
  const name = 'sdk-controlled', saved = []
  const digest = 'sha256:' + '2'.repeat(64), revision = 'sha256:' + '3'.repeat(64)
  const page = ui({ rebind: { name, binding, onSaved(value) { saved.push(value) }, onCancel() {} }, intercept(endpoint, payload) {
    if (endpoint === 'instances/sources') return { ok: true, value: { provider_registrations: [
      { id: 'auth-one', kind: 'authentication' }, { id: 'trust-one', kind: 'identityTrust' },
      { id: 'policy-one', kind: 'accessAuthorization', modes: ['sdk'] }, { id: 'policy-web', kind: 'accessAuthorization', modes: ['web'] },
      { id: 'risk-one', kind: 'riskAssessment', modes: ['sdk'] },
    ] } }
    if (endpoint.startsWith('instances/provider-rebind/')) {
      const applied = endpoint.endsWith('/apply')
      return { ok: true, value: { name, profile: 'sdk', previousBindings: binding.bindings, bindings: payload.providerBindings,
        digest, changed: true, providerConfigSha256: revision, verification: applied ? 'pending' : 'acknowledged', status: applied ? 'pending' : 'preview' } }
    }
  } })
  t.after(page.cleanup)
  await page.settle()
  const choose = (label, value) => { page.nodes().find(item => item.type === 'select' && item.props['aria-label'] === label).props.onChange({ target: { value } }); page.render() }
  assert.equal(page.nodes().some(item => item.type === 'option' && item.props.value === 'policy-web'), false)
  choose('动态防护策略服务', 'policy-one')
  page.submit(); await page.settle()
  assert.ok(page.button('确认改绑'))
  choose('动态风险评估服务', 'risk-one')
  assert.equal(page.button('确认改绑'), undefined)
  page.submit(); await page.settle()
  const preview = page.nodes().find(item => item.type?.name === 'SdkRebindPreview')
  assert.match(page.text(preview.type(preview.props)), /待下次 SDK 运行核验.*risk-one.*policy-one/s)
  assert.equal(saved.length, 0)
  page.submit(); await page.settle()
  const providerBindings = { ...binding.bindings, riskAssessment: 'risk-one', accessAuthorization: 'policy-one' }
  const apply = page.calls.find(item => item.endpoint === 'instances/provider-rebind/apply')
  assert.deepEqual(JSON.parse(JSON.stringify(apply.payload)), { name, providerBindings, digest })
  assert.deepEqual(JSON.parse(JSON.stringify(saved)), [{ bindings: providerBindings, configuration_revision: revision, status: 'pending' }])
  assert.equal(page.calls.some(item => item.endpoint === 'agents/sdk/start'), false)
})

test('SDK启动回执丢失后不自动重放，手动确认沿用同一请求身份', async t => {
  let submissions = 0
  const page = ui({ intercept(endpoint, payload) {
    if (endpoint === 'agents/sdk/start') {
      if (++submissions === 1) return Promise.reject(new Error('transport closed'))
      return { ok: true, value: { ...operation, id: payload.request_id } }
    }
  } }); t.after(page.cleanup); await page.settle()
  page.input().props.onChange({ target: { value: '运行一次' } }); page.render(); page.submit(); await page.settle()
  assert.equal(submissions, 1)
  assert.match(page.text(), /启动回执尚未收到/)
  assert.equal(page.button('启动并调试').props.disabled, true)
  page.button('重新确认本次请求').props.onClick(); page.render(); await page.settle()
  assert.equal(submissions, 2)
  const calls = page.calls.filter(item => item.endpoint === 'agents/sdk/start')
  assert.equal(calls[0].payload.request_id, calls[1].payload.request_id)
  assert.match(page.text(), /执行完成/)
})

test('SDK工作区切换不恢复其他工作区的输入和操作', async t => {
  const stored = new Map([[`harness-sdk:old-workspace:${version}:`, JSON.stringify({ input: '旧工作区内容', instance: 'old-instance', operation_id: 'old-operation' })]])
  const page = ui({ stored }); t.after(page.cleanup); await page.settle()
  assert.equal(page.input().props.value, '')
  assert.equal(page.calls.some(item => item.endpoint === 'agents/sdk/status'), false)
  assert.doesNotMatch(page.text(), /旧工作区内容/)
})

test('SDK状态回执错版本时不恢复操作或Session，不能停止其他目标的操作', async t => {
  const stored = new Map([[`harness-sdk:${guide.workspace_id}:${version}:`, JSON.stringify({ input: '当前输入', instance: 'sdk-demo-sdk', operation_id: 'operation-one' })]])
  const page = ui({ stored, intercept(endpoint) { if (endpoint === 'agents/sdk/status') return { ok: true, value: { ...operation, source: 'experiment:EXP-other-001', final_response: '其他任务结果' } } } }); t.after(page.cleanup); await page.settle()
  assert.match(page.text(), /调试回执与当前工作区或版本不一致.*已忽略该记录/s)
  assert.doesNotMatch(page.text(), /其他任务结果/)
  assert.equal(page.button('停止并核对原执行'), undefined)
  assert.equal(page.calls.some(item => item.endpoint === 'agents/sdk/start' || item.endpoint === 'agents/sdk/stop'), false)
})

test('SDK停止调用后台停止接口，切换文档保留当前输入', async t => {
  const page = ui({ intercept(endpoint, payload) { if (endpoint === 'agents/sdk/start') return { ok: true, value: { ...operation, id: payload.request_id, status: 'running' } } } }); t.after(page.cleanup); await page.settle()
  page.input().props.onChange({ target: { value: '需要保留的输入' } }); page.render(); page.submit(); await page.settle()
  page.button('接入文档').props.onClick(); page.render()
  assert.match(page.text(), /TypeScript 示例/)
  page.button('调试').props.onClick(); page.render()
  assert.equal(page.input().props.value, '需要保留的输入')
  page.button('停止本次执行').props.onClick(); page.render(); await page.settle()
  assert.equal(page.calls.filter(item => item.endpoint === 'agents/sdk/stop').length, 1)
  assert.match(page.text(), /已停止/)
})

test('SDK结果未知提供停止核对，实例身份冲突时保留未知且不重跑', async t => {
  const stored = new Map([[`harness-sdk:${guide.workspace_id}:${version}:`, JSON.stringify({ input: '原任务', instance: 'sdk-demo-sdk', operation_id: 'operation-one' })]])
  const page = ui({ stored, intercept(endpoint) {
    if (endpoint === 'agents/sdk/status') return { ok: true, value: { ...operation, status: 'unknown', final_response: undefined } }
    if (endpoint === 'agents/sdk/stop') return { ok: false, error: { code: 'sdk_operation_failed', message: '同名实例的运行身份已变化，未停止当前实例' } }
  } }); t.after(page.cleanup); await page.settle()
  assert.ok(page.button('停止并核对原执行'))
  page.button('停止并核对原执行').props.onClick(); page.render(); await page.settle()
  assert.match(page.text(), /结果待核对.*同名实例的运行身份已变化/s)
  assert.equal(page.button('启动并调试').props.disabled, true)
  assert.equal(page.calls.some(item => item.endpoint === 'agents/sdk/start'), false)
})

test('固定实例仅显示自身历史，忽略旧草稿中的其他实例和Session', async t => {
  const fixed = 'sdk-fixed', foreign = { ...operation, id: 'foreign-operation', instance_id: 'sdk-other', session_id: 'foreign-session' }
  const stored = new Map([[`harness-sdk:${guide.workspace_id}:${version}:${fixed}`, JSON.stringify({ input: '保留测试输入', instance: foreign.instance_id, session: foreign.session_id, operation_id: foreign.id, submission: { source: version, instance_id: foreign.instance_id, request_id: foreign.id, input: '其他输入' } })]])
  const own = { ...operation, instance_id: fixed }
  const page = ui({ initialInstance: fixed, stored, intercept(endpoint) { if (endpoint === 'agents/sdk/list') return { ok: true, value: [own, foreign] } } }); t.after(page.cleanup); await page.settle()
  const instance = page.nodes().find(item => item.props?.['aria-label'] === '实例名称')
  const session = page.nodes().find(item => item.props?.['aria-label'] === '恢复 Session（可选）')
  assert.equal(instance.props.value, fixed)
  assert.equal(instance.props.disabled, true)
  assert.equal(session.props.value, '')
  assert.equal(page.input().props.value, '保留测试输入')
  assert.ok(page.button(`${fixed} · 执行完成`))
  assert.equal(page.button(`${foreign.instance_id} · 执行完成`), undefined)
  assert.equal(page.calls.some(item => item.endpoint === 'agents/sdk/status' || item.endpoint === 'agents/sdk/start'), false)
  assert.equal(JSON.parse(stored.get(`harness-sdk:${guide.workspace_id}:${version}:${fixed}`)).submission, null)
})

test('固定实例恢复回执仍核对实际instance_id，错误回执不带入Session或操作', async t => {
  const fixed = 'sdk-fixed', key = `harness-sdk:${guide.workspace_id}:${version}:${fixed}`
  const stored = new Map([[key, JSON.stringify({ input: '当前输入', instance: fixed, session: 'foreign-session', operation_id: operation.id })]])
  const page = ui({ initialInstance: fixed, stored }); t.after(page.cleanup); await page.settle()
  assert.match(page.text(), /调试回执与当前实例不一致/)
  assert.equal(page.nodes().find(item => item.props?.['aria-label'] === '恢复 Session（可选）').props.value, '')
  assert.equal(page.button('查询执行状态'), undefined)
  assert.equal(page.button('停止并核对原执行'), undefined)
  assert.equal(JSON.parse(stored.get(key)).operation_id, undefined)
})

test('切换历史或手动切换实例清除旧Session和重提请求，继续会话同步实例', async t => {
  const second = { ...operation, id: 'operation-two', instance_id: 'sdk-second', session_id: 'session-two' }
  const page = ui({ intercept(endpoint) { if (endpoint === 'agents/sdk/list') return { ok: true, value: [operation, second] } } }); t.after(page.cleanup); await page.settle()
  const session = () => page.nodes().find(item => item.props?.['aria-label'] === '恢复 Session（可选）')
  const instance = () => page.nodes().find(item => item.props?.['aria-label'] === '实例名称')
  session().props.onChange({ target: { value: 'old-session' } }); page.render()
  page.button('sdk-second · 执行完成').props.onClick(); page.render()
  assert.equal(instance().props.value, 'sdk-second')
  assert.equal(session().props.value, '')
  page.button('用于继续会话').props.onClick(); page.render()
  assert.equal(session().props.value, 'session-two')
  instance().props.onChange({ target: { value: 'sdk-third' } }); page.render()
  assert.equal(session().props.value, '')
  page.button('用于继续会话').props.onClick(); page.render()
  assert.equal(instance().props.value, 'sdk-second')
  assert.equal(session().props.value, 'session-two')
  const record = JSON.parse(page.stored.get(`harness-sdk:${guide.workspace_id}:${version}:`))
  assert.equal(record.submission, null)
  assert.equal(page.calls.some(item => item.endpoint === 'agents/sdk/start'), false)
})

test('迟到guide期间禁止编辑，恢复草稿后用户输入不会被覆盖', async t => {
  let resolveGuide
  const stored = new Map([[`harness-sdk:${guide.workspace_id}:${version}:`, JSON.stringify({ input: '保存的草稿', instance: 'sdk-demo-sdk' })]])
  const page = ui({ stored, intercept(endpoint) { if (endpoint === 'agents/sdk/guide') return new Promise(resolve => { resolveGuide = resolve }) } }); t.after(page.cleanup)
  assert.equal(page.input().props.disabled, true)
  assert.equal(page.nodes().find(item => item.props?.['aria-label'] === '恢复 Session（可选）').props.disabled, true)
  resolveGuide({ ok: true, value: guide }); await page.settle()
  assert.equal(page.input().props.value, '保存的草稿')
  assert.equal(page.input().props.disabled, false)
  page.input().props.onChange({ target: { value: '新的用户输入' } }); page.render(); await page.settle()
  assert.equal(page.input().props.value, '新的用户输入')
  assert.equal(JSON.parse(stored.get(`harness-sdk:${guide.workspace_id}:${version}:`)).input, '新的用户输入')
  assert.equal(page.calls.some(item => item.endpoint === 'agents/sdk/start'), false)
})
