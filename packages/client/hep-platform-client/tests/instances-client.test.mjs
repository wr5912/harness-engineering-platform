import assert from 'node:assert/strict'
import vm from 'node:vm'
import test from 'node:test'

import { build, browserTestRequire } from './browser-test-runtime.mjs'

const require = browserTestRequire
const source = (await build({ entryPoints: [new URL('../src/instances/client.tsx', import.meta.url).pathname], bundle: true, write: false, platform: 'node', format: 'cjs', external: ['react', 'react-dom', 'react/jsx-runtime', '@deepseek-ai/dsh-client-ui-primitives'] })).outputFiles[0].text

const defaultModel = { provider: 'provider-a', model: 'base-model' }
const alternateModel = { provider: 'provider-a', model: 'variant-model' }
const previewHash = 'a'.repeat(64)
const assetDigest = 'sha256:' + 'b'.repeat(64), generationDigest = 'sha256:' + 'c'.repeat(64)
const modelList = { catalog: { groups: [{ id: 'provider-a', name: '模型服务 A', models: [{ id: 'base-model', name: '基础模型' }, { id: 'variant-model', name: '变体模型' }] }, { id: 'provider-b', name: '模型服务 B', models: [{ id: 'other-model', name: '其他模型' }] }] }, business_allowed: [defaultModel, alternateModel, { provider: 'provider-b', model: 'other-model' }], business_default: defaultModel }

function page({ instances = [{ name: 'basic-instance', agent_id: 'basic-agent', state: 'running', source_id: 'experiment:EXP-basic-001', port: 3084, model_policy: { default: defaultModel } }], respond, target, browser, storage = new Map(), updateDomains = ['instances'], timers } = {}) {
  const states = [], dependencies = [], cleanups = [], calls = [], copied = [], navigations = [], timeoutDurations = []
  let cursor = 0, effects = [], changed = false, tree, listener
  const react = { ...require('react'),
    useState(initial) { const at = cursor++; if (!(at in states)) states[at] = initial; return [states[at], value => { const next = typeof value === 'function' ? value(states[at]) : value; if (!Object.is(next, states[at])) { states[at] = next; changed = true } }] },
    useRef(initial) { const at = cursor++; if (!(at in states)) states[at] = { current: initial }; return states[at] },
    useMemo(factory, deps) { const at = cursor++; if (!dependencies[at] || deps.some((value, index) => !Object.is(value, dependencies[at][index]))) { dependencies[at] = deps; states[at] = factory() } return states[at] },
    useEffect(effect, deps) { const at = cursor++; if (!dependencies[at] || deps.some((value, index) => !Object.is(value, dependencies[at][index]))) { dependencies[at] = deps; effects.push(() => { cleanups[at]?.(); cleanups[at] = effect() }) } },
  }
  const module = { exports: {} }
  // 回执轮询可以快进。页面读取期限保持真实时长，超时用例通过注入的时钟触发。
  const schedule = timers?.setTimeout ?? ((callback, duration) => duration === 1_000
    ? setTimeout(callback, 0) : setTimeout(callback, duration).unref())
  const cancel = timers?.clearTimeout ?? clearTimeout
  vm.runInNewContext(source, { module, exports: module.exports, URL, AbortController, sessionStorage: { getItem: key => storage.get(key) ?? null, setItem: (key, value) => storage.set(key, value) }, setTimeout: (callback, duration) => { timeoutDurations.push(duration); return schedule(callback, duration) }, clearTimeout: cancel, require: name => name === 'react' ? react : name === '@deepseek-ai/dsh-client-ui-primitives' ? { Modal: () => null, Tooltip: ({ children }) => children } : require(name), window: { location: { hostname: '127.0.0.1' }, ...browser?.window }, ...(browser ? { document: browser.document, HTMLElement: class {} } : {}), navigator: { clipboard: { async writeText(value) { copied.push(value) } } } })
  const props = {
    target,
    onNavigate(target) { navigations.push(target) },
    updates: { subscribe(fn) { listener = fn; return () => { listener = undefined } }, getSnapshot: () => ({ domains: updateDomains }) },
    rpc: { async call(_channel, endpoint, payload) {
      calls.push({ endpoint, payload })
      const result = await respond?.(endpoint, payload)
      if (endpoint === 'instances/start-operation') {
        if (result && (!result.ok || result.value?.state)) return result
        return { ok: true, value: { operation_id: payload.operation_id, name: payload.name, operation: payload.operation,
          state: 'responded', result: result?.value ?? { ...payload, ok: true } } }
      }
      if (result !== undefined) return result
      if (endpoint === 'instances/list') return { ok: true, value: { instances, workspace_id: 'fixture-workspace' } }
      if (endpoint === 'instances/runtime-images/readiness') return { ok: true, value: { state: 'ready' } }
      if (endpoint === 'instances/sources') return { ok: true, value: { business_gateway_available: true, sources: [
        { source_id: 'experiment:EXP-basic-001', experiment_id: 'EXP-basic-001', agent_id: 'basic-agent', selectable: true, reason: '已登记' },
        { source_id: 'experiment:EXP-other-002', experiment_id: 'EXP-other-002', agent_id: 'other-agent', selectable: true, reason: '已登记' },
      ] } }
      if (endpoint === 'agents/identity') return { ok: true, value: { agents: [{ id: 'basic-agent', name: '基础助手' }, { id: 'other-agent', name: '其他助手' }, { id: 'empty-agent', name: '无版本助手' }] } }
      if (endpoint === 'agents/runs/index') return { ok: true, value: { experiments: payload.agent_id === 'basic-agent' ? [{ experiment_id: 'EXP-basic-001', runs: [{ run_id: 'run-00000000-0000-4000-8000-000000000001', status: 'completed', created_at: '2026-10-21T01:00:00.000Z', title: '基础能力验证', case_scope: '3 项已选用例', case_counts: { total: 3, passed: 1, failed: 1, inconclusive: 1, mixed: 0, pending: 0 }, effective_verdict: 'failed' }] }] : [{ experiment_id: 'EXP-other-002', runs: [] }] } }
      if (endpoint === 'models/list') return { ok: true, value: modelList }
      if (endpoint === 'instances/detail') return { ok: true, value: { instance: instances.find(item => item.name === payload.name), runs: [{ id: `run-${payload.name}`, path: `runs/run-${payload.name}` }], session_scope: { home_volume: `${payload.name}-home`, preserved: true, note: '会话保存在独立 HOME 中。' } } }
      if (endpoint === 'instances/logs') return { ok: true, value: { logs: `${payload.name}: runtime ready` } }
      if (endpoint === 'instances/url') return { ok: true, value: { url: `http://127.0.0.1:${instances.find(item => item.name === payload.name).port}/assistant/`, lan_access: false } }
      if (endpoint === 'instances/preview' && payload.operation === 'reload') return { ok: true, value: { operation: payload.operation, name: payload.name,
        plan: { source_id: instances.find(item => item.name === payload.name)?.source_id, current_asset_digest: assetDigest, generation_digest: generationDigest }, model_policy_hash: previewHash } }
      if (endpoint === 'instances/preview' && payload.operation === 'delete') return { ok: true, value: { ...payload,
        source_id: instances.find(item => item.name === payload.name)?.source_id, instance_id: 'a'.repeat(32) } }
      if (endpoint === 'instances/preview') return { ok: true, value: { operation: payload.operation, name: payload.name, plan: { source_id: 'experiment:EXP-basic-001', port: payload.port ?? instances.find(item => item.name === payload.name)?.port ?? 3199, ...(payload.operation === 'create' ? { business_control: { source_digest: 'sha256:' + 'a'.repeat(64) } } : {}) }, ...(payload.operation === 'create' ? { access_mode: payload.access_mode, identity_mode: payload.identity_mode } : {}), ...(['create', 'start', 'restart'].includes(payload.operation) ? { model_selection: payload.model_selection ?? instances.find(item => item.name === payload.name)?.model_policy?.default ?? defaultModel, model_policy_hash: previewHash } : {}), ...(payload.operation === 'stop' ? { observed_state: instances.find(item => item.name === payload.name)?.state ?? 'running', observed_at: '2026-10-21T01:00:00.000Z' } : {}) } }
      if (endpoint === 'instances/start-operation') return { ok: true, value: { ...payload, ok: true } }
      throw new Error('unexpected operation')
    } },
  }
  function render() { let count = 0; do { if (++count > 30) throw new Error('render loop'); cursor = 0; effects = []; changed = false; tree = module.exports.InstancesPage(props); effects.forEach(effect => effect()) } while (changed); return tree }
  async function settle() { for (let index = 0; index < 5; index++) { await new Promise(resolve => setImmediate(resolve)); render() } }
  function nodes(value) { if (!arguments.length) value = tree; if (Array.isArray(value)) return value.flatMap(nodes); if (!value || typeof value !== 'object' || value.props?.hidden) return []; if (value.type?.name === 'SearchSelect') return [{ ...value, props: { ...value.props, role: 'combobox', 'aria-label': value.props.label, onChange: event => { const typed = typeof event === 'string' ? event : event.target.value; const option = value.props.options.find(item => [item.value, item.label, `${item.label} · ${item.value}`].includes(typed)); value.props.onChange(option?.value ?? typed) } } }]; if (value.type?.name === 'DetailDrawer') return [value, ...nodes(value.props.children)]; if (value.type?.name === 'SdkDebugDialog') return [value]; if (typeof value.type === 'function') return nodes(value.type(value.props)); return [value, ...(value.props?.children === undefined ? [] : nodes(value.props.children))] }
  function text(value) {
    if (!arguments.length) value = tree
    if (Array.isArray(value)) return value.map(text).join('')
    if (!value || typeof value !== 'object') return String(value ?? '')
    if (value.props?.hidden) return ''
    if (typeof value.type === 'function' && !['SearchSelect', 'DetailDrawer', 'SdkDebugDialog'].includes(value.type.name)) {
      return text(value.type(value.props))
    }
    return text(value.props?.children)
  }
  const button = name => nodes().find(node => node.type === 'button' && text(node) === name && !node.props.disabled)
  const buttons = name => nodes().filter(node => node.type === 'button' && text(node) === name)
  const tab = name => nodes().find(node => node.props?.role === 'tab' && text(node) === name)
  render()
  return { render, settle, text, nodes, button, buttons, tab, calls, copied, navigations, timeoutDurations, unmount() { cleanups.forEach(cleanup => cleanup?.()) }, setActive(value) { props.active = value; render() }, setTarget(next) { props.target = next; render() }, invalidate() { listener() } }
}

function deferred() {
  let resolve
  const promise = new Promise(done => { resolve = done })
  return { promise, resolve }
}

test('首次打开托管实例页只读取一次列表，聚焦和实例变更仍触发重读', async () => {
  const events = new Map()
  const ui = page({ browser: {
    document: { visibilityState: 'visible', addEventListener() {}, removeEventListener() {} },
    window: {
      setInterval() { return 1 }, clearInterval() {},
      addEventListener(type, handler) { events.set(type, handler) },
      removeEventListener(type) { events.delete(type) },
    },
  } })
  const listReads = () => ui.calls.filter(call => call.endpoint === 'instances/list').length
  await ui.settle()
  assert.equal(listReads(), 1)
  assert.ok(ui.calls.some(call => call.endpoint === 'instances/sources'))
  assert.equal(ui.calls.filter(call => call.endpoint === 'models/list').length, 0)
  openCreate(ui)
  await ui.settle()
  assert.equal(ui.calls.filter(call => call.endpoint === 'models/list').length, 1)
  const afterOpen = listReads()
  events.get('focus')()
  await ui.settle()
  assert.equal(listReads(), afterOpen + 1)
  ui.invalidate()
  await ui.settle()
  assert.equal(listReads(), afterOpen + 2)
  ui.unmount()
  assert.equal(events.has('focus'), false)
})

test('手动刷新与通知共用在途列表读取，后续后台同步不保持按钮忙碌', async () => {
  const manual = deferred(), queued = deferred()
  let listening = false, requested = 0
  const result = { ok: true, value: { instances: [], workspace_id: 'fixture-workspace' } }
  const ui = page({ respond(endpoint) {
    if (endpoint !== 'instances/list' || !listening) return
    return ++requested === 1 ? manual.promise : queued.promise
  } })
  await ui.settle()
  listening = true
  ui.button('刷新列表').props.onClick()
  ui.invalidate()
  ui.invalidate()
  await ui.settle()
  assert.equal(requested, 1)
  assert.equal(ui.buttons('刷新列表')[0].props.disabled, true)
  manual.resolve(result)
  await ui.settle()
  assert.equal(requested, 2)
  assert.ok(ui.button('刷新列表'))
  queued.resolve(result)
  await ui.settle()
  ui.unmount()
})

test('实例列表超时释放刷新按钮，迟到列表不能覆盖重读结果', async () => {
  const deadlines = new Set(), waiting = deferred()
  let waitForList = false
  const ui = page({ timers: {
    setTimeout(callback) { deadlines.add(callback); return callback },
    clearTimeout(callback) { deadlines.delete(callback) },
  }, respond(endpoint) {
    if (endpoint === 'instances/list' && waitForList) return waiting.promise
  } })
  await ui.settle()
  waitForList = true
  ui.button('刷新列表').props.onClick(); await ui.settle()
  assert.equal(ui.buttons('刷新列表')[0].props.disabled, true)
  for (const deadline of deadlines) { deadlines.delete(deadline); deadline() }
  await ui.settle()
  assert.ok(ui.button('刷新列表'))
  assert.match(ui.text(), /实例列表读取超时/)
  waitForList = false
  ui.button('刷新列表').props.onClick(); await ui.settle()
  waiting.resolve({ ok: true, value: { instances: [], workspace_id: 'late-workspace' } })
  await ui.settle()
  assert.match(ui.text(), /basic-instance/)
  assert.doesNotMatch(ui.text(), /实例列表读取超时/)
})

test('智能体名称及后台模型刷新失败不阻塞已有来源的创建预览', async () => {
  const waiting = deferred()
  let failModels = false
  const ui = page({ updateDomains: ['catalog'], respond(endpoint) {
    if (endpoint === 'agents/identity') return waiting.promise
    if (endpoint === 'models/list' && failModels) return { ok: false, error: { message: '暂时无法刷新模型' } }
  } })
  await ui.settle()
  openCreate(ui); await ui.settle()
  assert.ok(ui.calls.some(call => call.endpoint === 'agents/identity'))
  assert.ok(!ui.calls.some(call => call.endpoint === 'agents/list'))
  chooseAgent(ui, 'basic-agent')
  chooseSource(ui, 'experiment:EXP-basic-001')
  assert.ok(ui.button('查看创建预览'))
  failModels = true
  ui.invalidate(); await ui.settle()
  assert.match(ui.text(), /暂时无法刷新模型/)
  assert.ok(ui.button('查看创建预览'))
  waiting.resolve({ ok: true, value: { agents: [{ id: 'basic-agent', name: '基础助手' }] } })
  await ui.settle()
  await ui.button('查看创建预览').props.onClick(); await ui.settle()
  assert.ok(ui.button('确认创建'))
})

test('实例创建预览使用独立期限，覆盖真实 dry-run 的构建耗时', async () => {
  const waiting = deferred()
  const deadlines = new Set()
  let previewName
  const ui = page({ timers: {
    setTimeout(callback) { deadlines.add(callback); return callback },
    clearTimeout(callback) { deadlines.delete(callback) },
  }, respond(endpoint, payload) {
    if (endpoint === 'instances/preview') { previewName = payload.name; return waiting.promise }
  } })
  await ui.settle()
  openCreate(ui); await ui.settle()
  chooseAgent(ui, 'basic-agent')
  chooseSource(ui, 'experiment:EXP-basic-001')
  const preview = ui.button('查看创建预览').props.onClick()
  await ui.settle()
  assert.ok(ui.timeoutDurations.some(duration => duration >= 120_000), `预览期限不足：${ui.timeoutDurations.join(', ')}`)
  assert.equal(deadlines.size, 1)
  waiting.resolve({ ok: true, value: { operation: 'create', name: previewName, plan: { source_id: 'experiment:EXP-basic-001', port: 3199, business_control: { source_digest: 'sha256:' + 'a'.repeat(64) } }, model_selection: defaultModel, model_policy_hash: previewHash } })
  await preview; await ui.settle()
  assert.doesNotMatch(ui.text(), /实例创建预览超时/)
})

function openCreate(ui) {
  ui.button('新建实例').props.onClick({ currentTarget: { focus() {} } })
}

function chooseAgent(ui, value) {
  ui.nodes().find(node => node.props.role === 'combobox' && node.props['aria-label'] === '来源智能体')
    .props.onChange({ target: { value } })
  ui.render()
}

function chooseSource(ui, value) {
  ui.nodes().find(node => node.props['aria-label'] === '选择来源版本').props.onChange({ target: { value } })
  ui.render()
}

test('创建受理响应丢失后只读找回原回执，不把网络变化视作创建失败', async () => {
  const ui = page({ respond(endpoint, payload) {
    if (endpoint === 'instances/start-operation') throw new Error('net::ERR_NETWORK_CHANGED')
    if (endpoint === 'instances/operation') return { ok: true, value: { ...payload, state: 'responded', result: { name: payload.name, operation: payload.operation, ok: true } } }
  } })
  await ui.settle()
  await ui.button('重启').props.onClick(); await ui.settle()
  await ui.button('确认重启 1 项').props.onClick(); await ui.settle()
  assert.match(ui.text(), /成功 1 项.*失败 0 项.*结果未知 0 项/)
  const writes = ui.calls.filter(item => item.endpoint === 'instances/start-operation')
  const reads = ui.calls.filter(item => item.endpoint === 'instances/operation')
  assert.equal(writes.length, 1)
  assert.equal(reads.length, 1)
  assert.equal(writes[0].payload.operation_id, reads[0].payload.operation_id)
})

