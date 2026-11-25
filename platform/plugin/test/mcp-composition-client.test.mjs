import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import vm from 'node:vm'
import test from 'node:test'
import { build } from 'esbuild'

const require = createRequire(import.meta.url)
const compiled = (await build({ entryPoints: [new URL('../src/mcp/client.tsx', import.meta.url).pathname], bundle: true,
  write: false, platform: 'node', format: 'cjs', external: ['react', 'react-dom', 'react/jsx-runtime', 'harness-mcp-manager-client', '@deepseek-ai/dsh-client-ui-primitives'] })).outputFiles[0].text
const oldId = 'a'.repeat(64), currentId = 'b'.repeat(64)
const oldConfig = { toolName: 'find_asset', title: '旧发布标题', description: '旧版说明', connectionId: 'source-one' }
const currentConfig = { ...oldConfig, title: '当前发布标题', description: '当前说明' }

function workbench(initialTarget = { page: 'mcp', tab: 'composition', composition_id: 'composition-one', version: 'published', version_id: oldId }, { execute, action, readCatalog, source, queryExecution, readRun, confirm = () => true, storage = new Map(), extraCompositions = [], publishedService } = {}) {
  const states = [], dependencies = [], cleanups = [], calls = [], navigations = [], copied = []
  let cursor, effects, changed, tree, listener
  let catalog = { revision: 'r1', connections: [{ kind: 'openapi', id: 'source-one' }], extension: null, publishedService,
    compositions: [{ id: 'composition-one', published: { ...currentConfig, publishedAt: '2026-10-20T00:00:00Z' }, publishedVersionId: currentId,
      versions: [{ versionId: oldId, config: oldConfig, publishedAt: '2026-10-19T00:00:00Z' }, { versionId: currentId, config: currentConfig, publishedAt: '2026-10-20T00:00:00Z' }],
      graphs: { published: { nodes: [], edges: [] } } }, ...extraCompositions] }
  const react = { ...require('react'),
    useState(initial) { const at = cursor++; if (!(at in states)) states[at] = typeof initial === 'function' ? initial() : initial
      return [states[at], value => { const next = typeof value === 'function' ? value(states[at]) : value; if (!Object.is(next, states[at])) { states[at] = next; changed = true } }] },
    useRef(initial) { const at = cursor++; if (!(at in states)) states[at] = { current: initial }; return states[at] },
    useEffect(effect, deps) { const at = cursor++; if (!dependencies[at] || deps.some((value, index) => !Object.is(value, dependencies[at][index]))) {
      dependencies[at] = deps; effects.push(() => { cleanups[at]?.(); cleanups[at] = effect() }) } },
  }
  const module = { exports: {} }
  vm.runInNewContext(`${compiled}\nmodule.exports.CompositionPage = CompositionPage;`, {
    module, exports: module.exports, URL, structuredClone, requestAnimationFrame: callback => callback(),
    require: name => name === 'react' ? react : name === 'react-dom' ? { createPortal: element => element }
      : name === '@deepseek-ai/dsh-client-ui-primitives' ? { useModalLayer() {}, Menu: props => props.children, MenuItemButton: props => props.children } : name === 'harness-mcp-manager-client' ? { Manager: () => null } : require(name),
    window: { confirm, matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }), addEventListener() {}, removeEventListener() {}, scrollX: 0, scrollY: 0, scrollTo() {} },
    navigator: { clipboard: { async writeText(value) { copied.push(value) } } },
    document: { baseURI: 'http://localhost:3090/hep/', body: { style: {} } },
    sessionStorage: { getItem: key => storage.get(key) ?? null, setItem: (key, value) => storage.set(key, value) },
  })
  const props = { target: initialTarget, active: true, configuration: { status: 'ready' }, onCatalogChange() {}, onContext() {},
    onNavigate(value) { navigations.push(value); props.target = value; changed = true },
    updates: { subscribe(value) { listener = value; return () => { listener = undefined } }, getSnapshot: () => ({ domains: ['mcp'] }), invalidate() {} },
    rpc: { async call(_channel, endpoint, payload) {
      calls.push({ endpoint, payload })
      if (endpoint === 'mcp/list') return readCatalog ? readCatalog(catalog) : { ok: true, value: structuredClone(catalog) }
      if (endpoint === 'mcp/compositionGraph') return { ok: true, value: { nodes: [], edges: [] } }
      if (endpoint === 'mcp/compositionSource' && source) return source(payload)
      if (endpoint === 'mcp/compositionExecution') return queryExecution ? queryExecution(payload) : { ok: false, error: { code: 'not_found', message: '未找到原执行回执' } }
      if (endpoint === 'mcp/compositionRun' && readRun) return readRun(payload)
      if (action && ['mcp/dryRunComposition', 'mcp/publishComposition', 'mcp/executeComposition', 'mcp/deleteComposition'].includes(endpoint)) return action(endpoint, payload)
      if (endpoint === 'mcp/saveCompositionDraft') {
        if (payload.revision !== catalog.revision) return { ok: false, error: { message: '编排目录已变化，请刷新后重试' } }
        catalog = { ...catalog, revision: 'r3', compositions: catalog.compositions.map(entry => entry.id === payload.compositionId ? { ...entry, draft: payload.draft } : entry) }
        return { ok: true, value: structuredClone(catalog) }
      }
      if (endpoint === 'mcp/executeComposition' && execute) return execute(payload)
      throw new Error(`未处理的 RPC ${endpoint}`)
    } },
  }
  function render() { let count = 0; do { if (++count > 30) throw new Error('渲染未收敛'); cursor = 0; effects = []; changed = false; tree = module.exports.CompositionPage(props); effects.forEach(effect => effect()) } while (changed); return tree }
  async function settle() { for (let index = 0; index < 5; index++) { render(); await new Promise(setImmediate) }; render() }
  function nodes(value) { if (!arguments.length) value = tree; if (Array.isArray(value)) return value.flatMap(item => nodes(item)); if (!value || typeof value !== 'object') return []
    return [value, ...(value.props?.children === undefined ? [] : nodes(value.props.children))] }
  function text(value) { if (!arguments.length) value = tree; if (Array.isArray(value)) return value.map(item => text(item)).join(''); return value && typeof value === 'object' ? text(value.props?.children) : String(value ?? '') }
  const button = label => nodes().find(node => node.type === 'button' && text(node) === label)
  const menuItem = label => nodes().find(node => node.props?.onSelect && text(node) === label)
  render()
  return { render, settle, nodes, text, button, menuItem, calls, navigations, copied,
    setActive(value) { props.active = value; render() }, setTarget(value) { props.target = value; render() },
    setConfiguration(value) { props.configuration = value; render() },
    externalUpdate(value) { catalog = value; listener?.(); render() } }
}

