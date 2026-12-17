import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import test from 'node:test'
import { build } from 'esbuild'
import { resolveBusinessInstance } from '@harness-engineering-platform/harness-platform/business-entry-contract'
import { linkPlatformFixtureModules } from '../../../../../../tests/support/testkit.mts'
import { Client, StreamableHTTPClientTransport, UriTemplate } from '@modelcontextprotocol/client'
import { McpServer, createMcpHandler } from '@modelcontextprotocol/server'
import { toNodeHandler } from '@modelcontextprotocol/node'
import { setEnvironment } from '../../../../../host/hep-context/contracts/environment.ts'
import { writeMcpAuthorityProjection } from '@harness-engineering-platform/hep-mcp/credential-projection'
import { useFileMcpRegistries, writeConvertedMcpFixture } from '../../../../../../tests/support/mcp.mts'
import { publishedMcpServices } from './fixtures/published-mcp.mjs'
import { bindPlatformEntry } from '../../../../../host/hep-context/contracts/platform-entry.ts'
import { mcpRuntimeCatalogPath } from '@harness-engineering-platform/hep-mcp/runtime-catalog'

const programRoot = fileURLToPath(new URL('../../../../../../', import.meta.url))

// 与运行入口使用同一源码图，避免测试读到尚未更新的 lib 制品。
async function sourceManager(t) {
  const directory = mkdtempSync(join(tmpdir(), 'business-source-proxy-module-'))
  t.after(() => rmSync(directory, { recursive: true, force: true }))
  await linkPlatformFixtureModules(directory)
  const { managerSources } = await import('../../../build/runtime-bundles.mts')
  const output = join(directory, 'bundle', 'manager.mjs')
  await build({ stdin: { contents: [
    "export * from './packages/host/hep-mcp/src/manager-assembly.ts'",
    "export { apply as applyPlatform } from './packages/host/hep-mcp/src/index.ts'",
    "export { createPlatformContext } from './packages/host/hep-context/src/index.ts'",
    "export { getBusinessControl, configureBusinessControlStateRoot, currentBusinessContext, sharedInstanceIdentity, withBusinessContext } from '@harness-engineering-platform/hep-business-control/runtime-control'",
    "export { BusinessConnection } from './packages/runtime/hep-business-runtime/src/index.ts'",
    "export { platformSourceUrl } from './packages/host/hep-mcp/contracts/platform-links.ts'",
    "export { McpConfigStore } from './packages/host/hep-mcp/contracts/configuration-store.ts'",
    "export { platformMcpConfigurationScope, readPlatformMcpSharedToken as readMcpSharedToken } from '@harness-engineering-platform/hep-mcp/mcp-configuration-scope'",
  ].join('\n'), resolveDir: programRoot, loader: 'ts' }, outfile: output,
  bundle: true, platform: 'node', format: 'esm', packages: 'external', plugins: [managerSources],
  alias: { '@harness-engineering-platform/hep-business-control/managed-rpc': fileURLToPath(new URL('../../../../../host/hep-business-control/src/managed-rpc.ts', import.meta.url)) },
  define: { __PLATFORM_MCP_IMPLEMENTATION_DIGEST__: JSON.stringify('fixture-only-source-proxy') } })
  return import(pathToFileURL(output).href)
}

async function serve(t, handler) {
  const server = createServer((request, response) => {
    Promise.resolve(handler(request, response)).catch(error => {
      if (!response.headersSent) response.writeHead(500).end(String(error))
      else response.destroy(error)
    })
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(async () => { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)) })
  return `http://127.0.0.1:${server.address().port}`
}

