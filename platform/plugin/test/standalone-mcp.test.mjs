import assert from 'node:assert/strict'
import test, { after } from 'node:test'
import { mkdtemp, mkdir, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { build } from 'esbuild'
import { managerSources, nativeMcpOptions } from '../../../packages/tooling/hep-deploy/build/runtime-bundles.mts'
import { assertBusinessMcpBoundary } from '../../../packages/tooling/hep-deploy/build/business-boundary.mts'
import { McpServer, createMcpHandler } from '@modelcontextprotocol/server'
import { toNodeHandler } from '@modelcontextprotocol/node'
import { runtimeModule } from '../../../packages/host/hep-context/contracts/dsh-runtime.ts'
import { agentSeed } from '../../../packages/tooling/hep-deploy/agent/seed.mts'
const previousEntry = process.env.HARNESS_DSH_ENTRY
process.env.HARNESS_DSH_ENTRY ??= '/opt/dsh/npm/lib/node_modules/@deepseek-ai/dsh/package.json'
after(() => { if (previousEntry === undefined) delete process.env.HARNESS_DSH_ENTRY; else process.env.HARNESS_DSH_ENTRY = previousEntry })
const [{ Context }, { ToolRuntime }, { apply: applyNativeToolExecutor }, { SystemPrompt }, { McpResourceRuntime }, { createScope }] = await Promise.all([
  '@deepseek-ai/cordis', '@deepseek-ai/dsh-tools', '@deepseek-ai/dsh-tool-registry-native', '@deepseek-ai/dsh-system-prompt', '@deepseek-ai/dsh-mcp-resources', '@deepseek-ai/dsh-scope',
].map(name => runtimeModule(name)))
const directory = await mkdtemp(join(tmpdir(), 'standalone-mcp-'))
after(() => rm(directory, { recursive: true, force: true }))
await symlink(new URL('../node_modules', import.meta.url).pathname, join(directory, 'node_modules'), 'dir')
const outfile = join(directory, 'plugin.mjs')
assertBusinessMcpBoundary(await build({ entryPoints: [new URL('../../../runtime/adapters/dsh-container/standalone/plugin.mts', import.meta.url).pathname], outfile, bundle: true, metafile: true, platform: 'node', format: 'esm', packages: 'external', plugins: [managerSources] }))
const standalone = await import(pathToFileURL(outfile).href)
test('业务构建边界拒绝真实平台 OpenAPI 入口，不能靠外置依赖绕过', async () => {
  const platform = await build({ stdin: { contents: "export * from '@harness-engineering-platform/hep-mcp/platform-gateway'", resolveDir: new URL('../', import.meta.url).pathname, loader: 'ts' },
    outfile: join(directory, 'server.mjs'), write: false, bundle: true, metafile: true, platform: 'node', format: 'esm', packages: 'external', plugins: [managerSources] })
  assert.throws(() => assertBusinessMcpBoundary(platform), /C-DEP-01.*packages\/host\/hep-mcp\/src\/platform-gateway\.ts/)
  for (const packages of ['external', 'bundle']) {
    const library = await build({ stdin: { contents: "export { Agent } from 'undici'", resolveDir: new URL('../', import.meta.url).pathname, loader: 'ts' },
      outfile: join(directory, 'library.mjs'), write: false, bundle: true, metafile: true, platform: 'node', format: 'esm', packages })
    assert.throws(() => assertBusinessMcpBoundary(library), /C-DEP-01.*undici/)
  }
  assert.throws(() => standalone.validateConfiguration({ servers: [{ id: 'old', specUrl: 'https://upstream.test/swagger.json' }], groups: [] }), /业务 Runtime 仅接受 MCP 服务链接/)
})
test('平台原生直连入口内置 OpenAPI 并保留独立业务制品边界', async () => {
  const cwd = nativeMcpOptions.absWorkingDir
  const native = await build({ ...nativeMcpOptions, nodePaths: [join(cwd, 'node_modules')], write: false })
  assertBusinessMcpBoundary(native, { role: 'native-mcp', cwd })
  for (const role of ['managed', 'standalone']) {
    assert.throws(() => assertBusinessMcpBoundary(native, { role, cwd }), /C-DEP-01.*packages\/host\/hep-mcp\/src\/platform-gateway\.ts/)
  }
  const external = await build({ ...nativeMcpOptions, packages: 'external', write: false })
  assert.throws(() => assertBusinessMcpBoundary(external, { role: 'native-mcp', cwd }), /C-DEP-01.*undici/)
})
async function serve(t, handler, host = '127.0.0.1') {
  const server = createServer((request, response) => { Promise.resolve(handler(request, response)).catch(() => response.destroy()) })
  await new Promise(resolve => server.listen(0, host, resolve))
  t.after(async () => { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)) })
  return { origin: `http://${host}:${server.address().port}`, server }
}