test('删除确认说明完整范围，取消不发送请求；清理失败保留对象并显示原因，成功清空选择', async () => {
  let confirmed = false, failed = true
  const prompts = []
  const ui = workbench({page:'mcp',tab:'composition',composition_id:'composition-one',version:'published',version_id:currentId}, {
    confirm: message => { prompts.push(message); return confirmed },
    action: (endpoint, payload) => {
      assert.equal(endpoint, 'mcp/deleteComposition')
      assert.equal(payload.compositionId, 'composition-one')
      assert.equal(payload.revision, 'r1')
      return failed ? {ok:false,error:{message:'编排登记已移除，但资产目录清理失败（EACCES）；请核对目录后使用同一编排 ID 继续删除'}}
        : {ok:true,value:{revision:'r2',compositions:[],connections:[],extension:null}}
    },
  })
  await ui.settle()
  ui.menuItem('删除编排').props.onSelect(); await ui.settle()
  assert.match(prompts[0], /当前发布标题.*composition-one.*源码、文档和发布包.*历史运行记录保留/)
  assert.equal(ui.calls.some(call => call.endpoint === 'mcp/deleteComposition'), false)
  confirmed = true
  ui.menuItem('删除编排').props.onSelect(); await ui.settle()
  assert.match(ui.text(), /清理失败（EACCES）/)
  assert.ok(ui.menuItem('删除编排'))
  failed = false
  ui.menuItem('删除编排').props.onSelect(); await ui.settle()
  assert.match(ui.text(), /已删除编排及其源码、文档和发布包；历史运行记录保留/)
  assert.equal(ui.menuItem('删除编排'), undefined)
})