async function fixture(t, options = {}) {
  const program = useFileMcpRegistries(t)
  const root = mkdtempSync(join(tmpdir(), 'business-source-proxy-'))
  const previousRoot = process.env.HARNESS_ASSET_ROOT, previousEntry = process.env.HARNESS_DSH_ENTRY
  process.env.HARNESS_ASSET_ROOT = root
  process.env.HARNESS_DSH_ENTRY ??= join(pluginRoot, 'package.json')
  t.after(() => {
    if (previousRoot === undefined) delete process.env.HARNESS_ASSET_ROOT; else process.env.HARNESS_ASSET_ROOT = previousRoot
    if (previousEntry === undefined) delete process.env.HARNESS_DSH_ENTRY; else process.env.HARNESS_DSH_ENTRY = previousEntry
    rmSync(root, { recursive: true, force: true })
  })
  const manager = await sourceManager(t), calls = [], operations = [], sourceFetches = [], routes = [], routingMessages = []
  let sourceOrigin
  const fixtureState = { credential: 'fixture-upstream-only' }
  const sourceHandler = async (request, response) => {
    const requestOrigin = `http://${request.headers.host}`, url = new URL(request.url, requestOrigin)
    response.setHeader('content-type', 'application/json')
    if (url.pathname === '/openapi.json') return response.end(JSON.stringify({ openapi: '3.0.0',
      info: { title: '固定无害来源', version: '1' }, servers: [{ url: requestOrigin }], paths: {
        '/preview': { post: { operationId: 'preview_action', requestBody: { required: true, content: {
          'application/json': { schema: { type: 'object', properties: { label: { type: 'string' } }, required: ['label'] } },
        } }, responses: { 200: { description: 'ok' } } } },
        '/hidden': { post: { operationId: 'hidden_action', responses: { 200: { description: 'ok' } } } },
        '/assets': { get: { operationId: 'list_assets', responses: { 200: { description: 'ok' } } } },
        '/tasks/{taskId}': { get: { operationId: 'get_task', parameters: [
          { name: 'taskId', in: 'path', required: true, schema: { type: 'integer', minimum: 1 } },
          { name: 'includeUnits', in: 'query', schema: { type: 'boolean' } },
          { name: 'pageNum', in: 'query', schema: { type: 'integer', minimum: 1 } },
        ], responses: { 200: { description: 'ok' } } } },
        '/tasks/{taskId}/scope': { get: { operationId: 'get_task_scope', parameters: [
          { name: 'taskId', in: 'path', required: true, schema: { type: 'integer' } },
        ], responses: { 200: { description: 'ok' } } } },
      } }))
    if (url.pathname === '/preview' || url.pathname === '/assets' || url.pathname === '/tasks/8001' || url.pathname === '/tasks/8001/scope') {
      const chunks = []; for await (const chunk of request) chunks.push(chunk)
      calls.push({ method: request.method, path: request.url, origin: requestOrigin,
        body: chunks.length ? JSON.parse(Buffer.concat(chunks).toString()) : undefined,
        credential: request.headers.authorization === fixtureState.credential })
      return response.end(JSON.stringify({ simulated: true, sideEffect: false,
        data: url.pathname === '/assets' ? { rows: [{ assetId: 9106 }], total: 1 } : { taskId: '8001', stage: 'preview' } }))
    }
    response.writeHead(404).end(JSON.stringify({ error: 'fixture route not found' }))
  }
  sourceOrigin = await serve(t, sourceHandler)
  const platformHandler = (request, response) => {
    if (request.headers['x-harness-business-context']) routingMessages.push(JSON.parse(
      Buffer.from(request.headers['x-harness-business-context'], 'base64url').toString()))
    const path = new URL(request.url, 'http://localhost').pathname
    const route = routes.find(item => item.kind === 'exact' ? item.path === path : path.startsWith(item.path))
    if (!route) return response.writeHead(404).end()
    request.url = request.url.slice('/hep'.length)
    return route.handler(request, response)
  }
  const platformOrigin = await serve(t, platformHandler)
  mkdirSync(join(root, 'config'))
  mkdirSync(join(root, '.hep/state/instances/source-instance'), { recursive: true })
  const token = 'a'.repeat(64), sourceDigest = `sha256:${'a'.repeat(64)}`
  const selectedNames = ['preview_action', 'list_assets', 'get_task']
  const platformConfig = { schemaVersion: 1, servers: [{ id: 'source', serverName: 'platform-source', enabled: true,
    specUrl: `${sourceOrigin}/openapi.json`, authType: 'credential', tools: { mode: 'selected', names: selectedNames } }],
    groups: options.compositions ? [{ id: 'inspection-compositions', members: [{
      serverId: 'platform-compositions', names: ['get_composition_details'],
    }] }] : [] }
  let store = new manager.McpConfigStore(manager.platformMcpConfigurationScope(root), () => {})
  const save = (servers = { source: { apiKey: fixtureState.credential } }) => {
    writeConvertedMcpFixture(join(root, 'config/mcp-manager.json'), platformConfig, { schemaVersion: 1, sharedToken: token, servers })
    store.prepareRuntimeCatalog()
  }
  save()
  let otherSource, projectSourceGrants
  if (options.sourcePublication) {
    otherSource = await serve(t, sourceHandler)
    platformConfig.servers.push({ ...platformConfig.servers[0], id: 'other', serverName: 'other-source', specUrl: `${otherSource}/openapi.json` })
    platformConfig.groups = [{ id: 'public-sample', members: [{ serverId: 'source', names: ['list_assets'] }] }]
    save({ source: { apiKey: fixtureState.credential }, other: { apiKey: fixtureState.credential } })
    const { value: { servers, sharedToken } } = store.view()
    projectSourceGrants = sourceTokenDigests => writeMcpAuthorityProjection(root, { servers, sharedToken, sourceTokenDigests,
      revision: createHash('sha256').update(JSON.stringify(sourceTokenDigests ?? {})).digest('hex') })
    projectSourceGrants(options.sourcePublication)
    setEnvironment({ root: program, entries: ['HEP_MCP_PG_ENABLED=true'] })
    store = new manager.McpConfigStore(manager.platformMcpConfigurationScope(root), () => {})
    store.prepareRuntimeCatalog()
  }
  writeFileSync(join(root, 'config/sites.json'), JSON.stringify({ platform: '/hep/' }))
  bindPlatformEntry(root, `${platformOrigin}/hep/`)
  writeFileSync(join(root, 'config/business-access.json'), JSON.stringify({ schemaVersion: 1, enabled: false, agents: [],
    gateway: { instances: [{ agentId: 'soc', instanceId: 'source-instance',
      sourceDigest, identityMode: 'development', accessMode: 'anonymous' }] } }))
  writeFileSync(join(root, '.hep/state/instances/source-instance/instance.json'), JSON.stringify({ asset_root: root,
    source_id: 'business:soc',
    agent_id: 'soc', web_base_path: '/agents/soc/instances/source-instance/',
    business_control: { runtime_generation: 'generation-1', source_digest: sourceDigest, origin: 'http://127.0.0.1:44001' } }))
  const { binding } = await resolveBusinessInstance(root, { agentId: 'soc', instanceId: 'source-instance' })
  manager.configureBusinessControlStateRoot(root, join(root, 'state'))
  const control = manager.getBusinessControl(root)
  control.registerInstance(binding)
  control.bindSession(control.createContext(manager.sharedInstanceIdentity(binding), binding), 'session-source')
  const originalExecute = control.execute
  control.execute = function (operation, dispatch, signal) {
    const context = manager.currentBusinessContext()
    operations.push({ operation, context, management: this.isManagement(context) })
    return originalExecute.call(this, operation, dispatch, signal)
  }
  t.after(() => { control.execute = originalExecute })
  const context = runtime => ({ get: name => name === 'businessRuntime' ? runtime : undefined,
    platformPersistence: { mcpContracts: () => undefined },
    webServer: { publicPath: path => `/hep${path}`, register: route => {
      if (!runtime) routes.push({ ...route, path: `/hep${route.path}` })
      return () => {}
    } }, connection: { requestRejection: () => undefined, admit: request => ({ peer: {
      principal: { kind: request.headers['x-test-role'] === 'visitor' ? 'user' : 'owner' },
    } }) }, effect: create => create(), on() {}, provide(name, value) { this[name] = value } })
  const platform = { ...context(), ...publishedMcpServices(root, manager.createPlatformContext(root)) }
  manager.applyPlatform(platform, { servers: { get: () => [] }, groups: { get: () => [] }, sharedToken: { get: () => token } })
  const connection = Object.assign(Object.create(manager.BusinessConnection.prototype), { businessConfig: { assetRoot: root, binding }, control })
  const runtime = { binding, sourceUrl: id => manager.platformSourceUrl(root, id),
    sourceFetch: (id, sessionId) => { sourceFetches.push({ id, sessionId }); return connection.sourceFetch(id, sessionId) },
    groupUrl: id => `${platformOrigin}/hep/mcp/groups/${id}/v2`, groupFetch: (id, sessionId) => connection.groupFetch(id, sessionId) }
  const template = `${sourceOrigin}/tasks/{taskId}{?includeUnits,pageNum}`
  const business = context(runtime)
  let businessRoot = root
  if (options.projected) {
    businessRoot = join(root, 'business')
    mkdirSync(join(businessRoot, 'config'), { recursive: true })
    const catalogDirectory = dirname(mcpRuntimeCatalogPath(businessRoot))
    mkdirSync(dirname(catalogDirectory), { recursive: true })
    for (const file of ['sites.json', 'business-access.json']) {
      copyFileSync(join(root, 'config', file), join(businessRoot, 'config', file))
    }
    bindPlatformEntry(businessRoot, `${platformOrigin}/hep/`)
    symlinkSync(dirname(mcpRuntimeCatalogPath(root)), catalogDirectory, 'dir')
  }
  process.env.HARNESS_ASSET_ROOT = businessRoot
  try {
    manager.apply(business, { servers: { get: () => [{ id: 'source', serverName: 'business-source', enabled: true,
    specUrl: 'http://127.0.0.1:1/retired.json', tools: { mode: 'selected', names: [...selectedNames, 'hidden_action'] } }] },
    groups: { get: () => [{ id: 'business-tools', members: [{ serverId: 'source', names: selectedNames,
      resourceUris: [`${sourceOrigin}/assets`], resourceTemplates: [template, `${sourceOrigin}/tasks/{taskId}/scope`] }] }] }, sharedToken: { get: () => 'b'.repeat(64) } })
  } finally { process.env.HARNESS_ASSET_ROOT = root }
  const open = async (fetcher = runtime.sourceFetch('source', 'session-source')) => {
    const client = new Client({ name: 'business-source-proxy-test', version: '1' }, { versionNegotiation: { mode: 'auto' } })
    await client.connect(new StreamableHTTPClientTransport(new URL(runtime.sourceUrl('source')), { fetch: fetcher }))
    t.after(() => client.close())
    return client
  }
  return { root, businessRoot, store, manager, sourceOrigin, platformOrigin, platformConfig, save, token, binding, control,
    runtime, business, open, template, calls, operations, sourceFetches, fixtureState, routingMessages, otherSource, projectSourceGrants,
    nextSource: () => serve(t, sourceHandler), nextPlatform: () => serve(t, platformHandler) }
}