async function publicationRpc(url, token, method, params = {}) {
  const response = await fetch(url, { method: 'POST', headers: {
    Authorization: `Bearer ${token}`, accept: 'application/json, text/event-stream', 'content-type': 'application/json',
  }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) })
  const body = await response.text()
  return JSON.parse(body.split('\n').find(line => line.startsWith('data:'))?.slice(5) ?? body)
}

async function until(check, label) {
  const deadline = Date.now() + 3000
  while (!await check()) { if (Date.now() > deadline) throw new Error(`未观察到${label}`); await new Promise(resolve => setTimeout(resolve, 10)) }
}
async function fixture(t, mcp, { nativeLoader = false } = {}) {
  const root = await mkdtemp(join(directory, 'fixture-')), home = join(root, 'home')
  await mkdir(join(home, 'standalone'), { recursive: true })
  const config = { agentId: 'fixture', experimentId: 'EXP-fixture-001', presetId: 'fixture', profilePatch: 'agent.patch.yml', mcp }
  await writeFile(join(home, 'standalone/config.json'), JSON.stringify(config))
  const routes = [], ctx = new Context()
  const gateway = await serve(t, (request, response) => {
    const path = new URL(request.url, 'http://localhost').pathname
    const route = routes.find(item => item.kind === 'exact' ? item.path === path : path.startsWith(item.path))
    if (!route) return response.writeHead(404).end()
    return route.handler(request, response)
  }, '127.0.0.2')
  await ctx.plugin({ name: 'standalone-fixture-services', apply(inner) {
    new SystemPrompt(inner, SystemPrompt.Config({}))
    new ToolRuntime(inner); applyNativeToolExecutor(inner)
    new McpResourceRuntime(inner)
    inner.provide('webServer', { port: gateway.server.address().port, getOrigin: () => gateway.origin, publicPath: path => path,
      register(route) { routes.push(route); return () => { const index = routes.indexOf(route); if (index >= 0) routes.splice(index, 1) } } })
    inner.provide('connection', { requestRejection: () => undefined })
    inner.provide('agents', {})
    inner.provide('workspaceRegistry', { create: async () => {} })
    inner.provide('llm', { fixture: true })
    inner.provide('settingsController', { fixture: true })
  } })
  let unload
  if (nativeLoader) {
    const { Loader } = await runtimeModule('@deepseek-ai/cordis-plugin-loader')
    await ctx.plugin(Loader)
    const entry = await ctx.loader.create({ id: 'standalone-agent', name: pathToFileURL(outfile).href, config: { home, root } })
    await ctx.loader.await()
    assert.equal(ctx.loader.resolve(entry).fiber.state, 2)
    unload = () => ctx.loader.remove(entry)
  } else {
    const loaded = await ctx.plugin(standalone, { home, root })
    unload = () => loaded.dispose()
  }
  const preset = {}, agent = { id: 'fixture-agent' }, scope = createScope(ctx, agent, { parent: preset })
  agent.ctx = scope.ctx
  t.after(async () => { await scope.dispose(); await unload(); await ctx.fiber.dispose() })
  return { ctx, agent, home, root, routes, origin: gateway.origin, emit() { ctx.emit('agent/created', { agent }) } }
}
test('独立智能体只装载远端发布组合，不提供平台查询和管理工具', async t => {
  const calls = [], names = ['run_probe', 'get_composition_run', 'get_composition_details', 'get_composition_artifact',
    'mcp__legacy__get_composition_details', 'legacy_details_view']
  const sourceNames = { mcp__legacy__get_composition_details: 'legacy_details_view',
    legacy_details_view: 'legacy__get_composition_details' }
  const protocol = createMcpHandler(() => {
    const server = new McpServer({ name: 'platform', version: '1' }, { capabilities: { tools: {} } })
    server.server.setRequestHandler('tools/list', async () => ({ tools: names.map(name => ({ name, inputSchema: { type: 'object' },
      ...(sourceNames[name] ? { _meta: { 'io.deepseek.dsh/mcp-group-tool': { sourceName: sourceNames[name] } } } : {}) })) }))
    server.server.setRequestHandler('tools/call', async request => {
      calls.push(request.params)
      const result = { run_id: 'platform-run', status: 'running' }
      return { content: [{ type: 'text', text: JSON.stringify(result) }], structuredContent: result }
    })
    return server
  })
  t.after(() => protocol.close())
  const upstream = await serve(t, toNodeHandler(protocol))
  const f = await fixture(t, { servers: [{ id: 'business', enabled: true, url: upstream.origin + '/mcp', tools: { mode: 'all', names: [] } }], groups: [], sharedToken: 'a'.repeat(64) })
  f.emit()
  await until(() => f.ctx.tools.get('mcp__business__run_probe', f.agent), '平台组合工具')
  const signal = new AbortController().signal
  const admitted = await f.ctx.tools.resolve({ agent: f.agent, modelSelection: {}, signal })
  t.after(() => admitted.dispose())
  assert.deepEqual(f.ctx.tools.schemas(f.agent, admitted).filter(tool => tool.name.startsWith('mcp__business__')).map(tool => tool.name), ['mcp__business__run_probe'])
  for (const name of names.slice(1)) assert.equal(f.ctx.tools.get(`mcp__business__${name}`, f.agent), undefined)
  const result = await f.ctx.tools.get('mcp__business__run_probe', f.agent, admitted).execute({}, { agent: f.agent, signal, toolSet: admitted })
  assert.equal(result.structuredContent.status, 'running')
  assert.deepEqual(calls.map(call => call.name), ['run_probe'])
  for (const tool of ['list_mcp_resources', 'list_mcp_resource_templates', 'read_mcp_resource']) {
    assert.equal(f.ctx.tools.get(tool, f.agent), undefined)
  }
  assert.ok(!f.routes.some(route => route.path === '/api/mcp-manager'))
  assert.equal(f.ctx.get('businessCompositionResults'), undefined)
  assert.equal(f.ctx.get('platformMcp'), undefined)
  assert.equal(f.ctx.get('standaloneBindings'), undefined)
  await assert.rejects(readFile(join(f.home, '.hep/state/mcp/runs/platform-run.json')), { code: 'ENOENT' })
})