test('创建期间刷新页面按工作区恢复原操作，只查询真实回执且不重复派发', async () => {
  const storage = new Map(), waiting = deferred()
  const ui = page({ storage, respond(endpoint, payload) {
    if (endpoint === 'instances/start-operation') return { ok: true, value: { ...payload, state: 'running' } }
    if (endpoint === 'instances/operation') return waiting.promise
  } })
  await ui.settle()
  await ui.button('重启').props.onClick(); await ui.settle()
  const executing = ui.button('确认重启 1 项').props.onClick()
  await ui.settle()
  assert.match(ui.text(), /正在执行，等待回执/)
  const submitted = ui.calls.find(item => item.endpoint === 'instances/start-operation').payload
  ui.unmount()
  const record = { operation_id: submitted.operation_id, name: submitted.name, operation: submitted.operation,
    state: 'responded', result: { name: submitted.name, operation: submitted.operation, ok: true } }
  const restored = page({ storage, respond(endpoint, payload) {
    if (endpoint === 'instances/operation') { assert.equal(payload.operation_id, submitted.operation_id); return { ok: true, value: record } }
  } })
  await restored.settle()
  assert.doesNotMatch(restored.text(), /确认创建业务实例|操作回执：成功/)
  restored.button('查看历史操作回执').props.onClick({ currentTarget: {} }); restored.render()
  assert.match(restored.text(), /成功 1 项.*结果未知 0 项/)
  assert.equal(restored.calls.some(item => item.endpoint === 'instances/start-operation'), false)
  assert.deepEqual(JSON.parse(storage.get('harness-instance-operations:fixture-workspace')), [])
  waiting.resolve({ ok: true, value: record })
  await executing
})

test('旧回执不存在时只显示历史提示，关闭、刷新及重进页面均不自动弹窗或重派发', async () => {
  const key = 'harness-instance-operations:fixture-workspace'
  const saved = ['security-operations-expert-1', 'security-operations-expert-lp'].map((name, index) => ({
    operation_id: `old-${index}`, name, operation: 'create', ok: false, status: 'unknown', port: 18501 + index,
  }))
  const storage = new Map([[key, JSON.stringify(saved)]])
  const respond = endpoint => endpoint === 'instances/operation' ? { ok: false, error: { code: 'not_found', message: '操作记录不存在' } } : undefined
  for (let index = 0; index < 2; index++) {
    const ui = page({ storage, respond }); await ui.settle()
    assert.match(ui.text(), /已找回 2 项历史操作记录/)
    assert.doesNotMatch(ui.text(), /确认创建业务实例|操作回执：成功/)
    ui.button('查看历史操作回执').props.onClick({ currentTarget: {} }); ui.render()
    assert.match(ui.text(), /结果未知 2 项/)
    assert.match(ui.text(), /当前服务端未找到本次操作回执/)
    assert.doesNotMatch(ui.text(), /核对来源、影响对象和验证范围后再执行/)
    await ui.button('查询操作回执').props.onClick(); await ui.settle()
    ui.button('关闭').props.onClick(); ui.render()
    ui.setActive(false); ui.setActive(true); await ui.settle()
    assert.doesNotMatch(ui.text(), /操作回执：成功/)
    assert.equal(ui.calls.some(item => item.endpoint === 'instances/start-operation'), false)
    assert.equal(JSON.parse(storage.get(key)).length, 2)
    ui.unmount()
  }
})

test('历史回执窗口先打开时，后台查询返回的准确原因仍会更新到窗口', async () => {
  const waiting = deferred(), storage = new Map([['harness-instance-operations:fixture-workspace', JSON.stringify([
    { operation_id: 'old', name: 'old-instance', operation: 'create', status: 'unknown', ok: false },
  ])]])
  const ui = page({ storage, respond: endpoint => endpoint === 'instances/operation' ? waiting.promise : undefined })
  await ui.settle()
  ui.button('查看历史操作回执').props.onClick({ currentTarget: {} }); ui.render()
  assert.doesNotMatch(ui.text(), /当前服务端未找到本次操作回执/)
  waiting.resolve({ ok: false, error: { code: 'not_found', message: '操作记录不存在' } }); await ui.settle()
  assert.match(ui.text(), /当前服务端未找到本次操作回执/)
  assert.equal(ui.calls.some(item => item.endpoint === 'instances/start-operation'), false)
})

test('后台找回旧回执不会覆盖用户新打开的操作预览', async () => {
  const waiting = deferred(), storage = new Map([['harness-instance-operations:fixture-workspace', JSON.stringify([
    { operation_id: 'old', name: 'old-instance', operation: 'create', status: 'unknown', ok: false },
  ])]])
  const ui = page({ storage, respond: endpoint => endpoint === 'instances/operation' ? waiting.promise : undefined })
  await ui.settle()
  await ui.button('重启').props.onClick(); await ui.settle()
  assert.ok(ui.button('确认重启 1 项'))
  waiting.resolve({ ok: false, error: { code: 'not_found', message: '操作记录不存在' } }); await ui.settle()
  assert.ok(ui.button('确认重启 1 项'))
  assert.doesNotMatch(ui.text(), /old-instance · 创建/)
  assert.equal(ui.calls.some(item => item.endpoint === 'instances/start-operation'), false)
})

test('运行中 Web 与 SDK 实例均可一次确认删除，只派发删除而不额外派发停止', async () => {
  for (const profile of ['web', 'sdk']) {
    const instances = [{ name: 'running-delete', state: 'running', profile, source_id: 'experiment:EXP-basic-001' }]
    const ui = page({ instances, respond(endpoint) {
      if (endpoint === 'instances/start-operation') instances.splice(0)
    } })
    await ui.settle()
    await ui.button('删除').props.onClick(); await ui.settle()
    assert.match(ui.text(), /移除容器与管理登记，保留实例 HOME、会话和附件/)
    assert.equal(ui.calls.filter(call => call.endpoint === 'instances/start-operation').length, 0)
    await ui.button('确认删除 1 项').props.onClick(); await ui.settle()
    const writes = ui.calls.filter(call => call.endpoint === 'instances/start-operation')
    assert.equal(writes.length, 1)
    assert.equal(writes[0].payload.operation, 'delete')
    assert.equal(writes[0].payload.name, 'running-delete')
    assert.equal(writes[0].payload.expected_instance_id, 'a'.repeat(32))
    assert.match(ui.text(), /操作回执：成功 1 项/)
  }
})

test('批量删除分别更新回执，排队期间可将弹窗转到后台再打开', async () => {
  const instances = ['remove-first', 'remove-next'].map(name => ({ name, state: 'running', source_id: 'experiment:EXP-basic-001' }))
  const jobs = [deferred(), deferred()]
  const ui = page({ instances, respond(endpoint, payload) {
    if (endpoint === 'instances/batch-preview') return { ok: true, value: { previews: payload.items.map(item => ({
      ...item, ok: true, value: { ...item, instance_id: 'a'.repeat(32), source_id: instances[0].source_id },
    })) } }
    const index = payload?.name === 'remove-first' ? 0 : 1
    if (endpoint === 'instances/start-operation') return { ok: true, value: { ...payload, state: index === 0 ? 'running' : 'queued' } }
    if (endpoint === 'instances/operation') return jobs[index].promise.then(() => ({
      ok: true, value: { ...payload, state: 'responded', result: { name: payload.name, operation: payload.operation, ok: true } },
    }))
  } })
  await ui.settle()
  ui.nodes().find(node => node.type === 'input' && node.props['aria-label'] === '全选当前列表实例').props.onChange({ target: { checked: true } })
  ui.render()
  await ui.button('删除').props.onClick(); await ui.settle()
  const executing = ui.button('确认删除 2 项').props.onClick()
  await ui.settle()
  assert.match(ui.text(), /remove-first · 删除 · 正在执行/)
  assert.match(ui.text(), /remove-next · 删除 · 排队中/)
  ui.button('转到后台').props.onClick(); ui.render()
  assert.doesNotMatch(ui.text(), /删除业务实例/)
  assert.equal(ui.button('删除'), undefined)

  while (!ui.calls.some(call => call.endpoint === 'instances/operation' && call.payload.name === 'remove-first')) {
    await new Promise(resolve => setTimeout(resolve, 1))
  }
  jobs[0].resolve()
  await ui.settle()
  ui.button('查看删除回执（排队 1 项，执行中 0 项）').props.onClick({ currentTarget: {} }); ui.render()
  assert.match(ui.text(), /已收到 1 \/ 2 项回执/)
  assert.match(ui.text(), /remove-first · 删除 · 成功/)
  assert.match(ui.text(), /remove-next · 删除 · 排队中/)
  jobs[1].resolve()
  await executing; await ui.settle()
  assert.match(ui.text(), /成功 2 项/)
  assert.equal(ui.calls.filter(call => call.endpoint === 'instances/start-operation').length, 2)
})

test('资产状态筛选区分待重载、当前和无回执旧实例，详情显示来源摘要与历史回执', async () => {
  const instances = ['pending_reload', 'current', 'legacy'].map((status, index) => ({ name: status, agent_id: 'basic-agent', source_id: 'experiment:EXP-basic-001', state: 'running', port: 18500 + index,
    ...(status !== 'legacy' ? { asset_status: { status, current_digest: assetDigest, reason: '资产已变化需重载，变化项相对最后实际加载回执', checked_at: '2026-11-04T00:01:00Z', changed_files: [{ path: '/opt/dsh-managed/plugin/new.js', change: 'added' }], loaded: { digest: generationDigest, loaded_at: '2026-11-04T00:00:00Z', container_id: 'container-previous', started_at: '2026-11-04T00:00:00Z' } } } : {}) }))
  const ui = page({ instances })
  await ui.settle()
  const filter = () => ui.nodes().find(node => node.props?.['aria-label'] === '资产生效筛选')
  const listed = () => ui.nodes().filter(node => node.props?.className === 'instance-list-td instance-name').map(node => ui.text(node).split('基础助手')[0])
  assert.match(ui.text(), /资产已变化需重载.*资产已生效.*未知 \/ 未核验/)
  filter().props.onChange({ target: { value: 'pending_reload' } }); ui.render()
  assert.deepEqual(listed(), ['pending_reload'])
  ui.button('详情').props.onClick({ currentTarget: { focus() {} } }); await ui.settle()
  assert.match(ui.text(), /当前来源资产摘要/)
  assert.match(ui.text(), new RegExp(assetDigest))
  assert.match(ui.text(), /最后实际加载回执/)
  assert.match(ui.text(), /检查于/)
  assert.match(ui.text(), /新增：\/opt\/dsh-managed\/plugin\/new.js/)
  assert.match(ui.text(), /历史回执仅适用于对应运行代次/)
  ui.setTarget({ page: 'instances', instance_name: 'legacy' }); await ui.settle()
  assert.match(ui.text(), /没有实际加载回执，尚未核验/)
  assert.match(ui.text(), /未记录；不能据此判定资产已生效/)
})

test('单项重载只发送预览冻结的摘要并回读实际加载回执，刷新不重放写请求', async () => {
  const instance = { name: 'basic-instance', state: 'running', source_id: 'experiment:EXP-basic-001', port: 3084,
    asset_status: { status: 'pending_reload', current_digest: assetDigest } }
  const loaded = { digest: assetDigest, container_id: 'new-container', started_at: '2026-11-04T00:00:00Z', loaded_at: '2026-11-04T00:00:01Z' }
  const launchDigest = 'sha256:' + 'd'.repeat(64)
  const ui = page({ instances: [instance], respond(endpoint, payload) {
    if (endpoint === 'instances/preview') return { ok: true, value: { ...payload, model_policy_hash: previewHash,
      plan: { source_id: instance.source_id, current_asset_digest: assetDigest, generation_digest: generationDigest, launch_digest: launchDigest } } }
    if (endpoint === 'instances/start-operation') {
      instance.asset_status = { status: 'current', current_digest: assetDigest, loaded }
      return { ok: true, value: { ...payload, ok: true, requested_source_id: instance.source_id, value: { value: { asset_status: instance.asset_status } } } }
    }
  } })
  await ui.settle()
  await ui.button('重载').props.onClick(); await ui.settle()
  assert.match(ui.text(), /本次来源摘要.*本次运行代次摘要/)
  assert.match(ui.text(), /不会自动重试写请求/)
  await ui.button('确认重载 1 项').props.onClick(); await ui.settle()
  const writes = () => ui.calls.filter(call => call.endpoint === 'instances/start-operation')
  const { operation_id, ...submitted } = writes()[0].payload
  assert.match(operation_id, /^[0-9a-f-]{36}$/)
  assert.deepEqual(JSON.parse(JSON.stringify(submitted)), { operation: 'reload', name: instance.name,
    expected_launch_digest: launchDigest, expected_source_id: instance.source_id, expected_asset_digest: assetDigest,
    expected_generation_digest: generationDigest, expected_model_policy_hash: previewHash })
  assert.match(ui.text(), /成功 1 项/)
  assert.doesNotMatch(ui.text(), /当前登记与本次操作预期不一致/)
  ui.invalidate(); await ui.settle()
  assert.equal(writes().length, 1)
})

test('批量重载保留预览失败和执行失败，停止实例不派发，后续可执行目标仍处理一次', async () => {
  const instances = ['stopped', 'failed', 'good'].map(name => ({ name, source_id: 'experiment:EXP-basic-001', state: name === 'stopped' ? 'stopped' : 'running' }))
  const ui = page({ instances, respond(endpoint, payload) {
    if (endpoint === 'instances/batch-preview') return { ok: true, value: { previews: payload.items.map(item => item.name === 'stopped'
      ? { ...item, ok: false, error: { message: '已停止的实例不能重载' } }
      : { ...item, ok: true, value: { ...item, plan: { source_id: instances[0].source_id, current_asset_digest: assetDigest, generation_digest: generationDigest }, model_policy_hash: previewHash } }) } }
    if (endpoint === 'instances/start-operation') {
      if (payload.name === 'failed') return { ok: true, value: { ...payload, ok: false, error: { message: '来源已变化，请重新预览' } } }
      const instance = instances.find(item => item.name === payload.name)
      instance.asset_status = { status: 'current', loaded: { digest: assetDigest, container_id: 'new', started_at: 'now' } }
      return { ok: true, value: { ...payload, ok: true, value: { value: { asset_status: instance.asset_status } } } }
    }
  } })
  await ui.settle()
  ui.nodes().find(node => node.props?.['aria-label'] === '全选当前列表实例').props.onChange({ target: { checked: true } }); ui.render()
  await ui.button('重载').props.onClick(); await ui.settle()
  await ui.button('确认重载 2 项').props.onClick(); await ui.settle()
  assert.deepEqual(ui.calls.filter(call => call.endpoint === 'instances/start-operation').map(call => call.payload.name), ['failed', 'good'])
  assert.match(ui.text(), /成功 1 项.*失败 1 项.*未派发 1 项/)
})

test('批量重载加载结果未核验时暂停后续目标，刷新不会重试', async () => {
  const instances = ['unknown', 'later'].map(name => ({ name, source_id: 'experiment:EXP-basic-001', state: 'running' }))
  const ui = page({ instances, respond(endpoint, payload) {
    if (endpoint === 'instances/batch-preview') return { ok: true, value: { previews: payload.items.map(item => ({ ...item, ok: true,
      value: { ...item, plan: { source_id: instances[0].source_id, current_asset_digest: assetDigest, generation_digest: generationDigest }, model_policy_hash: previewHash } })) } }
    if (endpoint === 'instances/start-operation') return { ok: true, value: { ...payload, ok: false, status: 'unknown', error: { message: '执行状态需核对，请刷新实例回执' } } }
  } })
  await ui.settle()
  ui.nodes().find(node => node.props?.['aria-label'] === '全选当前列表实例').props.onChange({ target: { checked: true } }); ui.render()
  await ui.button('重载').props.onClick(); await ui.settle()
  await ui.button('确认重载 2 项').props.onClick(); await ui.settle()
  assert.deepEqual(ui.calls.filter(call => call.endpoint === 'instances/start-operation').map(call => call.payload.name), ['unknown'])
  assert.match(ui.text(), /结果未知 1 项.*未派发 1 项/)
  ui.invalidate(); await ui.settle()
  assert.equal(ui.calls.filter(call => call.endpoint === 'instances/start-operation').length, 1)
})

test('重载预览目标不符或代次缺失不能确认，切换目标后迟到预览不会重开操作', async () => {
  for (const wrong of ['name', 'generation']) {
    const ui = page({ respond(endpoint, payload) {
      if (endpoint === 'instances/preview') return { ok: true, value: { ...payload, ...(wrong === 'name' ? { name: 'other' } : {}),
        plan: { source_id: 'experiment:EXP-basic-001', current_asset_digest: assetDigest, ...(wrong === 'generation' ? {} : { generation_digest: generationDigest }) }, model_policy_hash: previewHash } }
    } })
    await ui.settle(); await ui.button('重载').props.onClick(); await ui.settle()
    assert.match(ui.text(), /预览未核实目标、资产或运行代次/)
    assert.equal(ui.button('确认重载 1 项'), undefined)
    assert.equal(ui.calls.some(call => call.endpoint === 'instances/start-operation'), false)
  }
  const late = deferred()
  const ui = page({ respond(endpoint) { if (endpoint === 'instances/preview') return late.promise } })
  await ui.settle()
  const preview = ui.button('重载').props.onClick(); ui.render()
  ui.setTarget({ page: 'agents' })
  late.resolve({ ok: true, value: { name: 'basic-instance', operation: 'reload', plan: { source_id: 'experiment:EXP-basic-001', current_asset_digest: assetDigest, generation_digest: generationDigest }, model_policy_hash: previewHash } })
  await preview; await ui.settle()
  assert.equal(ui.button('确认重载 1 项'), undefined)
  assert.equal(ui.calls.some(call => call.endpoint === 'instances/start-operation'), false)
})