test('业务实例仅挂载生成目录，读到单文件保存后的工具选择和发布令牌', async t => {
  const f = await fixture(t, { projected: true })
  const client = await f.open()
  assert.ok((await client.listTools()).tools.some(tool => tool.name === 'list_assets'))
  assert.equal(f.manager.readMcpSharedToken(f.businessRoot), f.token)
  const projection = readFileSync(mcpRuntimeCatalogPath(f.businessRoot), 'utf8')
  assert.ok(!projection.includes('fixture-upstream-only'))
  const token = 'c'.repeat(64)
  f.store.mutate([
    { op: 'set', path: ['servers', 0, 'tools', 'names'], value: ['preview_action'] },
    { op: 'set', path: ['sharedToken'], value: token },
  ], f.store.view().revision)
  assert.deepEqual(f.business.platformMcp.servers.get()[0].tools.names, ['preview_action'])
  assert.equal(f.manager.readMcpSharedToken(f.businessRoot), token)
})

test('原生来源出口保留 raw 工具名、来源选择、绝对资源 URI 和带类型的模板', async t => {
  const f = await fixture(t), client = await f.open()
  assert.equal(f.runtime.sourceUrl('source'), `${f.platformOrigin}/hep/mcp/servers/source/v2`)
  assert.throws(() => f.manager.platformSourceUrl(f.root, '../source'), /服务 ID 无效/)
  const tools = (await client.listTools()).tools
  assert.deepEqual(tools.map(tool => tool.name).sort(), ['get_task', 'list_assets', 'preview_action'])
  assert.ok(tools.every(tool => !tool.name.startsWith('mcp__') && !tool.name.includes('source__')))
  assert.equal((await client.listResources()).resources[0].uri, `${f.sourceOrigin}/assets`)
  const template = (await client.listResourceTemplates()).resourceTemplates.find(item => item.name === 'get_task')
  assert.equal(template.uriTemplate, f.template)
  const sourceSchema = template._meta['io.harness-platform/openapi-source'].inputSchema
  assert.equal(sourceSchema.properties.taskId.type, 'integer')
  assert.equal(sourceSchema.properties.includeUnits.type, 'boolean')
  assert.equal(sourceSchema.properties.pageNum.type, 'integer')
  assert.deepEqual(sourceSchema.required, ['taskId'])
  assert.equal(sourceSchema.additionalProperties, false)
  assert.deepEqual(template._meta['io.harness-platform/openapi-source'].httpOperation, {
    method: 'GET', path: '/tasks/{taskId}', urlTemplate: `${f.sourceOrigin}/tasks/{taskId}`,
  })
  const expanded = new UriTemplate(template.uriTemplate).expand({ taskId: 8001, includeUnits: true, pageNum: 2 })
  assert.equal(expanded, `${f.sourceOrigin}/tasks/8001?includeUnits=true&pageNum=2`)
  const resource = await client.readResource({ uri: expanded })
  assert.equal(resource.contents[0].uri, expanded)
  assert.equal(JSON.parse(resource.contents[0].text).data.taskId, '8001')
  const result = await client.callTool({ name: 'preview_action', arguments: { body: { label: 'fixed-fixture' } } })
  assert.equal(result.isError, false)
  assert.equal(JSON.parse(result.content[0].text).sideEffect, false)
  await assert.rejects(client.callTool({ name: 'hidden_action', arguments: {} }), /不属于当前 MCP 范围/)
  assert.deepEqual(f.calls.map(call => [call.method, call.path]), [
    ['GET', '/tasks/8001?includeUnits=true&pageNum=2'], ['POST', '/preview'],
  ])
  assert.ok(f.calls.every(call => call.credential), '上游凭据只由平台宿主附加')
  assert.ok(f.operations.length >= 2)
  assert.ok(f.operations.every(item => !item.management && item.context.scope.sessionId === 'session-source'
    && item.context.scope.instanceId === f.binding.instanceId), '工具和资源请求均保留真实业务 Session')
  assert.ok(f.operations.some(item => item.operation.operationId === 'get_task' && item.operation.method === 'GET'))
  assert.ok(f.operations.some(item => item.operation.operationId === 'preview_action' && item.operation.method === 'POST'))
})

