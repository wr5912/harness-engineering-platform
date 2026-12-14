import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import vm from 'node:vm'
import test from 'node:test'
import { compositionQueries } from '@harness-engineering-platform/hep-mcp/composition-queries'
import { build, browserTestRequire } from '../../../packages/client/hep-platform-client/tests/browser-test-runtime.mjs'
import { clientSourceOptions } from './client-bundle-fixture.mjs'

const artifactPath = process.env.HEP_TEST_MCP_CLIENT_ARTIFACT
const artifact = artifactPath ? readFileSync(artifactPath, 'utf8') : (await build(clientSourceOptions)).outputFiles[0].text
const source = artifact.replace('return module.exports;}});', 'return { ...module.exports, Manager };}});')

function editor({ fetch = async () => { throw new Error('未预期的 MCP 管理请求') }, clipboardFailure = false, SearchSelect, writeResult, contractStatuses, acceptContract, timers = { setTimeout, clearTimeout } } = {}) {
  const require = browserTestRequire
  const states = [], dependencies = [], cleanups = []
  const clipboard = []
  let registration, cursor, effects, changed
  const react = {
    ...require('react'),
    useState(initial) {
      const index = cursor++
      if (!(index in states)) states[index] = initial
      return [states[index], value => {
        states[index] = typeof value === 'function' ? value(states[index]) : value
        changed = true
      }]
    },
    useRef(initial) {
      const index = cursor++
      if (!(index in states)) states[index] = { current: initial }
      return states[index]
    },
    useEffect(effect, deps) {
      const index = cursor++
      if (!dependencies[index] || deps.some((value, at) => value !== dependencies[index][at])) {
        dependencies[index] = deps
        effects.push(() => { cleanups[index]?.(); cleanups[index] = effect() })
      }
    },
  }
  vm.runInNewContext(source, {
    window: { __ModuleLoader__: { load: value => { registration = value } }, addEventListener() {}, removeEventListener() {}, confirm: () => true },
    structuredClone, URL, location: { origin: 'http://127.0.0.1:3090' },
    document: { baseURI: 'http://127.0.0.1:3090/hep/' },
    navigator: { clipboard: { writeText: async value => { if (clipboardFailure) throw new Error('denied'); clipboard.push(value) } } },
    fetch, AbortController, ...timers,
  })
  const { Manager } = registration.factory(name => name === '@deepseek-ai/dsh-client-ui-primitives' ? {} : name === 'react' ? react
    : name === 'react-dom' ? { ...require(name), createPortal: element => element } : require(name))
  const server = { id: 'biz-soc-framework', description: '', enabled: true,
    specUrl: 'http://127.0.0.1:18080/v3/api-docs/mcp', authType: 'credential',
    authHeader: 'X-API-Key', apiKey: 'fixture-credential', tools: { mode: 'all', names: [] } }
  const groups = [{ id: 'research', members: [{ serverId: 'platform-compositions', names: ['query_asset_related_alerts'] }] }]
  const writes = [], selections = []
  const props = { view: 'servers', toolbarTarget: {}, onValidationError: () => { props.view = 'servers' },
    onOpenView: (view, serverId, groupId) => { props.view = view; props.selectedServerId = serverId; props.selectedGroupId = groupId },
    onSelectServerId: id => { selections.push(id); props.selectedServerId = id },
    onSelectGroupId: id => { props.selectedServerId = undefined; props.selectedGroupId = id },
    SearchSelect,
    form: { acceptContract, state: { status: 'ready', writable: true, revision: 'r1', contractStatuses, value: { servers: [server], groups, sharedToken: '' } } },
    publishedService: { id: 'platform-compositions', platformComposition: true, enabled: true,
      description: '工具组合编排', publishedTools: [{ name: 'query_asset_related_alerts' }],
      tools: { mode: 'all', names: ['query_asset_related_alerts'] } },
    write: async (ops, revision) => {
      writes.push({ ops, revision })
      if (writeResult) return writeResult(ops, revision)
      return revision === props.form.state.revision ? { ok: true }
        : { ok: false, error: { message: '配置版本冲突' } }
    },
  }
  let tree
  function render() {
    do {
      cursor = 0; effects = []; changed = false
      tree = Manager(props)
      effects.forEach(effect => effect())
    } while (changed)
    return tree
  }
  function renderBeforeEffects() {
    const previousDependencies = dependencies.slice()
    cursor = 0; effects = []; changed = false
    tree = Manager(props)
    dependencies.splice(0, dependencies.length, ...previousDependencies)
    return tree
  }
  function nodes(value) {
    if (arguments.length === 0) value = tree
    if (Array.isArray(value)) return value.flatMap(item => nodes(item))
    if (!value || typeof value !== 'object') return []
    return [value, ...(value.props?.children === undefined ? [] : nodes(value.props.children))]
  }
  function text(value) {
    if (Array.isArray(value)) return value.map(text).join('')
    if (typeof value === 'boolean') return ''
    if (value?.type === 'style') return ''
    return value && typeof value === 'object' ? text(value.props?.children) : String(value ?? '')
  }
  const button = label => nodes().find(node => node.type === 'button' && text(node) === label)
  const serviceButton = name => nodes().find(node => node.props?.className === 'mcp-list-item' && text(node).startsWith(name))
  const input = label => {
    if (!nodes().some(node => node.type === 'label' && text(node) === label)) {
      button('连接配置')?.props.onClick()
      render()
    }
    return nodes(nodes().find(node => node.type === 'label' && text(node) === label))
      .find(node => node.type === 'input')
  }
  render()
  return { render, nodes, text, button, serviceButton, input, writes, selections, copied: clipboard, clipboard, server, groups,
    refreshValue: (value = props.form.state.value, revision = props.form.state.revision) => {
      props.form.state.value = structuredClone(value)
      props.form.state.revision = revision
      render()
    },
    setPublishedTools: names => {
      props.publishedService = { ...props.publishedService, tools: { mode: 'all', names },
        publishedTools: names.map(name => ({ toolName: name })) }
      render()
    },
    setBuiltinTools: tools => { props.publishedService.builtinTools = tools; render() },
    setView: value => { props.view = value; render() }, getView: () => props.view,
    setVisibility: predicate => { props.isVisibleMcpId = predicate; render() },
    enableBatch: () => { props.connectionTestTarget = {}; props.renderToolbar = control => control; props.active = true; render() },
    setActive: value => { props.active = value; render() },
    unmount: () => cleanups.forEach(cleanup => cleanup?.()),
    setServerId: value => { props.selectedGroupId = undefined; props.selectedServerId = value; render() },
    setGroupId: value => { props.selectedServerId = undefined; props.selectedGroupId = value; render() },
    replaceDraftServersBeforeEffects: servers => { states[0] = { ...states[0], servers: structuredClone(servers) }; return renderBeforeEffects() } }
}

const discoveryReply = (tools = []) => ({ ok: true, json: async () => ({ tools, resources: { resources: [] }, resourceTemplates: { resourceTemplates: [] } }) })
const flushBatch = async ui => { await new Promise(setImmediate); ui.render() }

test('服务合同区分授权失败并打开现有凭据字段，正常服务无失败标记', () => {
  const ui = editor({ contractStatuses: { 'biz-soc-framework': { state: 'auth_failed', drift: [] } } })
  ui.setServerId(ui.server.id)
  assert.match(ui.text(ui.serviceButton(ui.server.id)), /授权失效/)
  ui.button('工具与调试').props.onClick()
  ui.render()
  ui.button('更新凭据').props.onClick()
  ui.render()
  assert.ok(ui.nodes().some(node => node.type === 'input' && node.props.type === 'password'))
  assert.doesNotMatch(ui.text(ui.serviceButton('工具组合编排')), /授权失效/)
})

test('服务合同授权恢复后显示最新探测结果，不要求再手动连接测试', () => {
  const contractStatuses = { 'biz-soc-framework': { state: 'auth_failed', stage: 'specification',
    lkgDigest: 'ad'.repeat(32), at: '2026-11-23T08:00:00Z', drift: [] } }
  const ui = editor({ contractStatuses })
  ui.setServerId(ui.server.id)
  assert.match(ui.text(ui.serviceButton(ui.server.id)), /授权失效/)
  ui.button('工具与调试').props.onClick()
  ui.render()
  assert.ok(ui.button('更新凭据'))
  assert.match(ui.text(ui.render()), /读取 OpenAPI 规范.*已保留上次通过的合同记录/)

  const recoveredAt = '2026-11-23T08:01:00Z'
  contractStatuses[ui.server.id] = { state: 'ready', at: recoveredAt, drift: [] }
  ui.render()

  const badge = ui.nodes(ui.serviceButton(ui.server.id)).find(node => node.props.className === 'mcp-service-badge')
  assert.equal(ui.text(badge), '合同探测通过')
  assert.equal(badge.props['data-state'], 'verified')
  assert.ok(ui.nodes().some(node => node.type === 'time' && node.props.dateTime === recoveredAt))
  assert.doesNotMatch(ui.text(ui.render()), /授权失效|连接成功|已保留上次通过的合同记录/)
  assert.equal(ui.button('更新凭据'), undefined)
})

test('已通过的合同探测仍保留手动连接失败回执', async () => {
  const at = '2026-11-23T08:00:00Z'
  const ui = editor({ contractStatuses: { 'biz-soc-framework': { state: 'ready', at, drift: [] } },
    fetch: async () => ({ ok: false, json: async () => ({ error: '连接超时' }) }) })
  ui.setServerId(ui.server.id)
  const badge = () => ui.nodes(ui.serviceButton(ui.server.id)).find(node => node.props.className === 'mcp-service-badge')
  assert.equal(ui.text(badge()), '合同探测通过')

  ui.button('连接测试').props.onClick()
  await flushBatch(ui)

  assert.equal(ui.text(badge()), '检查失败')
  assert.equal(badge().props['data-state'], 'failed')
  assert.match(ui.text(ui.render()), /连接测试失败：连接超时/)
  assert.ok(ui.nodes().some(node => node.type === 'time' && node.props.dateTime === at))
})

test('服务合同确认提交当前待复核摘要并反馈结果', async () => {
  const digest = 'b'.repeat(64)
  const calls = []
  const ui = editor({ contractStatuses: { 'biz-soc-framework': { state: 'spec_drift', drift: ['forecast'], pendingDigest: digest } },
    async acceptContract(id, accepted) { calls.push({ id, accepted }); return { ok: true } } })
  ui.setServerId(ui.server.id)
  assert.match(ui.text(ui.render()), /待复核工具 forecast/)
  ui.button('确认新合同').props.onClick()
  await flushBatch(ui)
  assert.deepEqual(calls, [{ id: ui.server.id, accepted: digest }])
  assert.match(ui.text(ui.render()), /已确认新合同/)
})

test('接口更新比较已保存模板，只在复核通过后保存采用结果', async () => {
  const address = 'http://127.0.0.1:18080/soc/asset/list'
  const saved = `${address}{?ip}`
  const current = `${address}{?ip,deptIdExact}`
  const requests = []
  let mode = 'optional'
  const ui = editor({ fetch: async (_url, init) => {
    assert.equal(JSON.parse(init.body).action, 'test')
    requests.push(init)
    if (mode === 'pending') return new Promise((_resolve, reject) => init.signal.addEventListener('abort', () => reject(new Error('cancelled'))))
    if (mode === 'offline') return { ok: false, json: async () => ({ error: 'fixture offline' }) }
    const template = { uriTemplate: current, name: 'list_soc_asset', httpOperation: { method: 'GET', path: '/soc/asset/list' },
      inputSchema: { type: 'object', properties: { ip: { type: 'string' }, deptIdExact: { type: 'string' } },
        ...(mode === 'required' ? { required: ['deptIdExact'] } : {}) } }
    return { ok: true, json: async () => ({ tools: [], resources: { resources: [] }, resourceTemplates: { resourceTemplates: [template] } }) }
  } })
  ui.refreshValue({ servers: [ui.server], sharedToken: 'fixture-token', groups: [{ id: 'research', members: [
    { serverId: ui.server.id, names: [], resourceTemplates: [saved] },
  ] }, { id: 'other', members: [] }] })
  ui.setView('groups')
  ui.enableBatch()
  assert.equal(ui.button('保存更改').props.disabled, true)

  ui.button('发现工具与资源').props.onClick(); await flushBatch(ui)
  assert.match(ui.text(ui.render()), /旧模板可用/)
  assert.equal(ui.button('保存更改').props.disabled, true)
  ui.button('检测接口更新').props.onClick(); await flushBatch(ui)
  assert.match(ui.text(ui.nodes().find(node => node.type === 'dialog')), /deptIdExact（可选）/)
  ui.button('采用新版').props.onClick(); ui.render()
  assert.equal(ui.writes.length, 0)
  assert.equal(ui.button('保存更改').props.disabled, false)

  mode = 'offline'
  ui.button('重新检测').props.onClick(); await flushBatch(ui)
  assert.match(ui.text(ui.render()), /检测失败.*fixture offline/)
  ui.button('撤销采用').props.onClick(); ui.render()
  assert.equal(ui.button('保存更改').props.disabled, true)
  mode = 'optional'
  ui.button('重新检测').props.onClick(); await flushBatch(ui)
  ui.button('采用新版').props.onClick(); ui.render()
  ui.button('关闭').props.onClick(); ui.render()

  mode = 'required'
  await ui.button('保存更改').props.onClick(); ui.render()
  assert.match(ui.text(ui.render()), /目录已经变化/)
  assert.equal(ui.writes.length, 0)
  ui.button('检测接口更新').props.onClick(); await flushBatch(ui)
  assert.match(ui.text(ui.nodes().find(node => node.type === 'dialog')), /deptIdExact（必填）/)
  ui.button('撤销采用').props.onClick(); ui.render()
  ui.button('采用新版').props.onClick(); ui.render()
  ui.button('关闭').props.onClick(); ui.render()
  await ui.button('保存更改').props.onClick(); ui.render()
  assert.equal(ui.writes.length, 1)
  assert.equal(ui.writes[0].revision, 'r1')
  const groups = ui.writes[0].ops.find(op => op.path[0] === 'groups').value
  assert.deepEqual([...groups[0].members[0].resourceTemplates], [current])
  assert.equal(groups[1].members.length, 0)

  mode = 'pending'
  ui.button('检测接口更新').props.onClick(); ui.render()
  const signal = requests.at(-1).signal
  ui.setGroupId('other'); await flushBatch(ui)
  assert.equal(signal.aborted, true)
  assert.equal(ui.nodes().some(node => node.type === 'dialog'), false)
})