test('组合深链恢复冻结发布版本，失效版本不回退到当前发布', async () => {
  const ui = workbench()
  await ui.settle()
  assert.match(ui.text(), /旧发布标题/)
  assert.match(ui.text(), /历史发布版本，只读查看/)
  assert.equal(ui.button('测试（dry）'), undefined)
  assert.ok(ui.menuItem('查看配置'))
  assert.equal(ui.nodes().some(node => node.type === 'summary' && ui.text(node) === '冻结版本配置'), false)
  ui.setTarget({ page: 'mcp', tab: 'composition', composition_id: 'composition-one', version: 'published', version_id: currentId })
  await ui.settle()
  assert.match(ui.text(), /当前发布标题/)
  assert.ok(ui.button('测试（dry）'))
  ui.setTarget({ page: 'mcp', tab: 'composition', composition_id: 'composition-one', version: 'published', version_id: 'c'.repeat(64) })
  await ui.settle()
  assert.match(ui.text(), /已不存在，请重新选择/)
  assert.equal(ui.button('测试（dry）'), undefined)
  assert.equal(ui.calls.filter(call => call.endpoint !== 'mcp/list').every(call => call.endpoint === 'mcp/compositionGraph' && call.payload.compositionId === 'composition-one' && [oldId, 'c'.repeat(64)].includes(call.payload.versionId)), true)
  assert.equal(ui.calls.at(-1).payload.versionId, 'c'.repeat(64))
})

test('草稿深链显示当前发布状态和版本 ID，并可切换到发布版本', async () => {
  const draftRoute = id => ({ page: 'mcp', tab: 'composition', composition_id: id, version: 'draft' })
  const draft = { ...currentConfig, title: '待编辑草稿', toolName: 'find_asset_draft' }
  const ui = workbench(draftRoute('with-release'), {
    extraCompositions: [
      { id: 'with-release', draft, published: currentConfig, publishedVersionId: currentId, versions: [{ versionId: currentId, config: currentConfig }] },
      { id: 'draft-only', draft },
    ],
  })
  await ui.settle()
  assert.match(ui.text(), /正在查看草稿 · 已有发布版本/)
  assert.doesNotMatch(ui.text(), /草稿尚未发布/)
  const drawer = ui.nodes().find(node => node.props?.title === '编排资料')
  assert.match(ui.text(drawer), new RegExp(`当前发布版本 ID${currentId}`))
  const versions = ui.nodes().find(node => node.props?.label === '编排版本')
  assert.equal(versions.props.value, 'draft')
  versions.props.onChange(currentId)
  await ui.settle()
  assert.equal(ui.navigations.at(-1).version_id, currentId)
  assert.match(ui.text(), /当前版本已发布/)

  ui.setTarget(draftRoute('draft-only'))
  await ui.settle()
  assert.match(ui.text(), /草稿尚未发布/)
  assert.match(ui.text(), /发布后可加入分组/)
  assert.doesNotMatch(ui.text(), /当前发布版本 ID/)
})