test('业务客户端读取含平台虚拟编排成员的登记，仍能调用独立 MCP 来源', async t => {
  const f = await fixture(t, { compositions: true })
  assert.ok(f.business.mcpSessionManager)
  assert.equal(f.business.platformMcp.servers.get()[0].specUrl, undefined)
  const client = await f.open()
  assert.ok((await client.listTools()).tools.some(tool => tool.name === 'list_assets'))
  assert.notEqual((await client.callTool({ name: 'list_assets', arguments: {} })).isError, true)
  f.platformConfig.groups[0].members[0].serverId = 'missing-source'; f.save()
  assert.throws(() => f.business.platformMcp.servers.get(), /inspection-compositions: 分组成员 missing-source 引用了不存在的 MCP 服务器/)
  const warnings = []
  const start = () => {
    const ctx = { get: name => name === 'businessRuntime' ? f.runtime : undefined,
      effect: create => create(), on() {}, provide(name, value) { this[name] = value },
      webServer: { publicPath: path => path, register: () => () => {} }, connection: {},
      logger: { warn: message => warnings.push(message) } }
    f.manager.apply(ctx, { servers: { get: () => [] }, groups: { get: () => [] }, sharedToken: { get: () => 'b'.repeat(64) } })
    assert.ok(ctx.mcpSessionManager)
    assert.ok(ctx.platformMcp)
    return ctx
  }
  start()
  assert.ok(warnings.some(message => message.includes('missing-source')))
  rmSync(join(f.root, 'config/mcp-manager.json'))
  rmSync(join(f.root, '.hep/state/mcp/cache/host/manager.json'))
  const missing = start()
  assert.throws(() => missing.platformMcp.servers.get(), /MCP 数据配置.*不存在/)
  assert.ok(warnings.some(message => /MCP 数据配置.*不存在/.test(message)))
})