test('OpenAPI 部分可用与全部跳过保留诊断，调试和配置修改不显示过期结果', async () => {
  const discovery = { totalOperations: 2, availableOperations: 1, skippedOperations: [{ method: 'POST', path: '/upload', operationId: 'upload',
    code: 'unsupported-form-data', reason: '当前不支持表单或文件上传参数，已跳过整个接口', parameters: [{ name: 'file', in: 'formData', type: 'file' }] }] }
  const ui = editor({ fetch: async () => ({ ok: true, json: async () => ({ tools: [], resources: { resources: [{ uri: 'https://fixture/health', name: 'health' }] }, openapiDiscovery: discovery }) }) })
  ui.button('连接测试').props.onClick(); await flushBatch(ui)
  assert.match(ui.text(ui.render()), /部分可用/)
  assert.match(ui.text(ui.render()), /已接入 1 个接口，已跳过 1 个接口/)
  assert.match(ui.text(ui.render()), /POST \/upload.*file \(formData\/file\)/)
  ui.setView('connection'); await ui.button('发现工具与资源').props.onClick(); ui.render()
  assert.match(ui.text(ui.render()), /已接入 1 个接口，已跳过 1 个接口/)
  discovery.availableOperations = 0
  discovery.totalOperations = 1
  await ui.button('发现工具与资源').props.onClick(); ui.render()
  assert.match(ui.text(ui.render()), /无可用接口，已跳过 1 个接口/)
  ui.setView('servers')
  assert.match(ui.text(ui.render()), /无可用接口/)
  ui.refreshValue(undefined, 'r2')
  assert.doesNotMatch(ui.text(ui.render()), /已跳过 1 个接口|file \(formData\/file\)/)
  ui.setView('connection')
  assert.doesNotMatch(ui.text(ui.render()), /已跳过 1 个接口|file \(formData\/file\)/)
})

test('全局连接测试按保存配置检查全部启用服务，忽略筛选并保留分组和未保存输入', async () => {
  const requests = []
  const ui = editor({ fetch: async (_url, options) => {
    const request = JSON.parse(options.body); requests.push(request)
    return request.serverId === 'broken' ? { ok: false, json: async () => ({ error: '无法连接测试服务' }) }
      : request.serverId === 'partial' ? { ok: true, json: async () => ({ toolsUnavailable: true, resources: { resources: [] }, resourceTemplates: { unavailable: true } }) }
        : discoveryReply([{ name: 'saved_tool' }])
  } })
  const groups = [{ id: 'keep', members: [{ serverId: ui.server.id, names: ['old_selection'] }] }]
  ui.refreshValue({ servers: [ui.server, { id: 'broken', url: 'https://broken.test', enabled: true },
    { id: 'partial', url: 'https://partial.test', enabled: true }, { id: 'disabled', url: 'https://disabled.test', enabled: false }], groups })
  ui.input('描述（可选）').props.onChange({ target: { value: '未保存输入' } }); ui.render()
  ui.nodes().find(node => node.type === 'input' && node.props.type === 'search').props.onChange({ target: { value: '不存在的服务' } }); ui.render()
  ui.enableBatch()
  const summary = ui.nodes(ui.render()).find(node => node.props?.className === 'harness-mcp-test-summary')
  assert.equal(summary.props.role, 'status')
  assert.equal(ui.text(summary), '')
  void ui.button('连接测试').props.onClick(); ui.render()
  assert.equal(ui.button('连接测试中 0/4').props.disabled, true)
  assert.equal(ui.nodes().filter(node => node.type === 'button' && ui.text(node) === '连接测试').length, 0, '服务卡片不再显示单项按钮')
  await flushBatch(ui)
  assert.deepEqual(requests.map(item => item.serverId).sort(), ['biz-soc-framework', 'broken', 'partial', 'platform-compositions'])
  assert.ok(requests.every(item => item.action === 'test'))
  assert.match(ui.text(ui.render()), /检查完成 4\/4 · 成功 2 · 部分可用 1 · 失败 1 · 停用跳过 1/)
  ui.nodes().find(node => node.type === 'input' && node.props.type === 'search').props.onChange({ target: { value: '' } }); ui.render()
  assert.match(ui.text(ui.serviceButton('biz-soc-framework')), /修改未保存/)
  ui.setServerId('broken'); assert.match(ui.text(ui.render()), /无法连接测试服务/)
  ui.setServerId('partial'); assert.match(ui.text(ui.render()), /部分可用.*工具目录|工具、模板目录读取失败/)
  assert.doesNotMatch(ui.text(ui.render()), /0 个工具/)
  ui.setServerId('platform-compositions'); assert.match(ui.text(ui.render()), /平台目录已读取.*工具调用待验证/)
  ui.setServerId(ui.server.id)
  assert.equal(ui.input('描述（可选）').props.value, '未保存输入')
  assert.equal(ui.writes.length, 0)
  await ui.button('保存更改').props.onClick(); ui.render()
  assert.deepEqual(ui.writes[0].ops.find(op => op.path[0] === 'groups').value, groups)
})

test('进入页面和切换页签不自动检查，手动检查可再次运行', async () => {
  let requests = 0
  const ui = editor({ fetch: async () => { requests++; return discoveryReply() } })
  ui.enableBatch(); await flushBatch(ui)
  assert.equal(requests, 0)
  ui.setView('groups'); ui.setServerId('platform-compositions'); ui.setView('connection'); ui.render()
  assert.equal(requests, 0)
  ui.setView('servers')
  await ui.button('连接测试').props.onClick(); await flushBatch(ui)
  assert.equal(requests, 2)
  await ui.button('连接测试').props.onClick(); await flushBatch(ui)
  assert.equal(requests, 4)
  ui.setActive(false); ui.setActive(true); await flushBatch(ui)
  assert.equal(requests, 4)
})

test('批量检查最多四个并发，失败后继续，单项20秒超时不会阻塞剩余服务', async () => {
  let inflight = 0, peak = 0
  const pending = [], timeouts = new Map()
  const ui = editor({ timers: { setTimeout: (fn, delay) => { const id = {}; timeouts.set(id, { fn, delay }); return id }, clearTimeout: id => timeouts.delete(id) },
    fetch: (_url, options) => new Promise((resolve, reject) => {
      inflight++; peak = Math.max(peak, inflight)
      const finish = value => { inflight--; resolve(value) }
      options.signal.addEventListener('abort', () => { inflight--; reject(new Error('aborted')) }, { once: true })
      pending.push({ id: JSON.parse(options.body).serverId, finish })
    }) })
  ui.refreshValue({ servers: Array.from({ length: 6 }, (_, i) => ({ id: `service-${i}`, url: `https://service-${i}.test` })), groups: [] })
  ui.enableBatch()
  void ui.button('连接测试').props.onClick(); ui.render()
  assert.equal(inflight, 4)
  ui.setView('groups')
  assert.ok(ui.nodes().filter(node => node.type === 'button' && ui.text(node) === '发现工具与资源').every(node => node.props.disabled))
  const firstTimeout = [...timeouts.values()][0]; assert.equal(firstTimeout.delay, 20_000); firstTimeout.fn()
  pending[1].finish({ ok: false, json: async () => ({ error: 'HTTP 503' }) })
  pending[2].finish(discoveryReply()); pending[3].finish(discoveryReply())
  await flushBatch(ui)
  assert.equal(pending.length, 7, '超时与失败后继续剩余服务和平台组合目录')
  pending.slice(4).forEach(request => request.finish(discoveryReply()))
  await flushBatch(ui)
  assert.equal(peak, 4)
  assert.equal(timeouts.size, 0)
  assert.match(ui.text(ui.render()), /检查完成 7\/7 · 成功 5 · 部分可用 0 · 失败 2/)
  ui.setView('servers'); ui.setServerId('service-0')
  assert.match(ui.text(ui.render()), /超过 20 秒/)
})

test('离开、版本更新和卸载取消请求，迟到响应不能覆盖新状态', async () => {
  const pending = []
  const ui = editor({ fetch: (_url, options) => new Promise(resolve => pending.push({ options, resolve })) })
  ui.enableBatch(); void ui.button('连接测试').props.onClick(); ui.render(); ui.setActive(false)
  assert.ok(pending.every(item => item.options.signal.aborted))
  pending.forEach(item => item.resolve(discoveryReply([{ name: 'stale_tool' }])))
  await flushBatch(ui)
  assert.match(ui.text(ui.render()), /检查已取消 0\/2/)
  assert.doesNotMatch(ui.text(ui.render()), /stale_tool|规范已读取/)
  ui.setActive(true)
  void ui.button('连接测试').props.onClick(); ui.render()
  assert.equal(pending.length, 4)
  ui.refreshValue(undefined, 'r2')
  assert.ok(pending.slice(2).every(item => item.options.signal.aborted))
  pending.slice(2).forEach(item => item.resolve(discoveryReply([{ name: 'old_revision_tool' }])))
  await flushBatch(ui)
  assert.equal(pending.length, 4, '版本更新不会额外自动启动一轮')
  assert.doesNotMatch(ui.text(ui.render()), /old_revision_tool/)
  assert.doesNotMatch(ui.text(ui.render()), /检查已取消|检查完成/)
  void ui.button('连接测试').props.onClick(); ui.render(); ui.unmount()
  assert.ok(pending.slice(4).every(item => item.options.signal.aborted))
  pending.slice(4).forEach(item => item.resolve(discoveryReply()))
  await new Promise(setImmediate)
})

function serviceSelection(ui, serverId) {
  const root = () => ui.nodes().find(node => node.type === 'details' && node.props['data-server-id'] === serverId)
  const nodes = () => ui.nodes(root())
  const input = () => nodes().find(node => node.type === 'input' && node.props.type === 'search')
  const choices = section => {
    const parent = section ? nodes().find(node => node.type === 'section'
      && ui.nodes(node).some(child => child.type === 'h4' && ui.text(child) === section)) : root()
    if (!parent) return []
    return ui.nodes(parent).filter(node => node.props?.className?.split(' ').includes('mcp-check'))
  }
  return { root, input, choices,
    clear: () => nodes().find(node => node.type === 'button' && node.props['aria-label'] === '清空筛选'),
    query: value => { input().props.onChange({ target: { value } }); ui.render() },
    sectionText: title => ui.text(nodes().find(node => node.type === 'section'
      && ui.nodes(node).some(child => child.type === 'h4' && ui.text(child) === title))),
  }
}

test('自动生成的已发布组合服务不参与原生服务保存校验或持久化', async () => {
  const ui = editor()
  assert.match(ui.text(ui.serviceButton('工具组合编排')), /1 个已发布编排.*平台服务/)
  assert.doesNotMatch(ui.text(ui.serviceButton('工具组合编排')), /连接已验证/)
  ui.input('描述（可选）').props.onChange({ target: { value: '18080' } })
  ui.render()
  ui.serviceButton('工具组合编排').props.onClick()
  ui.render()
  assert.match(ui.text(ui.render()), /配置：平台工具目录.*已发布编排 · 1.*query_asset_related_alerts/)
  assert.equal(ui.input('ID'), undefined)
  assert.equal(ui.button('保存更改').props.disabled, false)
  await ui.button('保存更改').props.onClick()
  ui.render()
  assert.equal(ui.writes.length, 1)
  const { ops, revision } = ui.writes[0]
  assert.equal(revision, 'r1')
  assert.deepEqual(ops.find(op => op.path[0] === 'servers').value, [{ ...ui.server, description: '18080' }])
  assert.deepEqual(ops.find(op => op.path[0] === 'groups').value, ui.groups)
  assert.match(ui.text(ui.render()), /配置已保存/)
})