test('编排资料用当前发布工具和已保存分组展示运行查询绑定', async () => {
  const draft = { ...currentConfig, toolName: 'find_asset_draft', kind: 'workflow', workflow: 'fixture' }
  const published = { ...draft, toolName: 'find_asset', engine: 'lfx' }
  const serviceId = 'platform-compositions'
  const runQueries = ['get_composition_run', 'get_composition_artifact']
  const ui = workbench({ page: 'mcp', tab: 'composition', composition_id: 'fixture', version: 'draft' }, {
    extraCompositions: [{ id: 'fixture', draft, published, publishedVersionId: currentId }],
    publishedService: { id: serviceId, tools: { names: [published.toolName, ...runQueries] } },
  })
  const group = (names, id = 'group-one') => ({ id, members: [
    { serverId: serviceId, names },
    { serverId: 'another-source', names: [published.toolName, ...runQueries] },
  ] })
  const saved = groups => ({ status: 'ready', value: { groups } })
  ui.setConfiguration(saved([group([draft.toolName])]))
  await ui.settle()
  assert.match(ui.text(), /当前发布工具未加入分组/)
  assert.equal(ui.button('group-one'), undefined)

  ui.setConfiguration(saved([group([published.toolName, runQueries[0]])]))
  await ui.settle()
  assert.match(ui.text(), /已加入分组，部分分组缺少查询工具/)
  assert.match(ui.text(), /缺少\s+get_composition_artifact/)
  assert.doesNotMatch(ui.text(), /缺少\s+get_composition_run/)

  ui.setConfiguration(saved([group([published.toolName, ...runQueries])]))
  await ui.settle()
  assert.match(ui.text(), /group-one · 已配置运行查询和报告读取/)
  assert.doesNotMatch(ui.text(), /缺少查询工具/)
  ui.button('group-one').props.onClick()
  assert.equal(ui.navigations.at(-1).tab, 'groups')
  assert.equal(ui.navigations.at(-1).group_id, 'group-one')
  ui.setConfiguration({ ...saved([group([published.toolName, ...runQueries])]), error: '读取失败' })
  await ui.settle()
  assert.match(ui.text(), /分组配置暂不可用/)
  assert.equal(ui.button('group-one'), undefined)
})

test('组合目录冲突后保留草稿，读取最新并手工重应用再保存', async () => {
  const ui = workbench({ page: 'mcp', tab: 'composition', composition_id: 'composition-one', version: 'published', version_id: currentId })
  await ui.settle()
  ui.button('编辑').props.onClick(); ui.render()
  const title = () => ui.nodes().find(node => node.type === 'input' && node.props.value?.includes('标题'))
  title().props.onChange({ target: { value: '我的草稿标题' } }); ui.render()
  const latest = { revision: 'r2', connections: [{ kind: 'openapi', id: 'source-one' }], extension: null,
    compositions: [{ id: 'composition-one', draft: { ...currentConfig, title: '另一会话标题' }, published: currentConfig,
      publishedVersionId: currentId, versions: [{ versionId: oldId, config: oldConfig }, { versionId: currentId, config: currentConfig }], graphs: { draft: { nodes: [], edges: [] }, published: { nodes: [], edges: [] } } }] }
  ui.externalUpdate(latest); await ui.settle()
  assert.match(ui.text(), /编排目录版本冲突/)
  ui.button('复制本地草稿').props.onClick(); await new Promise(setImmediate)
  assert.equal(JSON.parse(ui.copied.at(-1)).title, '我的草稿标题')
  ui.button('以最新版本继续编辑').props.onClick(); ui.render()
  assert.equal(title().props.value, '另一会话标题')
  title().props.onChange({ target: { value: '手工合并后的标题' } }); ui.render()
  ui.nodes().find(node => node.type === 'form').props.onSubmit({ preventDefault() {} }); await ui.settle()
  const save = ui.calls.find(call => call.endpoint === 'mcp/saveCompositionDraft')
  assert.equal(save.payload.revision, 'r2')
  assert.equal(save.payload.draft.title, '手工合并后的标题')
  assert.match(ui.text(), /手工合并后的标题/)
})