test('业务连接通过源代理装载并执行，保留组模板类型和取消语义', async t => {
  const f = await fixture(t), projected = f.business.platformMcp.servers.get()[0]
  assert.equal(projected.url, f.runtime.sourceUrl('source'))
  assert.equal(projected.specUrl, undefined)
  assert.equal(projected.apiKey, undefined)
  assert.equal(projected.authType, undefined)
  assert.equal(projected.serverName, 'business-source')
  assert.deepEqual(projected.tools.names, ['preview_action', 'list_assets', 'get_task'])
  const catalog = await f.manager.withBusinessContext(f.control.contextForSession('session-source'),
    () => f.business.mcpSessionManager.listGroupTools('business-tools', 2))
  assert.ok(!catalog._meta['io.deepseek.dsh/mcp-group-discovery']?.unavailable?.length, JSON.stringify(catalog))
  const task = catalog.tools.find(tool => tool._meta['io.deepseek.dsh/mcp-group-tool'].kind === 'template')
  assert.ok(task, JSON.stringify(catalog))
  assert.equal(task.inputSchema.properties.taskId.type, 'integer')
  assert.equal(task._meta['io.deepseek.dsh/mcp-group-tool'].sourceUri, `${f.sourceOrigin}/tasks/{taskId}/scope`)
  assert.equal(catalog.tools.filter(tool => tool.name === 'get_task').length, 1, '同一 GET 同时选工具和模板时只发布一个 raw 名称')
  assert.equal(catalog.tools.find(tool => tool.name === 'get_task').inputSchema.properties.includeUnits.type, 'boolean')
  const preview = catalog.tools.find(tool => tool._meta['io.deepseek.dsh/mcp-group-tool'].sourceName === 'preview_action')
  const execution = { agent: { session: { id: 'session-source' } }, callId: 'source-proxy-call', signal: new AbortController().signal }
  const result = await f.business.mcpSessionManager.callGroupTool('business-tools', 2, preview.name,
    { body: { label: 'fixed-fixture' } }, catalog._meta, execution)
  assert.equal(JSON.parse(result.content[0].text).simulated, true)
  const resource = await f.business.mcpSessionManager.callGroupTool('business-tools', 2, task.name,
    { taskId: 8001 }, catalog._meta, execution)
  assert.equal(JSON.parse(resource.content[0].text).data.taskId, '8001')
  const alias = `source__template_get_task_${createHash('sha256').update(`t\0${f.template}`).digest('hex').slice(0, 12)}`
  const duplicateResource = await f.business.mcpSessionManager.callGroupTool('business-tools', 2, alias,
    { taskId: 8001, includeUnits: true, pageNum: 2 }, catalog._meta, execution)
  assert.equal(JSON.parse(duplicateResource.content[0].text).data.taskId, '8001', '隐藏重复发布后资源别名仍可执行')
  assert.ok(f.sourceFetches.some(item => item.id === 'source'), '业务发现与执行复用 Runtime sourceFetch')
  assert.ok(f.operations.every(item => !item.management && item.context.scope.sessionId === 'session-source'))
  const before = f.calls.length, aborted = new AbortController(); aborted.abort()
  await assert.rejects(f.business.mcpSessionManager.callGroupTool('business-tools', 2, preview.name,
    { body: { label: 'fixed-fixture' } }, catalog._meta, { ...execution, signal: aborted.signal }), /abort/i)
  assert.equal(f.calls.length, before, '已取消调用不能到达来源')
  const anonymous = await f.open(f.runtime.sourceFetch('source', 'unknown-session'))
  assert.equal(JSON.parse((await anonymous.callTool({ name: 'preview_action', arguments: { body: { label: 'fixed-fixture' } } })).content[0].text).simulated, true,
    '匿名连接仅要求有效 Bearer，未知 Session 不阻断普通 MCP 调用')
  await assert.rejects(f.runtime.sourceFetch('source')(`${f.platformOrigin}/hep/mcp/servers/other/v2`, { method: 'POST' }), /目标已变化/)
})