test('SDK实例完成为正常状态，列表和详情提供SDK入口并省略Web与网站嵌入', async () => {
  const ui = page({ instances: [{ name: 'sdk-demo', agent_id: 'basic-agent', profile: 'sdk', state: 'completed', source_id: 'experiment:EXP-basic-001' }] })
  await ui.settle()
  assert.ok(ui.button('SDK 调试'))
  assert.match(ui.text(), /执行完成/)
  assert.equal(ui.button('打开 Web'), undefined)
  ui.button('详情').props.onClick({ currentTarget: { focus() {} } }); ui.render(); await ui.settle()
  assert.ok(ui.button('接入文档'))
  assert.equal(ui.button('访问 DSH Web'), undefined)
  assert.equal(ui.tab('网站嵌入'), undefined)
  assert.doesNotMatch(ui.text(), /访问端口|内部 Web 端口|更改默认模型/)
})

test('已完成SDK停止预览保留completed事实并原样提交，未知Docker状态预览不派发', async () => {
  for (const state of ['completed', 'exited', 'created', 'restarting', 'paused', 'dead', 'removing']) {
    const sdk = { name: 'sdk-completed', agent_id: 'basic-agent', profile: 'sdk', state: 'completed', source_id: 'experiment:EXP-basic-001' }
    let stopped = false
    const ui = page({ instances: [sdk], respond(endpoint, payload) {
      if (endpoint === 'instances/list') return { ok: true, value: { instances: [{ ...sdk, state: stopped ? 'absent' : 'completed' }] } }
      if (endpoint === 'instances/detail') return { ok: true, value: { instance: { ...sdk, state: stopped ? 'absent' : 'completed' }, runs: [], session_scope: { preserved: true, note: '停止后保留 HOME 与会话。' } } }
      if (endpoint === 'instances/preview') return { ok: true, value: { name: sdk.name, operation: 'stop', source_id: sdk.source_id, observed_state: state, observed_at: '2026-10-31T00:00:00Z', retention: { home: '保留', sessions: '保留在 HOME' } } }
      if (endpoint === 'instances/start-operation') { stopped = true; return { ok: true, value: { ...payload, ok: true } } }
    } })
    await ui.settle()
    ui.nodes().find(node => node.type === 'input' && node.props['aria-label'] === '全选当前列表实例').props.onChange({ target: { checked: true } })
    ui.render()
    await ui.button('停止').props.onClick(); await ui.settle()
    if (state === 'completed') {
      assert.match(ui.text(), /本次预览状态.*执行完成/)
      await ui.button('确认停止').props.onClick(); await ui.settle()
      const sent = ui.calls.filter(call => call.endpoint === 'instances/start-operation')
      assert.equal(sent.length, 1)
      assert.equal(sent[0].payload.expected_state, 'completed')
      assert.match(ui.text(), /无容器/)
    } else {
      assert.equal(ui.button('确认停止'), undefined)
      assert.equal(ui.calls.some(call => call.endpoint === 'instances/start-operation'), false)
    }
  }
})

test('SDK来源创建不依赖HTTP网关，不显示Web访问方式与端口设置', async () => {
  const ui = page({ respond(endpoint) {
    if (endpoint === 'instances/runtime-images/readiness') return { ok: true, value: { state: 'missing', reference: 'hep:missing-managed' } }
    if (endpoint === 'instances/sources') return { ok: true, value: { business_gateway_available: false, sources: [{ source_id: 'experiment:EXP-basic-001', experiment_id: 'EXP-basic-001', agent_id: 'basic-agent', profile: 'sdk', selectable: true, reason: 'SDK 来源' }] } }
  } })
  await ui.settle(); openCreate(ui); ui.render(); await ui.settle(); chooseAgent(ui, 'basic-agent'); await ui.settle()
  chooseSource(ui, 'experiment:EXP-basic-001')
  ui.nodes().find(node => node.props['aria-label'] === '实例名').props.onChange({ target: { value: 'sdk-demo' } }); ui.render()
  assert.ok(ui.button('前往 SDK 调试'))
  assert.equal(ui.button('登记受控 SDK 实例'), undefined)
  assert.doesNotMatch(ui.text(), /业务网关未启用|高级设置 · 端口|实例阶段|hep:missing-managed/)
  assert.equal(ui.calls.some(item => item.endpoint === 'instances/preview'), false)
})

test('实例创建从版本目录取得固定提交并进入同一 SDK 登记表单', async () => {
  const commit = 'd'.repeat(40), tagged = 'business:basic-agent@v1.0.0'
  const ui = page({ respond(endpoint) {
    if (endpoint === 'instances/sources') return { ok: true, value: { sources: [
      { source_id: tagged, source_ref: 'git:' + commit, experiment_id: tagged, agent_id: 'basic-agent',
        profile: 'sdk', selectable: true, reason: '已登记 Git 版本' },
    ] } }
  } })
  await ui.settle()
  openCreate(ui); ui.render()
  await ui.settle()
  chooseAgent(ui, 'basic-agent')
  await ui.settle()
  chooseSource(ui, tagged)
  ui.nodes().find(node => node.props['aria-label'] === '实例名').props.onChange({ target: { value: 'sdk-frozen' } })
  ui.render()
  assert.ok(ui.button('前往 SDK 调试'))
  ui.button('登记受控 SDK 实例').props.onClick()
  ui.render()
  const dialog = ui.nodes().find(item => item.type?.name === 'SdkDebugDialog')
  assert.equal(dialog.props.source, 'business:basic-agent@' + commit)
  assert.equal(dialog.props.initialInstance, 'sdk-frozen')
  assert.equal(dialog.props.initialEnrollment, true)
  assert.equal(ui.calls.some(item => item.endpoint === 'instances/preview' || item.endpoint === 'instances/start-operation'), false)
})

test('实例首次读取失败不误报空列表，重试成功后才显示真实空态', async () => {
  let failed = true
  const ui = page({ instances: [], respond(endpoint) {
    if (endpoint === 'instances/list' && failed) return { ok: false, error: { message: '暂时无法连接' } }
  } })
  await ui.settle()
  assert.match(ui.text(), /当前无法确认是否有实例/)
  assert.doesNotMatch(ui.text(), /暂无实例。点击右上角/)
  failed = false
  ui.button('重新读取').props.onClick()
  await ui.settle()
  assert.match(ui.text(), /暂无实例。点击右上角/)
})

test('非空实例列表保留原型的搜索、状态筛选与表格层级，智能体 ID 可定位实例', async () => {
  const ui = page({ instances: [{ name: 'basic-instance', agent_id: 'basic-agent', state: 'running', source_id: 'experiment:EXP-basic-001', port: 3084 }] })
  await ui.settle()
  const filter = ui.nodes().find(node => node.props?.className === 'instance-filter-row')
  const labels = ui.nodes(filter).filter(node => node.type === 'label')
  assert.deepEqual(labels.map(node => ui.text(node).slice(0, 2)), ['搜索', '状态', '登记', '资产'])
  assert.ok(ui.nodes().some(node => node.type === 'table' && node.props.className === 'instance-table'))
  assert.ok(ui.button('切换镜像'), '实例列表应提供镜像切换入口')
  assert.match(ui.text(), /basic-instance.*共 1 条记录/)
  ui.nodes().find(node => node.type === 'input' && node.props['aria-label'] === '搜索实例').props.onChange({ target: { value: 'basic-agent' } })
  ui.render()
  assert.match(ui.text(), /basic-instance/)
})

test('实例状态分布按搜索与来源统计，状态筛选不改变分母，缺失及非标准状态可统一筛出', async () => {
  const source_id = 'experiment:EXP-basic-001'
  const ui = page({ instances: [
    { name: 'running-instance', agent_id: 'basic-agent', state: 'running', source_id },
    { name: 'stopped-instance', agent_id: 'basic-agent', state: 'stopped', source_id },
    { name: 'absent-instance', agent_id: 'basic-agent', state: 'absent', source_id },
    { name: 'unknown-instance', agent_id: 'basic-agent', state: 'unknown', source_id },
    { name: 'missing-state', agent_id: 'basic-agent', source_id },
    { name: 'unrecognized-state', agent_id: 'basic-agent', state: 'not-observed', source_id },
    { name: 'other-instance', agent_id: 'other-agent', state: 'failed', source_id: 'experiment:EXP-other-002' },
  ] })
  const chart = () => ui.nodes().find(node => node.type === 'figure' && ui.text(node).includes('实例状态分布'))
  const legend = () => ui.nodes(chart()).find(node => node.props?.['aria-label'] === '实例状态分布分类')
  const counts = () => ui.nodes(legend()).filter(node => node.type === 'strong').map(node => ui.text(node))
  const legendButton = label => ui.nodes(legend()).find(node => node.type === 'button' && ui.text(node).startsWith(label))
  const listed = () => ui.nodes().filter(node => node.props?.className === 'instance-list-td instance-name').map(node => ui.text(node))
  await ui.settle()
  assert.deepEqual(counts(), ['1', '1', '1', '1', '3'])
  assert.match(ui.text(chart()), /当前搜索、来源与资产筛选下共 7 项登记；状态仅筛选下方列表/)
  ui.nodes().find(node => node.props?.['aria-label'] === '搜索实例').props.onChange({ target: { value: 'basic-agent' } }); ui.render()
  assert.deepEqual(counts(), ['1', '1', '0', '1', '3'])
  assert.match(ui.text(chart()), /当前搜索、来源与资产筛选下共 6 项登记/)
  legendButton('状态未知').props.onClick(); ui.render()
  assert.deepEqual(counts(), ['1', '1', '0', '1', '3'])
  assert.deepEqual(listed().map(value => value.split('基础助手')[0]), ['unknown-instance', 'missing-state', 'unrecognized-state'])
  assert.equal(legendButton('状态未知').props['aria-pressed'], true)
  assert.equal(ui.nodes().find(node => node.props?.['aria-label'] === '状态筛选').props.value, 'unknown')
  assert.equal(ui.nodes().filter(node => node.props?.className === 'instance-state-badge' && ui.text(node) === '状态未知').length, 3)
  ui.nodes().find(node => node.props?.['aria-label'] === '实例登记来源筛选').props.onChange('experiment:EXP-other-002'); ui.render()
  assert.deepEqual(counts(), ['0', '0', '0', '0', '0'])
  assert.match(ui.text(chart()), /当前搜索、来源与资产筛选范围没有实例登记/)
  ui.nodes().find(node => node.props?.['aria-label'] === '搜索实例').props.onChange({ target: { value: '' } }); ui.render()
  assert.deepEqual(counts(), ['0', '0', '1', '0', '0'])
  legendButton('异常').props.onClick(); ui.render()
  assert.equal(listed().length, 1)
  assert.match(listed()[0], /other-instance/)
  assert.equal(ui.calls.some(call => call.endpoint === 'instances/start-operation'), false)
})

test('实例分布首次读取未成功前不展示零结果，成功读取空列表后才展示空分布', async () => {
  const first = deferred(); let fail = true
  const ui = page({ instances: [], respond(endpoint) {
    if (endpoint === 'instances/list' && fail) return first.promise
  } })
  const chart = () => ui.nodes().find(node => node.type === 'figure' && ui.text(node).includes('实例状态分布'))
  await ui.settle()
  assert.equal(chart(), undefined)
  first.resolve({ ok: false, error: { message: '暂时无法读取登记' } }); await ui.settle()
  assert.equal(chart(), undefined)
  fail = false; ui.button('重新读取').props.onClick(); await ui.settle()
  assert.match(ui.text(chart()), /当前搜索、来源与资产筛选范围没有实例登记/)
})

test('实例刷新失败仍保留已知分布并标记上次观察，不把未知读取画为零', async () => {
  let fail = false
  const ui = page({ respond(endpoint) { if (endpoint === 'instances/list' && fail) return { ok: false, error: { message: '读取中断' } } } })
  const chart = () => ui.nodes().find(node => node.type === 'figure' && ui.text(node).includes('实例状态分布'))
  await ui.settle()
  const values = () => ui.nodes(chart()).filter(node => node.type === 'strong').map(node => ui.text(node))
  assert.deepEqual(values(), ['1', '0', '0', '0', '0'])
  fail = true; ui.button('刷新列表').props.onClick(); ui.render()
  assert.deepEqual(values(), ['1', '0', '0', '0', '0'])
  await ui.settle()
  assert.deepEqual(values(), ['1', '0', '0', '0', '0'])
  assert.match(ui.text(chart()), /上次观察；当前状态待核对/)
  assert.match(ui.text(), /上次成功观察/)
})

test('实例列表实时刷新保留待确认预览，确认后仅执行原目标一次', async () => {
  const ui = page()
  await ui.settle()
  await ui.button('重启').props.onClick(); await ui.settle()
  assert.ok(ui.button('确认重启 1 项'))
  const reads = ui.calls.filter(call => call.endpoint === 'instances/list').length
  ui.invalidate(); await ui.settle()
  assert.ok(ui.calls.filter(call => call.endpoint === 'instances/list').length > reads)
  assert.ok(ui.button('确认重启 1 项'), '实时列表更新不能无提示清空用户当前预览')
  assert.equal(ui.calls.some(call => call.endpoint === 'instances/start-operation'), false)
  await ui.button('确认重启 1 项').props.onClick(); await ui.settle()
  const writes = ui.calls.filter(call => call.endpoint === 'instances/start-operation')
  assert.deepEqual(JSON.parse(JSON.stringify(writes, (key, value) => key === 'operation_id' ? undefined : value)), [{ endpoint: 'instances/start-operation', payload: { operation: 'restart', name: 'basic-instance', model_selection: defaultModel, expected_model_policy_hash: previewHash, expected_source_id: 'experiment:EXP-basic-001', port: 3084 } }])
  assert.match(ui.text(), /成功 1 项/)
})

test('实时刷新后的显式取消仍关闭预览，不执行实例操作', async () => {
  const ui = page()
  await ui.settle()
  await ui.button('重启').props.onClick(); await ui.settle()
  ui.invalidate(); await ui.settle()
  ui.button('取消').props.onClick(); ui.render()
  assert.equal(ui.button('确认重启 1 项'), undefined)
  assert.equal(ui.calls.some(call => call.endpoint === 'instances/start-operation'), false)
})

test('从实例页或智能体重新发起创建时，默认 HTTP 且无需登录', async () => {
  const source = 'business:basic-agent'
  const ui = page({ respond(endpoint) {
    if (endpoint === 'instances/sources') return { ok: true, value: { business_gateway_available: true, business_https_available: true,
      sources: [{ source_id: source, experiment_id: source, agent_id: 'basic-agent', profile: 'web', selectable: true, reason: '已登记' }] } }
  } })
  const field = label => ui.nodes().find(node => node.type === 'select' && node.props['aria-label'] === label)
  const change = (label, value) => { field(label).props.onChange({ target: { value } }); ui.render() }
  const assertDefaults = () => {
    assert.equal(field('访问方式').props.value, 'anonymous')
    assert.equal(field('访问协议').props.value, 'http')
  }
  const cancelCreation = () => {
    change('访问协议', 'https-only')
    assert.equal(field('访问方式').props.value, 'anonymous')
    change('访问方式', 'authenticated')
    assert.equal(field('访问协议').props.value, 'https-only')
    ui.button('取消').props.onClick(); ui.render()
    assert.equal(field('访问方式'), undefined)
  }
  await ui.settle()
  openCreate(ui); await ui.settle()
  assertDefaults()
  cancelCreation()
  openCreate(ui); ui.render()
  assertDefaults()
  cancelCreation()
  ui.setTarget({ page: 'instances', agent_id: 'basic-agent', source_id: source })
  assertDefaults()
})

test('创建弹窗填写后只请求预览，返回修改与关闭均不创建实例', async () => {
  const ui = page()
  const input = label => ui.nodes().find(node => (node.type === 'input' || node.props.role === 'combobox') && node.props['aria-label'] === label)
  const select = label => ui.nodes().find(node => (node.type === 'select' || node.props.role === 'combobox') && node.props['aria-label'] === label)
  await ui.settle()
  assert.equal(input('实例名'), undefined)
  assert.equal(ui.button('新建实例').props['aria-expanded'], false)
  openCreate(ui); await ui.settle()
  assert.ok(ui.nodes().some(node => node.type === 'dialog' && node.props.id === 'instance-create'))
  assert.match(ui.text(), /创建业务实例/)
  assert.ok(select('来源智能体'))
  assert.ok(select('选择来源版本'))
  assert.equal(ui.buttons('查看创建预览')[0].props.disabled, true)
  for (const [label, value] of [['实例名', 'new-instance'], ['端口', '3088']]) {
    input(label).props.onChange({ target: { value } }); ui.render()
  }
  chooseAgent(ui, '基础助手 · basic-agent')
  select('选择来源版本').props.onChange({ target: { value: 'experiment:EXP-basic-001' } }); await ui.settle()
  await ui.button('查看创建预览').props.onClick(); await ui.settle()
  assert.deepEqual(JSON.parse(JSON.stringify(ui.calls.find(call => call.endpoint === 'instances/preview').payload)), { operation: 'create', name: 'new-instance', source: 'experiment:EXP-basic-001', port: 3088, business_control: true, access_mode: 'anonymous', access_protocol: 'http', identity_mode: 'development', model_selection: defaultModel })
  assert.match(ui.text(), /确认创建业务实例.*来源版本.*EXP-basic-001.*验证范围.*3 项已选用例.*最近 Run：最近评测未通过.*内部 Runtime 端口.*127\.0\.0\.1:3088.*经统一网关路径/)
  assert.match(ui.text(), /现有 1 个运行中业务实例保持当前状态.*创建不代表业务验证通过/)
  assert.ok(ui.button('确认创建'))
  assert.equal(ui.calls.some(call => call.endpoint === 'instances/start-operation'), false)
  ui.button('返回修改').props.onClick(); ui.render()
  assert.equal(ui.button('确认创建'), undefined)
  assert.equal(input('实例名').props.value, 'new-instance')
  assert.equal(ui.calls.some(call => call.endpoint === 'instances/start-operation'), false)
  ui.nodes().find(node => node.type === 'button' && node.props['aria-label'] === '关闭创建实例').props.onClick(); ui.render()
  assert.equal(input('实例名'), undefined)
})