test('独立 HTTP 转发过滤旧平台工具及别名，保留真实来源的工具和资源', async t => {
  const reserved = ['get_composition_run', 'mcp__legacy__get_composition_details', 'legacy__get_composition_artifact',
    'list_compositions', 'list_mcp_resource_templates', 'list_mcp_resources', 'read_mcp_resource']
  const names = ['sample_status', ...reserved]
  const uri = 'sample:/status', sharedToken = 'a'.repeat(64), calls = []
  const protocol = createMcpHandler(() => {
    const server = new McpServer({ name: 'fixture', version: '1' }, { capabilities: { tools: {}, resources: {} } })
    server.server.setRequestHandler('tools/list', async () => ({ tools: names.map(name => ({ name, inputSchema: { type: 'object' } })) }))
    server.server.setRequestHandler('tools/call', async request => {
      calls.push(request.params.name)
      return { content: [{ type: 'text', text: 'standalone tool' }] }
    })
    server.server.setRequestHandler('resources/list', async () => ({ resources: [{ uri, name: 'status_resource' }] }))
    server.server.setRequestHandler('resources/read', async request => ({ contents: [{ uri: request.params.uri, text: 'standalone resource' }] }))
    return server
  })
  t.after(() => protocol.close())
  const upstream = await serve(t, toNodeHandler(protocol))
  const { origin } = await fixture(t, { servers: [{ id: 'source', enabled: true, url: upstream.origin, tools: { mode: 'all', names: [] } }],
    groups: [{ id: 'published', members: [{ serverId: 'source', names, resourceUris: [uri] }] }], sharedToken })
  const rpc = (path, method, params) => publicationRpc(origin + path, sharedToken, method, params)
  for (const [path, prefix, resourceEnabled] of [
    ['/mcp/groups/published', 'mcp__source__', false],
    ['/mcp/groups/published/v2', '', true],
    ['/mcp/servers/source/v2', '', true],
  ]) {
    const published = await rpc(path, 'tools/list')
    assert.deepEqual(published.result.tools.map(tool => tool.name).sort(), path === '/mcp/groups/published/v2'
      ? ['sample_status', 'status_resource'] : [prefix + 'sample_status'])
    for (const name of reserved) {
      const rejected = await rpc(path, 'tools/call', { name: prefix + name, arguments: {} })
      assert.ok(rejected.error, `${path} ${name}`)
    }
    const allowed = await rpc(path, 'tools/call', { name: prefix + 'sample_status', arguments: {} })
    assert.equal(allowed.result.content[0].text, 'standalone tool')
    if (resourceEnabled) {
      const resources = (await rpc(path, 'resources/list')).result.resources
      assert.deepEqual(resources.map(resource => resource.name), ['status_resource'])
      const read = await rpc(path, 'resources/read', { uri: resources[0].uri })
      assert.equal(read.result.contents[0].text, 'standalone resource')
    }
  }
  const alias = await rpc('/mcp/groups/published/v2', 'tools/call', { name: 'source__get_composition_run', arguments: {} })
  assert.ok(alias.error)
  assert.deepEqual(calls, Array(3).fill('sample_status'))
})