test('内置运行查询与已发布编排分开展示，零发布时也不虚增编排数量', () => {
  const ui = editor()
  ui.setBuiltinTools(compositionQueries)
  ui.setServerId('platform-compositions')
  const sections = () => ui.nodes().filter(node => node.type === 'section' && node.props?.className === 'mcp-section')
  const published = () => sections().find(node => ui.text(node).startsWith('已发布编排'))
  const builtin = () => sections().find(node => ui.text(node).startsWith('平台内置 · 运行查询'))
  assert.match(ui.text(published()), /已发布编排 · 1.*query_asset_related_alerts/)
  assert.doesNotMatch(ui.text(published()), /get_composition_/)
  assert.match(ui.text(builtin()), /平台内置 · 运行查询 · 3/)
  for (const tool of compositionQueries) assert.ok(ui.text(builtin()).includes(tool.toolName))
  ui.setPublishedTools([])
  assert.match(ui.text(ui.serviceButton('工具组合编排')), /0 个已发布编排 · 3 个内置查询工具/)
  assert.match(ui.text(published()), /已发布编排 · 0当前没有已发布编排。/)
  assert.match(ui.text(builtin()), /get_composition_run/)
})

test('分组仍可选择全部内置查询，并保留已保存的原工具名称', async () => {
  const ui = editor()
  ui.setBuiltinTools(compositionQueries)
  ui.refreshValue({ servers: [ui.server], groups: [{ id: 'research', members: [
    { serverId: 'platform-compositions', names: ['query_asset_related_alerts', 'get_composition_run'] },
  ] }], sharedToken: 'fixture-token' })
  ui.setView('groups')
  const selection = serviceSelection(ui, 'platform-compositions')
  assert.equal(selection.choices().length, 4)
  for (const tool of compositionQueries) {
    const choice = selection.choices().find(node => ui.text(node).includes(tool.toolName))
    assert.match(ui.text(choice), /平台内置 · 运行查询/)
    assert.equal(ui.nodes(choice).find(node => node.type === 'input').props.checked, tool.toolName === 'get_composition_run')
  }
  assert.doesNotMatch(ui.text(selection.root()), /当前未发现/)
  await ui.button('保存更改').props.onClick()
  assert.deepEqual(ui.writes[0].ops.find(op => op.path[0] === 'groups').value[0].members[0].names,
    ['query_asset_related_alerts', 'get_composition_run'])
})

test('非空服务详情按原型层级呈现服务选择、状态摘要和真实发现结果', async () => {
  const ui = editor({ fetch: async () => ({ ok: true, json: async () => ({ tools: [{ name: 'lookup', description: '读取测试资产' }], resources: { resources: [] } }) }) })
  const tabs = () => ui.nodes().find(node => node.props?.className === 'mcp-service-tabs').props.children
  assert.deepEqual(Array.from(tabs(), ui.text), ['连接配置', '工具与调试'])
  assert.equal(tabs()[0].props['aria-current'], 'page')
  assert.ok(ui.nodes().some(node => node.props?.className === 'mcp-mobile-service-picker'))
  const statusCards = () => ui.nodes().filter(node => node.type === 'article' && node.props?.children).map(ui.text)
  assert.equal(statusCards().length, 2)
  assert.equal(ui.button('最近检查'), undefined)
  assert.match(ui.text(ui.render()), /待检查.*待核对.*实际调用和业务结果待验证/)
  ui.button('连接测试').props.onClick()
  await new Promise(resolve => setImmediate(resolve))
  ui.render()
  ui.button('工具与调试').props.onClick(); ui.render()
  assert.match(ui.text(ui.render()), /连接状态.*规范已读取.*工具发现.*1 个工具.*已发现的工具.*lookup.*读取测试资产/)
  assert.equal(ui.button('最近检查'), undefined)
  assert.match(ui.text(ui.render()), /最近检查/)
  assert.match(ui.text(ui.render()), /实际调用和业务结果待验证/)
  ui.button('连接配置').props.onClick()
  ui.render()
  assert.ok(ui.input('ID'))
  ui.button('工具与调试').props.onClick(); ui.render()
  ui.setServerId('platform-compositions')
  ui.setServerId(ui.server.id)
  assert.equal(tabs()[0].props['aria-current'], 'page')
})

test('旅程测试配置隐藏时，各视图保留普通配置，保存保留隐藏项目', async () => {
  const ui = editor()
  const testServer = { ...ui.server, id: 'journey-test-service' }
  const testGroup = { id: 'journey-test-group', members: [{ serverId: testServer.id, names: ['lookup'] }] }
  const testTool = 'journey-test-composition'
  ui.refreshValue({ servers: [testServer, ui.server], groups: [testGroup, ...ui.groups], sharedToken: '' })
  ui.setPublishedTools(['ordinary_query', testTool])
  ui.setVisibility(id => !id?.startsWith('journey-test-'))
  assert.ok(ui.serviceButton(ui.server.id))
  assert.equal(ui.serviceButton(testServer.id), undefined)
  ui.setServerId(testServer.id)
  assert.match(ui.text(ui.render()), /显示旅程测试配置/)
  ui.setServerId(ui.server.id)
  ui.input('描述（可选）').props.onChange({ target: { value: '普通服务' } }); ui.render()
  await ui.button('保存更改').props.onClick()
  assert.match(JSON.stringify(ui.writes[0].ops), /journey-test-service/)
  assert.match(JSON.stringify(ui.writes[0].ops), /journey-test-group/)
  ui.setServerId('platform-compositions')
  assert.match(ui.text(ui.render()), /ordinary_query/)
  assert.doesNotMatch(ui.text(ui.render()), /journey-test-/)
  ui.setView('groups')
  ui.setGroupId(testGroup.id)
  assert.ok(ui.serviceButton('research'))
  assert.doesNotMatch(ui.text(ui.render()), /journey-test-/)
  ui.setView('connection')
  assert.doesNotMatch(ui.text(ui.render()), /journey-test-/)
  ui.setVisibility(() => true)
  assert.match(ui.text(ui.render()), /journey-test-service.*journey-test-group/)
  ui.setView('groups')
  assert.ok(ui.serviceButton(testGroup.id))
  ui.setView('servers')
  assert.ok(ui.serviceButton(testServer.id))
  ui.setServerId('platform-compositions')
  assert.match(ui.text(ui.render()), /journey-test-composition/)
})


test('服务描述与名称相同时不重复展示，连接配置仍保留资料维护入口', () => {
  const ui = editor()
  ui.server.description = ui.server.id
  ui.refreshValue()
  const header = ui.nodes().find(node => node.props?.className === 'mcp-card-head' && ui.text(node).includes(ui.server.id))
  assert.equal(ui.text(header).split(ui.server.id).length - 1, 1)
  const selected = ui.serviceButton(ui.server.id)
  assert.equal(ui.nodes(selected).some(node => node.props?.className === 'mcp-service-desc'), false)
  ui.button('连接配置').props.onClick(); ui.render()
  assert.equal(ui.input('描述（可选）').props.value, ui.server.id)
})

test('服务列表区分检查成功、失败和未保存配置', async () => {
  const ui = editor({ fetch: async () => ({ ok: true, json: async () => ({ tools: [{ name: 'lookup' }], resources: { resources: [] } }) }) })
  const badge = (page, name) => page.nodes(page.serviceButton(name)).find(node => node.props?.className === 'mcp-service-badge')
  assert.equal(ui.text(badge(ui, 'biz-soc-framework')), '连接待检查')
  assert.equal(badge(ui, 'biz-soc-framework').props['data-state'], 'neutral')
  assert.doesNotMatch(ui.text(ui.serviceButton('biz-soc-framework')), /连接已验证/)
  ui.setView('connection')
  await ui.button('发现工具与资源').props.onClick()
  ui.setView('servers')
  assert.equal(ui.text(badge(ui, 'biz-soc-framework')), '规范已读取')
  assert.equal(badge(ui, 'biz-soc-framework').props['data-state'], 'verified')
  assert.doesNotMatch(ui.text(ui.serviceButton('biz-soc-framework')), /连接已验证/)
  assert.match(ui.text(ui.render()), /实际调用和业务结果待验证/)
  ui.button('连接配置').props.onClick()
  ui.render()
  const typeField = ui.nodes().find(node => node.type === 'select' && node.props.value === 'openapi')
  assert.ok(typeField)
  typeField.props.onChange({ target: { value: 'mcp' } })
  ui.render()
  assert.equal(ui.text(badge(ui, 'biz-soc-framework')), '修改未保存')
  assert.equal(badge(ui, 'biz-soc-framework').props['data-state'], 'changed')
  assert.doesNotMatch(ui.text(ui.serviceButton('biz-soc-framework')), /规范已读取/)

  const failed = editor({ fetch: async () => ({ ok: false, json: async () => ({ error: '连接超时' }) }) })
  failed.setView('connection')
  await failed.button('发现工具与资源').props.onClick()
  failed.setView('servers')
  assert.equal(failed.text(badge(failed, 'biz-soc-framework')), '检查失败')
  assert.equal(badge(failed, 'biz-soc-framework').props['data-state'], 'failed')
  assert.doesNotMatch(failed.text(failed.serviceButton('biz-soc-framework')), /规范已读取/)

  const disconnected = editor({ fetch: async () => ({ ok: false, json: async () => ({ error: 'Error POSTing to endpoint' }) }) })
  disconnected.button('连接测试').props.onClick()
  await new Promise(resolve => setImmediate(resolve))
  disconnected.render()
  assert.match(disconnected.text(disconnected.render()), /连接测试失败：Error POSTing to endpoint/)
})

test('原生 MCP 成功检查后才标记连接已验证，列表身份和选中态保持真实配置', async () => {
  const ui = editor({ fetch: async () => ({ ok: true, json: async () => ({ tools: [{ name: 'save_result' }] }) }) })
  ui.refreshValue({ servers: [{ id: 'mock-threat-report', description: '测试报告保存', url: 'http://127.0.0.1:53001/mcp', enabled: true }], groups: ui.groups, sharedToken: '' })
  const item = () => ui.serviceButton('mock-threat-report')
  assert.match(ui.text(item()), /mock-threat-report.*测试报告保存.*连接待检查/)
  assert.equal(item().props['data-server-id'], 'mock-threat-report')
  assert.equal(item().props['aria-current'], 'true')
  ui.setView('connection')
  await ui.button('发现工具与资源').props.onClick()
  ui.setView('servers')
  assert.match(ui.text(item()), /连接已验证/)
  assert.doesNotMatch(ui.text(item()), /报告文件服务/)
})

test('列表中的其他服务不完整时定位该服务和具体字段，且不写入配置', async () => {
  const ui = editor()
  ui.button('＋ 新增服务器').props.onClick()
  ui.render()
  ui.input('ID').props.onChange({ target: { value: 'unfinished' } })
  ui.render()
  ui.nodes().find(node => node.type === 'button' && ui.text(node).startsWith('biz-soc-framework')).props.onClick()
  ui.render()
  assert.equal(ui.input('ID').props.value, 'biz-soc-framework')
  ui.setView('groups')
  ui.refreshValue()
  await ui.button('保存更改').props.onClick()
  ui.render()
  assert.equal(ui.writes.length, 0)
  assert.equal(ui.getView(), 'servers')
  assert.equal(ui.input('ID').props.value, 'unfinished')
  assert.match(ui.text(ui.render()), /第 2 项服务：请填写 OpenAPI 接口规范地址/)
  ui.input('ID').props.onChange({ target: { value: ' unfinished ' } })
  ui.render()
  await ui.button('保存更改').props.onClick()
  ui.render()
  assert.equal(ui.writes.length, 0)
  assert.match(ui.text(ui.render()), /第 2 项服务：ID 须为 1–32/)
  ui.refreshValue({ servers: [{ ...ui.server, description: '外部更新' }], groups: ui.groups, sharedToken: '' })
  assert.equal(ui.nodes().filter(node => node.props?.className === 'mcp-list-item').length, 3)
  assert.match(ui.text(ui.render()), /配置已在其他位置更新，当前草稿已保留/)
  assert.equal(ui.input('ID').props.value, ' unfinished ')
  assert.equal(ui.writes.length, 0)
})