test('匿名来源只传递最少路由关联，不以旧来源摘要和运行代次阻断 Bearer 调用', async t => {
  const f = await fixture(t)
  const connection = Object.assign(Object.create(f.manager.BusinessConnection.prototype), {
    businessConfig: { assetRoot: f.root, binding: { ...f.binding, sourceDigest: 'stale-source', runtimeGeneration: 'stale-generation' } },
    control: f.control,
  })
  const client = await f.open(connection.sourceFetch('source', 'unknown-session'))
  const value = await client.callTool({ name: 'preview_action', arguments: { body: { label: 'fixed-fixture' } } })
  assert.equal(JSON.parse(value.content[0].text).sideEffect, false)
  assert.ok(f.routingMessages.length > 0)
  for (const message of f.routingMessages) {
    assert.deepEqual(Object.keys(message), ['routing'])
    assert.deepEqual(message.routing, { agentId: 'soc', instanceId: 'source-instance' })
  }
})

test('来源出口遵循共享 Bearer 身份并即时拒绝停用、删除和未知来源', async t => {
  const f = await fixture(t), url = f.runtime.sourceUrl('source')
  const request = (target = url, headers = {}) => fetch(target, { method: 'POST', headers: {
    'content-type': 'application/json', accept: 'application/json, text/event-stream', ...headers,
  }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }) })
  assert.equal((await request()).status, 401, '浏览器 owner 身份不能替代共享 Bearer')
  assert.equal((await request(url, { 'x-test-role': 'visitor' })).status, 401)
  assert.equal((await request(url, { authorization: `Bearer ${'f'.repeat(64)}` })).status, 401)
  const authorized = await f.open((input, init) => fetch(input, { ...init,
    headers: { ...Object.fromEntries(new Headers(init?.headers)), authorization: `Bearer ${f.token}`, 'x-test-role': 'visitor' } }))
  assert.ok((await authorized.listTools()).tools.some(tool => tool.name === 'preview_action'), '有效共享 Bearer 保留既有分组访问语义')
  const businessClient = await f.open(), before = f.calls.length
  f.platformConfig.servers[0].enabled = false; f.save()
  const disabled = await request(url, { authorization: `Bearer ${f.token}` })
  assert.equal(disabled.status, 404, await disabled.text())
  await assert.rejects(businessClient.callTool({ name: 'preview_action', arguments: { body: { label: 'fixed-fixture' } } }), /404|not found/i)
  assert.equal(f.business.platformMcp.servers.get()[0].enabled, false)
  f.platformConfig.servers = []; f.save({})
  assert.equal((await request(url, { authorization: `Bearer ${f.token}` })).status, 404)
  assert.equal(f.business.platformMcp.servers.get()[0].enabled, false)
  assert.equal((await request(`${f.platformOrigin}/hep/mcp/servers/unknown/v2`, { authorization: `Bearer ${f.token}` })).status, 404)
  assert.equal(f.calls.length, before, '失效来源不得回退到业务声明的旧地址')
})