test('冷启动先读到智能体名称时等待来源，默认版本和显式版本可正常预览', async () => {
  const initial = deferred(), refresh = deferred()
  const agentId = 'security-operations-expert-mock', sourceId = `business:${agentId}`, fixedSource = `${sourceId}@release%2Fv2`
  const sourceRef = 'git:' + 'a'.repeat(40)
  const sources = [fixedSource, `${sourceId}@v1`, sourceId].map(source => ({ source_id: source, experiment_id: source, agent_id: agentId, profile: 'web', selectable: true, reason: '已登记', ...(source === sourceId ? {} : { source_ref: sourceRef }) }))
  const catalog = { ok: true, value: { business_gateway_available: true, sources } }
  let sourceReads = 0
  const ui = page({ updateDomains: ['catalog'], respond(endpoint, payload) {
    if (endpoint === 'agents/identity') return { ok: true, value: { agents: [{ id: agentId, name: '网络安全运营专家（Mock）' }] } }
    if (endpoint === 'instances/sources') return ++sourceReads === 1 ? initial.promise : refresh.promise
    if (endpoint === 'agents/runs/index') return { ok: true, value: { experiments: [] } }
    if (endpoint === 'instances/preview') return { ok: true, value: { ...payload, model_policy_hash: previewHash,
      plan: { source_id: payload.source, ...(payload.source === fixedSource ? { source_ref: sourceRef } : {}), port: 3199, business_control: { source_digest: assetDigest } } } }
  } })
  const field = label => ui.nodes().find(node => node.props?.['aria-label'] === label)
  await ui.settle(); openCreate(ui); await ui.settle()
  assert.equal(field('来源智能体').props.options[0].label, '网络安全运营专家（Mock）')
  assert.equal(field('来源智能体').props.disabled, true)
  assert.equal(field('来源智能体').props.placeholder, '正在读取来源…')
  assert.equal(field('选择来源版本').props.disabled, true)
  assert.equal(ui.button('查看创建预览'), undefined)

  initial.resolve(catalog); await ui.settle()
  assert.equal(field('来源智能体').props.disabled, false)
  chooseAgent(ui, agentId); await ui.settle()
  assert.equal(field('选择来源版本').props.value, sourceId)
  assert.deepEqual(Array.from(field('选择来源版本').props.options, option => option.label), ['Git 标签 release/v2', 'Git 标签 v1', '当前工作树'])
  assert.ok(ui.calls.some(call => call.endpoint === 'agents/runs/index' && call.payload.agent_id === agentId))
  await ui.button('查看创建预览').props.onClick(); await ui.settle()
  assert.equal(ui.calls.find(call => call.endpoint === 'instances/preview').payload.source, sourceId)
  assert.ok(ui.button('确认创建'))
  ui.button('返回修改').props.onClick(); ui.render()
  field('选择来源版本').props.onChange({ target: { value: fixedSource } }); await ui.settle()

  ui.invalidate(); await ui.settle()
  assert.equal(sourceReads, 2)
  assert.equal(field('来源智能体').props.disabled, false)
  assert.equal(field('选择来源版本').props.disabled, false)
  assert.ok(ui.button('查看创建预览'))
  refresh.resolve(catalog); await ui.settle()
  assert.equal(field('选择来源版本').props.value, fixedSource)
  await ui.button('查看创建预览').props.onClick(); await ui.settle()
  assert.deepEqual(ui.calls.filter(call => call.endpoint === 'instances/preview').map(call => call.payload.source), [sourceId, fixedSource])
  assert.match(ui.text(), /来源版本.*Git 标签 release\/v2.*固定提交/)
  assert.ok(ui.button('确认创建'))
  assert.equal(ui.calls.some(call => call.endpoint === 'instances/start-operation'), false)
  ui.unmount()
})

test('来源最近评测读取在途时仍可查看创建预览', async () => {
  const waiting = deferred()
  const ui = page({ respond(endpoint) {
    if (endpoint === 'agents/runs/index') return waiting.promise
  } })
  const input = label => ui.nodes().find(node => (node.type === 'input' || node.props.role === 'combobox') && node.props['aria-label'] === label)
  const select = label => ui.nodes().find(node => (node.type === 'select' || node.props.role === 'combobox') && node.props['aria-label'] === label)
  await ui.settle()
  openCreate(ui); await ui.settle()
  input('实例名').props.onChange({ target: { value: 'pending-evaluation-instance' } }); ui.render()
  chooseAgent(ui, '基础助手 · basic-agent')
  select('选择来源版本').props.onChange({ target: { value: 'experiment:EXP-basic-001' } }); ui.render()
  assert.equal(ui.buttons('查看创建预览')[0].props.disabled, false)
  await ui.button('查看创建预览').props.onClick(); await ui.settle()
  assert.equal(ui.calls.filter(call => call.endpoint === 'instances/preview').length, 1)
  assert.match(ui.text(), /确认创建业务实例/)
  waiting.resolve({ ok: true, value: { experiments: [] } })
  await ui.settle()
})

test('来源目录刷新不会重复重置同一来源的最近评测读取', async () => {
  const waiting = deferred()
  const ui = page({ updateDomains: ['catalog'], respond(endpoint) {
    if (endpoint === 'agents/runs/index') return waiting.promise
  } })
  const select = label => ui.nodes().find(node => (node.type === 'select' || node.props.role === 'combobox') && node.props['aria-label'] === label)
  await ui.settle()
  openCreate(ui); await ui.settle()
  chooseAgent(ui, '基础助手 · basic-agent')
  select('选择来源版本').props.onChange({ target: { value: 'experiment:EXP-basic-001' } }); ui.render()
  const reads = ui.calls.filter(call => call.endpoint === 'agents/runs/index').length
  ui.invalidate(); await ui.settle()
  assert.equal(ui.calls.filter(call => call.endpoint === 'agents/runs/index').length, reads)
  waiting.resolve({ ok: true, value: { experiments: [] } })
  await ui.settle()
})

test('单实例停止预览展示业务中断与数据保留影响，保持运行不派发', async () => {
  const ui = page({ respond(endpoint, payload) {
    if (endpoint === 'instances/preview' && payload.operation === 'stop') return { ok: true, value: {
      operation: 'stop', name: payload.name, source_id: 'experiment:EXP-basic-001', port: 3084, observed_state: 'running', observed_at: '2026-10-21T01:00:00.000Z',
      retention: { registration: '保留登记', home: '保留数据', runs: '保留运行记录' },
    } }
  } })
  await ui.settle()
  await ui.button('停止').props.onClick(); await ui.settle()
  assert.match(ui.text(), /停止业务实例？.*basic-instance.*本次预览状态.*运行中.*观察于/)
  assert.match(ui.text(), /业务访问将中断.*进行中的业务请求可能终止/)
  assert.match(ui.text(), /实例配置：保留登记；HOME 数据：保留数据.*已有运行记录：保留运行记录/)
  assert.match(ui.text(), /独立评测任务不在本次停止范围内/)
  assert.ok(ui.button('确认停止'))
  ui.button('保持运行').props.onClick(); ui.render()
  assert.equal(ui.button('确认停止'), undefined)
  assert.equal(ui.calls.some(call => call.endpoint === 'instances/start-operation'), false)
})

test('变体深链按固定版本筛选实例，并可按该版本进入创建界面', async () => {
  const agent_id = 'basic-agent', parent = `business:${agent_id}`, commit = 'a'.repeat(40), source = `${parent}@${commit}`
  const row = { agent_id, state: 'running', port: 3084, model_policy: { default: defaultModel } }
  const ui = page({ instances: [{ ...row, name: 'low-compute-instance', source_id: source, source_ref: `git:${commit}` },
    { ...row, name: 'parent-instance', source_id: parent }],
    target: { page: 'instances', agent_id, experiment_id: source },
    respond(endpoint) {
      if (endpoint === 'instances/sources') return { ok: true, value: { business_gateway_available: true, sources: [
        { source_id: parent, experiment_id: parent, agent_id, selectable: true, reason: '当前工作树' },
        { source_id: source, experiment_id: source, agent_id, source_ref: `git:${commit}`, variant_name: '低算力版', selectable: true, reason: '低算力变体' },
      ] } }
    },
  })
  try {
    const byLabel = label => ui.nodes().find(node => node.props['aria-label'] === label)
    await ui.settle()
    assert.equal(byLabel('实例登记来源筛选').props.value, source)
    assert.match(ui.text(), /low-compute-instance/)
    assert.doesNotMatch(ui.text(), /parent-instance/)
    ui.button('详情').props.onClick(); await ui.settle()
    assert.equal(ui.navigations.at(-1).experiment_id, source)
    ui.setTarget({ page: 'instances', agent_id, source_id: source }); await ui.settle()
    const picker = byLabel('选择来源版本')
    assert.equal(picker.props.value, source)
    assert.equal(picker.props.options.find(item => item.value === source).label, '低算力版')
  } finally { ui.unmount() }
})

test('来源深链预选精确版本，刷新目录不改写用户后来选择的版本', async () => {
  const ui = page({ target: { page: 'instances', source_id: 'experiment:EXP-other-002', agent_id: 'other-agent' } })
  const select = label => ui.nodes().find(node => (node.type === 'select' || node.props.role === 'combobox') && node.props['aria-label'] === label)
  await ui.settle()
  assert.equal(select('选择来源版本').props.value, 'experiment:EXP-other-002')
  assert.match(ui.text(), /此版本尚无评测记录.*EXP-other-002/)
  chooseAgent(ui, '基础助手 · basic-agent')
  select('选择来源版本').props.onChange({ target: { value: 'experiment:EXP-basic-001' } }); await ui.settle()
  ui.nodes().find(node => node.type === 'button' && node.props['aria-label'] === '关闭创建实例').props.onClick(); ui.render()
  openCreate(ui); await ui.settle()
  assert.match(ui.text(), /最近评测未通过.*3 项已选用例.*EXP-basic-001/)
  assert.equal(select('选择来源版本').props.value, 'experiment:EXP-basic-001')
})

test('来源评测读取失败保留准确来源并允许重新核对', async () => {
  let failed = true
  const ui = page({ target: { page: 'instances', source_id: 'experiment:EXP-basic-001', agent_id: 'basic-agent' }, respond(endpoint) {
    if (endpoint === 'agents/runs/index' && failed) return { ok: false, error: { message: '评测索引暂不可用' } }
  } })
  await ui.settle()
  assert.match(ui.text(), /最近评测读取失败.*EXP-basic-001.*读取原因：评测索引暂不可用/)
  assert.doesNotMatch(ui.text(), /此版本尚无评测记录/)
  failed = false
  ui.button('重新核对评测').props.onClick()
  await ui.settle()
  assert.equal(ui.calls.filter(call => call.endpoint === 'agents/runs/index').length, 2)
  assert.match(ui.text(), /最近评测未通过.*3 项已选用例.*EXP-basic-001/)
  assert.doesNotMatch(ui.text(), /读取原因：评测索引暂不可用/)
})

test('来源 Run 执行失败或取消时区分业务结论，创建预览冻结记录与核对时间', async () => {
  for (const [status, label] of [['failed', '最近评测执行失败'], ['cancelled', '最近评测已取消']]) {
    const ui = page({ target: { page: 'instances', source_id: 'experiment:EXP-basic-001', agent_id: 'basic-agent' }, respond(endpoint) {
      if (endpoint === 'agents/runs/index') return { ok: true, value: { experiments: [{ experiment_id: 'EXP-basic-001', runs: [{
        run_id: `run-${status}`, status, created_at: '2026-10-20T10:00:00Z', title: '当前来源评测',
        case_scope: '1 项已选用例', case_counts: { total: 1, passed: 1, failed: 0, inconclusive: 0, mixed: 0, pending: 0 }, effective_verdict: null,
      }] }] } }
    } })
    await ui.settle()
    assert.match(ui.text(), new RegExp(`${label}.*EXP-basic-001.*当前来源评测.*Run 记录于.*核对于`))
    assert.doesNotMatch(ui.text(), /最近评测尚无最终结论|最近评测通过/)
    ui.nodes().find(node => node.type === 'input' && node.props['aria-label'] === '实例名').props.onChange({ target: { value: `new-${status}` } })
    ui.render()
    await ui.button('查看创建预览').props.onClick(); await ui.settle()
    assert.match(ui.text(), new RegExp(`确认创建业务实例.*验证范围.*最近 Run：${label}.*记录于.*核对于`))
  }
})

test('已成功读取的来源评测可手动刷新，展示新的最近 Run', async () => {
  let title = '旧评测'
  const ui = page({ target: { page: 'instances', source_id: 'experiment:EXP-basic-001', agent_id: 'basic-agent' }, respond(endpoint) {
    if (endpoint === 'agents/runs/index') return { ok: true, value: { experiments: [{ experiment_id: 'EXP-basic-001', runs: [{
      run_id: `run-${title}`, status: 'completed', created_at: '2026-10-20T10:00:00Z', title,
      case_scope: '1 项已选用例', case_counts: { total: 1, passed: 1, failed: 0, inconclusive: 0, mixed: 0, pending: 0 }, effective_verdict: 'passed',
    }] }] } }
  } })
  await ui.settle()
  assert.match(ui.text(), /旧评测.*核对于/)
  title = '新评测'
  ui.button('重新核对评测').props.onClick(); await ui.settle()
  assert.match(ui.text(), /新评测.*核对于/)
  assert.doesNotMatch(ui.text(), /旧评测/)
  assert.equal(ui.calls.filter(call => call.endpoint === 'agents/runs/index').length, 2)
})

test('同页编辑保留选择；离开后再次从同一来源入口进入会恢复外部预选', async () => {
  const original = { page: 'instances', source_id: 'experiment:EXP-other-002', agent_id: 'other-agent' }
  const ui = page({ target: original })
  const select = label => ui.nodes().find(node => (node.type === 'select' || node.props.role === 'combobox') && node.props['aria-label'] === label)
  await ui.settle()
  chooseAgent(ui, '基础助手 · basic-agent')
  select('选择来源版本').props.onChange({ target: { value: 'experiment:EXP-basic-001' } }); await ui.settle()
  ui.setTarget({ page: 'instances' })
  ui.setTarget(original)
  assert.equal(select('选择来源版本').props.value, 'experiment:EXP-basic-001', '当前实例页内返回来源链接不应覆盖手工编辑')
  ui.setTarget({ page: 'agents', agent_id: 'other-agent' })
  ui.setTarget(original)
  assert.equal(select('选择来源版本').props.value, 'experiment:EXP-other-002', '重新从智能体页进入时使用外部预选')
})

test('创建自动端口从预览冻结到执行请求，失效预览不能执行', async () => {
  const ui = page()
  const input = label => ui.nodes().find(node => (node.type === 'input' || node.props.role === 'combobox') && node.props['aria-label'] === label)
  const select = label => ui.nodes().find(node => (node.type === 'select' || node.props.role === 'combobox') && node.props['aria-label'] === label)
  await ui.settle()
  openCreate(ui); await ui.settle()
  input('实例名').props.onChange({ target: { value: 'new-auto' } }); ui.render()
  chooseAgent(ui, '基础助手 · basic-agent')
  select('选择来源版本').props.onChange({ target: { value: 'experiment:EXP-basic-001' } }); await ui.settle()
  await ui.button('查看创建预览').props.onClick(); await ui.settle()
  assert.match(ui.text(), /内部 Runtime 端口.*3199/)
  await ui.button('确认创建').props.onClick(); await ui.settle()
  assert.deepEqual(JSON.parse(JSON.stringify(ui.calls.find(call => call.endpoint === 'instances/start-operation').payload, (key, value) => key === 'operation_id' ? undefined : value)), {
    operation: 'create', name: 'new-auto', source: 'experiment:EXP-basic-001', business_control: true, access_mode: 'anonymous', access_protocol: 'http', identity_mode: 'development', model_selection: defaultModel, expected_model_policy_hash: previewHash, expected_source_id: 'experiment:EXP-basic-001', port: 3199, expected_source_digest: 'sha256:' + 'a'.repeat(64),
  })

  const invalid = page({ respond(endpoint, payload) {
    if (endpoint === 'instances/preview') return { ok: true, value: { name: payload.name, operation: 'create', plan: { source_id: payload.source } } }
  } })
  await invalid.settle()
  openCreate(invalid); await invalid.settle()
  invalid.nodes().find(node => node.type === 'input' && node.props['aria-label'] === '实例名').props.onChange({ target: { value: 'invalid-auto' } }); invalid.render()
  chooseAgent(invalid, '基础助手 · basic-agent')
  invalid.nodes().find(node => (node.type === 'select' || node.props.role === 'combobox') && node.props['aria-label'] === '选择来源版本').props.onChange({ target: { value: 'experiment:EXP-basic-001' } }); await invalid.settle()
  await invalid.button('查看创建预览').props.onClick(); await invalid.settle()
  assert.match(invalid.text(), /预览缺少有效端口/)
  assert.equal(invalid.button('确认创建'), undefined)
  assert.equal(invalid.calls.some(call => call.endpoint === 'instances/start-operation'), false)
})