test('执行 A 时路由切换到 B，旧回执不会显示在 B 或解除 B 的忙碌状态', async () => {
  const versionB = 'd'.repeat(64)
  const target = id => ({ page: 'mcp', tab: 'composition', composition_id: id, version: 'published', version_id: id === 'composition-one' ? currentId : versionB })
  const pending = new Map()
  const ui = workbench(target('composition-one'), {
    extraCompositions: [{ id: 'composition-two', published: { ...currentConfig, title: '组合 B' }, publishedVersionId: versionB,
      versions: [{ versionId: versionB, config: { ...currentConfig, title: '组合 B' } }], graphs: { published: { nodes: [], edges: [] } } }],
    execute: payload => new Promise(resolve => pending.set(payload.compositionId, resolve)),
  })
  await ui.settle()
  const assetInput = () => ui.nodes().find(node => node.props?.['aria-label'] === '组合查询资产')
  assetInput().props.onChange({ target: { value: 'asset-a' } }); ui.render()
  ui.button('实际执行组合工具').props.onClick(); ui.render()
  assert.ok(pending.has('composition-one'))
  ui.setTarget(target('composition-two')); await ui.settle()
  assert.match(ui.text(), /组合 B/)
  assert.doesNotMatch(ui.text(), /正在处理…/)
  assetInput().props.onChange({ target: { value: 'asset-b' } }); ui.render()
  ui.button('实际执行组合工具').props.onClick(); ui.render()
  assert.ok(pending.has('composition-two'))
  pending.get('composition-one')({ ok: true, value: { mode: 'live', ok: true, result: { asset: { id: 'A-marker' }, trace: [] } } })
  await ui.settle()
  assert.match(ui.text(), /正在处理…/)
  assert.doesNotMatch(ui.text(), /A-marker|组合执行成功/)
  pending.get('composition-two')({ ok: true, value: { mode: 'live', ok: true, result: { asset: { id: 'B-marker' }, trace: [] } } })
  await ui.settle()
  assert.match(ui.text(), /B-marker/)
  assert.doesNotMatch(ui.text(), /A-marker/)
})

test('紧凑头部使用版本选择器和资料抽屉，完整发布信息仍可查阅', async () => {
  const ui = workbench({ page: 'mcp', tab: 'composition', composition_id: 'composition-one', version: 'published', version_id: currentId }); await ui.settle()
  const versions = ui.nodes().find(node => node.props?.label === '编排版本')
  assert.equal(versions.props.value, currentId)
  assert.equal(versions.props.options.length, 2)
  assert.equal(versions.props.options[1].value, oldId)
  const drawer = ui.nodes().find(node => node.props?.title === '编排资料')
  assert.equal(drawer.props.trigger, '资料')
  assert.match(ui.text(drawer), /仅列出并执行已发布版本/)
  assert.match(ui.text(drawer), new RegExp(currentId))
  assert.ok(ui.button('测试（dry）'))
})

test('节点与测试面板默认收起，布局及全屏切换保留选择和输入，离开后退出全屏', async () => {
  const ui = workbench({ page: 'mcp', tab: 'composition', composition_id: 'composition-one', version: 'published', version_id: currentId }); await ui.settle()
  const panel = title => ui.nodes().find(node => node.props?.title === title && node.props?.onClose)
  const workspace = () => ui.nodes().find(node => node.props?.className === 'harness-composition-workspace')
  const input = () => ui.nodes().find(node => node.props?.['aria-label'] === '组合查询资产')
  assert.equal(panel('编排节点详情').props.open, false)
  assert.equal(panel('测试与运行').props.open, false)
  assert.equal(panel('编排节点详情').props.drawer, false)
  assert.equal(panel('测试与运行').props.drawer, true)
  input().props.onChange({ target: { value: 'retained-host' } }); ui.render()
  ui.nodes().find(node => node.type?.name === 'CompositionCanvas').props.onSelect('node-a'); ui.render()
  assert.equal(panel('编排节点详情').props.open, true)
  ui.nodes().find(node => node.props?.className === 'harness-composition-test-toggle').props.onClick(); ui.render()
  ui.button('收起列表').props.onClick(); ui.render()
  ui.button('全屏').props.onClick(); ui.render()
  assert.equal(workspace().props['data-fullscreen'], true)
  assert.equal(workspace().props['data-list-open'], false)
  assert.equal(panel('测试与运行').props.open, true)
  assert.equal(input().props.value, 'retained-host')
  panel('测试与运行').props.onClose(); ui.render()
  assert.equal(panel('测试与运行').props.open, false)
  assert.equal(input().props.value, 'retained-host')
  assert.equal(workspace().props['data-fullscreen'], true)
  assert.equal(ui.nodes().find(node => node.props?.label === '编排版本').props.value, currentId)
  ui.button('退出全屏').props.onClick(); ui.render()
  ui.button('全屏').props.onClick(); ui.render()
  ui.setActive(false)
  assert.equal(workspace().props['data-fullscreen'], false)
  assert.equal(panel('编排节点详情').props.open, false)
  ui.setActive(true)
  assert.equal(input().props.value, 'retained-host')
  ui.button('编辑').props.onClick(); ui.render()
  const title = () => ui.nodes().find(node => node.type === 'input' && node.props.value?.includes('标题'))
  title().props.onChange({ target: { value: '保留的草稿标题' } }); ui.render()
  ui.button('全屏').props.onClick(); ui.render()
  ui.button('退出全屏').props.onClick(); ui.render()
  assert.equal(title().props.value, '保留的草稿标题')
})