test('无修改时同步外部配置，未保存草稿保留输入和原版本并明确拒绝过期保存', async () => {
  const ui = editor()
  ui.refreshValue({ servers: [{ ...ui.server, description: '外部更新' }], groups: ui.groups, sharedToken: '' }, 'r2')
  assert.equal(ui.nodes().filter(node => node.props?.className === 'mcp-list-item').length, 2)
  ui.nodes().find(node => node.type === 'button' && ui.text(node).startsWith('biz-soc-framework')).props.onClick()
  ui.render()
  assert.equal(ui.input('描述（可选）').props.value, '外部更新')
  ui.input('描述（可选）').props.onChange({ target: { value: '本地草稿' } })
  ui.render()
  ui.refreshValue({ servers: [{ ...ui.server, description: '其他编辑者更新' }], groups: ui.groups, sharedToken: '' }, 'r3')
  assert.equal(ui.input('描述（可选）').props.value, '本地草稿')
  assert.match(ui.text(ui.render()), /配置已在其他位置更新，当前草稿已保留/)
  await ui.button('保存更改').props.onClick()
  ui.render()
  assert.equal(ui.writes.length, 1)
  assert.equal(ui.writes[0].revision, 'r2')
  assert.equal(ui.writes[0].ops.find(op => op.path[0] === 'servers').value[0].description, '本地草稿')
  assert.equal(ui.input('描述（可选）').props.value, '本地草稿')
  assert.match(ui.text(ui.render()), /配置版本冲突/)
})

test('MCP 分组入口使用当前站点基址与 v2 路径', async () => {
  const ui = editor()
  ui.refreshValue({ servers: [ui.server], groups: ui.groups, sharedToken: 'fixture-token' })
  ui.setView('groups')
  assert.match(ui.text(ui.render()), /http:\/\/127\.0\.0\.1:3090\/hep\/mcp\/groups\/research\/v2/)
  await ui.button('复制分组链接').props.onClick()
  assert.deepEqual(ui.copied, ['http://127.0.0.1:3090/hep/mcp/groups/research/v2'])
  assert.ok(ui.nodes(ui.render()).some(node => node.props?.className === 'mcp-copy-feedback' && ui.text(node) === '已复制。'))
})

test('调试对象按服务类型显示地址，原生 MCP 不展示连接 URL', () => {
  const SearchSelect = () => null
  const ui = editor({ SearchSelect })
  const nativeUrl = 'http://127.0.0.1:53001/mcp'
  ui.refreshValue({ servers: [{ ...ui.server, serverName: 'SOC 服务' }, { id: 'native-service', url: nativeUrl, enabled: true }], groups: ui.groups, sharedToken: '' })
  ui.setView('connection')
  const target = () => ui.nodes().find(node => node.type === SearchSelect && node.props.label === '调试对象')
  const openapi = target().props.options.find(option => option.value === `server:${ui.server.id}`)
  assert.equal(openapi.label, 'SOC 服务')
  assert.equal(openapi.description, `${ui.server.id} · OpenAPI 规范地址：${ui.server.specUrl}`)
  assert.ok(ui.text(ui.render()).includes(`OpenAPI 规范地址：${ui.server.specUrl}`))

  target().props.onChange('server:native-service')
  ui.render()
  const native = target().props.options.find(option => option.value === 'server:native-service')
  assert.equal(native.description, 'native-service')
  assert.doesNotMatch(ui.text(ui.render()), /53001\/mcp|OpenAPI 规范地址/)

  target().props.onChange('group:research')
  ui.render()
  assert.match(ui.text(ui.render()), /分组端点：http:\/\/127\.0\.0\.1:3090\/hep\/mcp\/groups\/research\/v2/)
  assert.doesNotMatch(ui.text(ui.render()), /OpenAPI 规范地址/)
})

test('原生 MCP 选择后不自动请求，仍通过手动发现展示工具', async () => {
  const actions = []
  const ui = editor({ fetch: async (url, init) => {
    actions.push(JSON.parse(init.body))
    return { ok: true, json: async () => ({ tools: [{ name: 'native_lookup' }], resources: { resources: [] }, resourceTemplates: { resourceTemplates: [] } }) }
  } })
  ui.refreshValue({ servers: [{ id: 'native-service', url: 'http://127.0.0.1:53001/mcp', enabled: true }], groups: [], sharedToken: '' })
  ui.setView('connection')
  assert.deepEqual(actions, [])
  assert.match(ui.text(ui.render()), /先发现当前对象的工具与资源/)
  await ui.button('发现工具与资源').props.onClick()
  await new Promise(resolve => setImmediate(resolve))
  ui.render()
  assert.deepEqual(actions.map(action => action.action), ['test'])
  assert.match(ui.text(ui.render()), /native_lookup/)
})

test('OpenAPI 工具使用发现的实际接口地址，切换工具、服务及分组保持准确', async () => {
  const SearchSelect = () => null
  const urlTemplate = 'https://business.example/api/v2/items/{id}/lookup'
  const secondUrl = 'https://business.example/api/v2/batch'
  const tools = [
    { name: 'lookup', title: '查询条目', description: '查询说明。'.repeat(100), httpOperation: { method: 'POST', path: '/items/{id}/lookup', urlTemplate } },
    { name: 'batch', description: '批量说明', httpOperation: { method: 'PUT', path: '/batch', urlTemplate: secondUrl } },
  ]
  const ui = editor({ SearchSelect, fetch: async () => ({ ok: true, json: async () => ({ tools }) }) })
  ui.refreshValue({ servers: [ui.server, { id: 'native', url: 'http://127.0.0.1:53001/mcp', enabled: true }], groups: ui.groups, sharedToken: '' })
  ui.setView('connection')
  const discover = async () => { await ui.button('发现工具与资源').props.onClick(); ui.render() }
  const picker = label => ui.nodes().find(node => node.type === SearchSelect && node.props.label === label)
  await discover()
  assert.equal(picker('工具').props.options[0].detail, `POST ${urlTemplate}`)
  assert.match(ui.text(ui.render()), /接口地址模板：POST https:\/\/business\.example\/api\/v2\/items\/\{id\}\/lookup/)
  await ui.button('复制接口地址').props.onClick(); ui.render()
  assert.deepEqual(ui.copied, [urlTemplate])
  assert.match(ui.text(ui.render()), /已复制。/)
  picker('工具').props.onChange('batch'); ui.render()
  assert.match(ui.text(ui.render()), /接口地址模板：PUT https:\/\/business\.example\/api\/v2\/batch/)
  assert.doesNotMatch(ui.text(ui.render()), /已复制。|items\/\{id\}/)
  await ui.button('复制接口地址').props.onClick(); ui.render()
  assert.deepEqual(ui.copied, [urlTemplate, secondUrl])

  for (const target of ['server:native', 'group:research']) {
    picker('调试对象').props.onChange(target); ui.render()
    assert.equal(ui.button('复制接口地址'), undefined)
    await discover()
    assert.equal(picker('工具').props.options[0].detail, undefined)
    assert.doesNotMatch(ui.text(ui.render()), /接口地址模板|business\.example|已复制。/)
    assert.match(ui.text(ui.render()), /查询说明/)
  }
})

test('接口地址复制失败提供手动复制；保存新配置后清除旧地址', async () => {
  const urlTemplate = 'http://127.0.0.1:18087/api/items/{id}'
  const ui = editor({ clipboardFailure: true, fetch: async () => ({ ok: true, json: async () => ({
    tools: [{ name: 'lookup', httpOperation: { method: 'POST', path: '/items/{id}', urlTemplate } }],
  }) }) })
  ui.setView('connection')
  await ui.button('发现工具与资源').props.onClick(); ui.render()
  await ui.button('复制接口地址').props.onClick(); ui.render()
  assert.match(ui.text(ui.render()), /无法自动复制，请选中下方内容手动复制/)
  assert.equal(ui.nodes().find(node => node.type === 'textarea' && node.props.readOnly)?.props.value, urlTemplate)
  ui.refreshValue({ servers: [{ ...ui.server, specUrl: 'http://127.0.0.1:18088/openapi.json' }], groups: ui.groups, sharedToken: '' }, 'r2')
  assert.equal(ui.button('复制接口地址'), undefined)
  assert.doesNotMatch(ui.text(ui.render()), /18087\/api\/items|无法自动复制/)
})

test('OpenAPI 工具缺少地址元数据时说明重新发现，不从规范地址猜测', async () => {
  const ui = editor({ fetch: async () => ({ ok: true, json: async () => ({ tools: [{ name: 'lookup', description: '查询说明' }] }) }) })
  ui.setView('connection')
  await ui.button('发现工具与资源').props.onClick(); ui.render()
  assert.match(ui.text(ui.render()), /未获取到接口地址，请重新发现工具与资源/)
  assert.equal(ui.button('复制接口地址'), undefined)
})

test('分组复制失败在按钮旁提供可选取的原链接，切换对象不显示旧反馈', async () => {
  const ui = editor({ clipboardFailure: true })
  ui.refreshValue({ servers: [ui.server], groups: ui.groups, sharedToken: 'fixture-token' })
  ui.setView('groups')
  await ui.button('复制分组链接').props.onClick(); ui.render()
  assert.match(ui.text(ui.render()), /无法自动复制/)
  assert.equal(ui.nodes().find(node => node.type === 'textarea' && node.props.readOnly)?.props.value,
    'http://127.0.0.1:3090/hep/mcp/groups/research/v2')
  ui.button('＋ 新增分组').props.onClick(); ui.render()
  assert.ok(!ui.nodes().some(node => node.props?.className === 'mcp-copy-feedback'))
})

test('MCP 管理的连接、诊断和来源请求使用当前 DSH 子路径', async () => {
  const actions = []
  const ui = editor({ fetch: async (url, init) => {
    assert.equal(String(url), 'http://127.0.0.1:3090/hep/api/mcp-manager')
    assert.equal(init.credentials, 'same-origin')
    actions.push(JSON.parse(init.body).action)
    return { ok: true, json: async () => ({ tools: [], resources: { resources: [] }, items: [] }) }
  } })
  ui.button('连接测试').props.onClick()
  await new Promise(resolve => setImmediate(resolve))
  ui.setView('connection')
  await ui.button('发现工具与资源').props.onClick()

  delete ui.server.specUrl
  ui.server.managementUrl = 'http://127.0.0.1:18080/api'
  ui.refreshValue()
  ui.setView('connection')
  ui.input('来源名称').props.onChange({ target: { value: 'fixture' } })
  ui.render()
  await ui.button('创建来源').props.onClick()
  assert.deepEqual(actions, ['test', 'test', 'create', 'sources'])
})

test('旧分组重复成员需显式合并并保存后才可复制 v2 链接', async () => {
  const ui = editor()
  const group = { id: 'legacy', members: [
    { serverId: ui.server.id, names: ['first', 'shared'], resourceUris: ['fixture:/one'], resourceTemplates: ['fixture:/item/{id}'] },
    { serverId: ui.server.id, names: ['shared', 'second'], resourceUris: ['fixture:/one', 'fixture:/two'], resourceTemplates: ['fixture:/other/{id}'] },
  ] }
  ui.refreshValue({ servers: [ui.server], groups: [group], sharedToken: 'fixture-token' })
  ui.setView('groups')
  assert.match(ui.text(ui.render()), /重复成员，v2 链接不可用/)
  assert.equal(ui.button('复制分组链接').props.disabled, true)
  assert.doesNotMatch(ui.text(ui.render()), /http:\/\/127\.0\.0\.1:3090\/hep\/mcp\/groups\/legacy\/v2/)
  const second = ui.nodes().find(node => node.type === 'label' && node.props?.className === 'mcp-check' && ui.text(node).startsWith('second'))
  assert.equal(ui.nodes(second).find(node => node.type === 'input').props.disabled, true)
  ui.button('合并同源成员').props.onClick()
  ui.render()
  assert.match(ui.text(ui.render()), /重复成员已在草稿中合并/)
  assert.equal(ui.button('复制分组链接').props.disabled, true)
  const mergedChoice = ui.nodes().find(node => node.type === 'label' && node.props?.className === 'mcp-check' && ui.text(node).startsWith('second'))
  assert.equal(ui.nodes(mergedChoice).find(node => node.type === 'input').props.disabled, false)
  await ui.button('保存更改').props.onClick()
  const saved = ui.writes.at(-1).ops.find(op => op.path[0] === 'groups').value[0]
  assert.equal(saved.members.length, 1)
  assert.deepEqual(JSON.parse(JSON.stringify(saved.members[0])), {
    serverId: ui.server.id, names: ['first', 'shared', 'second'],
    resourceUris: ['fixture:/one', 'fixture:/two'],
    resourceTemplates: ['fixture:/item/{id}', 'fixture:/other/{id}'],
  })
  assert.equal(ui.button('复制分组链接').props.disabled, true)
  ui.refreshValue({ servers: [ui.server], groups: [saved], sharedToken: 'fixture-token' }, 'r2')
  assert.equal(ui.button('复制分组链接').props.disabled, false)
  await ui.button('复制分组链接').props.onClick()
  assert.deepEqual(ui.copied, ['http://127.0.0.1:3090/hep/mcp/groups/legacy/v2'])
})