test('混合编排发布经独立种子和原生装载只公开所选工具', async t => {
  const groupId = 'asset-management', groupPath = `/mcp/groups/${groupId}/v2`, token = 'c'.repeat(64)
  const selected = ['fixture_asset_summary', 'read_status']
  const uri = 'fixture://inventory/status', template = 'fixture://inventory/items/{id}'
  const definition = name => ({ name, inputSchema: { type: 'object' } })
  const resourceRequests = [], toolCalls = []
  const protocol = createMcpHandler(() => {
    const server = new McpServer({ name: 'fixture-inventory', version: '1' }, { capabilities: { tools: {}, resources: {} } })
    server.server.setRequestHandler('tools/list', async () => ({ tools: ['read_status', 'unused_status'].map(definition) }))
    server.server.setRequestHandler('tools/call', async ({ params }) => {
      toolCalls.push(params.name)
      return { content: [{ type: 'text', text: 'inventory-result' }] }
    })
    server.server.setRequestHandler('resources/list', async () => {
      resourceRequests.push('list')
      return { resources: [{ uri, name: 'status_resource' }] }
    })
    server.server.setRequestHandler('resources/templates/list', async () => {
      resourceRequests.push('templates')
      return { resourceTemplates: [{ uriTemplate: template, name: 'item_resource' }] }
    })
    server.server.setRequestHandler('resources/read', async ({ params }) => {
      resourceRequests.push('read')
      return { contents: [{ uri: params.uri, text: 'fixture resource' }] }
    })
    return server
  })
  t.after(() => protocol.close())
  const inventory = await serve(t, toNodeHandler(protocol))
  const servers = [{ id: 'platform-compositions', enabled: true, platformComposition: true,
    tools: { mode: 'all', names: [] }, publishedTools: [{ toolName: selected[0] }] },
  { id: 'inventory', enabled: true, url: `${inventory.origin}/mcp`, tools: { mode: 'all', names: [] } }]
  const groups = [{ id: groupId, members: [{ serverId: servers[0].id, names: [selected[0]] },
    { serverId: servers[1].id, names: [selected[1]], resourceUris: [uri], resourceTemplates: [template] }] }]
  const publisherFile = join(directory, 'group-publisher.mjs')
  await build({ entryPoints: [new URL('../../../packages/host/hep-mcp/src/group-server.ts', import.meta.url).pathname],
    outfile: publisherFile, bundle: true, platform: 'node', format: 'esm', packages: 'external', plugins: [managerSources] })
  const { registerGroupServer } = await import(pathToFileURL(publisherFile).href)
  const routes = []
  const publication = await serve(t, (request, response) => {
    const route = routes.find(item => request.url.startsWith(item.path))
    return route ? route.handler(request, response) : response.writeHead(404).end()
  })
  registerGroupServer({ effect(create) { create() }, webServer: { register(route) { routes.push(route) } } }, {
    servers: { get: () => servers }, groups: { get: () => groups }, sharedToken: { get: () => token },
    platformClient: {
      async listTools() { return { tools: [definition(selected[0])] } },
      async callTool({ name }) { toolCalls.push(name); return { content: [{ type: 'text', text: 'composition-result' }] } },
    },
  }, id => id === groupId ? { kind: 'group', group: groups[0], servers } : undefined)

  const url = publication.origin + groupPath
  const rpc = (method, params) => publicationRpc(url, token, method, params)
  const initialize = await rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'fixture', version: '1' } })
  assert.equal(initialize.result.capabilities.resources, undefined)
  const list = await rpc('tools/list')
  const publishedTools = list.result.tools.map(tool => tool.name).sort()
  assert.deepEqual(publishedTools, selected)
  for (const [method, params] of [['resources/list', {}], ['resources/templates/list', {}], ['resources/read', { uri }],
    ...['status_resource', 'item_resource', 'list_mcp_resources', 'list_mcp_resource_templates', 'read_mcp_resource']
      .map(name => ['tools/call', { name, arguments: { id: 'fixture' } }])]) {
    assert.ok((await rpc(method, params)).error, `${method} ${params.name ?? ''}`)
  }
  assert.deepEqual(resourceRequests, [])

  const candidate = await mkdtemp(join(directory, 'mixed-group-seed-')), managed = join(candidate, 'dsh/managed')
  await mkdir(managed, { recursive: true })
  await writeFile(join(managed, 'web-profile.seed.patch.yml'), JSON.stringify([{ insert: [{ id: 'mcp-session-manager',
    name: 'file:///opt/harness-native-mcp/index.mjs', config: { servers: [{ id: groupId, url: groupPath,
      headers: [{ name: 'Authorization', value: `Bearer ${token}` }], tools: { mode: 'all', names: [] } }] } }] }]))
  const { mcp } = agentSeed({ candidate, source: { patch: 'main.patch.yml' } }, {}, {}, () => url)
  assert.equal(mcp.servers[0].url, url)
  const f = await fixture(t, { ...mcp, sharedToken: 'b'.repeat(64) }, { nativeLoader: true })
  f.emit()
  const names = selected.map(name => `mcp__${groupId}__${name}`)
  await until(() => names.every(name => f.ctx.tools.get(name, f.agent)), '混合分组内所选工具')
  const signal = new AbortController().signal
  const admitted = await f.ctx.tools.resolve({ agent: f.agent, modelSelection: {}, signal })
  t.after(() => admitted.dispose())
  const nativeTools = f.ctx.tools.schemas(f.agent, admitted).filter(tool => tool.name.startsWith(`mcp__${groupId}__`))
    .map(tool => tool.name).sort()
  assert.deepEqual(nativeTools, names)
  for (const name of ['list_mcp_resources', 'list_mcp_resource_templates', 'read_mcp_resource']) {
    assert.equal(f.ctx.tools.get(name, f.agent), undefined)
  }
  for (const [index, name] of names.entries()) {
    const result = await f.ctx.tools.get(name, f.agent, admitted).execute({}, { agent: f.agent, signal, toolSet: admitted })
    assert.equal(result.content[0].text, index === 0 ? 'composition-result' : 'inventory-result')
  }
  assert.deepEqual(toolCalls, selected)
  assert.deepEqual(resourceRequests, [])
  t.diagnostic(JSON.stringify({ group: groupId, capabilities: Object.keys(initialize.result.capabilities).sort(),
    publishedTools, nativeTools, toolCalls, upstreamResourceRequests: resourceRequests.length }))
})