test('编排首次读取不冒充空目录，刷新已有内容只在标题显示轻量状态', async () => {
  const ui = workbench()
  const loading = () => ui.nodes().filter(node => node.type?.name === 'LoadingIndicator')
  assert.equal(loading().length, 1)
  assert.equal(loading()[0].props.label, '读取编排目录')
  assert.doesNotMatch(ui.text(), /正在读取|暂无编排/)
  await ui.settle()
  assert.match(ui.text(), /旧发布标题/)
  ui.button('刷新').props.onClick(); ui.render()
  assert.match(ui.text(), /旧发布标题/)
  assert.equal(loading().length, 1)
  assert.equal(loading()[0].props.label, '刷新编排目录')
  assert.doesNotMatch(ui.text(), /正在处理|正在读取/)
  await ui.settle()
  assert.equal(loading().length, 0)
  assert.match(ui.text(), /旧发布标题/)
})

for (const [endpoint, button] of [['dryRunComposition', '测试（dry）'], ['publishComposition', '发布工具'], ['executeComposition', '实际执行组合工具']]) {
  test(`组合 ${endpoint} 在途固定提交输入，完成后改输入清除回执`, async () => {
    let release, sent
    const draft = { id: 'composition-draft', draft: currentConfig, graphs: { draft: { nodes: [], edges: [] } } }
    const ui = workbench({ page: 'mcp', tab: 'composition', composition_id: draft.id, version: 'draft' }, { extraCompositions: [draft], action: (_endpoint, payload) => {
      sent = payload
      return new Promise(resolve => { release = resolve })
    } })
    await ui.settle()
    const input = () => ui.nodes().find(node => node.props?.['aria-label'] === '组合查询资产')
    input().props.onChange({ target: { value: 'asset-A' } }); ui.render()
    ui.button(button).props.onClick(); ui.render()
    assert.equal(sent.input.asset, 'asset-A')
    assert.equal(input().props.disabled, true)
    input().props.onChange({ target: { value: 'asset-B' } }); ui.render()
    assert.equal(input().props.value, 'asset-A')
    // 发布回执需包含真实目录 DTO；此处只核对冻结输入，不模拟成功发布。
    release({ ok: false, error: { message: 'fixture：执行已结束' } }); await ui.settle()
    assert.equal(input().props.disabled, false)
    input().props.onChange({ target: { value: 'asset-B' } }); ui.render()
    assert.equal(input().props.value, 'asset-B')
    assert.doesNotMatch(ui.text(), /组合执行成功/)
  })
}

test('组合隐藏通知不读取，恢复补一批，在途多次更新只顺序补一批', async () => {
  let block = false, release, concurrent = 0, maxConcurrent = 0, reads = 0
  const ui = workbench(undefined, { readCatalog: async catalog => {
    reads++; concurrent++; maxConcurrent = Math.max(maxConcurrent, concurrent)
    if (block) await new Promise(resolve => { release = resolve })
    concurrent--; return { ok: true, value: structuredClone(catalog) }
  } })
  await ui.settle(); const initial = reads
  ui.setActive(false)
  for (let count = 0; count < 3; count++) ui.externalUpdate({ revision: 'r2', compositions: [], connections: [] })
  await ui.settle(); assert.equal(reads, initial)
  block = true; ui.setActive(true); await ui.settle(); assert.equal(reads, initial + 1)
  for (let count = 0; count < 3; count++) ui.externalUpdate({ revision: 'r3', compositions: [], connections: [] })
  await ui.settle(); assert.equal(reads, initial + 1)
  block = false; release(); await ui.settle()
  assert.equal(reads, initial + 2)
  assert.equal(maxConcurrent, 1)
})