test('新分组保存前不提供可复制链接，现有链接仅使用已保存配置', () => {
  const ui = editor()
  ui.setView('groups')
  assert.equal(ui.button('复制分组链接').props.disabled, true)
  assert.match(ui.text(ui.render()), /保存配置时自动准备访问 Token 和分组链接/)
  assert.equal(ui.button('轮换 Token').props.disabled, true)
  assert.equal(ui.button('生成 Token'), undefined)
  ui.button('＋ 新增分组').props.onClick()
  ui.render()
  ui.input('分组 ID').props.onChange({ target: { value: 'new-group' } })
  ui.render()
  assert.match(ui.text(ui.render()), /此分组尚未保存/)
  assert.equal(ui.button('复制分组链接').props.disabled, true)
  const existing = editor()
  existing.refreshValue({ servers: [existing.server], groups: existing.groups, sharedToken: 'fixture-token' })
  existing.setView('groups')
  const checked = existing.nodes().find(node => node.type === 'label' && node.props?.className === 'mcp-check'
    && existing.text(node).startsWith('query_asset_related_alerts'))
  existing.nodes(checked).find(node => node.type === 'input').props.onChange()
  existing.render()
  assert.match(existing.text(existing.render()), /当前草稿尚未保存；链接仍使用上次保存的配置/)
  assert.equal(existing.button('复制分组链接').props.disabled, false)
})

test('新分组一次保存后使用服务端自动准备的 Token，立即提供链接', async () => {
  const ui = editor({ writeResult: (ops, revision) => {
    assert.equal(revision, 'r1')
    const value = Object.fromEntries(ops.map(op => [op.path[0], structuredClone(op.value)]))
    assert.equal(value.sharedToken, '')
    value.sharedToken = 'server-prepared-token'
    ui.refreshValue(value, 'r2')
    return { ok: true, value: { value, revision: 'r2' } }
  } })
  ui.setView('groups')
  ui.button('＋ 新增分组').props.onClick(); ui.render()
  ui.input('分组 ID').props.onChange({ target: { value: 'new-group' } }); ui.render()
  assert.equal(ui.button('复制分组链接').props.disabled, true)
  await ui.button('保存更改').props.onClick(); ui.render()
  assert.equal(ui.writes.length, 1)
  assert.equal(ui.button('复制分组链接').props.disabled, false)
  assert.equal(ui.input('Token').props.value, 'server-prepared-token')
  assert.equal(ui.button('轮换 Token').props.disabled, false)
  await ui.button('复制分组链接').props.onClick()
  assert.equal(ui.clipboard.at(-1), 'http://127.0.0.1:3090/hep/mcp/groups/new-group/v2')
})

test('分组地址与上游发现状态分别显示，来源失败不误报可用', async () => {
  const ui = editor({ fetch: async () => { throw new Error('fixture 上游不可达') } })
  const group = { id: 'selected', members: [{ serverId: ui.server.id, names: ['lookup'] }] }
  ui.refreshValue({ servers: [ui.server], groups: [group], sharedToken: 'fixture-token' }, 'r2')
  ui.setView('groups')
  assert.equal(ui.button('复制分组链接').props.disabled, false)
  assert.match(ui.text(ui.render()), /分组地址已生成.*链接存在只证明访问入口/)
  assert.match(ui.text(ui.render()), /尚未检查当前配置/)
  ui.button('发现工具与资源').props.onClick()
  await new Promise(resolve => setImmediate(resolve)); ui.render()
  assert.match(ui.text(ui.render()), /来源 biz-soc-framework 最近一次发现失败/)
  assert.match(ui.text(ui.render()), /fixture 上游不可达/)
})

test('已发布组合更名后保留旧分组选择并标记当前未发现', () => {
  const ui = editor()
  ui.setView('groups')
  assert.doesNotMatch(ui.text(ui.render()), /已选来源 platform-compositions 不在服务列表中/)
  assert.doesNotMatch(ui.text(ui.render()), /query_asset_related_alerts（当前未发现）/)
  ui.setPublishedTools(['replacement_query'])
  assert.match(ui.text(ui.render()), /query_asset_related_alerts（当前未发现）/)
  assert.match(ui.text(ui.render()), /replacement_query/)
  assert.doesNotMatch(ui.text(ui.render()), /已选来源 platform-compositions 不在服务列表中/)
})

test('分组三类选择保留草稿；完整发现会移除失效项，三个页签不重复显示总述', async () => {
  let discovered = { tools: [{ name: 'query_asset' }], resources: { resources: [{ uri: 'soc://asset/9106' }] },
    resourceTemplates: { resourceTemplates: [{ uriTemplate: 'soc://asset/{id}' }] } }
  const ui = editor({ fetch: async (_url, init) => {
    assert.equal(JSON.parse(init.body).action, 'test')
    return { ok: true, json: async () => discovered }
  } })
  const heading = () => ui.nodes().filter(node => node.props?.className === 'mcp-heading')
  assert.equal(heading().length, 0)
  ui.setView('groups')
  assert.equal(heading().length, 0)
  ui.button('发现工具与资源').props.onClick()
  await new Promise(resolve => setImmediate(resolve)); ui.render()
  const choice = label => ui.nodes().find(node => node.type === 'label' && node.props?.className === 'mcp-check' && ui.text(node).startsWith(label))
  for (const label of ['query_asset', 'soc://asset/9106', 'soc://asset/{id}']) {
    assert.ok(choice(label), label)
    ui.nodes(choice(label)).find(node => node.type === 'input').props.onChange()
    ui.render()
  }
  const beforeSave = ui.text(ui.render())
  assert.match(beforeSave, /2 个工具 · 1 个资源 · 1 个模板/)
  await ui.button('保存更改').props.onClick()
  const member = ui.writes.at(-1).ops.find(op => op.path[0] === 'groups').value[0].members.find(item => item.serverId === 'biz-soc-framework')
  assert.deepEqual(JSON.parse(JSON.stringify(member)), { serverId: 'biz-soc-framework', names: ['query_asset'],
    resourceUris: ['soc://asset/9106'], resourceTemplates: ['soc://asset/{id}'] })
  discovered = { tools: [], resources: { resources: [] }, resourceTemplates: { resourceTemplates: [] } }
  ui.button('发现工具与资源').props.onClick()
  await new Promise(resolve => setImmediate(resolve)); ui.render()
  const afterDiscovery = ui.text(ui.render())
  assert.match(afterDiscovery, /已移除当前地址未发现的工具 1 项（query_asset）、资源 1 项（soc:\/\/asset\/9106）、资源模板 1 项（soc:\/\/asset\/\{id\}）/)
  assert.match(afterDiscovery, /当前分组修改尚未保存，请点击“保存更改”/)
  assert.doesNotMatch(afterDiscovery, /当前未发现/)
  ui.setView('connection')
  assert.equal(heading().length, 0)
})

test('保存服务地址后页面采用后端迁移结果，再次保存使用新版本且不覆盖分组选择', async () => {
  const { migrateServiceOrigins } = await import('../../../packages/host/hep-mcp/contracts/resource-address.ts')
  let saved, revision = 1
  const ui = editor({ writeResult: ops => {
    const value = Object.fromEntries(ops.map(op => [op.path[0], structuredClone(op.value)]))
    migrateServiceOrigins({ servers: [ui.server] }, value)
    saved = { value, revision: `r${++revision}` }
    ui.refreshValue(value, saved.revision)
    return { ok: true, value: saved }
  } })
  const old = 'http://127.0.0.1:18080', current = 'https://172.16.138.223:18087'
  ui.refreshValue({ servers: [ui.server], groups: [{ id: 'one', members: [{ serverId: ui.server.id,
    names: ['update_item'], resourceUris: [`${old}/status`], resourceTemplates: [`${old}/items/{id}{?q}`] }] }], sharedToken: '' })
  ui.input('OpenAPI 接口规范地址').props.onChange({ target: { value: `${current}/v3/api-docs/mcp` } })
  ui.render()
  await ui.button('保存更改').props.onClick(); ui.render()
  ui.setView('groups')
  assert.match(ui.text(ui.render()), /https:\/\/172\.16\.138\.223:18087\/items\/\{id\}\{\?q\}/)
  assert.doesNotMatch(ui.text(ui.render()), /当前草稿尚未保存/)
  await ui.button('保存更改').props.onClick()
  assert.equal(ui.writes.at(-1).revision, 'r2')
  assert.deepEqual(JSON.parse(JSON.stringify(saved.value.groups[0].members[0])), {
    serverId: ui.server.id, names: ['update_item'], resourceUris: [`${current}/status`], resourceTemplates: [`${current}/items/{id}{?q}`],
  })
})

test('刷新后首次发现按 HTTP 路径迁移旧地址选择，所有分组保留工具与模板占位符', async () => {
  const old = 'http://172.16.138.232:18085', current = 'https://172.16.138.223:18087'
  const ui = editor({ fetch: async () => ({ ok: true, json: async () => ({ tools: [{ name: 'update_item' }],
    resources: { resources: [{ name: 'status', uri: `${current}/api/status?mode=full` }] },
    resourceTemplates: { resourceTemplates: [{ name: 'lookup', uriTemplate: `${current}/api/items/{id}{?page,size}` }] },
  }) }) })
  const member = { serverId: ui.server.id, names: ['update_item'], resourceUris: [`${old}/api/status?mode=full`],
    resourceTemplates: [`${old}/api/items/{id}{?page,size}`] }
  ui.refreshValue({ servers: [{ ...ui.server, specUrl: `${current}/v3/api-docs/mcp` }],
    groups: ['one', 'two'].map(id => ({ id, members: [structuredClone(member)] })), sharedToken: '' })
  ui.setView('groups')
  ui.button('发现工具与资源').props.onClick()
  await new Promise(resolve => setImmediate(resolve)); ui.render()
  assert.match(ui.text(ui.render()), /已将资源 1 项、资源模板 1 项迁移到当前服务地址/)
  assert.doesNotMatch(ui.text(ui.render()), /已移除|当前未发现/)
  await ui.button('保存更改').props.onClick()
  const saved = ui.writes.at(-1).ops.find(op => op.path[0] === 'groups').value
  for (const group of saved) assert.deepEqual(JSON.parse(JSON.stringify(group.members[0])), {
    ...member, resourceUris: [`${current}/api/status?mode=full`], resourceTemplates: [`${current}/api/items/{id}{?page,size}`],
  })
})

test('地址迁移遇到发现失败或类别不可用时保留原选择', async () => {
  let fail = true
  const ui = editor({ fetch: async () => {
    if (fail) throw new Error('新地址连接超时')
    return { ok: true, json: async () => ({ toolsUnavailable: true,
      resources: { unavailable: true }, resourceTemplates: { unavailable: true } }) }
  } })
  const member = { serverId: ui.server.id, names: ['update_item'],
    resourceUris: ['http://old.example/status'], resourceTemplates: ['http://old.example/items/{id}{?q}'] }
  ui.refreshValue({ servers: [{ ...ui.server, specUrl: 'https://new.example/spec' }], groups: [{ id: 'one', members: [member] }], sharedToken: '' })
  ui.setView('groups')
  for (const unavailable of [false, true]) {
    fail = !unavailable
    ui.button('发现工具与资源').props.onClick()
    await new Promise(resolve => setImmediate(resolve)); ui.render()
    assert.match(ui.text(ui.render()), unavailable ? /原选择已保留/ : /新地址连接超时/)
    await ui.button('保存更改').props.onClick()
    const groups = ui.writes.at(-1).ops.find(op => op.path[0] === 'groups').value
    assert.deepEqual(JSON.parse(JSON.stringify(groups[0].members[0])), member)
  }
})

test('迁移只接受唯一的相同 HTTP 路径；不把其他路径或原生 MCP 资源猜成新地址', async () => {
  const { matchResourceAddress } = await import('../../../packages/host/hep-mcp/contracts/resource-address.ts')
  const address = 'http://old.example/items/{id}{?page}'
  assert.equal(matchResourceAddress(address, new Set(['https://new.example/items/{id}{?page}'])), 'https://new.example/items/{id}{?page}')
  for (const candidates of [new Set(['https://new.example/other/{id}{?page}']), new Set(['https://new.example/items/{id}{?size}']),
    new Set(['https://one.example/items/{id}{?page}', 'https://two.example/items/{id}{?page}'])]) {
    assert.equal(matchResourceAddress(address, candidates), undefined)
  }
  assert.equal(matchResourceAddress('soc://items/{id}', new Set(['https://new.example/items/{id}'])), undefined)
})