test('按名称选择分组工具时，原生客户端发现与调用使用相同挂载范围', async t => {
  const protocol = createMcpHandler(() => {
    const server = new McpServer({ name: 'selected-upstream', version: '1' }, { capabilities: { tools: {} } })
    server.server.setRequestHandler('tools/list', async () => ({ tools: ['ping', 'other'].map(name => ({ name, inputSchema: { type: 'object' } })) }))
    server.server.setRequestHandler('tools/call', async () => ({ content: [{ type: 'text', text: 'pong' }] }))
    return server
  })
  t.after(() => protocol.close())
  const upstream = await serve(t, toNodeHandler(protocol))
  const f = await fixture(t, { servers: [{ id: 'source', enabled: true, url: upstream.origin + '/mcp', tools: { mode: 'all', names: [] } }],
    groups: [{ id: 'selected', members: [{ serverId: 'source', names: ['ping', 'other'] }] }], sharedToken: 'a'.repeat(64),
    mountServerIds: ['selected'], mountOverrides: { selected: { tools: { mode: 'selected', names: ['ping'] } } } })
  f.emit()
  await until(() => f.ctx.tools.get('mcp__selected__ping', f.agent), '所选分组工具')
  assert.equal(f.ctx.tools.get('mcp__selected__other', f.agent), undefined)
  const result = await f.ctx.tools.get('mcp__selected__ping', f.agent).execute({}, { agent: f.agent, signal: new AbortController().signal })
  assert.equal(result.content[0].text, 'pong')
  assert.ok(f.routes.some(route => route.path === '/mcp/groups'), '独立运行时保留原生分组路由')
})