test('资产预检失败显示准确恢复动作并保留创建表单，不自动重放', async () => {
  const ui = page({ respond(endpoint, payload) {
    if (endpoint === 'instances/start-operation') return { ok: true, value: { name: payload.name, operation: 'create', ok: false,
      error: { code: 'candidate_assets_invalid', message: 'Candidate 装载资产不完整或不安全', details: {
        stage: 'candidate-assets', path: 'dsh/workspace/.env', reason: '文件缺失', next_action: '修复来源 Candidate 后重新预览；不会自动重试创建实例',
      } } } }
  } })
  await ui.settle(); openCreate(ui); await ui.settle()
  ui.nodes().find(node => node.type === 'input' && node.props['aria-label'] === '实例名').props.onChange({ target: { value: 'invalid-assets' } }); ui.render()
  chooseAgent(ui, '基础助手 · basic-agent')
  ui.nodes().find(node => (node.type === 'select' || node.props.role === 'combobox') && node.props['aria-label'] === '选择来源版本').props.onChange({ target: { value: 'experiment:EXP-basic-001' } }); await ui.settle()
  await ui.button('查看创建预览').props.onClick(); await ui.settle()
  await ui.button('确认创建').props.onClick(); await ui.settle()
  assert.match(ui.text(), /来源资产预检/)
  assert.match(ui.text(), /dsh\/workspace\/\.env/)
  assert.match(ui.text(), /修复来源 Candidate 后重新预览/)
  assert.match(ui.text(), /执行回执端口：尚未确认/)
  assert.doesNotMatch(ui.text(), /请核对当前端口和实例状态/)
  ui.button('返回修改').props.onClick(); await ui.settle()
  assert.equal(ui.nodes().find(node => node.type === 'input' && node.props['aria-label'] === '实例名').props.value, 'invalid-assets')
  assert.equal(ui.nodes().find(node => node.props.role === 'combobox' && node.props['aria-label'] === '选择来源版本').props.value, 'experiment:EXP-basic-001')
  ui.invalidate(); await ui.settle()
  assert.equal(ui.calls.filter(call => call.endpoint === 'instances/start-operation').length, 1)
})

test('协议登记冲突时详情显示核对失败原因，避免误报为默认 HTTP', async () => {
  const ui = page({ instances: [{ name: 'protocol-conflict', agent_id: 'basic-agent', state: 'running',
    source_id: 'experiment:EXP-basic-001', port: 3084, business_gateway: true, access_protocol_error: '实例与网关登记的访问协议不一致' }] })
  await ui.settle()
  ui.button('详情').props.onClick()
  await ui.settle()
  assert.match(ui.text(), /访问协议实例与网关登记的访问协议不一致/)
  assert.doesNotMatch(ui.text(), /访问协议HTTP/)
})