test('服务内关键词同时筛选三类项目，勾选状态不影响大小写、中文及字面匹配', async () => {
  let requests = 0
  const ui = editor({ fetch: async () => {
    requests++
    return { ok: true, json: async () => ({
      tools: ['query_Asset', 'inspect_asset', '列出资产', 'other_tool'].map(name => ({ name })),
      resources: { resources: ['soc://asset/selected', 'soc://asset/open', 'soc://资产/1', 'soc://other'].map(uri => ({ uri })) },
      resourceTemplates: { resourceTemplates: ['soc://asset/{id}', 'soc://资产/{id}', 'soc://other/{id}'].map(uriTemplate => ({ uriTemplate })) },
    }) }
  } })
  const group = { id: 'selected', members: [{ serverId: ui.server.id, names: ['query_Asset', 'archived_tool'],
    resourceUris: ['soc://asset/selected'], resourceTemplates: ['soc://asset/{id}'] }] }
  ui.refreshValue({ servers: [ui.server], groups: [group], sharedToken: 'fixture-token' })
  ui.setView('groups')
  const service = serviceSelection(ui, ui.server.id)
  assert.ok(service.input().props['aria-label'].includes(ui.server.id))
  assert.equal(service.input().props.placeholder, '按名称、标识、URI、HTTP 方法或路径筛选')
  assert.equal(service.clear(), undefined)
  ui.button('发现工具与资源').props.onClick()
  await new Promise(resolve => setImmediate(resolve)); ui.render()
  service.query('  AsSeT  ')
  assert.deepEqual(service.choices('工具').map(ui.text), ['query_Asset', 'inspect_asset'])
  assert.deepEqual(service.choices('资源 URI').map(ui.text), ['soc://asset/selected', 'soc://asset/open'])
  assert.deepEqual(service.choices('资源模板').map(ui.text), ['soc://asset/{id}'])
  assert.deepEqual(service.choices('工具').map(node => ui.nodes(node).find(child => child.type === 'input').props.checked), [true, false])
  service.query('资产')
  assert.deepEqual(service.choices().map(ui.text), ['列出资产', 'soc://资产/1', 'soc://资产/{id}'])
  service.query('.*')
  assert.equal(service.choices().length, 0, '关键词中的正则符号只按字面匹配')
  assert.equal((ui.text(service.root()).match(/没有匹配项。/g) ?? []).length, 3)
  service.query('   ')
  assert.equal(service.choices().length, 11)
  assert.equal(requests, 1, '关键词输入不能重新发现上游')
  assert.equal(ui.writes.length, 0, '关键词输入不能自动保存配置')
  assert.match(ui.text(ui.render()), /当前分组修改尚未保存，请点击“保存更改”/)
})

test('筛选不丢失不可见选择，保存只反映勾选操作，内置清空恢复列表与焦点', async () => {
  const ui = editor()
  const member = { serverId: ui.server.id, names: ['match_tool', 'hidden_tool'],
    resourceUris: ['soc://match/1', 'soc://hidden/1'], resourceTemplates: ['soc://match/{id}', 'soc://hidden/{id}'] }
  const group = { id: 'selected', members: [member] }
  ui.refreshValue({ servers: [ui.server], groups: [group], sharedToken: 'fixture-token' })
  ui.setView('groups')
  const service = serviceSelection(ui, ui.server.id)
  service.query('match')
  assert.equal(service.choices().length, 3)
  assert.equal(ui.writes.length, 0)
  assert.doesNotMatch(ui.text(ui.render()), /当前草稿尚未保存；链接仍使用上次保存的配置/)
  const matchedTool = service.choices('工具')[0]
  ui.nodes(matchedTool).find(node => node.type === 'input').props.onChange()
  ui.render()
  await ui.button('保存更改').props.onClick()
  ui.render()
  const saved = ui.writes[0].ops.find(op => op.path[0] === 'groups').value[0].members[0]
  assert.deepEqual(JSON.parse(JSON.stringify(saved)), { ...member, names: ['hidden_tool'] })
  assert.equal(service.input().props.value, 'match', '保存不能清除当前筛选条件')
  assert.equal(ui.text(service.clear()), '×')
  assert.equal(service.clear().props.type, 'button')
  let focused = 0
  service.clear().props.onClick({ currentTarget: { previousElementSibling: { focus: () => focused++ } } })
  ui.render()
  assert.equal(focused, 1)
  assert.equal(service.input().props.value, '')
  assert.equal(service.clear(), undefined)
  assert.equal(service.choices().length, 5)
  const restored = service.choices('工具').find(node => ui.text(node).startsWith('hidden_tool'))
  assert.equal(ui.nodes(restored).find(node => node.type === 'input').props.checked, true)
  assert.equal(ui.writes.length, 1, '清空只更新筛选，不额外写入配置')
})

test('服务筛选按 ID 隔离，切换分组和页签及服务重排后保留，重新加载时清空', () => {
  const ui = editor()
  const other = { ...ui.server, id: 'other-server' }
  const groups = ['first-group', 'second-group'].map(id => ({ id, members: [
    { serverId: ui.server.id, names: ['first_tool', 'shared_tool'] },
    { serverId: other.id, names: ['second_tool', 'shared_tool'] },
  ] }))
  const value = { servers: [ui.server, other], groups, sharedToken: 'fixture-token' }
  ui.refreshValue(value, 'r2')
  ui.setView('groups')
  const first = serviceSelection(ui, ui.server.id), second = serviceSelection(ui, other.id)
  first.query('first')
  assert.equal(second.input().props.value, '')
  assert.equal(second.choices().length, 2)
  second.query('second')
  assert.deepEqual(first.choices().map(ui.text), ['first_tool'])
  assert.deepEqual(second.choices().map(ui.text), ['second_tool'])
  ui.setView('connection'); ui.setView('groups')
  ui.serviceButton('second-group').props.onClick(); ui.render()
  assert.equal(first.input().props.value, 'first')
  assert.equal(second.input().props.value, 'second')
  ui.refreshValue({ ...value, servers: [other, ui.server] }, 'r3')
  assert.equal(first.input().props.value, 'first')
  assert.equal(second.input().props.value, 'second')
  assert.deepEqual(first.choices().map(ui.text), ['first_tool'])
  assert.deepEqual(second.choices().map(ui.text), ['second_tool'])
  assert.equal(ui.writes.length, 0)
  const reloaded = editor()
  reloaded.refreshValue(value)
  reloaded.setView('groups')
  assert.equal(serviceSelection(reloaded, ui.server.id).input().props.value, '')
  assert.equal(serviceSelection(reloaded, other.id).input().props.value, '')
})

test('筛选无匹配不混淆未发现或已知空列表，完整发现会移除失效项目', async () => {
  const ui = editor({ fetch: async () => ({ ok: true, json: async () => ({
    tools: [], resources: { resources: [] }, resourceTemplates: { resourceTemplates: [] },
  }) }) })
  const group = { id: 'selected', members: [{ serverId: ui.server.id, names: ['saved_tool'] }] }
  ui.refreshValue({ servers: [ui.server], groups: [group], sharedToken: 'fixture-token' })
  ui.setView('groups')
  const service = serviceSelection(ui, ui.server.id)
  service.query('unmatched')
  assert.match(service.sectionText('工具'), /没有匹配项。/)
  for (const title of ['资源 URI', '资源模板']) {
    assert.match(service.sectionText(title), /尚未发现，或此服务未提供该列表。/)
    assert.doesNotMatch(service.sectionText(title), /没有匹配项。/)
  }
  ui.button('发现工具与资源').props.onClick()
  await new Promise(resolve => setImmediate(resolve)); ui.render()
  assert.match(service.sectionText('工具'), /没有可选项目。/)
  for (const title of ['资源 URI', '资源模板']) {
    assert.match(service.sectionText(title), /没有可选项目。/)
    assert.doesNotMatch(service.sectionText(title), /没有匹配项。|尚未发现/)
  }
  service.query('saved')
  assert.equal(service.choices().length, 0)
  assert.match(service.sectionText('工具'), /没有可选项目。/)
})

test('深链按服务 ID 恢复，失效 ID 不静默选中其他服务', () => {
  const ui = editor()
  ui.setServerId('platform-compositions')
  assert.match(ui.text(ui.render()), /配置：平台工具目录.*已发布编排 · 1.*query_asset_related_alerts/)
  assert.equal(ui.input('ID'), undefined)
  ui.setServerId('missing-server')
  assert.equal(ui.input('ID'), undefined)
  ui.setServerId('biz-soc-framework')
  assert.equal(ui.input('ID').props.value, 'biz-soc-framework')
  ui.serviceButton('工具组合编排').props.onClick()
  assert.equal(ui.selections.at(-1), 'platform-compositions')
})

test('深链服务在配置重排或删除后仍绑定原 ID，不显示其他服务详情', () => {
  const ui = editor()
  const other = { ...ui.server, id: 'other-server', serverName: '其他服务' }
  ui.refreshValue({ servers: [ui.server, other], groups: ui.groups, sharedToken: '' }, 'r2')
  ui.setServerId('biz-soc-framework')
  assert.equal(ui.input('ID').props.value, 'biz-soc-framework')
  ui.refreshValue({ servers: [other, ui.server], groups: ui.groups, sharedToken: '' }, 'r3')
  assert.equal(ui.input('ID').props.value, 'biz-soc-framework')
  ui.refreshValue({ servers: [other], groups: ui.groups, sharedToken: '' }, 'r4')
  assert.equal(ui.input('ID'), undefined)
  assert.match(ui.text(ui.render()), /指定服务不存在/)
})

test('深链服务重排后的首帧从 ID 派生详情和编辑对象', () => {
  const ui = editor()
  const other = { ...ui.server, id: 'other-server', serverName: '其他服务' }
  ui.setServerId('biz-soc-framework')
  ui.button('连接配置').props.onClick(); ui.render()
  ui.replaceDraftServersBeforeEffects([other, ui.server])
  assert.equal(ui.input('ID').props.value, 'biz-soc-framework')
  assert.equal(ui.serviceButton('biz-soc-framework').props['aria-current'], 'true')
  ui.input('描述（可选）').props.onChange({ target: { value: '绑定原服务' } })
  ui.render()
  assert.equal(ui.input('描述（可选）').props.value, '绑定原服务')
  ui.replaceDraftServersBeforeEffects([other])
  assert.equal(ui.nodes().find(node => node.type === 'input' && node.props.placeholder === '例如 sec-ops-api'), undefined)
  assert.match(ui.text(ui.nodes()), /指定服务不存在/)
})

test('深链服务改名后可继续编辑，路由随 ID 更新', () => {
  const ui = editor()
  ui.setServerId('biz-soc-framework')
  ui.input('ID').props.onChange({ target: { value: 'renamed-server' } })
  ui.render()
  assert.equal(ui.selections.at(-1), 'renamed-server')
  assert.equal(ui.input('ID').props.value, 'renamed-server')
})

test('主动删除深链服务后改选下一可用服务', () => {
  const ui = editor()
  ui.setServerId('biz-soc-framework')
  ui.button('连接配置').props.onClick(); ui.render()
  ui.button('删除服务器').props.onClick(); ui.render()
  assert.equal(ui.selections.at(-1), 'platform-compositions')
  assert.match(ui.text(ui.render()), /配置：平台工具目录.*已发布编排 · 1.*query_asset_related_alerts/)
  assert.equal(ui.serviceButton('工具组合编排').props['aria-current'], 'true')
})

test('配置冲突后复制完整草稿，读取最新内容并保留原草稿供手工重应用', async () => {
  const ui = editor()
  ui.input('描述（可选）').props.onChange({ target: { value: '本地修改' } })
  ui.render()
  ui.refreshValue({ servers: [{ ...ui.server, description: '另一会话的修改' }], groups: ui.groups, sharedToken: '' }, 'r2')
  assert.match(ui.text(ui.render()), /配置版本冲突/)
  assert.equal(ui.button('读取最新配置').props.disabled, true)
  ui.button('复制本地草稿').props.onClick()
  await new Promise(setImmediate)
  ui.render()
  assert.equal(JSON.parse(ui.clipboard.at(-1)).servers[0].description, '本地修改')
  assert.equal(ui.button('读取最新配置').props.disabled, false)
  ui.button('读取最新配置').props.onClick()
  ui.render()
  assert.equal(ui.input('描述（可选）').props.value, '另一会话的修改')
  assert.ok(ui.button('复制保留草稿'))
  ui.button('复制保留草稿').props.onClick()
  await new Promise(setImmediate)
  assert.equal(JSON.parse(ui.clipboard.at(-1)).servers[0].description, '本地修改')
  assert.equal(ui.writes.length, 0)
})