test('阶段组合按已有运行恢复时，在途运行ID同样不可更换', async () => {
  let release, sent
  const stage = { id: 'stage-infer', draft: { ...currentConfig, kind: 'threat-stage', stage: 'infer', bindings: { socConnectionId: 'source-one', reportConnectionId: 'source-one' } }, graphs: { draft: { nodes: [], edges: [] } } }
  const ui = workbench({ page: 'mcp', tab: 'composition', composition_id: stage.id, version: 'draft' }, { extraCompositions: [stage], action: (_endpoint, payload) => {
    sent = payload; return new Promise(resolve => { release = resolve })
  } })
  await ui.settle()
  const input = () => ui.nodes().find(node => node.props?.['aria-label'] === '组合运行 ID')
  input().props.onChange({ target: { value: 'run-A' } }); ui.render()
  ui.button('测试（dry）').props.onClick(); ui.render()
  assert.equal(sent.input.run_id, 'run-A')
  assert.equal(input().props.disabled, true)
  input().props.onChange({ target: { value: 'run-B' } }); ui.render()
  assert.equal(input().props.value, 'run-A')
  release({ ok: false, error: { message: 'fixture：阶段校验结束' } }); await ui.settle()
  assert.equal(input().props.disabled, false)
})

test('查看编排代码复用多文件浏览器，并将固定历史版本和文件SHA交给只读接口', async () => {
  const ui = workbench(undefined, { source: payload => ({ ok: true, value: payload.path ? { identity: 'fixed', path: payload.path, sha256: payload.expected_sha256, content: 'actual source' } : { identity: 'fixed', files: [], notes: [] } }) })
  await ui.settle()
  ui.menuItem('查看编排代码').props.onSelect(); await ui.settle()
  assert.match(ui.text(), /编排代码/); assert.ok(ui.text().includes(oldId))
  assert.doesNotMatch(ui.text(), /尚未接入生成源码|生成并保存源码/)
  const browser = ui.nodes().find(node => typeof node.type === 'function' && node.type.name === 'GeneratedCodeBrowser')
  assert.ok(browser)
  await browser.props.loadCatalog()
  await browser.props.loadFile({ path: 'components/source.py', sha256: 'c'.repeat(64) })
  const calls = ui.calls.filter(call => call.endpoint === 'mcp/compositionSource')
  assert.equal(calls.length, 2)
  assert.equal(calls[0].payload.selection.versionId, oldId)
  assert.equal(calls[1].payload.expected_sha256, 'c'.repeat(64))
  assert.equal(ui.calls.some(call => /save|publish|execute/i.test(call.endpoint)), false)
  ui.setTarget({ page: 'mcp', tab: 'composition', composition_id: 'composition-one', version: 'published', version_id: currentId }); await ui.settle()
  assert.equal(ui.nodes().some(node => typeof node.type === 'function' && node.type.name === 'GeneratedCodeBrowser'), false)
})

test('组合回执丢失后保留原执行身份，刷新只读恢复且不再次派发', async () => {
  const target = { page: 'mcp', tab: 'composition', composition_id: 'composition-one', version: 'published', version_id: currentId }
  const storage = new Map()
  let captured, executes = 0, queries = 0
  const execute = payload => { captured = payload; executes++; throw new Error('受理后的RPC回执丢失') }
  const ui = workbench(target, { storage, execute })
  await ui.settle()
  ui.nodes().find(node => node.props?.['aria-label'] === '组合查询资产').props.onChange({ target: { value: 'original-host' } }); ui.render()
  ui.button('实际执行组合工具').props.onClick(); await ui.settle()
  assert.equal(executes, 1)
  assert.match(captured.execution.execution_id, /^graph-/)
  assert.match(ui.text(), /结果待核对/)
  assert.equal(ui.button('实际执行组合工具').props.disabled, true)
  assert.equal(ui.nodes().find(node => node.props?.['aria-label'] === '组合查询资产').props.value, 'original-host')
  const restored = workbench(target, { storage, execute, queryExecution(payload) {
    queries++; assert.equal(payload.execution_id, captured.execution.execution_id)
    return { ok: true, value: { state: 'responded', run_ids: [], result: { ok: true, result: { asset: 'original-host', alerts: [] } } } }
  } })
  await restored.settle()
  assert.equal(executes, 1)
  assert.equal(queries, 1)
  assert.match(restored.text(), /已收到原执行回执/)
  assert.equal(restored.nodes().find(node => node.props?.['aria-label'] === '组合查询资产').props.value, 'original-host')
})