test('导出种子经独立 Runtime 装载有凭据和匿名的天气来源，保留业务工具和资源身份', async t => {
  const uri = 'weather:/forecast', publicationToken = 'c'.repeat(64), calls = []
  const protocol = createMcpHandler(() => {
    const server = new McpServer({ name: 'weather', version: '1' }, { capabilities: { tools: {}, resources: {} } })
    server.server.setRequestHandler('tools/list', async () => ({ tools: ['forecast', 'unselected'].map(name => ({ name, inputSchema: { type: 'object' } })) }))
    server.server.setRequestHandler('tools/call', async () => ({ content: [{ type: 'text', text: '晴 22°C' }] }))
    server.server.setRequestHandler('resources/list', async () => ({ resources: [{ uri, name: '天气预报' }] }))
    server.server.setRequestHandler('resources/read', async () => ({ contents: [{ uri, text: '晴 22°C' }] }))
    return server
  })
  t.after(() => protocol.close())
  const handler = toNodeHandler(protocol)
  const upstream = await serve(t, (request, response) => {
    const protectedSource = request.url === '/mcp/servers/weather-private/v2'
    if (!protectedSource && request.url !== '/mcp/servers/weather/v2') return response.writeHead(404).end()
    const credential = request.headers.authorization
    if (credential !== (protectedSource ? `Bearer ${publicationToken}` : undefined)) return response.writeHead(401).end()
    calls.push({ protectedSource, hasCredential: credential !== undefined })
    return handler(request, response)
  })
  const candidate = await mkdtemp(join(directory, 'weather-seed-'))
  const managed = join(candidate, 'dsh/managed')
  await mkdir(managed, { recursive: true })
  const servers = ['weather', 'weather-private'].map((id, i) => ({ id, serverName: `forecast-${id}`,
    url: `${upstream.origin}/mcp/servers/${id}/v2`, tools: { mode: 'selected', names: ['forecast'] },
    ...(i === 0 ? {} : { headers: [{ name: 'Authorization', value: `Bearer ${publicationToken}` }] }) }))
  const groups = [{ id: 'weather-group', members: [{ serverId: 'weather', names: ['forecast'], resourceUris: [uri] }] }]
  const seed = [{ insert: [{ id: 'mcp-session-manager', name: 'file:///opt/harness-native-mcp/index.mjs', config: { servers, groups } }] }]
  await writeFile(join(managed, 'web-profile.seed.patch.yml'), JSON.stringify(seed))
  const { mcp } = agentSeed({ candidate, source: { patch: 'main.patch.yml' } })
  assert.deepEqual(mcp.servers.map(({ enabled, ...server }) => server), servers)
  assert.deepEqual(mcp.groups, groups)
  const f = await fixture(t, { ...mcp, sharedToken: 'd'.repeat(64) })
  f.emit()
  const exec = { agent: f.agent, signal: new AbortController().signal }
  for (const source of servers) {
    const tool = `mcp__${source.serverName}__forecast`
    await until(() => f.ctx.tools.get(tool, f.agent), tool)
    assert.equal(f.ctx.tools.get(`mcp__${source.serverName}__unselected`, f.agent), undefined)
    const result = await f.ctx.tools.get(tool, f.agent).execute({}, exec)
    assert.equal(result.content[0].text, '晴 22°C')
    const resources = await f.ctx.tools.get('list_mcp_resources', f.agent).execute({ server: source.id }, exec)
    assert.equal(resources.resources[0].uri, uri)
    const read = await f.ctx.tools.get('read_mcp_resource', f.agent).execute({ server: source.id, uri }, exec)
    assert.equal(read.contents[0].text, '晴 22°C')
  }
  assert.ok(calls.some(item => !item.protectedSource && !item.hasCredential))
  assert.ok(calls.some(item => item.protectedSource && item.hasCredential))
})