test('分组保留发现元数据，按资源名称、标题与发布工具标识搜索且仍保存 URI', async () => {
  const ui = editor({ fetch: async () => ({ ok: true, json: async () => ({ tools: [],
    resources: { resources: [{ name: 'getAssetList', title: '查询设备目录', uri: 'soc://inventory', groupToolName: 'getAssetList' }] },
    resourceTemplates: { resourceTemplates: [{ name: 'getAsset', title: '查询设备详情', uriTemplate: 'soc://inventory/{id}', groupToolName: 'getAsset' }] },
  }) }) })
  ui.refreshValue({ servers: [ui.server], groups: [{ id: 'named', members: [] }], sharedToken: 'fixture-token' })
  ui.setView('groups')
  ui.button('发现工具与资源').props.onClick()
  await new Promise(resolve => setImmediate(resolve)); ui.render()
  const service = serviceSelection(ui, ui.server.id)
  for (const keyword of ['GETASSETLIST', '查询设备目录', 'soc://inventory', 'mcp__named__getAssetList']) {
    service.query(keyword)
    assert.equal(service.choices('资源 URI').length, 1)
    assert.match(ui.text(service.choices('资源 URI')[0]), /查询设备目录.*getAssetList.*soc:\/\/inventory.*mcp__named__getAssetList/)
  }
  ui.nodes(service.choices('资源 URI')[0]).find(node => node.type === 'input').props.onChange()
  service.query('getAsset')
  assert.equal(service.choices('资源模板').length, 1)
  ui.nodes(service.choices('资源模板')[0]).find(node => node.type === 'input').props.onChange()
  ui.render()
  await ui.button('保存更改').props.onClick()
  const saved = ui.writes.at(-1).ops.find(op => op.path[0] === 'groups').value[0].members[0]
  assert.deepEqual(JSON.parse(JSON.stringify(saved)), { serverId: ui.server.id, names: [], resourceUris: ['soc://inventory'], resourceTemplates: ['soc://inventory/{id}'] })
})

test('分组提示同名来源并展示 DSH 最终名称和原始长度，筛选不改变选择', async () => {
  const groupId = 'long-group-identifier', raw = 'get_a_very_long_emergency_action_result_with_details'
  const finalName = 'mcp__long-group-identifier__get_a_very_long_emergency_a_0123456789ab'
  const ui = editor({ fetch: async () => ({ ok: true, json: async () => ({ tools: [
    { name: 'echo', groupToolName: 'echo' },
    { name: raw, groupToolName: raw, groupPublicNames: { [groupId]: finalName } },
  ], resources: { resources: [{ name: 'echo', uri: 'fixture:/echo' }] }, resourceTemplates: { resourceTemplates: [] } }) }) })
  const server = { ...ui.server }; delete server.specUrl
  ui.refreshValue({ servers: [server], groups: [{ id: groupId,
    members: [{ serverId: server.id, names: ['echo', raw], resourceUris: ['fixture:/echo'], resourceTemplates: [] }] }], sharedToken: 'fixture-token' })
  ui.setView('groups'); ui.button('发现工具与资源').props.onClick()
  await new Promise(setImmediate); ui.render()
  assert.match(ui.text(ui.render()), /以下同名接口不会发布.*echo.*biz-soc-framework\/names\/echo.*biz-soc-framework\/resourceUris/)
  const service = serviceSelection(ui, server.id)
  service.query(finalName)
  assert.equal(service.choices('工具').length, 1)
  assert.ok(ui.text(service.choices('工具')[0]).includes(`DSH：${finalName}`))
  assert.ok(ui.text(service.choices('工具')[0]).includes(`展开前 ${`mcp__${groupId}__${raw}`.length} 字符，由 DSH 缩短`))
  assert.equal(ui.writes.length, 0)
  service.query('echo')
  assert.equal(service.choices().length, 2)
  assert.ok(service.choices().every(choice => ui.nodes(choice).find(node => node.type === 'input').props.checked))
})

test('OpenAPI 同一操作只显示一张卡片，分别保存工具与资源选择，原生 MCP 保持独立', async () => {
  const operation = { method: 'GET', path: '/items/{id}' }
  const fetch = async () => ({ ok: true, json: async () => ({
    tools: [{ name: 'get_item', title: '查询条目', groupToolName: 'get_item', httpOperation: operation },
      { name: 'save_item', httpOperation: { method: 'POST', path: '/items' } }],
    resources: { resources: [{ name: 'list_items', uri: 'fixture:/items', httpOperation: { method: 'GET', path: '/items' } }] },
    resourceTemplates: { resourceTemplates: [{ name: 'get_item', title: '查询条目', uriTemplate: 'fixture:/items/{id}',
      groupToolName: 'get_item', httpOperation: operation }] },
  }) })
  const ui = editor({ fetch })
  ui.refreshValue({ servers: [ui.server], groups: [{ id: 'http', members: [{ serverId: ui.server.id,
    names: ['get_item'], resourceUris: [], resourceTemplates: ['fixture:/items/{id}'] }] }], sharedToken: 'fixture-token' })
  ui.setView('groups'); ui.button('发现工具与资源').props.onClick()
  await new Promise(setImmediate); ui.render()
  const service = serviceSelection(ui, ui.server.id)
  service.query('GET /items/{id}')
  assert.equal(service.choices('工具').length, 1)
  assert.equal(service.choices('资源模板').length, 0)
  assert.equal(service.choices().length, 1)
  const card = () => service.choices()[0]
  assert.match(ui.text(card()), /GET.*\/items\/\{id\}/)
  assert.match(ui.text(card()), /工具调用.*资源模板读取/)
  assert.match(ui.text(card()), /get_item/)
  assert.match(ui.text(card()), /mcp__http__get_item/)
  const toggles = () => ui.nodes(card()).filter(node => node.type === 'input')
  assert.deepEqual(toggles().map(node => node.props.checked), [true, true])
  toggles()[0].props.onChange(); ui.render()
  assert.deepEqual(toggles().map(node => node.props.checked), [false, true])
  assert.match(ui.text(card()), /get_item/)
  await ui.button('保存更改').props.onClick()
  const member = () => JSON.parse(JSON.stringify(ui.writes.at(-1).ops.find(op => op.path[0] === 'groups').value[0].members[0]))
  assert.deepEqual(member(), { serverId: ui.server.id, names: [], resourceUris: [], resourceTemplates: ['fixture:/items/{id}'] })
  toggles()[0].props.onChange(); ui.render()
  toggles()[1].props.onChange(); ui.render()
  assert.deepEqual(toggles().map(node => node.props.checked), [true, false])
  await ui.button('保存更改').props.onClick()
  assert.deepEqual(member(), { serverId: ui.server.id, names: ['get_item'], resourceUris: [], resourceTemplates: [] })
  service.query('get_item')
  assert.equal(service.choices().length, 1, '操作 ID 可搜索到同一接口卡片')
  service.query('GET /items')
  assert.equal(service.choices('资源 URI').length, 1)
  service.query('POST /items')
  assert.equal(service.choices('工具').length, 1)
  assert.equal(service.choices('资源 URI').length, 0)
  const nativeServer = { ...ui.server }; delete nativeServer.specUrl
  const native = editor({ fetch })
  native.refreshValue({ servers: [nativeServer], groups: [{ id: 'http', members: [] }], sharedToken: 'fixture-token' })
  native.setView('groups'); native.button('发现工具与资源').props.onClick()
  await new Promise(setImmediate); native.render()
  const nativeService = serviceSelection(native, nativeServer.id)
  assert.equal(native.nodes().filter(node => node.props?.className === 'mcp-http-operation').length, 0)
  assert.equal(nativeService.choices('工具').length, 2)
  assert.equal(nativeService.choices('资源模板').length, 1)
  assert.equal(native.nodes().filter(node => node.props?.className === 'mcp-check mcp-operation').length, 0)
})

test('分组调试使用已保存目标，切换目标或配置版本后丢弃旧发现和执行回执', async () => {
  const requests = [], pending = []
  const ui = editor({ fetch: async (_url, request) => {
    requests.push(JSON.parse(request.body))
    return new Promise(resolve => pending.push(data => resolve({ ok: true, json: async () => data })))
  } })
  ui.refreshValue({ servers: [ui.server], groups: ui.groups, sharedToken: 'fixture' })
  ui.setView('groups')
  const debug = ui.button('调试分组')
  assert.equal(debug.props.disabled, false)
  debug.props.onClick(); ui.render()
  assert.equal(ui.getView(), 'connection')
  assert.match(ui.text(ui.render()), /mcp\/groups\/research\/v2/)
  const discover = () => ui.button('发现工具与资源')
  const first = discover().props.onClick()
  assert.deepEqual(requests[0], { groupId: 'research', action: 'test' })
  ui.setServerId('biz-soc-framework')
  pending.shift()({ tools: [{ name: 'stale-group' }] }); await first; ui.render()
  assert.doesNotMatch(ui.text(ui.render()), /stale-group/)
  ui.setGroupId('research')
  const second = discover().props.onClick()
  pending.shift()({ tools: [{ name: 'group_tool', inputSchema: { type: 'object', properties: { incidentId: { type: 'string' } } } }], resources: { resources: [{ name: 'resource', uri: 'group:/one' }] }, resourceTemplates: { resourceTemplates: [{ name: 'template', uriTemplate: 'group:/{id}' }] } })
  await second; ui.render()
  assert.match(ui.text(ui.render()), /group_tool.*incidentId/s)
  ui.nodes().find(node => node.type === 'select' && ui.nodes(node).some(child => child.props?.value === 'group_tool')).props.onChange({ target: { value: 'group_tool' } }); ui.render()
  const calling = ui.button('调用工具').props.onClick()
  assert.deepEqual(requests.at(-1), { groupId: 'research', action: 'callTool', toolName: 'group_tool', sourceId: '', arguments: {} })
  ui.refreshValue({ servers: [ui.server], groups: ui.groups, sharedToken: 'fixture' }, 'r2')
  pending.shift()({ content: [{ type: 'text', text: 'stale-receipt' }] }); await calling; ui.render()
  assert.doesNotMatch(ui.text(ui.render()), /stale-receipt|group_tool/)
  ui.setGroupId('removed')
  assert.match(ui.text(ui.render()), /调试目标不存在或尚未保存/)
  assert.equal(discover().props.disabled, true)
})

test('统一调试按对象与工具保留参数，切换类型不串用调用输入', async () => {
  const requests = []
  const ui = editor({ fetch: async (_url, request) => {
    const payload = JSON.parse(request.body); requests.push(payload)
    return { ok: true, json: async () => payload.action === 'test' ? { tools: [{ name: 'one' }, { name: 'two' }], resourceTemplates: { resourceTemplates: [{ name: 'template', uriTemplate: 'test:/{id}' }] }, resources: { resources: [] } } : { content: [{ type: 'text', text: 'actual-receipt' }] } }
  } })
  ui.setView('connection')
  await ui.button('发现工具与资源').props.onClick(); ui.render()
  const toolSelect = () => ui.nodes().find(node => node.type === 'select' && ui.nodes(node).some(child => child.props?.value === 'two'))
  const args = () => ui.nodes().find(node => typeof node.type === 'function' && node.props.label === '调用参数')
  args().props.onChange('{"name":"first"}'); ui.render()
  toolSelect().props.onChange({ target: { value: 'two' } }); ui.render()
  assert.equal(args().props.value, '{}')
  args().props.onChange('{"name":"second"}'); ui.render()
  toolSelect().props.onChange({ target: { value: 'one' } }); ui.render()
  assert.equal(args().props.value, '{"name":"first"}')
  ui.button('资源模板').props.onClick(); ui.render()
  const template = ui.nodes().find(node => node.type === 'select' && ui.nodes(node).some(child => child.props?.value === 'test:/{id}'))
  template.props.onChange({ target: { value: 'test:/{id}' } }); ui.render()
  ui.nodes().find(node => typeof node.type === 'function' && node.props.label === '模板参数').props.onChange('{"id":"resource"}'); ui.render()
  ui.button('工具').props.onClick(); ui.render()
  assert.equal(args().props.value, '{"name":"first"}')
  ui.button('调用工具').props.onClick(); await new Promise(setImmediate); ui.render()
  assert.equal(requests.at(-1).toolName, 'one')
  assert.deepEqual(requests.at(-1).arguments, { name: 'first' })
  ui.setGroupId('research'); await ui.button('发现工具与资源').props.onClick(); ui.render()
  args().props.onChange({ target: { value: '{"scope":"group"}' } }); ui.render()
  ui.setServerId('biz-soc-framework'); await ui.button('发现工具与资源').props.onClick(); ui.render()
  assert.equal(args().props.value, '{"name":"first"}')
})

test('旧兼容管理结果随服务或保存版本失效，迟到回执不进入其他服务', async () => {
  let delay = false, finish
  const ui = editor({ fetch: async (_url, request) => {
    const payload = JSON.parse(request.body)
    if (delay) return new Promise(resolve => { finish = () => resolve({ ok: true, json: async () => ({ receipt: 'late-from-a' }) }) })
    return { ok: true, json: async () => ({ receipt: `legacy-${payload.serverId}` }) }
  } })
  const servers = [{ ...ui.server, managementUrl: 'http://127.0.0.1:18080/legacy-a' },
    { ...ui.server, id: 'legacy-b', managementUrl: 'http://127.0.0.1:18080/legacy-b' }]
  ui.refreshValue({ servers, groups: ui.groups, sharedToken: 'fixture' })
  ui.setServerId(ui.server.id); ui.setView('connection')
  await ui.button('读取来源').props.onClick(); ui.render()
  assert.match(ui.text(ui.render()), /legacy-biz-soc-framework/)
  ui.setServerId('legacy-b')
  assert.doesNotMatch(ui.text(ui.render()), /legacy-biz-soc-framework/)
  await ui.button('读取来源').props.onClick(); ui.render()
  assert.match(ui.text(ui.render()), /legacy-legacy-b/)
  ui.refreshValue({ servers, groups: ui.groups, sharedToken: 'fixture' }, 'r2')
  assert.doesNotMatch(ui.text(ui.render()), /legacy-legacy-b/)
  ui.setServerId(ui.server.id); delay = true
  const pending = ui.button('读取来源').props.onClick()
  ui.setServerId('legacy-b')
  finish(); await pending; ui.render()
  assert.doesNotMatch(ui.text(ui.render()), /late-from-a/)
})