test('两个来源各自的发布凭据可调用固定上游，不能跨源或进入分组和管理执行', async t => {
  const first = 'c'.repeat(64), second = 'd'.repeat(64)
  const digest = token => createHash('sha256').update(token).digest('hex')
  const f = await fixture(t, { sourcePublication: { source: digest(first), other: digest(second) } })

  const request = (path, token, extra = {}) => fetch(new URL(`/hep/mcp/${path}`, f.platformOrigin), { method: 'POST',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', accept: 'application/json, text/event-stream', ...extra },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }) })
  assert.equal((await request('servers/other/v2', first)).status, 401)
  assert.equal((await request('servers/source/v2', second)).status, 401)
  assert.equal((await request('groups/public-sample/v2', first)).status, 401)
  assert.equal((await request('servers/source/v2', first, { 'x-harness-business-signature': 'fixture-invalid' })).status, 401)

  const before = f.operations.length
  for (const [id, token] of [['source', first], ['other', second]]) {
    const client = new Client({ name: 'direct-source-fixture', version: '1' }, { versionNegotiation: { mode: 'auto' } })
    await client.connect(new StreamableHTTPClientTransport(new URL(f.runtime.sourceUrl(id)), {
      requestInit: { headers: { authorization: `Bearer ${token}` } },
    }))
    try {
      assert.ok((await client.listTools()).tools.some(tool => tool.name === 'list_assets'))
      const result = await client.callTool({ name: 'list_assets', arguments: {} })
      assert.equal(JSON.parse(result.content[0].text).data.total, 1)
      assert.equal(result.isError, false)
    } finally { await client.close() }
  }
  assert.equal(f.operations.length, before)
  assert.deepEqual(f.calls.map(item => [item.origin, item.credential]), [[f.sourceOrigin, true], [f.otherSource, true]])
  assert.equal((await request('groups/public-sample/v2', f.token)).status, 200)

  const file = readFileSync(join(f.root, 'config/mcp-manager.json'), 'utf8')
  const runtime = readFileSync(join(f.root, '.hep/state/mcp/cache/host/manager.json'), 'utf8')
  for (const document of [file, runtime]) assert.ok(!document.includes(digest(first)) && !document.includes(first))
  f.projectSourceGrants({ other: digest(second) })
  assert.equal((await request('servers/source/v2', first)).status, 401)
  assert.equal((await request('servers/other/v2', second)).status, 200)
  f.projectSourceGrants(undefined)
  assert.equal((await request('servers/other/v2', second)).status, 401)
  assert.equal((await request('groups/public-sample/v2', f.token)).status, 200)
})

test('同一来源客户端跟随平台上游地址、凭据与管理入口变更', async t => {
  const f = await fixture(t), sourceFetch = f.runtime.sourceFetch('source', 'session-source'), client = await f.open(sourceFetch)
  const beforeInstance = readFileSync(join(f.root, '.hep/state/instances/source-instance/instance.json'), 'utf8')
  const oldUrl = f.runtime.sourceUrl('source')
  await client.callTool({ name: 'preview_action', arguments: { body: { label: 'fixed-fixture' } } })
  const nextOrigin = await f.nextSource()
  f.platformConfig.servers[0].specUrl = `${nextOrigin}/openapi.json`
  f.fixtureState.credential = 'fixture-upstream-current'
  f.save()
  await client.callTool({ name: 'preview_action', arguments: { body: { label: 'fixed-fixture' } } })
  assert.deepEqual(f.calls.map(call => [call.origin, call.credential]), [[f.sourceOrigin, true], [nextOrigin, true]])
  assert.equal(f.business.platformMcp.servers.get()[0].id, 'source')
  assert.equal(f.business.platformMcp.servers.get()[0].url, oldUrl)
  assert.equal(f.business.platformMcp.servers.get()[0].platformSource.endpoint, `${nextOrigin}/openapi.json`)
  const accessPath = join(f.root, 'config/business-access.json'), access = readFileSync(accessPath, 'utf8')
  bindPlatformEntry(f.root, `${await f.nextPlatform()}/hep/`)
  const nextUrl = f.runtime.sourceUrl('source')
  assert.notEqual(nextUrl, oldUrl)
  assert.equal(f.business.platformMcp.servers.get()[0].url, nextUrl)
  await assert.rejects(sourceFetch(oldUrl, { method: 'POST' }), /目标已变化/)
  const moved = await f.open(sourceFetch)
  await moved.callTool({ name: 'preview_action', arguments: { body: { label: 'fixed-fixture' } } })
  assert.deepEqual(f.calls.map(call => call.origin), [f.sourceOrigin, nextOrigin, nextOrigin])
  assert.equal(readFileSync(join(f.root, '.hep/state/instances/source-instance/instance.json'), 'utf8'), beforeInstance,
    '地址与凭据更新不重建业务实例')
  assert.equal(readFileSync(accessPath, 'utf8'), access)
  assert.ok(f.operations.every(item => !item.management && item.context.scope.sessionId === 'session-source'))
})

test('通用原生 MCP 来源复用同一代理和业务 Session，匿名和有凭据上游可切换', async t => {
  const f = await fixture(t), nativeCalls = []
  const uri = 'weather:/forecast'
  const upstream = async label => serve(t, async (request, response) => {
    assert.equal(request.headers.authorization, undefined)
    const credential = request.headers['x-fixture-credential']
    const handler = createMcpHandler(() => {
      const mcp = new McpServer({ name: 'weather-fixture', version: '1' }, { capabilities: { tools: {}, resources: {} } })
      mcp.server.setRequestHandler('tools/list', async () => ({ tools: [
        { name: 'forecast', inputSchema: { type: 'object' } },
        { name: 'unselected', inputSchema: { type: 'object' } },
      ] }))
      mcp.server.setRequestHandler('tools/call', async () => {
        nativeCalls.push({ label, credential })
        return { content: [{ type: 'text', text: JSON.stringify({ label, simulated: true, sideEffect: false }) }] }
      })
      mcp.server.setRequestHandler('resources/list', async () => ({ resources: [{ name: '天气预报', uri }] }))
      mcp.server.setRequestHandler('resources/templates/list', async () => ({ resourceTemplates: [] }))
      mcp.server.setRequestHandler('resources/read', async () => ({ contents: [{ uri, text: '晴 22°C' }] }))
      return mcp
    })
    try { await toNodeHandler(handler)(request, response) } finally { await handler.close() }
  })
  const first = await upstream('first'), second = await upstream('second')
  const native = { id: 'weather', serverName: 'weather-upstream', enabled: true, url: `${first}/mcp`,
    tools: { mode: 'selected', names: ['forecast'] } }
  f.platformConfig.servers.push(native)
  const credentials = { source: { apiKey: 'fixture-upstream-only' } }
  f.save(credentials)
  const context = { get: name => name === 'businessRuntime' ? f.runtime : undefined, effect: create => create(), on() {},
    provide(name, value) { this[name] = value }, webServer: { publicPath: path => path, register: () => () => {} },
    connection: { requestRejection: () => undefined } }
  f.manager.apply(context, { servers: { get: () => [{ id: 'weather', serverName: 'forecast', enabled: true,
    url: `${f.platformOrigin}/hep/mcp/servers/weather/v2`, headers: [{ name: 'Authorization', value: 'Bearer fixture-publication-only' }],
    tools: { mode: 'all', names: [] } }] }, groups: { get: () => [] }, sharedToken: { get: () => '' } })
  const projected = context.platformMcp.servers.get()[0]
  assert.equal(projected.url, f.runtime.sourceUrl('weather'))
  assert.equal(projected.serverName, 'forecast')
  assert.equal(projected.platformSource.kind, 'mcp')
  assert.equal(projected.platformSource.endpoint, `${first}/mcp`)
  assert.deepEqual(projected.headers, [])
  const client = new Client({ name: 'native-source-proxy-test', version: '1' }, { versionNegotiation: { mode: 'auto' } })
  await client.connect(new StreamableHTTPClientTransport(new URL(projected.url), { fetch: f.runtime.sourceFetch('weather', 'session-source') }))
  t.after(() => client.close())
  assert.deepEqual((await client.listTools()).tools.map(tool => tool.name), ['forecast'])
  assert.equal((await client.listResources()).resources[0].uri, uri)
  assert.equal((await client.readResource({ uri })).contents[0].text, '晴 22°C')
  await client.callTool({ name: 'forecast', arguments: {} })
  native.url = `${second}/mcp`
  native.headers = [{ name: 'X-Fixture-Credential' }]
  f.save({ ...credentials, weather: { headers: { 'X-Fixture-Credential': 'native-second' } } })
  await client.callTool({ name: 'forecast', arguments: {} })
  assert.deepEqual(nativeCalls, [{ label: 'first', credential: undefined }, { label: 'second', credential: 'native-second' }])
  assert.equal(context.platformMcp.servers.get()[0].id, 'weather')
  assert.equal(context.platformMcp.servers.get()[0].url, projected.url)
  assert.ok(f.operations.every(item => !item.management && item.context.scope.sessionId === 'session-source'))
})

test('已发布分组的资源链接和模板在上游切换与回切后继续使用当前目录', async t => {
  const f = await fixture(t, { projected: true })
  const nextOrigin = await f.nextSource()
  f.store.mutate([{ op: 'set', path: ['groups', '0'], value: { id: 'asset-proof', members: [{
    serverId: 'source', names: ['list_assets', 'get_task'],
    resourceUris: [f.sourceOrigin + '/assets'], resourceTemplates: [f.template],
  }] } }], f.store.view().revision)
  const client = new Client({ name: 'published-group-address-test', version: '1' })
  t.after(() => client.close())
  await client.connect(new StreamableHTTPClientTransport(new URL(f.platformOrigin + '/hep/mcp/groups/asset-proof/v2'), {
    requestInit: { headers: { Authorization: 'Bearer ' + f.token } },
  }))
  const { resources: [resource] } = await client.listResources()
  const { resourceTemplates: [template] } = await client.listResourceTemplates()
  const task = new UriTemplate(template.uriTemplate).expand({ taskId: '8001', pageNum: '2' })
  for (const origin of [f.sourceOrigin, nextOrigin, f.sourceOrigin]) {
    f.store.mutate([{ op: 'set', path: ['servers', '0', 'specUrl'], value: origin + '/openapi.json' }], f.store.view().revision)
    assert.equal((await client.listResources()).resources[0].uri, resource.uri)
    assert.equal((await client.listResourceTemplates()).resourceTemplates[0].uriTemplate, template.uriTemplate)
    assert.equal((await client.readResource({ uri: resource.uri })).contents[0].uri, resource.uri)
    assert.equal(f.calls.at(-1).origin, origin)
    assert.equal((await client.readResource({ uri: task })).contents[0].uri, task)
    assert.deepEqual([f.calls.at(-1).origin, f.calls.at(-1).path], [origin, '/tasks/8001?pageNum=2'])
  }
  const reads = f.calls.length
  const outOfRange = new UriTemplate(template.uriTemplate).expand({ taskId: '9007199254740992' })
  await assert.rejects(client.readResource({ uri: outOfRange }), /任务号超出当前 OpenAPI 路径参数可无损传输的范围/)
  assert.equal(f.calls.length, reads, '纯数字路径契约拒绝不安全整数，且不访问上游')
})