test('纯资源分组通过实际 SDK 挂载原生资源和模板，读取保持公开分组 URI', async t => {
  const uri = 'fixture://asset/one', template = 'fixture://asset/{id}'
  const protocol = createMcpHandler(() => {
    const server = new McpServer({ name: 'resource-only', version: '1' }, { capabilities: { resources: {} } })
    server.server.setRequestHandler('resources/list', async () => ({ resources: [{ uri, name: '一号资产' }] }))
    server.server.setRequestHandler('resources/templates/list', async () => ({ resourceTemplates: [{ uriTemplate: template, name: '资产模板' }] }))
    server.server.setRequestHandler('resources/read', async request => ({ contents: [{ uri: request.params.uri, text: 'resource-value', mimeType: 'text/plain' }] }))
    return server
  })
  t.after(() => protocol.close())
  const upstream = await serve(t, toNodeHandler(protocol))
  const f = await fixture(t, { servers: [{ id: 'source', enabled: true, url: upstream.origin + '/mcp', headers: [], tools: { mode: 'all', names: [] } }],
    groups: [{ id: 'resource-group', members: [{ serverId: 'source', names: [], resourceUris: [uri], resourceTemplates: [template] }] }], sharedToken: 'b'.repeat(64), mountServerIds: ['resource-group'] })
  f.emit()
  await until(() => f.ctx.tools.get('list_mcp_resources', f.agent), '原生资源工具')
  const exec = { agent: f.agent, signal: new AbortController().signal }
  let resources
  await until(async () => {
    try { resources = await f.ctx.tools.get('list_mcp_resources', f.agent).execute({ server: 'resource-group' }, exec); return true }
    catch (error) { if (!error.message.includes('server is disconnected')) throw error; return false }
  }, '原生资源连接就绪')
  assert.equal(resources.resources.length, 1)
  assert.match(resources.resources[0].uri, /^mcp-group:\/resource-group\/source\/r\//)
  const templates = await f.ctx.tools.get('list_mcp_resource_templates', f.agent).execute({ server: 'resource-group' }, exec)
  assert.equal(templates.resourceTemplates.length, 1)
  assert.match(templates.resourceTemplates[0].uriTemplate, /^mcp-group:\/resource-group\/source\/t\//)
  const read = await f.ctx.tools.get('read_mcp_resource', f.agent).execute({ server: 'resource-group', uri: resources.resources[0].uri }, exec)
  assert.equal(read.contents[0].text, 'resource-value')
  assert.equal(read.contents[0].uri, resources.resources[0].uri)
})
test('本地分组只挂载现成 MCP 服务中 URI 精确匹配的资源', async t => {
  const old = 'http://old.invalid:1234', current = 'http://current.invalid:5678'
  const reads = []
  const protocol = createMcpHandler(() => {
    const server = new McpServer({ name: 'moved-resources', version: '1' }, { capabilities: { resources: {} } })
    server.server.setRequestHandler('resources/list', async () => ({ resources: [
      { uri: current + '/status', name: 'get_status' },
      { uri: current + '/stale', name: 'stale_alias' },
      { uri: current + '/unselected', name: 'unselected' },
    ] }))
    server.server.setRequestHandler('resources/templates/list', async () => ({ resourceTemplates: [
      { uriTemplate: current + '/items/{id}', name: 'get_item' },
    ] }))
    server.server.setRequestHandler('resources/read', async request => {
      reads.push(request.params.uri)
      return { contents: [{ uri: request.params.uri, text: 'moved-resource', mimeType: 'text/plain' }] }
    })
    return server
  })
  t.after(() => protocol.close())
  const upstream = await serve(t, toNodeHandler(protocol))
  const f = await fixture(t, { servers: [{ id: 'source', enabled: true, url: upstream.origin + '/mcp', tools: { mode: 'all', names: [] } }],
    groups: [{ id: 'moved', members: [{ serverId: 'source', names: [], resourceUris: [current + '/status', old + '/stale'],
      resourceTemplates: [current + '/items/{id}'] }] }], sharedToken: 'e'.repeat(64), mountServerIds: ['moved'] })
  f.emit()
  await until(() => f.ctx.tools.get('mcp__moved__get_item', f.agent), '现成 MCP 服务的资源工具')
  const exec = { agent: f.agent, signal: new AbortController().signal }
  const resources = await f.ctx.tools.get('list_mcp_resources', f.agent).execute({ server: 'moved' }, exec)
  assert.equal(resources.resources.length, 1)
  await f.ctx.tools.get('read_mcp_resource', f.agent).execute({ server: 'moved', uri: resources.resources[0].uri }, exec)
  const result = await f.ctx.tools.get('mcp__moved__get_item', f.agent).execute({ id: 'one' }, exec)
  assert.equal(result.content[0].text, 'moved-resource')
  assert.deepEqual(reads, [current + '/status', current + '/items/one'])
  for (const name of ['stale_alias', 'unselected']) assert.equal(f.ctx.tools.get(`mcp__moved__${name}`, f.agent), undefined)
  const unselected = 'mcp-group:/moved/source/r/' + Buffer.from(current + '/unselected').toString('base64url')
  await assert.rejects(f.ctx.tools.get('read_mcp_resource', f.agent).execute({ server: 'moved', uri: unselected }, exec))
})
test('失效来源仍在等待时，健康 MCP 工具已在原生 Agent 作用域可用', async t => {
  let slowStarted = false, releaseSlow
  const blocked = new Promise(resolve => { releaseSlow = resolve })
  const slow = await serve(t, async (_request, response) => { slowStarted = true; await blocked; response.writeHead(503).end() })
  t.after(() => releaseSlow())
  const protocol = createMcpHandler(() => {
    const server = new McpServer({ name: 'healthy', version: '1' }, { capabilities: { tools: {} } })
    server.server.setRequestHandler('tools/list', async () => ({ tools: [{ name: 'ping', inputSchema: { type: 'object' } }] }))
    server.server.setRequestHandler('tools/call', async () => ({ content: [{ type: 'text', text: 'pong' }] }))
    return server
  })
  t.after(() => protocol.close())
  const fast = await serve(t, toNodeHandler(protocol))
  const f = await fixture(t, { servers: [slow, fast].map((source, index) => ({ id: index ? 'healthy' : 'slow', enabled: true, url: source.origin + '/mcp', tools: { mode: 'all', names: [] } })), groups: [], sharedToken: 'c'.repeat(64) })
  f.emit()
  await until(() => slowStarted && f.ctx.tools.get('mcp__healthy__ping', f.agent), '健康工具先于失效来源完成装载')
  const result = await f.ctx.tools.get('mcp__healthy__ping', f.agent).execute({}, { agent: f.agent, signal: new AbortController().signal })
  assert.equal(result.content[0].text, 'pong')
  releaseSlow()
})

test('超过发现并发上限的本地分组同时装载，不占用其上游发现所需的队列名额', async t => {
  const protocol = createMcpHandler(() => {
    const server = new McpServer({ name: 'shared-upstream', version: '1' }, { capabilities: { tools: {} } })
    server.server.setRequestHandler('tools/list', async () => ({ tools: [{ name: 'ping', inputSchema: { type: 'object' } }] }))
    server.server.setRequestHandler('tools/call', async () => ({ content: [{ type: 'text', text: 'pong' }] }))
    return server
  })
  t.after(() => protocol.close())
  const upstream = await serve(t, toNodeHandler(protocol))
  const groups = Array.from({ length: 6 }, (_, index) => ({ id: `group-${index}`, members: [{ serverId: 'source', names: ['ping'] }] }))
  const f = await fixture(t, { servers: [{ id: 'source', enabled: true, url: upstream.origin + '/mcp', tools: { mode: 'all', names: [] } }],
    groups, sharedToken: 'f'.repeat(64), mountServerIds: groups.map(group => group.id) })
  f.emit()
  await until(() => groups.every(group => f.ctx.tools.get(`mcp__${group.id}__ping`, f.agent)), '全部分组工具装载')
  for (const group of groups) {
    const result = await f.ctx.tools.get(`mcp__${group.id}__ping`, f.agent).execute({}, { agent: f.agent, signal: new AbortController().signal })
    assert.equal(result.content[0].text, 'pong')
  }
})

test('公共分组 fetch 按 URL 语义接受大小写、默认端口和缺省根路径', async t => {
  const addresses = ['http://EXAMPLE.test/mcp', 'http://example.test:80/mcp', 'http://example.test']
  const f = await fixture(t, { servers: [{ id: 'remote', enabled: true, url: addresses[0], tools: { mode: 'all', names: [] } }],
    groups: [], sharedToken: 'a'.repeat(64) })
  const originalFetch = globalThis.fetch, observed = []
  globalThis.fetch = async input => {
    observed.push(new URL(input instanceof Request ? input.url : String(input)).href)
    return Response.json({ simulated: true, sideEffect: false })
  }
  t.after(() => { globalThis.fetch = originalFetch })
  const path = join(f.home, 'standalone/config.json'), config = JSON.parse(await readFile(path, 'utf8'))
  const transport = f.ctx.mcpSessionManager.groupFetch('remote')
  for (const address of addresses) {
    config.mcp.servers[0].url = address
    await writeFile(path, JSON.stringify(config))
    const target = new URL(f.ctx.mcpSessionManager.groupUrl('remote'))
    assert.equal((await transport(target)).status, 200)
  }
  assert.deepEqual(observed, ['http://example.test/mcp', 'http://example.test/mcp', 'http://example.test/'])
  await assert.rejects(transport('http://example.test/other'), /当前连接地址已变化/)
  assert.equal(observed.length, 3, '不同路径仍在网络调用前拒绝')
})