test('服务端保留未知执行时可读取关联原运行，明确拒绝可修改输入', async () => {
  const target = { page: 'mcp', tab: 'composition', composition_id: 'composition-one', version: 'published', version_id: currentId }
  const runId = 'run-11111111-1111-4111-8111-111111111111'
  let executes = 0, reads = 0
  const ui = workbench(target, { execute: async () => { executes++; return { ok: true, value: { execution_receipt: { state: 'unknown', run_ids: [runId], message: '原请求回执待核对' } } } }, readRun(payload) {
    reads++; assert.equal(payload.run_id, runId); return { ok: true, value: { run_id: runId, phase_status: 'completed', status: 'completed' } }
  } })
  await ui.settle()
  ui.nodes().find(node => node.props?.['aria-label'] === '组合查询资产').props.onChange({ target: { value: 'host' } }); ui.render()
  ui.button('实际执行组合工具').props.onClick(); await ui.settle()
  ui.button(`读取原运行 ${runId}`).props.onClick(); await ui.settle()
  assert.equal(reads, 1); assert.equal(executes, 1)
  assert.equal(ui.nodes().find(node => node.type?.name === 'ThreatRunResult').props.execution.result.run_id, runId)
  const denied = workbench(target, { execute: async () => ({ ok: false, error: { message: '编排目录已变化，尚未派发' } }) })
  await denied.settle()
  denied.nodes().find(node => node.props?.['aria-label'] === '组合查询资产').props.onChange({ target: { value: 'host' } }); denied.render()
  denied.button('实际执行组合工具').props.onClick(); await denied.settle()
  assert.match(denied.text(), /编排目录已变化/)
  assert.equal(denied.button('实际执行组合工具').props.disabled, false)
})

test('无法保存执行身份时不派发，重选当前组合不丢在途回执', async () => {
  const target = { page: 'mcp', tab: 'composition', composition_id: 'composition-one', version: 'published', version_id: currentId }
  let calls = 0
  const broken = { get() { return null }, set() { throw new Error('storage unavailable') } }
  const unavailable = workbench(target, { storage: broken, execute() { calls++; return { ok: true, value: {} } } })
  await unavailable.settle()
  unavailable.nodes().find(node => node.props?.['aria-label'] === '组合查询资产').props.onChange({ target: { value: 'host' } }); unavailable.render()
  unavailable.button('实际执行组合工具').props.onClick(); await unavailable.settle()
  assert.equal(calls, 0)
  assert.match(unavailable.text(), /无法保存本次执行身份，尚未派发/)
  let finish
  const ui = workbench(target, { execute: () => { calls++; return new Promise(resolve => { finish = resolve }) } })
  await ui.settle()
  ui.nodes().find(node => node.props?.['aria-label'] === '组合查询资产').props.onChange({ target: { value: 'host' } }); ui.render()
  ui.button('实际执行组合工具').props.onClick(); await ui.settle()
  const current = ui.nodes().find(node => node.type === 'button' && node.props?.['aria-current'] === 'true')
  assert.ok(current)
  current.props.onClick(); ui.render()
  finish({ ok: true, value: { ok: true, result: { asset: 'same-target-receipt' } } }); await ui.settle()
  assert.match(ui.text(), /已收到原执行回执/)
  assert.equal(calls, 1)
})