test('能力切换保留原调用身份，迟到成功只回到提交工具且不覆盖正在查看的工具', async () => {
  const pending = new Map()
  const ui = editor({ fetch: async (_url, request) => {
    const payload = JSON.parse(request.body)
    if (payload.action === 'test') return { ok: true, json: async () => ({ tools: [{ name: 'one' }, { name: 'two' }] }) }
    return new Promise(resolve => pending.set(payload.toolName, () => resolve({ ok: true, json: async () => ({ receipt: `completed-${payload.toolName}` }) })))
  } })
  ui.setView('connection'); await ui.button('发现工具与资源').props.onClick(); ui.render()
  const select = () => ui.nodes().find(node => node.type === 'select' && ui.nodes(node).some(child => child.props?.value === 'two'))
  ui.button('调用工具').props.onClick(); ui.render()
  select().props.onChange({ target: { value: 'two' } }); ui.render()
  assert.equal(ui.button('调用工具').props.disabled, false)
  ui.button('调用工具').props.onClick(); ui.render()
  pending.get('one')(); await new Promise(setImmediate); ui.render()
  assert.doesNotMatch(ui.text(ui.render()), /completed-one/)
  assert.equal(ui.button('调用工具').props.disabled, true, 'one 完成不应解除 two 的忙状态')
  select().props.onChange({ target: { value: 'one' } }); ui.render()
  assert.match(ui.text(ui.render()), /completed-one/)
  pending.get('two')(); await new Promise(setImmediate); ui.render()
  assert.doesNotMatch(ui.text(ui.render()), /completed-two/)
  select().props.onChange({ target: { value: 'two' } }); ui.render()
  assert.match(ui.text(ui.render()), /completed-two/)
  assert.equal(ui.button('调用工具').props.disabled, false)
})

test('连接工具范围从目录选择，筛选不改选择且连续勾选不丢目录', async () => {
  let calls = 0
  const ui = editor({ fetch: async () => { calls++; return { ok: true, json: async () => ({ tools: [{ name: 'one', description: '读取事件' }, { name: 'two', description: '更新事件' }] }) } } })
  delete ui.server.specUrl
  ui.server.url = 'http://127.0.0.1:18080/mcp'
  ui.server.headers = []
  ui.server.tools = { mode: 'selected', names: ['legacy'] }
  ui.refreshValue()
  ui.button('连接测试').props.onClick(); await new Promise(setImmediate); ui.render()
  ui.button('连接配置').props.onClick(); ui.render()
  const scope = () => ui.nodes().find(node => node.props?.['data-tool-scope'] === true)
  const choices = () => ui.nodes(scope()).filter(node => node.props?.className === 'mcp-check')
  const choose = (name, checked) => { const choice = choices().find(node => ui.text(node).startsWith(name)); ui.nodes(choice).find(node => node.type === 'input').props.onChange({ target: { checked } }); ui.render() }
  assert.equal(ui.input('工具原名（逗号分隔）'), undefined)
  assert.equal(choices().length, 3)
  assert.match(ui.text(scope()), /legacy（尚未核对）/)
  choose('one', true); choose('two', true)
  assert.equal(choices().length, 3)
  assert.equal(ui.nodes(scope()).filter(node => node.type === 'input' && node.props.checked).length, 3)
  const search = ui.nodes(scope()).find(node => node.props?.type === 'search')
  search.props.onChange({ target: { value: '读取' } }); ui.render()
  assert.equal(choices().length, 1)
  assert.equal(ui.nodes(choices()[0]).find(node => node.type === 'input').props.checked, true)
  search.props.onChange({ target: { value: '' } }); ui.render()
  assert.equal(choices().length, 3)
  assert.equal(ui.nodes(scope()).filter(node => node.type === 'input' && node.props.checked).length, 3)
  assert.equal(calls, 1, '选择与筛选不重新发现或执行工具')
  assert.equal(ui.writes.length, 0)
  ui.input('MCP URL').props.onChange({ target: { value: 'http://127.0.0.1:19090/mcp' } }); ui.render()
  assert.match(ui.text(scope()), /请保存连接配置/)
  assert.equal(choices().length, 3, '连接变化仍保留已有勾选，但不沿用旧目录')
  assert.ok(choices().every(node => ui.text(node).includes('尚未核对')))
})

test('调试发现使用工具定义准备默认参数，刷新和换工具保留用户原文', async () => {
  const calls = []
  const tools = [{ name: 'query', title: '查询', description: '完整工具说明', inputSchema: { type: 'object', required: ['id'], properties: { id: { type: 'string' }, limit: { type: 'integer', default: 20 }, verbose: { type: 'boolean', default: false }, optional: { type: 'string' } } } }, { name: 'other', inputSchema: { type: 'object', properties: { offset: { type: 'integer', default: 0 } } } }]
  const ui = editor({ fetch: async (_url, request) => {
    const body = JSON.parse(request.body); calls.push(body)
    return { ok: true, json: async () => body.action === 'test' ? { tools } : { content: [{ type: 'text', text: '完成' }] } }
  } })
  ui.setView('connection')
  await ui.button('发现工具与资源').props.onClick(); ui.render()
  const params = () => ui.nodes().find(node => typeof node.type === 'function' && node.props.label === '调用参数')
  assert.deepEqual(JSON.parse(params().props.value), { limit: 20, verbose: false })
  assert.match(ui.text(ui.render()), /完整工具说明/)
  await ui.button('调用工具').props.onClick(); ui.render()
  assert.equal(calls.filter(call => call.action === 'callTool').length, 0, '缺必填项不得派发')
  assert.match(ui.text(ui.render()), /id.*必填/)
  params().props.onChange('{"id":"kept","limit":0,"verbose":false}'); ui.render()
  await ui.button('发现工具与资源').props.onClick(); ui.render()
  assert.equal(params().props.value, '{"id":"kept","limit":0,"verbose":false}')
  await ui.button('调用工具').props.onClick(); ui.render()
  assert.deepEqual(calls.at(-1).arguments, { id: 'kept', limit: 0, verbose: false })
  const select = () => ui.nodes().find(node => node.type === 'select' && node.props['aria-label'] === '工具')
  params().props.onChange('{"id":'); ui.render()
  select().props.onChange({ target: { value: 'other' } }); ui.render()
  assert.deepEqual(JSON.parse(params().props.value), { offset: 0 })
  select().props.onChange({ target: { value: 'query' } }); ui.render()
  assert.equal(params().props.value, '{"id":')
})

test('调试结果区分工具错误、HTTP拒绝和回执未知，不回放请求或显示旧成功', async () => {
  let mode = 'success', count = 0
  const ui = editor({ fetch: async (_url, request) => {
    const body = JSON.parse(request.body)
    if (body.action === 'test') return { ok: true, json: async () => ({ tools: [{ name: 'read', inputSchema: { type: 'object', properties: {} } }] }) }
    count++
    if (mode === 'lost') throw new Error('connection lost')
    return { ok: mode !== 'reject', status: mode === 'reject' ? 400 : 200, json: async () => mode === 'reject' ? { error: '参数被拒绝' } : { isError: mode === 'tool' ? true : false, content: [{ type: 'text', text: mode === 'tool' ? '工具异常' : '旧成功内容' }] } }
  } })
  ui.setView('connection')
  await ui.button('发现工具与资源').props.onClick(); ui.render()
  await ui.button('调用工具').props.onClick(); ui.render()
  assert.match(ui.text(ui.render()), /调用完成.*旧成功内容/)
  mode = 'tool'; await ui.button('调用工具').props.onClick(); ui.render()
  assert.match(ui.text(ui.render()), /工具返回错误/)
  mode = 'reject'; await ui.button('调用工具').props.onClick(); ui.render()
  assert.match(ui.text(ui.render()), /请求失败.*参数被拒绝/)
  assert.doesNotMatch(ui.text(ui.render()), /旧成功内容/)
  mode = 'lost'; await ui.button('调用工具').props.onClick(); ui.render()
  assert.match(ui.text(ui.render()), /结果待核对.*远端可能已执行/)
  assert.doesNotMatch(ui.text(ui.render()), /旧成功内容/)
  assert.equal(count, 4)
})

test('刷新能力期间切换工具保持最新工具与参数成对，不被旧选择覆盖', async () => {
  let resolveRefresh, delayed = false
  const tools = [{ name: 'one', inputSchema: { type: 'object', properties: { id: { type: 'string', default: 'one' } } } }, { name: 'two', inputSchema: { type: 'object', properties: { id: { type: 'string', default: 'two' } } } }]
  const requests = []
  const ui = editor({ fetch: async (_url, request) => {
    const body = JSON.parse(request.body); requests.push(body)
    if (body.action === 'test' && delayed) await new Promise(resolve => { resolveRefresh = resolve })
    return { ok: true, json: async () => body.action === 'test' ? { tools } : { content: [] } }
  } })
  ui.setView('connection')
  await ui.button('发现工具与资源').props.onClick(); ui.render()
  delayed = true
  const pending = ui.button('发现工具与资源').props.onClick(); ui.render()
  const select = () => ui.nodes().find(node => node.type === 'select' && node.props['aria-label'] === '工具')
  select().props.onChange({ target: { value: 'two' } }); ui.render()
  const params = () => ui.nodes().find(node => typeof node.type === 'function' && node.props.label === '调用参数')
  params().props.onChange('{"id":"two-user"}'); ui.render()
  resolveRefresh(); await pending; ui.render()
  assert.equal(select().props.value, 'two')
  assert.equal(params().props.value, '{"id":"two-user"}')
  await ui.button('调用工具').props.onClick(); ui.render()
  assert.equal(requests.at(-1).toolName, 'two')
  assert.deepEqual(requests.at(-1).arguments, { id: 'two-user' })
})

test('请求中离开调试对象再返回显示待核对，不恢复永久等待或重发', async () => {
  let finish, calls = 0
  const ui = editor({ fetch: async (_url, request) => {
    const body = JSON.parse(request.body)
    if (body.action === 'test') return { ok: true, json: async () => ({ tools: [{ name: 'read', inputSchema: { type: 'object', properties: {} } }] }) }
    calls++
    await new Promise(resolve => { finish = resolve })
    return { ok: true, json: async () => ({ content: [{ type: 'text', text: 'late-response' }] }) }
  } })
  ui.refreshValue({ servers: [ui.server, { ...ui.server, id: 'second' }], groups: ui.groups, sharedToken: '' }, 'r1')
  ui.setView('connection')
  await ui.button('发现工具与资源').props.onClick(); ui.render()
  const pending = ui.button('调用工具').props.onClick(); ui.render()
  assert.match(ui.text(ui.render()), /正在请求/)
  ui.setServerId('second'); ui.render()
  finish(); await pending; ui.render()
  ui.setServerId(ui.server.id); ui.render()
  assert.match(ui.text(ui.render()), /结果待核对/)
  assert.doesNotMatch(ui.text(ui.render()), /正在请求|late-response/)
  assert.equal(calls, 1)
})

test('请求中重新选择默认服务不会丢弃同一目标的有效回执', async () => {
  let finish, calls = 0
  const ui = editor({ fetch: async (_url, request) => {
    const body = JSON.parse(request.body)
    if (body.action === 'test') return { ok: true, json: async () => ({ tools: [{ name: 'read', inputSchema: { type: 'object', properties: {} } }] }) }
    calls++; await new Promise(resolve => { finish = resolve })
    return { ok: true, json: async () => ({ content: [{ type: 'text', text: 'same-target-receipt' }] }) }
  } })
  ui.setView('connection')
  await ui.button('发现工具与资源').props.onClick(); ui.render()
  const pending = ui.button('调用工具').props.onClick(); ui.render()
  ui.nodes().find(node => node.type === 'select' && node.props['aria-label'] === '调试对象').props.onChange({ target: { value: `server:${ui.server.id}` } }); ui.render()
  finish(); await pending; ui.render()
  assert.match(ui.text(ui.render()), /调用完成.*same-target-receipt/)
  assert.doesNotMatch(ui.text(ui.render()), /正在请求|结果待核对/)
  assert.equal(calls, 1)
})