test('创建仅 HTTPS 实例时确认协议，回执采用后端网关地址，旧实例保留 HTTP', async () => {
  const accessUrl = 'https://192.168.1.20/agents/basic-agent/instances/new-guest/'
  const rows = [{ name: 'existing-guest', agent_id: 'basic-agent', state: 'running', source_id: 'experiment:EXP-basic-001', port: 3084,
    business_gateway: true, access_mode: 'anonymous', identity_mode: 'development', access_url: 'http://business.example:53105/agents/basic-agent/instances/existing-guest/', model_policy: { default: defaultModel } }]
  const ui = page({ instances: rows, respond(endpoint, payload) {
    if (endpoint === 'instances/sources') return { ok: true, value: { business_gateway_available: true, business_https_available: true, sources: [
      { source_id: 'experiment:EXP-basic-001', experiment_id: 'EXP-basic-001', agent_id: 'basic-agent', selectable: true, reason: '已登记' },
    ] } }
    if (endpoint === 'instances/preview' && payload.operation === 'create') return { ok: true, value: {
      operation: 'create', name: payload.name, access_mode: payload.access_mode, access_protocol: payload.access_protocol,
      identity_mode: payload.identity_mode, model_selection: payload.model_selection,
      model_policy_hash: previewHash, plan: { source_id: payload.source, port: payload.port ?? 3199,
        business_control: { source_digest: 'sha256:' + 'a'.repeat(64) } },
    } }
    if (endpoint === 'instances/start-operation' && payload.operation === 'create') {
      rows.push({ ...rows[0], name: payload.name, port: payload.port, access_protocol: payload.access_protocol, access_url: accessUrl })
      return { ok: true, value: { name: payload.name, operation: 'create', ok: true, access_url: accessUrl, value: { value: { port: payload.port } } } }
    }
  } })
  await ui.settle()
  assert.match(ui.text(), /经统一网关 · 无需登录.*http:\/\/business\.example:53105\/agents\/basic-agent\/instances\/existing-guest\//)
  ui.button('详情').props.onClick(); await ui.settle()
  assert.match(ui.text(), /内部 Web 端口.*访问方式.*经过网关，无需认证\（共享数据和会话\）.*已登记网关入口.*http:\/\/business\.example:53105\/agents\/basic-agent\/instances\/existing-guest\//)
  ui.button('返回实例列表').props.onClick(); ui.render()
  openCreate(ui); await ui.settle()
  ui.nodes().find(node => node.type === 'input' && node.props['aria-label'] === '实例名').props.onChange({ target: { value: 'new-guest' } }); ui.render()
  chooseAgent(ui, '基础助手 · basic-agent')
  ui.nodes().find(node => (node.type === 'select' || node.props.role === 'combobox') && node.props['aria-label'] === '选择来源版本').props.onChange({ target: { value: 'experiment:EXP-basic-001' } }); await ui.settle()
  ui.nodes().find(node => node.type === 'select' && node.props['aria-label'] === '访问协议').props.onChange({ target: { value: 'https-only' } }); ui.render()
  assert.equal(ui.nodes().find(node => node.type === 'select' && node.props['aria-label'] === '访问方式').props.value, 'anonymous')
  assert.equal(ui.nodes().find(node => (node.type === 'select' || node.props.role === 'combobox') && node.props['aria-label'] === '实例阶段').props.value, 'development')
  assert.match(ui.text(), /内部 Runtime 端口（可选）/)
  await ui.button('查看创建预览').props.onClick(); await ui.settle()
  assert.equal(ui.calls.find(call => call.endpoint === 'instances/preview').payload.identity_mode, 'development')
  assert.match(ui.text(), /开发调试 · 不要求发布身份签名/)
  assert.match(ui.text(), /访问方式.*经过网关，无需认证\（共享数据和会话\）.*访问协议仅 HTTPS.*内部 Runtime 端口.*127\.0\.0\.1:3199.*经统一网关路径.*\/agents\/basic-agent\/instances\/new-guest\//)
  await ui.button('确认创建').props.onClick(); await ui.settle()
  const submitted = ui.calls.find(call => call.endpoint === 'instances/start-operation').payload
  assert.equal(submitted.access_protocol, 'https-only')
  assert.equal(submitted.access_mode, 'anonymous')
  assert.match(ui.text(), /访问地址 https:\/\/192\.168\.1\.20\/agents\/basic-agent\/instances\/new-guest\//)
})

test('创建回执到达后等待登记回读，并展示实际登记来源而非提交来源', async () => {
  const instances = [{ name: 'basic-instance', agent_id: 'basic-agent', state: 'running', source_id: 'experiment:EXP-basic-001', port: 3084 }]
  const readback = deferred()
  let holdReadback = false
  const ui = page({ instances, respond(endpoint, payload) {
    if (endpoint === 'instances/start-operation') {
      instances.push({ name: payload.name, agent_id: 'basic-agent', state: 'running', source_id: payload.source, port: payload.port })
      return { ok: true, value: { name: payload.name, operation: payload.operation, ok: true, requested_source_id: payload.source } }
    }
    if (endpoint === 'instances/list' && holdReadback) return readback.promise
  } })
  await ui.settle()
  openCreate(ui); await ui.settle()
  ui.nodes().find(node => node.type === 'input' && node.props['aria-label'] === '实例名').props.onChange({ target: { value: 'readback-instance' } }); ui.render()
  chooseAgent(ui, '基础助手 · basic-agent')
  ui.nodes().find(node => (node.type === 'select' || node.props.role === 'combobox') && node.props['aria-label'] === '选择来源版本').props.onChange({ target: { value: 'experiment:EXP-basic-001' } }); await ui.settle()
  await ui.button('查看创建预览').props.onClick(); await ui.settle()
  holdReadback = true
  const execution = ui.button('确认创建').props.onClick()
  await ui.settle()
  assert.match(ui.text(), /操作回执：成功 1 项.*正在查询操作回执与实例登记|正在查询操作回执与实例登记.*操作回执：成功 1 项/)
  assert.match(ui.text(), /当前登记来源：正在核对/)
  assert.doesNotMatch(ui.text(), /正在读取操作预览|尚未观察到/)
  assert.equal(ui.buttons('关闭')[0].props.disabled, false, '执行回执已收到时可关闭弹窗并等待只读回查')
  assert.equal(ui.buttons('新建实例')[0].props.disabled, true, '回查未结束时不开始另一次创建')
  assert.equal(ui.calls.filter(call => call.endpoint === 'instances/start-operation').length, 1)
  readback.resolve({ ok: true, value: { instances: instances.map(item => item.name === 'readback-instance' ? { ...item, source_id: 'experiment:EXP-other-002' } : item) } })
  await execution; await ui.settle()
  assert.match(ui.text(), /提交来源：experiment:EXP-basic-001；当前登记来源（核对于 .*）：experiment:EXP-other-002/)
  assert.match(ui.text(), /当前登记与本次操作预期不一致/)
  assert.ok(ui.button('重新读取实例登记'))
  assert.equal(ui.buttons('关闭')[0].props.disabled, false)
  assert.equal(ui.calls.filter(call => call.endpoint === 'instances/start-operation').length, 1)
})

test('创建回执成功但登记读取失败时保持未知，手动重读只读取不重放创建', async () => {
  const instances = [{ name: 'basic-instance', agent_id: 'basic-agent', state: 'running', source_id: 'experiment:EXP-basic-001', port: 3084 }]
  let failReadback = true
  let created = false
  const ui = page({ instances, respond(endpoint, payload) {
    if (endpoint === 'instances/start-operation') {
      created = true
      instances.push({ name: payload.name, agent_id: 'basic-agent', state: 'running', source_id: payload.source, port: payload.port })
      return { ok: true, value: { name: payload.name, operation: payload.operation, ok: true, requested_source_id: payload.source } }
    }
    if (endpoint === 'instances/list' && created && failReadback) return { ok: false, error: { message: '登记读取暂时失败' } }
  } })
  await ui.settle()
  openCreate(ui); await ui.settle()
  ui.nodes().find(node => node.type === 'input' && node.props['aria-label'] === '实例名').props.onChange({ target: { value: 'retry-instance' } }); ui.render()
  chooseAgent(ui, '基础助手 · basic-agent')
  ui.nodes().find(node => (node.type === 'select' || node.props.role === 'combobox') && node.props['aria-label'] === '选择来源版本').props.onChange({ target: { value: 'experiment:EXP-basic-001' } }); await ui.settle()
  await ui.button('查看创建预览').props.onClick(); await ui.settle()
  await ui.button('确认创建').props.onClick(); await ui.settle()
  assert.match(ui.text(), /操作回执：成功 1 项/)
  assert.match(ui.text(), /当前登记来源.*未知，登记读取未完成/)
  assert.match(ui.text(), /操作回执已成功，但当前实例登记未知/)
  assert.ok(ui.button('重新读取实例登记'))
  failReadback = false
  await ui.button('重新读取实例登记').props.onClick(); await ui.settle()
  assert.match(ui.text(), /当前登记来源（核对于 .*）：experiment:EXP-basic-001/)
  assert.doesNotMatch(ui.text(), /操作回执已成功，但当前实例登记未知/)
  assert.equal(ui.button('重新读取实例登记'), undefined)
  assert.equal(ui.calls.filter(call => call.endpoint === 'instances/start-operation').length, 1)
})

test('执行回读被实时列表刷新覆盖时仍使用本次回读结果核对登记', async () => {
  const instances = [{ name: 'basic-instance', agent_id: 'basic-agent', state: 'running', source_id: 'experiment:EXP-basic-001', port: 3084 }]
  const delayedReadback = deferred()
  let submitted = false, held = false
  const ui = page({ instances, respond(endpoint, payload) {
    if (endpoint === 'instances/start-operation') {
      submitted = true
      instances.push({ name: payload.name, agent_id: 'basic-agent', state: 'running', source_id: payload.source, port: payload.port })
      return { ok: true, value: { name: payload.name, operation: payload.operation, ok: true, requested_source_id: payload.source } }
    }
    if (endpoint === 'instances/list' && submitted && !held) { held = true; return delayedReadback.promise }
  } })
  await ui.settle()
  openCreate(ui); await ui.settle()
  ui.nodes().find(node => node.type === 'input' && node.props['aria-label'] === '实例名').props.onChange({ target: { value: 'race-instance' } }); ui.render()
  chooseAgent(ui, '基础助手 · basic-agent')
  ui.nodes().find(node => (node.type === 'select' || node.props.role === 'combobox') && node.props['aria-label'] === '选择来源版本').props.onChange({ target: { value: 'experiment:EXP-basic-001' } }); await ui.settle()
  await ui.button('查看创建预览').props.onClick(); await ui.settle()
  const execution = ui.button('确认创建').props.onClick()
  await ui.settle()
  assert.match(ui.text(), /当前登记来源：正在核对/)
  ui.invalidate(); await ui.settle()
  delayedReadback.resolve({ ok: true, value: { instances: instances.map(item => item.name === 'race-instance' ? { ...item, source_id: 'experiment:EXP-other-002' } : item) } })
  await execution; await ui.settle()
  assert.match(ui.text(), /当前登记来源（核对于 .*）：experiment:EXP-basic-001；登记状态：运行中/)
  assert.doesNotMatch(ui.text(), /当前登记来源（核对于 .*）：experiment:EXP-other-002/)
  assert.doesNotMatch(ui.text(), /当前实例登记未知/)
  assert.equal(ui.calls.filter(call => call.endpoint === 'instances/start-operation').length, 1)
})

test('停止成功后回读登记状态、来源和时间，仍仅执行一次停止', async () => {
  const instances = [{ name: 'basic-instance', agent_id: 'basic-agent', state: 'running', source_id: 'experiment:EXP-basic-001', port: 3084 }]
  const ui = page({ instances, respond(endpoint, payload) {
    if (endpoint === 'instances/start-operation') {
      instances[0] = { ...instances[0], state: 'absent' }
      return { ok: true, value: { name: payload.name, operation: payload.operation, ok: true } }
    }
  } })
  await ui.settle()
  await ui.button('停止').props.onClick(); await ui.settle()
  await ui.button('确认停止').props.onClick(); await ui.settle()
  assert.match(ui.text(), /当前登记状态（核对于 .*）：无容器；登记来源：experiment:EXP-basic-001/)
  assert.doesNotMatch(ui.text(), /当前登记与本次操作预期不一致/)
  assert.equal(ui.calls.filter(call => call.endpoint === 'instances/start-operation').length, 1)
})

test('统一业务默认用于新实例预选，切换来源智能体仍共享可用范围', async () => {
  const ui = page()
  const select = label => ui.nodes().find(node => (node.type === 'select' || node.props.role === 'combobox') && node.props['aria-label'] === label)
  const input = label => ui.nodes().find(node => (node.type === 'input' || node.props.role === 'combobox') && node.props['aria-label'] === label)
  await ui.settle()
  const initialReads = ui.calls.filter(call => call.endpoint === 'models/list').length
  openCreate(ui); await ui.settle()
  assert.ok(ui.calls.filter(call => call.endpoint === 'models/list').length > initialReads, '打开表单时重新读取模型范围')
  chooseAgent(ui, '基础助手 · basic-agent')
  assert.equal(select('新实例默认模型').props.value, JSON.stringify(['provider-a', 'base-model']))
  chooseAgent(ui, '其他助手 · other-agent')
  input('实例名').props.onChange({ target: { value: 'other-instance' } }); ui.render()
  select('选择来源版本').props.onChange({ target: { value: 'experiment:EXP-other-002' } }); await ui.settle()
  assert.equal(select('新实例默认模型').props.value, JSON.stringify(['provider-a', 'base-model']))
  assert.equal(ui.buttons('查看创建预览')[0].props.disabled, false)
  assert.deepEqual(JSON.parse(JSON.stringify(select('新实例默认模型').props.options.filter(node => !node.disabled).map(node => node.value))),
    [JSON.stringify(['provider-a', 'base-model']), JSON.stringify(['provider-a', 'variant-model']), JSON.stringify(['provider-b', 'other-model'])])
  select('新实例默认模型').props.onChange({ target: { value: JSON.stringify(['provider-b', 'other-model']) } }); ui.render()
  await ui.button('查看创建预览').props.onClick(); await ui.settle()
  assert.deepEqual(JSON.parse(JSON.stringify(ui.calls.find(call => call.endpoint === 'instances/preview').payload.model_selection)), { provider: 'provider-b', model: 'other-model' })
})

test('业务模型目录为空时创建入口说明原因且不派发预览', async () => {
  const ui = page({ respond(endpoint) {
    if (endpoint === 'models/list') return { ok: true, value: { ...modelList, business_allowed: [], business_default: null, migration_required: true } }
  } })
  await ui.settle()
  openCreate(ui); await ui.settle()
  chooseAgent(ui, '基础助手 · basic-agent')
  ui.nodes().find(node => node.type === 'input' && node.props['aria-label'] === '实例名').props.onChange({ target: { value: 'new-instance' } }); ui.render()
  ui.nodes().find(node => (node.type === 'select' || node.props.role === 'combobox') && node.props['aria-label'] === '选择来源版本').props.onChange({ target: { value: 'experiment:EXP-basic-001' } }); ui.render()
  assert.match(ui.text(), /尚无可供业务实例使用的模型.*设置 → 模型/)
  assert.equal(ui.button('查看创建预览'), undefined)
  assert.equal(ui.calls.some(call => call.endpoint === 'instances/preview'), false)
})

test('版本模型绑定用于新实例默认，未主动改选不提交全局默认覆盖', async () => {
  const ui = page({ respond(endpoint, payload) {
    if (endpoint === 'instances/sources') return { ok: true, value: { business_gateway_available: true, sources: [{ source_id: 'experiment:EXP-basic-001', experiment_id: 'EXP-basic-001', agent_id: 'basic-agent', selectable: true, reason: '已登记', model_binding: alternateModel }] } }
    if (endpoint === 'instances/preview') return { ok: true, value: { operation: payload.operation, name: payload.name, plan: { source_id: payload.source, port: 3199, business_control: { source_digest: 'sha256:' + 'a'.repeat(64) } }, access_mode: payload.access_mode, identity_mode: payload.identity_mode, model_selection: payload.model_selection ?? alternateModel, model_policy_hash: previewHash } }
  } })
  const select = label => ui.nodes().find(node => node.props['aria-label'] === label && node.props.role === 'combobox')
  await ui.settle(); openCreate(ui); await ui.settle(); chooseAgent(ui, '基础助手 · basic-agent')
  ui.nodes().find(node => node.type === 'input' && node.props['aria-label'] === '实例名').props.onChange({ target: { value: 'bound-instance' } }); ui.render()
  select('选择来源版本').props.onChange({ target: { value: 'experiment:EXP-basic-001' } }); await ui.settle()
  assert.equal(select('新实例默认模型').props.value, JSON.stringify(['provider-a', 'variant-model']))
  assert.match(ui.text(), /使用所选版本的主角色模型绑定/)
  await ui.button('查看创建预览').props.onClick(); await ui.settle()
  assert.equal(ui.calls.find(call => call.endpoint === 'instances/preview').payload.model_selection, undefined)
  assert.ok(ui.text().includes('变体模型'))
})

test('版本绑定模型不可用时保留该模型并说明原因，不能回落全局默认', async () => {
  const ui = page({ respond(endpoint) {
    if (endpoint === 'instances/sources') return { ok: true, value: { business_gateway_available: true, sources: [{ source_id: 'experiment:EXP-basic-001', experiment_id: 'EXP-basic-001', agent_id: 'basic-agent', selectable: true, reason: '已登记', model_binding: { provider: 'missing', model: 'missing' } }] } }
  } })
  await ui.settle(); openCreate(ui); await ui.settle(); chooseAgent(ui, '基础助手 · basic-agent')
  ui.nodes().find(node => node.props['aria-label'] === '选择来源版本').props.onChange({ target: { value: 'experiment:EXP-basic-001' } }); await ui.settle()
  assert.match(ui.text(), /所选模型已不在当前业务模型目录/)
  assert.equal(ui.button('查看创建预览'), undefined)
  assert.equal(ui.calls.some(call => call.endpoint === 'instances/preview'), false)
})

test('实例详情更改默认模型需预览重启或启动，回执冻结所选模型和配置摘要', async () => {
  const ui = page()
  await ui.settle()
  await ui.button('详情').props.onClick(); await ui.settle()
  assert.match(ui.text(), /登记默认模型.*模型服务 A · 基础模型/)
  const beforeReads = ui.calls.filter(call => call.endpoint === 'models/list').length
  ui.button('更改默认模型').props.onClick(); await ui.settle()
  assert.ok(ui.calls.filter(call => call.endpoint === 'models/list').length > beforeReads, '打开实例模型编辑时重新读取授权')
  assert.equal(ui.button('预览并重启'), undefined, '与当前登记相同时无需重启')
  const chooser = ui.nodes().find(node => (node.type === 'select' || node.props.role === 'combobox') && node.props['aria-label'] === '实例默认模型')
  chooser.props.onChange({ target: { value: JSON.stringify(['provider-a', 'variant-model']) } }); ui.render()
  await ui.button('预览并重启').props.onClick(); await ui.settle()
  assert.deepEqual(JSON.parse(JSON.stringify(ui.calls.find(call => call.endpoint === 'instances/preview').payload)), { operation: 'restart', name: 'basic-instance', model_selection: alternateModel })
  assert.match(ui.text(), /默认模型.*模型服务 A · 变体模型/)
  await ui.button('确认重启 1 项').props.onClick(); await ui.settle()
  assert.deepEqual(JSON.parse(JSON.stringify(ui.calls.find(call => call.endpoint === 'instances/start-operation').payload, (key, value) => key === 'operation_id' ? undefined : value)), { operation: 'restart', name: 'basic-instance', model_selection: alternateModel, expected_model_policy_hash: previewHash, expected_source_id: 'experiment:EXP-basic-001', port: 3084 })
  assert.match(ui.text(), /尚未从实例登记核对到所选默认模型/)
  assert.match(ui.text(), /已有 Session 的模型不会在此处自动切换|当前 Session 的实际模型需单独核对/)

  const stopped = page({ instances: [{ name: 'stopped-instance', agent_id: 'basic-agent', state: 'stopped', source_id: 'experiment:EXP-basic-001', port: 3086, model_policy: { default: defaultModel } }] })
  await stopped.settle()
  await stopped.button('详情').props.onClick(); await stopped.settle()
  stopped.button('更改默认模型').props.onClick(); await stopped.settle()
  stopped.nodes().find(node => (node.type === 'select' || node.props.role === 'combobox') && node.props['aria-label'] === '实例默认模型').props.onChange({ target: { value: JSON.stringify(['provider-a', 'variant-model']) } }); stopped.render()
  await stopped.button('预览并启动').props.onClick(); await stopped.settle()
  assert.equal(stopped.calls.find(call => call.endpoint === 'instances/preview').payload.operation, 'start')
})

test('同名实例切换运行代次作废旧预览，迟到响应不会恢复确认', async () => {
  const name = 'basic-instance'
  const route = digit => ({ page: 'instances', instance_name: name, runtime_generation: `sha256:${digit.repeat(64)}` })
  const delayed = deferred()
  let previewReads = 0
  const ui = page({ target: route('a'), respond(endpoint) {
    if (endpoint === 'instances/preview' && ++previewReads === 2) return delayed.promise
  } })
  await ui.settle()
  ui.button('更改默认模型').props.onClick()
  await ui.settle()
  ui.nodes().find(node => node.props['aria-label'] === '实例默认模型').props.onChange({
    target: { value: JSON.stringify(['provider-a', 'variant-model']) },
  })
  ui.render()
  await ui.button('预览并重启').props.onClick()
  await ui.settle()
  assert.ok(ui.button('确认重启 1 项'))
  ui.setTarget({ ...route('a'), tab: 'logs' })
  assert.ok(ui.button('确认重启 1 项'), '同一运行代次内切换页签应保留确认')

  ui.setTarget({ ...route('b'), tab: 'overview' })
  await ui.settle()
  assert.equal(ui.button('确认重启 1 项'), undefined)
  const preview = ui.button('预览并重启').props.onClick()
  await ui.settle()
  assert.equal(previewReads, 2)
  const nextTarget = route('c')
  ui.setTarget(nextTarget)
  await ui.settle()
  assert.ok(ui.calls.some(call => call.endpoint === 'instances/detail' && call.payload.expected_runtime_generation === nextTarget.runtime_generation))
  delayed.resolve({ ok: true, value: {
    name, operation: 'restart', model_selection: alternateModel, model_policy_hash: previewHash,
    plan: { source_id: 'experiment:EXP-basic-001', port: 3084 },
  } })
  await preview
  await ui.settle()
  assert.equal(ui.button('确认重启 1 项'), undefined)
  assert.equal(ui.calls.some(call => call.endpoint === 'instances/start-operation'), false)
  ui.unmount()
})

test('同一智能体创建深链切换来源版本作废旧确认并保留输入', async () => {
  const agent = 'basic-agent'
  const versions = ['a', 'b'].map(digit => digit.repeat(40))
  const sources = versions.map(commit => ({
    source_id: `business:${agent}@${commit}`, source_ref: `git:${commit}`,
    experiment_id: `business:${agent}`, agent_id: agent, profile: 'web', selectable: true, reason: '已登记',
  }))
  const route = source => ({ page: 'instances', agent_id: agent, source_id: source.source_id })
  const ui = page({ target: route(sources[0]), respond(endpoint, payload) {
    if (endpoint === 'instances/sources') return { ok: true, value: { business_gateway_available: true, sources } }
    if (endpoint === 'instances/preview') return { ok: true, value: {
      operation: 'create', name: payload.name, access_protocol: payload.access_protocol,
      model_selection: defaultModel, model_policy_hash: previewHash,
      plan: { source_id: payload.source, port: 3084, business_control: { source_digest: assetDigest } },
    } }
  } })
  await ui.settle()
  const field = label => ui.nodes().find(node => node.props['aria-label'] === label)
  field('实例名').props.onChange({ target: { value: 'draft-instance' } })
  ui.render()
  await ui.button('查看创建预览').props.onClick()
  await ui.settle()
  assert.ok(ui.button('确认创建'))

  ui.setTarget(route(sources[1]))
  await ui.settle()
  assert.equal(ui.button('确认创建'), undefined)
  assert.equal(field('实例名').props.value, 'draft-instance')
  assert.equal(field('选择来源版本').props.value, sources[1].source_id)
  assert.equal(ui.calls.filter(call => call.endpoint === 'instances/preview').length, 1)
  await ui.button('查看创建预览').props.onClick()
  await ui.settle()
  assert.deepEqual(ui.calls.filter(call => call.endpoint === 'instances/preview').map(call => call.payload.source),
    sources.map(source => source.source_id))
  assert.equal(ui.calls.some(call => call.endpoint === 'instances/start-operation'), false)
  ui.unmount()
})

test('实例重启后回读到新登记默认模型才结束模型编辑', async () => {
  const instances = [{ name: 'basic-instance', agent_id: 'basic-agent', state: 'running', source_id: 'experiment:EXP-basic-001', port: 3084, model_policy: { default: defaultModel } }]
  const ui = page({ instances, respond(endpoint, payload) {
    if (endpoint === 'instances/start-operation') instances[0] = { ...instances[0], model_policy: { default: payload.model_selection } }
  } })
  await ui.settle()
  await ui.button('详情').props.onClick(); await ui.settle()
  ui.button('更改默认模型').props.onClick(); await ui.settle()
  ui.nodes().find(node => (node.type === 'select' || node.props.role === 'combobox') && node.props['aria-label'] === '实例默认模型').props.onChange({ target: { value: JSON.stringify(['provider-a', 'variant-model']) } }); ui.render()
  await ui.button('预览并重启').props.onClick(); await ui.settle()
  await ui.button('确认重启 1 项').props.onClick(); await ui.settle()
  assert.doesNotMatch(ui.text(), /尚未从实例登记核对到所选默认模型/)
  assert.match(ui.text(), /登记默认模型.*模型服务 A · 变体模型/)
  assert.equal(ui.button('取消更改'), undefined)
})

test('模型目录读取失败或预览缺少模型摘要时不派发实例操作', async () => {
  let failModels = true
  const ui = page({ respond(endpoint, payload) {
    if (endpoint === 'models/list' && failModels) return { ok: false, error: { message: '模型目录暂时不可用' } }
    if (endpoint === 'instances/preview') return { ok: true, value: { name: payload.name, operation: payload.operation, plan: { source_id: payload.source, port: 3199 }, model_selection: payload.model_selection } }
  } })
  await ui.settle()
  openCreate(ui); await ui.settle()
  assert.match(ui.text(), /模型目录暂时不可用/)
  failModels = false
  ui.button('刷新模型').props.onClick(); await ui.settle()
  const select = label => ui.nodes().find(node => (node.type === 'select' || node.props.role === 'combobox') && node.props['aria-label'] === label)
  ui.nodes().find(node => node.type === 'input' && node.props['aria-label'] === '实例名').props.onChange({ target: { value: 'new-instance' } }); ui.render()
  chooseAgent(ui, '基础助手 · basic-agent')
  select('选择来源版本').props.onChange({ target: { value: 'experiment:EXP-basic-001' } }); await ui.settle()
  await ui.button('查看创建预览').props.onClick(); await ui.settle()
  assert.match(ui.text(), /预览未确认所选模型及配置摘要/)
  assert.equal(ui.button('确认创建'), undefined)
  assert.equal(ui.calls.some(call => call.endpoint === 'instances/start-operation'), false)
})

test('失效来源保持原值并显示字段错误，无可用版本时不能直接创建', async () => {
  const ui = page({ target: { page: 'instances', source_id: 'experiment:EXP-missing-003', agent_id: 'empty-agent' } })
  await ui.settle()
  assert.equal(ui.buttons('手动输入来源表达式').length, 0)
  assert.equal(ui.nodes().some(node => node.type === 'input' && node.props['aria-label'] === '来源'), false)
  assert.match(ui.text(), /原来源：experiment:EXP-missing-003/)
  assert.match(ui.text(), /该版本的装载声明不可用/)
  assert.match(ui.text(), /没有可用的装载版本/)
  assert.equal(ui.buttons('查看创建预览')[0].props.disabled, true)
  assert.equal(ui.calls.some(call => call.endpoint === 'instances/preview'), false)
})

test('批量预览失败不阻止其它目标；执行回执区分成功、失败、未知和未派发', async () => {
  const instances = ['one', 'two', 'three', 'four', 'five'].map(name => ({ name, state: 'running', source_id: 'experiment:EXP-basic-001', port: 3084 }))
  const ui = page({ instances, respond(endpoint, payload) {
    if (endpoint === 'instances/batch-preview') return { ok: true, value: { previews: payload.items.map(item => item.name === 'two'
      ? { name: item.name, operation: item.operation, ok: false, error: { message: '来源不可用' } }
      : { name: item.name, operation: item.operation, ok: true, value: { name: item.name, operation: item.operation, source_id: 'experiment:EXP-basic-001', observed_state: 'running', observed_at: '2026-10-21T01:00:00.000Z', retention: { home: '保留', sessions: '保留', source: '保留', runs: '保留', registration: '保留' } } }) } }
    if (endpoint === 'instances/start-operation' && payload.name === 'three') return { ok: true, value: { name: payload.name, operation: payload.operation, ok: false, error: { message: '停止失败' } } }
    if (endpoint === 'instances/start-operation' && payload.name === 'four') throw new Error('连接断开')
  } })
  await ui.settle()
  ui.nodes().find(node => node.type === 'input' && node.props['aria-label'] === '全选当前列表实例').props.onChange({ target: { checked: true } }); ui.render()
  await ui.button('停止').props.onClick(); await ui.settle()
  assert.match(ui.text(), /共选择 5 项 · 可确认 4 项 · 预览失败 1 项/)
  assert.match(ui.text(), /来源不可用/)
  assert.ok(ui.button('确认停止 4 项'))
  await ui.button('确认停止 4 项').props.onClick(); await ui.settle()
  assert.match(ui.text(), /成功 1 项，失败 1 项，结果未知 1 项，未派发 2 项/)
  assert.deepEqual(ui.calls.filter(call => call.endpoint === 'instances/start-operation').map(call => call.payload.name), ['one', 'three', 'four'])
  ui.button('关闭').props.onClick(); ui.render()
  for (const [index, name, outcome] of [[0, 'one', '成功'], [1, 'two', '未派发'], [2, 'three', '失败'], [3, 'four', '结果未知'], [4, 'five', '未派发']]) {
    if (index > 0) { ui.button('返回实例列表').props.onClick(); ui.render() }
    await ui.buttons('详情')[index].props.onClick(); await ui.settle()
    ui.tab('操作回执').props.onClick(); ui.render()
    const panel = ui.nodes().find(node => node.props?.id === 'instance-panel-receipts')
    assert.match(ui.text(panel), new RegExp(`${name} · 停止 · ${outcome}`))
    assert.equal(ui.nodes(panel).filter(node => node.props?.className === 'instance-receipt-ok' || node.props?.className === 'instance-receipt-bad').length, 1, '只显示当前实例的逐项结果')
  }
  assert.deepEqual(JSON.parse(JSON.stringify(ui.navigations.at(-1))), { page: 'instances', instance_name: 'five', tab: 'receipts' })
})

test('操作回执仅在本页会话可回看，目标不符的成功响应按未知结果呈现', async () => {
  const ui = page({ respond(endpoint, payload) {
    if (endpoint === 'instances/start-operation') return { ok: true, value: { name: 'another-instance', operation: payload.operation, ok: true } }
  } })
  await ui.settle()
  await ui.button('重启').props.onClick(); await ui.settle()
  await ui.button('确认重启 1 项').props.onClick(); await ui.settle()
  assert.match(ui.text(), /结果未知 1 项/)
  assert.match(ui.text(), /操作回执目标与提交目标不一致/)
  ui.button('关闭').props.onClick(); ui.render()
  await ui.button('详情').props.onClick(); await ui.settle()
  ui.tab('操作回执').props.onClick(); ui.render()
  const panel = ui.nodes().find(node => node.props?.id === 'instance-panel-receipts')
  assert.match(ui.text(panel), /basic-instance · 重启 · 结果未知/)
  assert.doesNotMatch(ui.text(panel), /another-instance/)

  const fresh = page({ target: { page: 'instances', instance_name: 'basic-instance', tab: 'receipts' } })
  await fresh.settle()
  assert.equal(fresh.tab('操作回执').props['aria-selected'], true)
  assert.match(fresh.text(), /本页尚无此实例的操作回执/)
})

test('实例详情深链恢复指定页签，关闭后返回实例列表', async () => {
  const ui = page({ target: { page: 'instances', instance_name: 'basic-instance', tab: 'logs' } })
  await ui.settle()
  assert.equal(ui.tab('运行日志').props['aria-selected'], true)
  ui.tab('概览').props.onClick(); ui.render()
  assert.deepEqual(JSON.parse(JSON.stringify(ui.navigations.at(-1))), { page: 'instances', instance_name: 'basic-instance', tab: 'overview' })
  ui.button('返回实例列表').props.onClick(); ui.render()
  assert.deepEqual(JSON.parse(JSON.stringify(ui.navigations.at(-1))), { page: 'instances' })
  assert.equal(ui.tab('概览'), undefined)
})

test('无效实例深链提供返回列表入口并清除错误', async () => {
  const ui = page({ instances: [], target: { page: 'instances', instance_name: 'missing-instance' }, respond(endpoint) {
    if (endpoint === 'instances/detail') return { ok: false, error: { message: '实例不存在' } }
  } })
  await ui.settle()
  assert.match(ui.text(), /不存在或已移除/)
  ui.button('返回实例列表').props.onClick(); ui.render()
  assert.deepEqual(JSON.parse(JSON.stringify(ui.navigations.at(-1))), { page: 'instances' })
  assert.doesNotMatch(ui.text(), /不存在或已移除/)
})

test('实例详情按任务切换页签，嵌入地址取自接口且刷新后保留代码与当前页签', async () => {
  const ui = page()
  await ui.settle()
  await ui.button('详情').props.onClick(); await ui.settle()
  assert.ok(ui.nodes().some(node => node.props?.role === 'tablist' && node.props['aria-label'] === '实例详情'))
  assert.equal(ui.tab('概览').props['aria-selected'], true)
  assert.equal(ui.text().includes('basic-instance: runtime ready'), false, '默认概览不铺开运行日志')
  ui.tab('网站嵌入').props.onClick(); ui.render()
  await ui.button('生成 iframe 代码').props.onClick(); await ui.settle()
  assert.equal(ui.calls.filter(call => call.endpoint === 'instances/url').length, 1)
  assert.deepEqual(JSON.parse(JSON.stringify(ui.calls.find(call => call.endpoint === 'instances/url').payload)), { name: 'basic-instance' })
  assert.match(ui.text(), /src="http:\/\/127\.0\.0\.1:3084\/assistant\/"/)
  await ui.button('复制嵌入代码').props.onClick(); await ui.settle()
  assert.equal(ui.copied.length, 1)
  assert.match(ui.copied[0], /<iframe\n  src="http:\/\/127\.0\.0\.1:3084\/assistant\/"/)
  ui.invalidate(); await ui.settle()
  assert.equal(ui.tab('网站嵌入').props['aria-selected'], true)
  assert.match(ui.text(), /src="http:\/\/127\.0\.0\.1:3084\/assistant\/"/)
  assert.equal(ui.calls.filter(call => call.endpoint === 'instances/url').length, 1, '后台刷新不能重新生成或清空用户已取得的嵌入代码')
  ui.tab('运行日志').props.onClick(); ui.render()
  assert.match(ui.text(), /basic-instance: runtime ready/)
})

test('切换实例重置为概览，不沿用前一个实例的嵌入代码或日志', async () => {
  const ui = page({ instances: [
    { name: 'basic-instance', state: 'running', source_id: 'experiment:EXP-basic-001', port: 3084 },
    { name: 'other-instance', state: 'running', source_id: 'experiment:EXP-other-002', port: 3085 },
  ] })
  await ui.settle()
  await ui.buttons('详情')[0].props.onClick(); await ui.settle()
  ui.tab('网站嵌入').props.onClick(); ui.render()
  await ui.button('生成 iframe 代码').props.onClick(); await ui.settle()
  ui.tab('运行日志').props.onClick(); ui.render()
  assert.match(ui.text(), /basic-instance: runtime ready/)
  ui.button('返回实例列表').props.onClick(); ui.render()
  await ui.buttons('详情')[1].props.onClick(); await ui.settle()
  assert.equal(ui.tab('概览').props['aria-selected'], true)
  assert.equal(ui.text().includes('basic-instance: runtime ready'), false)
  ui.tab('网站嵌入').props.onClick(); ui.render()
  assert.equal(ui.button('复制嵌入代码'), undefined)
  assert.equal(ui.text().includes('src="http://127.0.0.1:3084/assistant/"'), false)
  ui.tab('运行日志').props.onClick(); ui.render()
  assert.match(ui.text(), /other-instance: runtime ready/)
})

test('关闭详情后忽略迟到的后台详情与嵌入地址回执', async () => {
  const pendingDetail = deferred(), pendingUrl = deferred()
  let detailReads = 0
  const ui = page({ respond(endpoint) {
    if (endpoint === 'instances/detail' && ++detailReads > 1) return pendingDetail.promise
    if (endpoint === 'instances/url') return pendingUrl.promise
  } })
  await ui.settle()
  await ui.button('详情').props.onClick(); await ui.settle()
  ui.tab('网站嵌入').props.onClick(); ui.render()
  ui.button('生成 iframe 代码').props.onClick(); await ui.settle()
  ui.invalidate(); await ui.settle()
  ui.button('返回实例列表').props.onClick(); ui.render()
  pendingDetail.resolve({ ok: true, value: { instance: { name: 'basic-instance', state: 'running', port: 3084 }, runs: [], session_scope: { note: '迟到的详情' } } })
  pendingUrl.resolve({ ok: true, value: { url: 'http://127.0.0.1:3084/assistant/', lan_access: false } })
  await ui.settle()
  assert.equal(ui.tab('概览'), undefined, '关闭后的迟到回执不能重新打开详情')
  assert.equal(ui.text().includes('迟到的详情'), false)
  assert.equal(ui.text().includes('<iframe'), false)
})

test('实例登记消失时清理已生成的嵌入代码，也忽略进行中地址请求的迟到回执', async () => {
  const instances = [{ name: 'basic-instance', state: 'running', port: 3084 }]
  const pendingUrl = deferred()
  let registered = true, delayUrl = false
  const ui = page({ instances, respond(endpoint) {
    if (endpoint === 'instances/list') return { ok: true, value: { instances: registered ? instances : [] } }
    if (endpoint === 'instances/url' && delayUrl) return pendingUrl.promise
  } })
  await ui.settle()
  await ui.button('详情').props.onClick(); await ui.settle()
  ui.tab('网站嵌入').props.onClick(); ui.render()
  await ui.button('生成 iframe 代码').props.onClick(); await ui.settle()
  assert.ok(ui.button('复制嵌入代码'))

  registered = false
  ui.invalidate(); await ui.settle()
  assert.match(ui.text(), /不存在或已移除/)
  assert.equal(ui.button('复制嵌入代码'), undefined)
  assert.equal(ui.text().includes('<iframe'), false)
  assert.equal(ui.buttons('生成 iframe 代码')[0].props.disabled, true)

  registered = true
  ui.invalidate(); await ui.settle()
  delayUrl = true
  ui.button('生成 iframe 代码').props.onClick(); await ui.settle()
  registered = false
  ui.invalidate(); await ui.settle()
  pendingUrl.resolve({ ok: true, value: { url: 'http://127.0.0.1:3084/assistant/', lan_access: false } })
  await ui.settle()
  assert.match(ui.text(), /不存在或已移除/)
  assert.equal(ui.button('复制嵌入代码'), undefined)
  assert.equal(ui.text().includes('<iframe'), false, '登记消失后迟到的地址不能重新形成嵌入代码')
  assert.equal(ui.buttons('生成 iframe 代码')[0].props.disabled, true)
})

test('日志失败保留详情概览，错误仅在运行日志中显示；未运行或无端口时禁止生成嵌入代码', async () => {
  const ui = page({ instances: [
    { name: 'stopped-instance', state: 'stopped', port: 3084 },
    { name: 'no-port-instance', state: 'running' },
  ], respond(endpoint) {
    if (endpoint === 'instances/logs') return { ok: false, error: { message: 'container logs unavailable' } }
  } })
  await ui.settle()
  for (let index = 0; index < 2; index++) {
    if (index > 0) { ui.button('返回实例列表').props.onClick(); ui.render() }
    await ui.buttons('详情')[index].props.onClick(); await ui.settle()
    assert.equal(ui.tab('概览').props['aria-selected'], true)
    assert.equal(ui.text().includes('container logs unavailable'), false)
    ui.tab('运行日志').props.onClick(); ui.render()
    assert.match(ui.text(), /container logs unavailable/)
    ui.tab('网站嵌入').props.onClick(); ui.render()
    assert.equal(ui.buttons('生成 iframe 代码')[0].props.disabled, true)
  }
  assert.equal(ui.calls.some(call => call.endpoint === 'instances/url'), false)
})

test('网关不可用时保留新建输入并禁止预览，刷新恢复后仍请求网关实例', async () => {
  let available = false
  const ui = page({ respond(endpoint) {
    if (endpoint === 'instances/sources') return { ok: true, value: { business_gateway_available: available,
      sources: [{ source_id: 'experiment:EXP-basic-001', experiment_id: 'EXP-basic-001', agent_id: 'basic-agent', selectable: true }] } }
  } })
  await ui.settle(); openCreate(ui); await ui.settle()
  const input = () => ui.nodes().find(node => node.type === 'input' && node.props['aria-label'] === '实例名')
  input().props.onChange({ target: { value: 'preserved-name' } }); ui.render()
  chooseAgent(ui, '基础助手 · basic-agent')
  ui.nodes().find(node => node.props.role === 'combobox' && node.props['aria-label'] === '选择来源版本').props.onChange({ target: { value: 'experiment:EXP-basic-001' } })
  await ui.settle()
  assert.match(ui.text(), /业务网关未启用或配置不完整/)
  assert.equal(ui.buttons('查看创建预览')[0].props.disabled, true)
  assert.equal(ui.calls.some(call => ['instances/preview', 'instances/start-operation'].includes(call.endpoint)), false)
  available = true
  await ui.button('重新检查网关').props.onClick(); await ui.settle()
  assert.equal(input().props.value, 'preserved-name')
  await ui.button('查看创建预览').props.onClick(); await ui.settle()
  assert.equal(ui.calls.find(call => call.endpoint === 'instances/preview').payload.business_control, true)
})

test('创建预览缺少网关来源摘要时不能确认执行', async () => {
  const ui = page({ respond(endpoint, input) {
    if (endpoint === 'instances/preview') return { ok: true, value: { name: input.name, operation: 'create',
      plan: { source_id: input.source, port: 18500 }, model_selection: defaultModel, model_policy_hash: previewHash } }
  } })
  await ui.settle(); openCreate(ui); await ui.settle()
  ui.nodes().find(node => node.type === 'input' && node.props['aria-label'] === '实例名').props.onChange({ target: { value: 'no-direct' } }); ui.render()
  chooseAgent(ui, '基础助手 · basic-agent')
  ui.nodes().find(node => node.props.role === 'combobox' && node.props['aria-label'] === '选择来源版本').props.onChange({ target: { value: 'experiment:EXP-basic-001' } })
  await ui.settle(); await ui.button('查看创建预览').props.onClick(); await ui.settle()
  assert.match(ui.text(), /预览缺少受控实例来源摘要/)
  assert.equal(ui.button('确认创建'), undefined)
  assert.equal(ui.calls.some(call => call.endpoint === 'instances/start-operation'), false)
})

test('仅有固定或历史来源时需要明确选择，手工实例名跨对象切换保留', async () => {
  const ui = page()
  await ui.settle(); openCreate(ui); await ui.settle()
  chooseAgent(ui, 'basic-agent'); await ui.settle()
  const field = label => ui.nodes().find(node => node.props?.['aria-label'] === label)
  assert.equal(field('实例名').props.value, 'basic-agent-1')
  assert.equal(field('选择来源版本').props.value, '')
  assert.equal(ui.button('查看创建预览'), undefined)
  chooseSource(ui, 'experiment:EXP-basic-001')
  field('实例名').props.onChange({ target: { value: 'my-instance' } }); ui.render()
  chooseAgent(ui, 'other-agent'); await ui.settle()
  assert.equal(field('实例名').props.value, 'my-instance')
  assert.equal(field('选择来源版本').props.value, '')
})


test('缺失实例深链不请求日志，提供保留对象的只读重试与返回', async () => {
  const ui = page({ instances: [], target: { page: 'instances', instance_name: 'history-instance' }, respond(endpoint) {
    if (endpoint === 'instances/detail') return { ok: false, error: { message: '未找到实例 history-instance' } }
  } })
  await ui.settle()
  assert.match(ui.text(), /实例“history-instance”不存在或已移除/)
  assert.equal(ui.calls.some(call => call.endpoint === 'instances/logs'), false)
  const reads = ui.calls.filter(call => call.endpoint === 'instances/detail').length
  ui.button('重新读取实例').props.onClick(); await ui.settle()
  assert.equal(ui.calls.filter(call => call.endpoint === 'instances/detail').length, reads + 1)
  assert.equal(ui.calls.filter(call => call.endpoint === 'instances/detail').at(-1).payload.name, 'history-instance')
  ui.button('返回实例列表').props.onClick(); ui.render()
  assert.equal(ui.nodes().some(node => node.props?.className === 'instance-detail-route-notice'), false)
})

test('反馈深链的原实例被移除或以同名重建时保留原始反馈入口', async () => {
  const feedback_id = 'feedback-93a25c69-dafd-4bfa-a3b4-c57e7f5ecb0f'
  const target = { page: 'instances', instance_name: 'basic-instance', agent_id: 'basic-agent', feedback_id,
    runtime_generation: 'historical-generation' }
  let message = '未找到实例 basic-instance'
  const ui = page({ target, instances: [], respond(endpoint, payload) {
    if (endpoint !== 'instances/detail') return
    assert.equal(payload.expected_runtime_generation, 'historical-generation')
    return { ok: false, error: { message } }
  } })
  await ui.settle()
  assert.match(ui.text(), /不存在或已移除/)
  ui.button('返回反馈详情').props.onClick()
  const returned = ui.navigations.at(-1)
  assert.deepEqual(JSON.parse(JSON.stringify(returned)), { page: 'evaluation', tab: 'feedback', agent_id: 'basic-agent', feedback_id })
  ui.setTarget(returned)
  message = '当前登记的运行代次与反馈记录不一致，请返回反馈查看原始证据。'
  ui.setTarget(target)
  await ui.settle()
  assert.match(ui.text(), /运行代次与反馈记录不一致/)
  ui.invalidate()
  await ui.settle()
  assert.match(ui.text(), /运行代次与反馈记录不一致/)
  assert.equal(ui.calls.some(call => call.endpoint === 'instances/logs'), false)
})

test('实例来源运行历史在评测中心维护，实例页仅保留固定来源跳转', async () => {
  const ui = page()
  await ui.settle(); ui.button('详情').props.onClick(); await ui.settle()
  assert.equal(ui.text().includes('来源版本的运行记录'), false)
  assert.equal(ui.nodes().some(node => node.props?.className === 'instance-run-list'), false)
  ui.button('查看来源版本评测').props.onClick()
  assert.deepEqual(JSON.parse(JSON.stringify(ui.navigations.at(-1))), { page: 'evaluation', tab: 'runs', agent_id: 'basic-agent', experiment_id: 'EXP-basic-001' })
})

test('业务实例评测按已装载的固定提交核对，排除同名移动标签的 Run', async () => {
  const instanceSource = 'business:basic-agent@release%2Fmain', matchedSource = 'business:basic-agent@previous-tag'
  const commit = 'git:' + 'a'.repeat(40), moved = 'git:' + 'b'.repeat(40)
  const matchedId = 'run-00000000-0000-4000-8000-000000000001'
  const instance = { name: 'basic-instance', agent_id: 'basic-agent', source_id: instanceSource, source_ref: commit, state: 'running',
    asset_status: { status: 'current', loaded: { verification: 'runtime-observer', digest: assetDigest, container_id: 'first', started_at: 't1' } } }
  const ui = page({ instances: [instance], respond(endpoint) {
    if (endpoint === 'agents/runs/index') return { ok: true, value: { experiments: [
      { experiment_id: instanceSource, runs: [{ run_id: 'run-00000000-0000-4000-8000-000000000002', source_ref: moved, created_at: '2026-10-22T00:00:00Z' }] },
      { experiment_id: matchedSource, runs: [{ run_id: matchedId, source_ref: commit, created_at: '2026-10-21T00:00:00Z' }] },
    ] } }
  } })
  await ui.settle(); ui.button('详情').props.onClick(); await ui.settle()
  assert.match(ui.text(), /Git 标签 release\/main.*登记固定提交.*固定提交一致/)
  ui.button('查看对应评测 Run').props.onClick()
  assert.deepEqual(JSON.parse(JSON.stringify(ui.navigations.at(-1))), { page: 'evaluation', tab: 'runs', agent_id: 'basic-agent', experiment_id: matchedSource, run_id: matchedId })
})

test('工作树实例只按同域装载摘要匹配，读取失败和未知装载分别提示', async () => {
  const source = 'business:basic-agent', runId = 'run-00000000-0000-4000-8000-000000000001'
  let matched = false, readIncomplete = true
  const instance = { name: 'basic-instance', agent_id: 'basic-agent', source_id: source, state: 'running',
    asset_status: { status: 'pending_reload', loaded: { verification: 'runtime-observer', digest: assetDigest, container_id: 'first', started_at: 't1' } } }
  const ui = page({ instances: [instance], respond(endpoint) {
    if (endpoint === 'agents/runs/index') return { ok: true, value: {
      experiments: [{ experiment_id: source, runs: [{ run_id: runId, evaluated_instance_asset_digest: matched ? assetDigest : generationDigest }] }],
      errors: readIncomplete ? [{ agent_id: 'basic-agent', error: '记录不可读' }] : [],
    } }
  } })
  await ui.settle(); ui.button('详情').props.onClick(); await ui.settle()
  assert.match(ui.text(), /评测记录待核对：部分评测记录暂不可读/)
  assert.equal(ui.button('查看对应评测 Run'), undefined)
  readIncomplete = false; matched = true
  ui.button('重新核对来源评测').props.onClick(); await ui.settle()
  assert.match(ui.text(), /装载摘要一致/)
  ui.button('查看对应评测 Run').props.onClick()
  assert.equal(ui.navigations.at(-1).run_id, runId)
  instance.asset_status = { ...instance.asset_status, status: 'unknown' }
  ui.button('刷新详情').props.onClick(); await ui.settle()
  assert.match(ui.text(), /实际装载尚未核验，无法关联对应评测/)
  assert.equal(ui.button('查看对应评测 Run'), undefined)
})


test('实例旁路资料绑定实例与活跃页签，主日志和编辑仍在工作面', async () => {
  const ui = page({ target: { page: 'instances', instance_name: 'basic-instance' } })
  await ui.settle()
  const drawer = title => ui.nodes().find(node => node.type?.name === 'DetailDrawer' && node.props.title === title)
  assert.equal(drawer('Runtime 与存储信息').props.identity, 'basic-instance')
  assert.equal(drawer('Runtime 与存储信息').props.active, true)
  assert.match(ui.text(drawer('Runtime 与存储信息')), /挂载配置/)
  assert.equal(ui.nodes().some(node => node.type === 'details' && node.props.className === 'instance-detail-fold'), false)
  ui.tab('网站嵌入').props.onClick(); ui.render()
  assert.equal(drawer('Runtime 与存储信息'), undefined)
  assert.equal(drawer('网站嵌入使用须知').props.active, true)
  ui.setActive(false)
  assert.equal(drawer('网站嵌入使用须知').props.active, false)
})


test('列表长网关地址保持完整值，使用单行入口打开同实例详情核对地址', async () => {
  const access_url = 'http://gateway.example/hep/instance/' + 'very-long-instance-path-'.repeat(20)
  const ui = page({ instances: [{ name: 'long-address', agent_id: 'basic-agent', state: 'running', source_id: 'experiment:EXP-basic-001', port: 3084, business_gateway: true, access_url, model_policy: { default: defaultModel } }] })
  await ui.settle()
  const address = ui.nodes().find(node => node.type === 'button' && node.props.className === 'instance-access-address')
  assert.equal(address.props.title, access_url)
  assert.equal(ui.text(address), access_url)
  assert.equal(address.props['aria-label'], '查看 long-address 的完整访问地址')
  address.props.onClick({ currentTarget: {} }); await ui.settle()
  assert.equal(ui.calls.filter(call => call.endpoint === 'instances/detail').at(-1).payload.name, 'long-address')
  assert.match(ui.text(), /已登记网关入口/)
  assert.ok(ui.text().includes(access_url))
})

test('实例后台刷新保留原列表，入口显示轻量读取指示且不呈现加载段落', async () => {
  let waiting = false
  const pending = deferred()
  const instances = [{ name: 'stable-instance', agent_id: 'basic-agent', state: 'running', source_id: 'experiment:EXP-basic-001', port: 3084 }]
  const ui = page({ instances, respond(endpoint) { if (endpoint === 'instances/list' && waiting) return pending.promise } })
  await ui.settle()
  waiting = true
  const refreshing = ui.button('刷新列表').props.onClick(); ui.render(); await ui.settle()
  assert.match(ui.text(), /stable-instance/)
  assert.match(ui.text(), /共 1 条记录/)
  const refresh = ui.buttons('刷新列表')[0]
  assert.equal(refresh.props.disabled, true)
  assert.ok(ui.nodes(refresh).some(node => node.props?.['aria-label'] === '读取实例列表'))
  assert.doesNotMatch(ui.text(), /正在读取实例|读取中…/)
  pending.resolve({ ok: true, value: { instances } }); await refreshing; await ui.settle()
  assert.equal(ui.buttons('刷新列表')[0].props.disabled, false)
  assert.equal(ui.nodes(ui.buttons('刷新列表')[0]).some(node => node.props?.['aria-label'] === '读取实例列表'), false)
})

test('Instances 隐藏通知暂停，恢复后的慢刷新合并在途通知', async () => {
  let block = false, release, concurrent = 0, maximum = 0
  const ui = page({ respond(endpoint) {
    if (endpoint !== 'instances/list' || !block) return
    concurrent++; maximum = Math.max(maximum, concurrent)
    return new Promise(resolve => { release = () => { concurrent--; resolve({ ok: true, value: { instances: [] } }) } })
  } })
  await ui.settle(); const before = ui.calls.length
  ui.setActive(false); ui.invalidate(); ui.invalidate(); ui.invalidate(); await ui.settle()
  assert.equal(ui.calls.length, before)
  block = true; ui.setActive(true); await ui.settle(); assert.equal(concurrent, 1)
  const started = ui.calls.filter(call => call.endpoint === 'instances/list').length
  ui.invalidate(); ui.invalidate(); ui.invalidate(); await ui.settle()
  assert.equal(ui.calls.filter(call => call.endpoint === 'instances/list').length, started)
  block = false; release(); await ui.settle()
  assert.equal(ui.calls.filter(call => call.endpoint === 'instances/list').length, started + 1)
  assert.equal(maximum, 1)
})

test('Instances 首次列表慢读取与领域通知共用队列', async () => {
  let release, block = true, reads = 0
  const ui = page({ respond(endpoint) {
    if (endpoint !== 'instances/list') return
    reads++
    if (block) return new Promise(resolve => { release = () => resolve({ ok: true, value: { instances: [] } }) })
    return { ok: true, value: { instances: [] } }
  } })
  assert.equal(reads, 1)
  ui.invalidate(); ui.invalidate(); ui.invalidate(); await ui.settle()
  assert.equal(reads, 1)
  block = false; release(); await ui.settle()
  assert.equal(reads, 2)
})


test('可见托管实例页每30秒只读检查、focus与恢复可见立即检查，隐藏和离开页面停查并清理监听', async () => {
  const events = new Map(), timers = new Map()
  const target = scope => ({ addEventListener(type, fn) { events.set(`${scope}:${type}`, fn) }, removeEventListener(type) { events.delete(`${scope}:${type}`) } })
  const document = { visibilityState: 'visible', ...target('document') }
  const window = { ...target('window'), setInterval(fn, interval) { assert.equal(interval, 30_000); timers.set(1, fn); return 1 }, clearInterval(id) { timers.delete(id) } }
  const ui = page({ browser: { document, window } })
  await ui.settle()
  const count = () => ui.calls.filter(call => call.endpoint === 'instances/list').length
  const imageChecks = () => ui.calls.filter(call => call.endpoint === 'instances/runtime-images/readiness').length
  assert.equal(imageChecks(), 1)
  let before = count()
  timers.get(1)(); await ui.settle(); assert.equal(count(), before + 1)
  before = count(); events.get('window:focus')(); await ui.settle(); assert.equal(count(), before + 1)
  document.visibilityState = 'hidden'; before = count()
  timers.get(1)(); events.get('window:focus')(); events.get('document:visibilitychange')()
  await ui.settle(); assert.equal(count(), before)
  document.visibilityState = 'visible'; events.get('document:visibilitychange')()
  await ui.settle(); assert.equal(count(), before + 1)
  assert.equal(imageChecks(), 1, '实例轮询和焦点事件不重复检查镜像')
  ui.setActive(false); before = count(); await ui.settle()
  assert.equal(timers.size, 0); assert.equal(events.size, 0); assert.equal(count(), before)
  ui.setActive(true); await ui.settle(); assert.equal(count(), before + 1)
  before = count(); ui.invalidate(); await ui.settle(); assert.equal(count(), before + 1, '保留事件刷新')
  assert.equal(imageChecks(), 2, '重新进入托管页再观察一次')
  assert.equal(ui.calls.filter(call => call.endpoint === 'instances/start-operation').length, 0)
})

test('接入实例页不查询托管 Runtime 镜像，进入托管才读取', async () => {
  const ui = page({ target: { page: 'instances', tab: 'external' } })
  await ui.settle()
  const imageChecks = () => ui.calls.filter(call => call.endpoint === 'instances/runtime-images/readiness').length
  assert.equal(imageChecks(), 0)
  ui.setTarget({ page: 'instances', agent_id: 'basic-agent', source_id: 'experiment:EXP-basic-001' })
  await ui.settle()
  assert.equal(imageChecks(), 1)
  ui.unmount()
})

test('新建实例只在确认缺少实际镜像时暂停，选择已有镜像后保留表单并恢复预览', async () => {
  const missing = { ok: true, value: { state: 'missing', reference: 'hep:missing-managed', target_platform: 'linux/amd64' } }
  const previousRead = deferred()
  const image = { id: 'sha256:verified-image', tag: 'hep:existing-standalone', arch: 'amd64', role: 'standalone', registrable: true, standard: true, warnings: [] }
  let reads = 0, lists = 0, selected = null
  const ui = page({ respond(endpoint) {
    if (endpoint === 'instances/runtime-images/readiness') {
      reads++
      if (reads === 2) return previousRead.promise
      return selected ? { ok: true, value: { state: 'ready', reference: image.id } } : missing
    }
    if (endpoint === 'instances/runtime-images/list') {
      lists++
      return { ok: true, value: { expected: { tag: 'hep:wrong-standalone' }, selected, items: [image] } }
    }
    if (endpoint === 'instances/runtime-images/select') { selected = image; return { ok: true, value: { selected } } }
  } })
  await ui.settle()
  assert.equal(reads, 1, '进入托管页先检查一次')
  assert.equal(lists, 0, '打开镜像弹窗前无需全量枚举')
  assert.match(ui.text(), /Runtime 镜像不在本机.*hep:missing-managed/)

  openCreate(ui); await ui.settle()
  chooseAgent(ui, 'basic-agent')
  chooseSource(ui, 'experiment:EXP-basic-001')
  ui.nodes().find(node => node.props['aria-label'] === '实例名').props.onChange({ target: { value: 'my-kept-instance' } })
  ui.render()
  assert.equal(reads, 1, '创建复用页面镜像检查')
  assert.equal(ui.buttons('查看创建预览')[0].props.disabled, true)
  const modalOpener = { focus() {}, isConnected: true }
  ui.button('打开标准 Runtime 镜像').props.onClick({ currentTarget: modalOpener })
  await ui.settle()
  assert.ok(ui.button('设为默认'))
  assert.match(ui.text(), /新建实例使用：hep:missing-managed/)
  assert.doesNotMatch(ui.text(), /hep:wrong-standalone/)
  assert.equal(reads, 2)

  ui.nodes().find(node => node.props['aria-label'] === '关闭标准 Runtime 镜像选择').props.onClick()
  ui.render()
  ui.button('打开标准 Runtime 镜像').props.onClick({ currentTarget: modalOpener })
  await ui.settle()
  assert.equal(reads, 2, '再次打开弹窗共用在途检查')
  assert.equal(lists, 2)
  await ui.button('设为默认').props.onClick()
  await ui.settle()
  assert.equal(reads, 3, '设置默认后重新读取实际选择')
  assert.equal(lists, 3)
  previousRead.resolve(missing)
  await ui.settle()
  assert.ok(ui.buttons('当前默认')[0]?.props.disabled)
  assert.match(ui.text(), /新建实例使用：sha256:verified-image/)
  ui.nodes().find(node => node.props['aria-label'] === '关闭标准 Runtime 镜像选择').props.onClick()
  await ui.settle()
  assert.doesNotMatch(ui.text(), /Runtime 镜像不在本机/)
  await ui.button('查看创建预览').props.onClick(); await ui.settle()
  const submitted = ui.calls.find(call => call.endpoint === 'instances/preview')
  assert.equal(submitted.payload.name, 'my-kept-instance')
  assert.equal(submitted.payload.source, 'experiment:EXP-basic-001')
  ui.unmount()
})

test('Web 深链显示镜像缺失，手动重查后读取失败和兼容提醒都能继续预览', async () => {
  const target = { page: 'instances', agent_id: 'basic-agent', source_id: 'experiment:EXP-basic-001' }
  for (const recovery of [
    { ok: false, error: { message: 'Docker 不可访问' } },
    { ok: true, value: { state: 'unavailable', message: '没有访问 Docker 的权限' } },
    { ok: true, value: { state: 'warning', reference: 'sha256:historical-compatible', message: '正在使用已验证的历史镜像' } },
  ]) {
    let reads = 0
    const ui = page({ target, respond(endpoint) {
      if (endpoint === 'instances/runtime-images/readiness') return ++reads === 1
        ? { ok: true, value: { state: 'missing', reference: 'hep:missing-managed' } } : recovery
    } })
    await ui.settle()
    ui.nodes().find(node => node.props['aria-label'] === '实例名').props.onChange({ target: { value: 'deep-linked-instance' } })
    ui.render()
    assert.equal(reads, 1)
    assert.equal(ui.buttons('查看创建预览')[0].props.disabled, true)
    ui.button('重新检查镜像').props.onClick(); await ui.settle()
    assert.equal(reads, 2)
    assert.match(ui.text(), /暂时无法检查|没有访问 Docker 的权限|正在使用已验证的历史镜像/)
    assert.ok(ui.button('查看创建预览'))
    await ui.button('查看创建预览').props.onClick(); await ui.settle()
    assert.ok(ui.calls.some(call => call.endpoint === 'instances/preview' && call.payload.name === 'deep-linked-instance'))
    ui.unmount()
  }
})

test('标准 Runtime 镜像按 immutable ID 选择并展示已验证的历史标准版本', async () => {
  const expectedTag = 'hep_standard_image:locked-amd64'
  const standard = { id: 'sha256:standard', tag: expectedTag, arch: 'amd64', role: 'standalone', registrable: true, fingerprint: 'sha256:expected', standard: true, warnings: [], tags: [expectedTag] }
  let selectedImage = null
  const ui = page({ respond(endpoint, payload) {
    if (endpoint === 'instances/runtime-images/list') return { ok: true, value: {
      expected: { tag: expectedTag, fingerprint: 'sha256:expected' },
      selected: selectedImage,
      items: [
        standard,
        { id: 'sha256:previous-standard', tag: 'hep_standard_image:previous-amd64', arch: 'amd64', role: 'standalone', registrable: true, fingerprint: 'sha256:previous', standard: true, warnings: [], source: { kind: 'build-evidence' } },
        { id: 'sha256:unrelated', tag: 'postgres:latest', arch: 'amd64', fingerprint: 'sha256:other', standard: false, warnings: ['镜像标签不符'], tags: ['postgres:latest'] },
      ],
    } }
    if (endpoint === 'instances/runtime-images/select') { selectedImage = standard; return { ok: true, value: { selected: selectedImage, warnings: ['构建指纹与当前输入不同'] } } }
  } })
  await ui.settle()
  assert.equal(ui.calls.some(call => call.endpoint === 'instances/runtime-images/list'), false)
  const opener = ui.button('标准 Runtime 镜像')
  assert.ok(opener)
  await opener.props.onClick({ currentTarget: { focus() {} } }); await ui.settle()
  assert.equal(ui.calls.filter(call => call.endpoint === 'instances/runtime-images/list').length, 1)
  assert.match(ui.text(), new RegExp(expectedTag.replaceAll(/[.*+?^${}()|[\]\\]/g, '\\$&')))
  assert.doesNotMatch(ui.text(), /postgres:latest/)
  assert.ok(ui.button('设为默认'))
  assert.equal(ui.button('切换实例镜像'), undefined)
  await ui.button('设为默认').props.onClick(); await ui.settle()
  const selected = ui.calls.find(call => call.endpoint === 'instances/runtime-images/select')
  assert.deepEqual(JSON.parse(JSON.stringify(selected?.payload)), { image: 'sha256:standard' })
  assert.match(ui.text(), /构建指纹与当前输入不同/)
  assert.match(ui.text(), /hep_standard_image:previous-amd64/)
  const close = ui.nodes().find(node => node.type === 'button' && node.props?.['aria-label'] === '关闭标准 Runtime 镜像选择')
  await close.props.onClick(); ui.render()
  assert.doesNotMatch(ui.text(), /postgres:latest/)
})

test('无tag标准Runtime镜像展示Image ID且可真正设为默认', async () => {
  const image = { id: 'sha256:untagged-standard', arch: 'amd64', role: 'standalone', registrable: true, fingerprint: 'sha256:verified', standard: true, warnings: [], source: { kind: 'build-evidence' } }
  let selectedImage = null
  const ui = page({ respond(endpoint) {
    if (endpoint === 'instances/runtime-images/list') return { ok: true, value: { expected: { tag: 'expected:tag' }, selected: selectedImage, items: [image] } }
    if (endpoint === 'instances/runtime-images/select') { selectedImage = image; return { ok: true, value: { selected: selectedImage } } }
  } })
  await ui.settle()
  await ui.button('标准 Runtime 镜像').props.onClick({ currentTarget: { focus() {} } }); await ui.settle()
  assert.match(ui.text(), /sha256:untagged-standard/)
  await ui.button('设为默认').props.onClick(); await ui.settle()
  const request = ui.calls.find(call => call.endpoint === 'instances/runtime-images/select')
  assert.deepEqual(JSON.parse(JSON.stringify(request.payload)), { image: image.id })
  assert.match(ui.text(), /已将 sha256:untagged-standard 设为默认镜像/)
  assert.equal(ui.buttons('当前默认')[0]?.props.disabled, true)
})

test('标准 Runtime 镜像展示角色与独立包资格，托管镜像不冒充 standalone', async () => {
  let exportable = true
  const ui = page({ respond(endpoint) {
    if (endpoint === 'instances/runtime-images/list') return { ok: true, value: {
      expected: { tag: 'hep:expected' },
      selected: null,
      items: [
        { id: 'sha256:managed', tag: 'hep:managed', arch: 'amd64', role: 'managed', registrable: true, fingerprint: 'sha256:managed-fingerprint', standard: true, warnings: [] },
        { id: 'sha256:standalone', tag: 'hep:standalone', arch: 'amd64', role: 'standalone', registrable: true, compatibility: { checkedAt: '2026-12-04T00:00:00Z' }, fingerprint: 'sha256:standalone-fingerprint', standard: true, exportable, warnings: [] },
      ],
    } }
  } })
  await ui.settle()
  await ui.button('标准 Runtime 镜像').props.onClick({ currentTarget: { focus() {} } }); await ui.settle()
  const text = ui.text()
  assert.doesNotMatch(text, /角色：managed/)
  assert.match(text, /角色：standalone/)
  assert.match(text, /本地：可用/)
  assert.match(text, /归档：可导出/)
  assert.match(text, /基础校验通过/)
  exportable = false
  ui.nodes().find(node => node.props['aria-label'] === '关闭标准 Runtime 镜像选择').props.onClick()
  await ui.settle()
  await ui.button('标准 Runtime 镜像').props.onClick({ currentTarget: { focus() {} } }); await ui.settle()
  assert.match(ui.text(), /归档：不可导出/)
  assert.doesNotMatch(ui.text(), /归档：可导出/)
  await ui.button('查看详情').props.onClick(); await ui.settle()
  assert.match(ui.text(), /镜像详情：.*归档：不可导出/)
  ui.unmount()
})
