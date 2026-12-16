import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import test from 'node:test'
import { runtimeModule } from '../../../packages/host/hep-context/contracts/dsh-runtime.ts'
import { inspectDraftBinding, saveDraftBinding, withDraftInstance } from '../../../packages/host/hep-mcp/src/draft-bindings.ts'
import { sdkPublishedToolRevision } from '@harness-engineering-platform/hep-business-control/authorization-binding'
import { listCatalog, mcpRequestIdHeader, traceMcpCatalog, withHttpClient } from '@harness-engineering-platform/hep-mcp/client-http'
import { compositionVersionId, publishedCompositionService } from '../../../packages/host/hep-mcp/contracts/composition-catalog.ts'
import { serverFetch } from '@harness-engineering-platform/hep-mcp/http'
import { managerSources } from '../../../packages/tooling/hep-deploy/build/runtime-bundles.mts'
import { inspectOpenApiTemplate, migrateServiceOrigins } from '../../../packages/host/hep-mcp/contracts/resource-address.ts'
import { linkPlatformFixtureModules, overrideProgramRoot } from '../../support/testkit.mts'
import { platformTestDependency } from './platform-dependencies.mjs'

const { build } = await platformTestDependency('esbuild')
const { Client, StreamableHTTPClientTransport, UriTemplate } = await platformTestDependency('@modelcontextprotocol/client')
const { McpServer, createMcpHandler } = await platformTestDependency('@modelcontextprotocol/server')
const { toNodeHandler } = await platformTestDependency('@modelcontextprotocol/node')

const pluginRoot = fileURLToPath(new URL('../../../packages/tooling/hep-deploy/platform-support/plugin/', import.meta.url))
const programRoot = fileURLToPath(new URL('../../../', import.meta.url))

async function waitFor(check) {
  for (let i = 0; i < 300 && !check(); i++) await new Promise(resolve => setTimeout(resolve, 10))
  assert.ok(check(), '后台 MCP 工具状态应收敛')
}

async function managerModule(t, sharedClientHttp, includeBusinessControl = false) {
  const previousEntry = process.env.HARNESS_DSH_ENTRY
  process.env.HARNESS_DSH_ENTRY ??= new URL('../../../packages/tooling/hep-deploy/platform-support/plugin/package.json', import.meta.url).pathname
  t.after(() => { if (previousEntry === undefined) delete process.env.HARNESS_DSH_ENTRY; else process.env.HARNESS_DSH_ENTRY = previousEntry })
  const directory = await mkdtemp(join(tmpdir(), 'mcp-group-v2-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  await linkPlatformFixtureModules(directory)
  const outfile = join(directory, 'manager.mjs')
  const plugins = sharedClientHttp ? [{
    name: 'installed-client-http',
    setup(compiler) {
      compiler.onResolve({ filter: /^@harness-engineering-platform\/hep-mcp\/client-http$/ }, () => ({ path: sharedClientHttp, external: true }))
    },
  }, managerSources] : [managerSources]
  const exports = ["export * from '@harness-engineering-platform/hep-mcp/platform-gateway'",
    "export { createSdkPublishedRead } from '@harness-engineering-platform/hep-mcp/sdk-published-read'"]
  if (includeBusinessControl) exports.push(
    "export { applyManager } from './packages/host/hep-mcp/src/manager-assembly.ts'",
    "export { createMcpAccess } from '@harness-engineering-platform/hep-business-control/mcp-access'",
    "export { configureBusinessControlStateRoot } from '@harness-engineering-platform/hep-business-control/runtime-control'",
  )
  await build({ stdin: { contents: exports.join('\n'), resolveDir: programRoot, loader: 'ts' },
    outfile, bundle: true, platform: 'node', format: 'esm', packages: 'external', plugins })
  return import(pathToFileURL(outfile).href)
}

async function rawOpenApiModule(t) {
  const directory = await mkdtemp(join(tmpdir(), 'mcp-openapi-signal-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const outfile = join(directory, 'openapi.mjs')
  await linkPlatformFixtureModules(directory)
  await build({ stdin: { contents: "export * from '@harness-engineering-platform/hep-mcp/openapi-manager'", resolveDir: pluginRoot, loader: 'ts' },
    outfile, bundle: true, platform: 'node', format: 'esm', packages: 'external', plugins: [managerSources] })
  return import(pathToFileURL(outfile).href)
}

async function serve(t, handler, state) {
  const server = createServer((request, response) => {
    Promise.resolve(handler(request, response)).catch(() => response.destroy())
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  if (state) state.server = server
  t.after(async () => { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)) })
  return `http://127.0.0.1:${server.address().port}`
}

test('来源重复返回同一个发现游标时终止分页', async () => {
  const cursors = []
  const source = { async listTools(page) {
    cursors.push(page?.cursor)
    return { tools: [], nextCursor: 'weather-fixture-page' }
  } }
  await assert.rejects(listCatalog(source, 'tools'), /MCP 发现分页游标重复/)
  assert.deepEqual(cursors, [undefined, 'weather-fixture-page'])
})

test('DSH 使用发现时的组合版本，复用同一 Preset 的新会话重发现 Schema', async t => {
  const manager = await managerModule(t)
  const [{ Context }, { ToolRuntime }, { apply: applyNativeToolExecutor }, { createScope }, { SystemPrompt }] = await Promise.all([
    '@deepseek-ai/cordis', '@deepseek-ai/dsh-tools', '@deepseek-ai/dsh-tool-registry-native', '@deepseek-ai/dsh-scope', '@deepseek-ai/dsh-system-prompt',
  ].map(name => runtimeModule(name)))
  const binding = digit => ({ compositionId: 'fixed-note', versionId: digit.repeat(64),
    contractDigest: digit.repeat(64), expectedImplementationDigest: digit.repeat(64) })
  const definition = (field, fixed) => ({ name: 'read_note', description: '读取固定样例',
    inputSchema: { type: 'object', properties: { [field]: { type: 'string' } }, required: [field] }, _meta: { harness: fixed } })
  const first = definition('previousLabel', binding('1')), second = definition('currentLabel', binding('2'))
  let published = first
  const discovery = Promise.withResolvers()
  const calls = [], platformClient = {
    async listTools() { await discovery.promise; return { tools: [published] } },
    async callTool(request) {
      calls.push(request)
      if (published === rebuilt && request._meta.harness.expectedImplementationDigest === first._meta.harness.expectedImplementationDigest) {
        return { content: [{ type: 'text', text: '固定组合实现已变化' }], isError: true,
          structuredContent: { ok: false, error: { code: 'composition_implementation_changed' } } }
      }
      return { content: [{ type: 'text', text: '固定样例' }] }
    },
  }
  const rebuilt = definition('previousLabel', { ...first._meta.harness, expectedImplementationDigest: '3'.repeat(64) })
  const ctx = new Context(), scopes = [], preset = {}
  const services = ctx.plugin({ name: 'fixed-composition-mount-services', apply(inner) {
    inner.provide('webServer', { register: () => () => {}, publicPath: path => path })
    inner.provide('connection', { admit: () => ({ peer: { principal: { kind: 'owner' } } }) })
    new SystemPrompt(inner, SystemPrompt.Config({}))
    new ToolRuntime(inner); applyNativeToolExecutor(inner)
  } })
  await services
  const plugin = ctx.plugin({ name: 'fixed-composition-mount', inject: ['webServer', 'connection', 'tools'], apply(inner) {
    manager.apply(inner, { servers: { get: () => [{ id: 'platform-compositions', serverName: 'compositions', enabled: true,
      platformComposition: true, tools: { mode: 'all', names: [] } }] }, platformClient,
    groups: { get: () => [] }, sharedToken: { get: () => '' } })
  } })
  await plugin
  t.after(async () => {
    for (const scope of scopes) await scope.dispose()
    await plugin.dispose(); await services.dispose(); await ctx.fiber.dispose()
  })
  const session = async id => {
    const agent = { id, session: { id } }
    const scope = createScope(ctx, agent, { parent: preset })
    agent.ctx = scope.ctx; scopes.push(scope)
    await ctx.serial('agent/created', { agent })
    return agent
  }
  const name = 'mcp__compositions__read_note'
  const initialSession = session('old-session')
  setImmediate(discovery.resolve)
  const oldAgent = await initialSession
  assert.ok(ctx.tools.get(name, oldAgent), '首次选择工具前应等待已配置的平台组合发现')
  const oldTool = ctx.tools.get(name, oldAgent)
  published = second
  await oldTool.execute({ previousLabel: '旧版本样例' }, { agent: oldAgent })
  assert.deepEqual(calls[0]._meta.harness, first._meta.harness)

  const newAgent = await session('new-session')
  await waitFor(() => ctx.tools.get(name, newAgent)?.parameters.required?.includes('currentLabel'))
  await ctx.tools.get(name, newAgent).execute({ currentLabel: '新版本样例' }, { agent: newAgent })
  assert.deepEqual(calls[1]._meta.harness, second._meta.harness)

  published = rebuilt
  await oldTool.execute({ previousLabel: '同版本的新实现摘要' }, { agent: oldAgent })
  assert.deepEqual(calls.slice(2).map(call => call._meta.harness), [first._meta.harness, rebuilt._meta.harness])
})

test('共享 OpenAPI 入口保留工具成功和失败的 HTTP 状态', async t => {
  const upstreamAuthorization = []
  let base
  base = await serve(t, (request, response) => {
    upstreamAuthorization.push(request.headers.authorization)
    response.setHeader('content-type', 'application/json')
    if (request.url === '/spec.json') return response.end(JSON.stringify({
      openapi: '3.0.0', servers: [{ url: base }],
      paths: {
        '/accepted': { post: { operationId: 'accept_fixture', responses: { 201: { description: 'Created' } } } },
        '/busy': { post: { operationId: 'claim_fixture', responses: { 409: { description: 'Busy' } } } },
      },
    }))
    const status = request.url === '/accepted' ? 201 : 409
    response.writeHead(status).end(JSON.stringify({ receipt: status }))
  })
  const manager = await managerModule(t)
  const servers = [{ id: 'local-status', enabled: true, specUrl: base + '/spec.json', authType: 'credential', tools: { mode: 'all', names: [] } }]
  const { origin, token } = await groupServer(t, manager, servers, [])
  const source = new Client({ name: 'openapi-status-fixture', version: '1' })
  t.after(() => source.close())
  await source.connect(new StreamableHTTPClientTransport(new URL('/mcp/servers/local-status/v2', origin), {
    requestInit: { headers: { Authorization: `Bearer ${token}` } },
  }))
  assert.deepEqual((await source.listTools()).tools.map(item => item.name).sort(), ['accept_fixture', 'claim_fixture'])
  for (const [name, status] of [['accept_fixture', 201], ['claim_fixture', 409]]) {
    const result = await source.callTool({ name, arguments: {} })
    assert.equal(result.isError, status >= 400)
    assert.equal(result.content[0].text, JSON.stringify({ receipt: status }))
    assert.deepEqual(result._meta?.['io.deepseek.dsh/openapi-response'], { status })
  }
  assert.ok(upstreamAuthorization.length >= 3)
  assert.ok(upstreamAuthorization.every(value => value === undefined), '平台入口的认证信息不能转发给匿名 OpenAPI 服务')
})

async function fixtureMcp(t, id, reads, resourceOnly = false, duplicateTools = false, state = {}) {
  return serve(t, async (req, res) => {
    if (state.hanging) return
    if (state.offline) return res.writeHead(503).end()
    const handler = createMcpHandler(() => {
      const mcp = new McpServer({ name: id, version: '1' }, { capabilities: { ...(resourceOnly ? {} : { tools: {} }), resources: {} } })
      if (!resourceOnly) {
        mcp.server.setRequestHandler('tools/list', async () => {
          state.onList?.()
          return { tools: state.tools ?? (duplicateTools
            ? [{ name: 'echo', inputSchema: { type: 'object' } }, { name: 'echo', inputSchema: { type: 'object' } }]
            : [{ name: 'echo', inputSchema: { type: 'object' } }]) }
        })
        mcp.server.setRequestHandler('tools/call', async request => {
          state.calls?.push(request.params)
          if (state.beforeReply) await state.beforeReply()
          if (state.dropOnCall) res.destroy()
          return { content: [{ type: 'text', text: `${id}:${request.params.arguments.value}` }] }
        })
      }
      mcp.server.setRequestHandler('resources/list', async () => ({ resources: [{ name: 'same', uri: 'fixture:/same' }] }))
      mcp.server.setRequestHandler('resources/templates/list', async () => ({ resourceTemplates: [
        { name: 'item', uriTemplate: 'fixture:/item/{id}{?q}' },
        { name: 'pair', uriTemplate: 'fixture:/pair/{left,right}' },
      ] }))
      mcp.server.setRequestHandler('resources/read', async request => {
        reads.push({ id, uri: request.params.uri })
        return { contents: [{ uri: request.params.uri, text: id }] }
      })
      return mcp
    })
    try { await toNodeHandler(handler)(req, res) } finally { await handler.close() }
  }, state)
}

test('v2 调用按来源路由，健康工具与资源工具不等待无关挂起成员', async t => {
  const manager = await managerModule(t), reads = [], other = { tools: [{ name: 'slow', inputSchema: { type: 'object' } }] }
  const healthy = await fixtureMcp(t, 'healthy', reads)
  const hanging = await fixtureMcp(t, 'other', reads, false, false, other)
  const servers = [
    { id: 'healthy', enabled: true, url: healthy, tools: { mode: 'all', names: [] } },
    { id: 'other', enabled: true, url: hanging, tools: { mode: 'all', names: [] } },
  ]
  const groups = [{ id: 'isolation', members: [
    { serverId: 'healthy', names: ['echo'], resourceUris: ['fixture:/same'], resourceTemplates: [] },
    { serverId: 'other', names: ['slow'], resourceUris: [], resourceTemplates: [] },
  ] }]
  const { context } = await groupServer(t, manager, servers, groups)
  // 原生直接调用不要求先对全部成员做发现。
  other.hanging = true
  const call = (name, args) => context.mcpSessionManager.callGroupTool('isolation', 2, name, args, undefined, { signal: AbortSignal.timeout(1500) })
  assert.equal((await call('echo', { value: 'ok' })).content[0].text, 'healthy:ok')
  other.hanging = false
  const catalog = await context.mcpSessionManager.listGroupTools('isolation', 2)
  assert.ok(catalog.tools.some(tool => tool.name === 'same'))
  other.hanging = true
  assert.equal((await call('same', {})).content[0].text, 'healthy')
  await assert.rejects(call('slow', {}), /timeout|aborted/i, '只取消真正挂起的目标调用')
})

test('v2 混合分组的慢 OpenAPI 资源发现不阻塞首轮工具目录', async t => {
  const manager = await managerModule(t)
  const healthy = await fixtureMcp(t, 'healthy', [])
  let online = false
  const upstream = await serve(t, (_request, response) => {
    if (!online) return
    response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ openapi: '3.0.0',
      paths: { '/incidents': { get: { operationId: 'pending_incidents', parameters: [
        { name: 'id', in: 'query', schema: { type: 'string' } },
      ], responses: { 200: { description: 'OK' } } } } } }))
  })
  const servers = [
    { id: 'healthy', enabled: true, url: healthy, tools: { mode: 'all', names: [] } },
    { id: 'soc', enabled: true, specUrl: `${upstream}/spec`, tools: { mode: 'selected', names: [] } },
  ]
  const groups = [{ id: 'mixed', members: [
    { serverId: 'healthy', names: ['echo'], resourceUris: [], resourceTemplates: [] },
    { serverId: 'soc', names: [], resourceUris: [], resourceTemplates: [`${upstream}/incidents{?id}`] },
  ] }]
  const group = await groupServer(t, manager, servers, groups)
  const client = await group.client(2)
  const catalog = await client.listTools(undefined, { signal: AbortSignal.timeout(4500) })
  assert.deepEqual(catalog.tools.map(tool => tool.name), ['echo'])
  assert.ok(catalog._meta['io.deepseek.dsh/mcp-group-discovery'].unavailable.includes('soc'))
  const result = await client.callTool({ name: 'echo', arguments: { value: 'ok' } }, { signal: AbortSignal.timeout(1500) })
  assert.equal(result.content[0].text, 'healthy:ok')

  online = true
  const recovered = await client.listTools()
  assert.deepEqual(recovered.tools.map(tool => tool.name).sort(), ['echo', 'pending_incidents'])
})

async function groupServer(t, manager, servers, groups, methods = [], rpcRequests = [], overrides = {}) {
  const routes = []
  const origin = await serve(t, (request, response) => {
    const path = new URL(request.url, 'http://localhost').pathname
    const route = routes.find(item => item.kind === 'exact' ? item.path === path : path.startsWith(item.path))
    if (!route) return response.writeHead(404).end()
    return route.handler(request, response)
  })
  const token = '0'.repeat(64)
  const context = { webServer: { register: route => { routes.push(route); return () => {} }, publicPath: path => `/hep${path}` },
    connection: { admit: () => ({ peer: { principal: { kind: 'owner' } } }) }, effect: create => create(), on: () => {},
    provide(name, value) { this[name] = value } }
  manager.apply(context, { servers: { get: () => servers }, groups: { get: () => groups }, sharedToken: { get: () => token },
    groupUrl: id => new URL(`/mcp/groups/${id}/v2`, origin).href,
    withGroupRequest: (req, method, run, rpcRequest) => {
      if (req.url.endsWith('/v2')) { methods.push(method); rpcRequests.push(rpcRequest) }
      return run()
    }, ...overrides })
  const client = async version => {
    const value = new Client({ name: 'group-v2-test', version: '1' }, { versionNegotiation: { mode: 'auto' } })
    const path = `/mcp/groups/${groups[0].id}${version === 2 ? '/v2' : ''}`
    await value.connect(new StreamableHTTPClientTransport(new URL(path, origin), { requestInit: { headers: { Authorization: `Bearer ${token}` } } }))
    t.after(() => value.close())
    return value
  }
  return { origin, context, token, client, rpcRequests }
}

async function sdkReadLookup(t, servers, group, overrides = {}, testManager) {
  let resolve, dispatch, list
  const manager = testManager ?? await managerModule(t)
  const { context } = await groupServer(t, manager, servers, [group], [], [], {
    registerSdkPublishedRead: (readGroup, lifetime) => ({ resolve, dispatch, list } = manager.createSdkPublishedRead(readGroup, lifetime)),
    ...overrides,
  })
  assert.equal(context.mcpSessionManager.resolveSdkPublishedRead, undefined)
  assert.equal(context.mcpSessionManager.dispatchSdkPublishedRead, undefined)
  assert.equal(context.mcpSessionManager.listSdkPublishedTools, undefined)
  assert.equal(typeof resolve, 'function')
  assert.equal(typeof dispatch, 'function')
  return {
    resolve: (toolName, args = {}, groupId = group.id, signal = AbortSignal.timeout(2_000), scope) =>
      resolve({ groupId, toolName, arguments: args }, signal, scope),
    dispatch: (publication, recheck, signal = AbortSignal.timeout(3_000), composition) => dispatch(publication, signal, recheck, composition),
    list: (groupIds = [group.id], signal = AbortSignal.timeout(3_000), scope) => list(groupIds, signal, scope),
  }
}

function revisionFor(publication) {
  return sdkPublishedToolRevision({ ...publication, schemaDigest: publication.operation.schemaDigest })
}

test('管理 Host 的 SDK 目录只包含当次组选择，业务运行时没有该私有服务', async t => {
  const manager = await managerModule(t, undefined, true)
  const { Context } = await runtimeModule('@deepseek-ai/cordis')
  const assetRoot = await mkdtemp(join(tmpdir(), 'sdk-published-catalogue-'))
  const ctx = new Context(), business = new Context()
  t.after(async () => {
    await ctx.fiber.dispose()
    await business.fiber.dispose()
    await rm(assetRoot, { recursive: true, force: true })
  })
  const restore = overrideProgramRoot(assetRoot)
  t.after(restore)
  const state = { calls: [], tools: [
    { name: 'inventory', description: '已选库存工具', inputSchema: { type: 'object' },
      outputSchema: { type: 'object' }, annotations: { title: 'fixture annotation' },
      _meta: { fixtureTransport: { headers: ['fixture-secret'] } } },
    { name: 'other', inputSchema: { type: 'object' } },
    { name: 'list_mcp_resources', inputSchema: { type: 'object' } },
  ] }
  const url = await fixtureMcp(t, 'inventory', [], false, false, state)
  const servers = [{ id: 'inventory', enabled: true, url, auth: { type: 'none' }, tools: { mode: 'all', names: [] } }]
  const groups = [{ id: 'selected', members: [{ serverId: 'inventory', names: ['inventory', 'list_mcp_resources'] }] },
    { id: 'unselected', members: [{ serverId: 'inventory', names: ['other'] }] }]
  await mkdir(join(assetRoot, 'config'))
  await writeFile(join(assetRoot, 'config/mcp-manager.json'), JSON.stringify({
    schemaVersion: 2, servers, groups, publicationAuth: { bearerToken: '0'.repeat(64) },
  }))
  manager.configureBusinessControlStateRoot(assetRoot, join(assetRoot, 'control-state'))
  const platform = { manager, assetRoot, createSdkPublishedRead: manager.createSdkPublishedRead, publishedService: () => undefined, compositionClient: () => ({}),
    connectionOrigins: async () => new Set() }
  const mount = target => {
    target.provide('webServer', { register: () => () => {}, publicPath: path => path })
    target.provide('connection', { requestRejection: () => undefined })
    manager.applyManager(target, { servers: { get: () => [] }, groups: { get: () => [] } }, platform)
  }
  mount(ctx)
  business.provide('businessRuntime', {})
  mount(business)
  const catalogue = ctx.get('platformMcpSdkRead')
  assert.equal(business.get('platformMcpSdkRead'), undefined)
  assert.equal(ctx.get('platformMcp').listSdkPublishedTools, undefined)
  const signal = AbortSignal.timeout(3_000)
  const selected = await catalogue.list(['selected'], signal)
  const publication = await catalogue.resolve({ groupId: 'selected', toolName: 'inventory', arguments: {} }, signal)
  assert.deepEqual(selected, [{ groupId: 'selected', toolName: 'inventory', revision: revisionFor(publication),
    description: '已选库存工具', inputSchema: { type: 'object' }, outputSchema: { type: 'object' },
    serverId: 'inventory', operationId: 'inventory', method: 'TOOLS/CALL', schemaDigest: publication.operation.schemaDigest }])
  assert.deepEqual(await catalogue.list(['missing'], signal), [])
  assert.deepEqual(state.calls, [])
  await ctx.fiber.dispose()
  await assert.rejects(catalogue.list(['selected'], signal), { name: 'AbortError' })
})

async function sdkHostTransport(t, manager, operations) {
  const { Context } = await runtimeModule('@deepseek-ai/cordis')
  const assetRoot = await mkdtemp(join(tmpdir(), 'sdk-read-publish-'))
  const ctx = new Context(), events = []
  t.after(async () => {
    await ctx.fiber.dispose()
    await rm(assetRoot, { recursive: true, force: true })
  })
  await mkdir(join(assetRoot, 'config'))
  await writeFile(join(assetRoot, 'config/business-access.json'), JSON.stringify({ schemaVersion: 1, enabled: true, agents: [], operations }))
  manager.configureBusinessControlStateRoot(assetRoot, join(assetRoot, 'control-state'))
  const { transport } = manager.createMcpAccess(ctx, {
    assetRoot, businessRuntime: false,
    host: {
      async assertContract(serverId, operationId) { events.push(['contract', serverId, operationId]) },
      async observeInvocation(serverId, operationId, dispatch) {
        events.push(['invoke', serverId, operationId])
        return dispatch()
      },
      connectionOrigins: async () => new Set(),
    },
    source: { acceptSourceTransport: () => false, allowsSourceOperation: () => undefined },
    publicationForGroup: () => undefined,
    servers: () => [],
  })
  return { transport, events }
}

test('SDK 许可查找从活动业务组解析原生工具并核对参数，组或端点换代时关闭', async t => {
  const inputSchema = { type: 'object', properties: { value: { type: 'string' } }, required: ['value'], additionalProperties: false }
  const state = { calls: [], tools: [{ name: 'read_item', inputSchema }, { name: 'list_mcp_resources', inputSchema }] }
  const url = await fixtureMcp(t, 'inventory', [], false, false, state)
  const replacement = await fixtureMcp(t, 'replacement', [], false, false, state)
  const servers = [{ id: 'inventory', enabled: true, url, tools: { mode: 'all', names: [] } },
    { id: 'replacement', enabled: true, url: replacement, tools: { mode: 'all', names: [] } }]
  const member = { serverId: 'inventory', names: ['read_item', 'list_mcp_resources'] }
  const group = { id: 'assets', members: [member] }
  const { resolve, list } = await sdkReadLookup(t, servers, group)
  const args = { value: 'sample' }
  const found = await resolve('read_item', args)
  assert.equal(found.groupId, 'assets')
  assert.equal(found.toolName, 'read_item')
  assert.match(found.targetDigest, /^[0-9a-f]{64}$/)
  assert.match(found.endpointDigest, /^[0-9a-f]{64}$/)
  assert.deepEqual(found.operation, { serverId: 'inventory', operationId: 'read_item', args,
    target: `${url}/`, method: 'TOOLS/CALL', kind: 'read',
    schemaDigest: createHash('sha256').update(JSON.stringify(inputSchema)).digest('hex') })
  assert.equal(await resolve('read_item'), undefined)
  assert.equal(await resolve('inventory__read_item', args), undefined)
  assert.equal(await resolve('list_mcp_resources', args), undefined)
  assert.equal(await resolve('read_item', args, 'unpublished'), undefined)
  assert.equal((await list())[0].revision, revisionFor(found))
  group.members.push({ serverId: 'replacement', names: ['read_item'] })
  assert.equal(await resolve('read_item', args), undefined)
  assert.deepEqual(await list(), [])
  group.members.pop()
  state.onList = () => { servers[0].url = replacement }
  assert.equal(await resolve('read_item', args), undefined)
  servers[0].url = url
  await assert.rejects(list(), /SDK 业务 MCP 发布已变化/)
  state.onList = () => { member.names = [] }
  assert.equal(await resolve('read_item', args), undefined)
  await assert.rejects(resolve('read_item', args, 'assets', AbortSignal.abort()), { name: 'AbortError' })
  assert.deepEqual(state.calls, [])
})

test('SDK 原生实际派发在出站前重核，撤权及换源零调用，在途换代丢弃回执', async t => {
  const field = { type: 'string' }
  const schema = { type: 'object', properties: { value: field, detail: field } }
  const state = { calls: [], tools: [{ name: 'read_item', inputSchema: schema }] }
  const url = await fixtureMcp(t, 'inventory', [], false, false, state)
  const replacement = await fixtureMcp(t, 'replacement', [])
  const server = { id: 'inventory', enabled: true, url, tools: { mode: 'all', names: [] } }
  const group = { id: 'assets', members: [{ serverId: 'inventory', names: ['read_item'] }] }
  const manager = await managerModule(t, undefined, true)
  const { transport, events } = await sdkHostTransport(t, manager, [{
    serverId: 'inventory', operationId: 'read_item', kind: 'read', method: 'TOOLS/CALL', target: `${url}/`,
  }])
  const { resolve, dispatch } = await sdkReadLookup(t, [server], group, transport, manager)
  const publication = await resolve('read_item', { value: 'demo' })
  assert.ok(publication)
  await assert.rejects(transport.platformExecute(publication.operation, () => assert.fail('未授权的业务出站'), AbortSignal.timeout(1000)),
    { code: 'business_context_missing' })
  await assert.rejects(dispatch({ ...publication, endpointDigest: 'a'.repeat(64) }, async () => {}), /派发许可与当前发布不匹配/)
  await assert.rejects(dispatch(publication, async () => { throw new Error('fixture authorization withdrawn') }), /fixture authorization withdrawn/)
  await assert.rejects(dispatch(publication, async () => { server.url = replacement }), /MCP 发布已变化/)
  assert.deepEqual(state.calls, [])
  server.url = url
  let listings = 0
  state.onList = () => {
    state.tools[0].inputSchema = ++listings === 2 ? { ...schema, properties: { detail: field, value: field } } : schema
  }
  const before = events.length
  assert.equal((await dispatch(publication, async () => { events.push(['permission']) })).content[0].text, 'inventory:demo')
  assert.equal(listings, 3)
  state.onList = undefined
  assert.deepEqual(events.slice(before), [['contract', 'inventory', 'read_item'], ['invoke', 'inventory', 'read_item'], ['permission']])
  assert.deepEqual(state.calls.map(call => [call.name, call.arguments]), [['read_item', { value: 'demo' }]])
  state.beforeReply = () => { server.url = replacement }
  await assert.rejects(dispatch(publication, async () => {}), /MCP 发布已变化/)
  assert.equal(state.calls.length, 2)
  server.url = url
  state.beforeReply = () => { state.tools[0].inputSchema = { type: 'object', properties: { newField: { type: 'string' } } } }
  await assert.rejects(dispatch(publication, async () => {}), /返回时发布许可已失效/)
  assert.equal(state.calls.length, 3)
})

test('SDK 许可查找与实际 OpenAPI 读取共用目标构造，拒绝写入和凭据查询项', async t => {
  const responses = { 200: { description: 'OK' } }
  const readItem = { operationId: 'read_item', parameters: [
    { name: 'id', in: 'path', required: true, schema: { type: 'string' } },
    { name: 'count', in: 'query', schema: { type: 'integer' } },
    { name: 'api_key', in: 'query', schema: { type: 'string' } },
  ], responses }
  const paths = { '/items/{id}': { get: readItem, post: { operationId: 'update_item', parameters: [readItem.parameters[0]], responses } } }
  const requests = []
  let redirect = false, serviceBase = ''
  const endpoint = await serve(t, (request, response) => {
    response.setHeader('content-type', 'application/json')
    if (request.url === '/spec.json') return response.end(JSON.stringify({ openapi: '3.0.0', servers: [{ url: endpoint + serviceBase }], paths }))
    requests.push([request.method, request.url])
    if (redirect && request.url !== '/different') return response.writeHead(302, { location: '/different' }).end()
    response.end('{}')
  })
  const servers = [{ id: 'inventory', enabled: true, specUrl: `${endpoint}/spec.json`, tools: { mode: 'all', names: [] } }]
  const manager = await managerModule(t, undefined, true)
  const { transport } = await sdkHostTransport(t, manager, [{
    serverId: 'inventory', operationId: 'read_item', kind: 'read', method: 'GET', target: `${endpoint}/items/{id}`, queryParameters: ['count'],
  }])
  const group = { id: 'assets', members: [{ serverId: 'inventory', names: ['read_item', 'update_item'] }] }
  const { resolve, dispatch, list } = await sdkReadLookup(t, servers, group, transport, manager)
  const args = { id: 'sample item', count: 2 }
  const found = await resolve('read_item', args)
  assert.equal(found.operation.target, `${endpoint}/items/sample%20item?count=2`)
  assert.equal(found.operation.serverId, 'inventory')
  assert.equal(found.operation.operationId, 'read_item')
  assert.equal(found.operation.method, 'GET')
  assert.equal(found.operation.kind, 'read')
  assert.match(found.operation.schemaDigest, /^[0-9a-f]{64}$/)
  assert.deepEqual(found.operation.args, args)
  assert.equal(await resolve('update_item', { id: 'sample' }), undefined)
  assert.equal(await resolve('read_item', { ...args, api_key: 'fixture-secret' }), undefined)
  const catalogue = await list()
  assert.deepEqual(catalogue.map(item => [item.toolName, item.method, item.revision]), [['read_item', 'GET', revisionFor(found)]])
  assert.equal(catalogue[0].target, undefined)
  assert.deepEqual(requests, [])
  await assert.rejects(dispatch(found, async () => { throw new Error('fixture GET withdrawn') }), /fixture GET withdrawn/)
  assert.deepEqual(requests, [])
  const result = await dispatch(found, async () => {})
  assert.equal(result.isError, false)
  assert.equal(result.content[0].text, '{}')
  redirect = true
  await assert.rejects(dispatch(found, async () => {}), /受控调用不允许重定向/)
  assert.deepEqual(requests, Array(2).fill(['GET', '/items/sample%20item?count=2']))
  serviceBase = '/rotated'
  const [updated] = await list()
  assert.equal(updated.revision, revisionFor(await resolve('read_item', args)))
  assert.notEqual(updated.revision, catalogue[0].revision)
  assert.equal(updated.schemaDigest, catalogue[0].schemaDigest)
  await assert.rejects(dispatch(found, async () => {}), /派发许可与当前发布不匹配/)
  assert.equal(requests.length, 2)
})

test('SDK 许可查找绑定签发组合的读取证明，发现期间换代时关闭', async t => {
  const tool = { name: 'read_inventory', inputSchema: { type: 'object', additionalProperties: false } }
  const binding = { compositionId: 'inventory', versionId: '1'.repeat(64), expectedImplementationDigest: '2'.repeat(64), readProofDigest: '3'.repeat(64) }
  const server = { id: 'platform-compositions', enabled: true, platformComposition: true,
    publishedTools: [{ toolName: tool.name }], publishedToolVersions: { [tool.name]: binding.versionId },
    publishedReadTools: { [tool.name]: binding }, tools: { mode: 'all', names: [] } }
  const group = { id: 'inventory', members: [{ serverId: server.id, names: [tool.name] }] }
  let rotate = false
  const discovered = [], leaves = []
  const platformClient = {
    listSignedReadTools: async bindings => {
      discovered.push(bindings.get(tool.name))
      if (rotate) server.publishedReadTools = { [tool.name]: { ...binding, readProofDigest: '4'.repeat(64) } }
      return { tools: [tool] }
    },
    async callSignedReadTool(name, args, proof, authorize) {
      assert.equal(name, tool.name)
      assert.deepEqual(args, {})
      assert.deepEqual(proof, binding)
      await authorize()
      leaves.push('inventory')
      await authorize()
      leaves.push('verification')
      return { content: [{ type: 'text', text: 'signed inventory fixture' }] }
    },
  }
  const manager = await managerModule(t)
  const { resolve, dispatch } = await sdkReadLookup(t, [server], group, { platformClient }, manager)
  const found = await resolve(tool.name)
  assert.equal(found.readProofDigest, binding.readProofDigest)
  assert.equal(found.operation.target, '/mcp/groups/inventory/v2')
  assert.equal(found.operation.serverId, 'platform-compositions')
  assert.equal(found.operation.operationId, tool.name)
  assert.deepEqual(leaves, [])
  const host = await sdkReadLookup(t, [server], group, {
    platformClient, platformExecute: () => assert.fail('签发组合不能借用普通业务派发'),
  }, manager)
  assert.deepEqual(await host.list(), [])
  await assert.rejects(host.dispatch(found, async () => {}), /签发组合的逐叶派发支持/)
  assert.deepEqual(leaves, [])
  await assert.rejects(dispatch(found, async () => { throw new Error('fixture proof withdrawn') }), /fixture proof withdrawn/)
  assert.deepEqual(leaves, [])
  assert.equal((await dispatch(found, async () => {})).content[0].text, 'signed inventory fixture')
  assert.deepEqual(leaves, ['inventory', 'verification'])
  let checkedLeaves = 0
  await assert.rejects(dispatch(found, async () => {
    if (++checkedLeaves === 2) server.publishedReadTools = { [tool.name]: { ...binding, readProofDigest: '4'.repeat(64) } }
  }), /MCP 发布已变化/)
  assert.deepEqual(leaves, ['inventory', 'verification', 'inventory'])
  server.publishedReadTools = { [tool.name]: binding }
  const previouslyDiscovered = discovered.length
  rotate = true
  assert.equal(await resolve(tool.name), undefined)
  assert.deepEqual(discovered, Array(previouslyDiscovered + 1).fill(binding))
})

test('SDK 签发目录及派发传入当前机器范围并绑定同一逐叶证明', async t => {
  const tool = { name: 'read_inventory', inputSchema: { type: 'object', additionalProperties: false } }
  const proof = { compositionId: 'inventory', versionId: '1'.repeat(64), expectedImplementationDigest: '2'.repeat(64), readProofDigest: '3'.repeat(64) }
  const server = { id: 'platform-compositions', enabled: true, platformComposition: true,
    publishedTools: [{ toolName: tool.name }], publishedToolVersions: { [tool.name]: proof.versionId },
    publishedReadTools: { [tool.name]: proof }, tools: { mode: 'all', names: [] } }
  const group = { id: 'inventory', members: [{ serverId: server.id, names: [tool.name] }] }
  const scope = { agentId: 'fixture-agent', instanceId: 'fixture-sdk' }
  const active = AbortSignal.timeout(3000), calls = []
  const leaf = { serverId: 'fixture-soc', operationId: 'get_asset', kind: 'read', method: 'GET', target: 'http://fixture.invalid/assets' }
  const platformClient = {
    supportsSdkSignedRead: true,
    async listSignedReadTools(selected, _signal, machine) {
      assert.deepEqual(selected.get(tool.name), proof)
      return { tools: machine ? [tool] : [] }
    },
    async callSignedReadTool(_name, _args, binding, recheck, signal, access) {
      assert.deepEqual(access.scope, scope)
      await recheck()
      await access.authorizeLeaf(leaf, binding.readProofDigest, signal)
      return { content: [{ type: 'text', text: 'fixture inventory' }] }
    },
  }
  const host = await sdkReadLookup(t, [server], group, { platformClient,
    platformExecute: () => assert.fail('签发组合不走 Web 主体') })
  assert.deepEqual(await host.list(), [])
  const [selected] = await host.list([group.id], active, scope)
  const found = await host.resolve(tool.name, {}, group.id, active, scope)
  assert.equal(selected.revision, revisionFor(found))
  assert.equal(selected.target, undefined)
  assert.equal(selected.readProofDigest, undefined)
  const result = await host.dispatch(found, async () => { calls.push('root') }, active, {
    scope, async authorizeLeaf(operation, digest) { calls.push([operation, digest]) },
  })
  assert.equal(result.content[0].text, 'fixture inventory')
  assert.deepEqual(calls, ['root', [leaf, proof.readProofDigest]])
})

test('混合发布的具名 OpenAPI 读携带相对路径，路径变化时在请求前拒绝', async t => {
  const manager = await managerModule(t)
  const requests = []
  let endpoint, path = '/reports/{id}'
  endpoint = await serve(t, (request, response) => {
    response.setHeader('content-type', 'application/json')
    if (request.url === '/spec.json') return response.end(JSON.stringify({
      openapi: '3.0.0', servers: [{ url: endpoint }], paths: {
        [path]: { get: { operationId: 'read_report', parameters: [
          { name: 'id', in: 'path', required: true, schema: { type: 'string' } },
        ], responses: { 200: { description: 'OK' } } } },
      },
    }))
    requests.push([request.method, request.url])
    response.end(JSON.stringify({ status: 'ready' }))
  })
  const servers = [
    { id: 'platform-compositions', enabled: true, platformComposition: true,
      publishedTools: [{ toolName: 'read_summary' }], tools: { mode: 'all', names: [] } },
    { id: 'reports', enabled: true, specUrl: `${endpoint}/spec.json`, tools: { mode: 'all', names: [] } },
  ]
  const groups = [{ id: 'report-files', members: [
    { serverId: 'platform-compositions', names: ['read_summary'] },
    { serverId: 'reports', names: ['read_report'], resourceTemplates: [`${endpoint}/reports/{id}`] },
  ] }]
  const { client } = await groupServer(t, manager, servers, groups, [], [], {
    platformClient: { listTools: async () => ({ tools: [{ name: 'read_summary', inputSchema: { type: 'object' } }] }) },
  })
  const http = await client(2)
  assert.equal(http.getServerCapabilities().resources, undefined)
  const listed = await http.listTools()
  const owner = 'io.deepseek.dsh/mcp-group-tool'
  assert.deepEqual(listed.tools.map(tool => tool.name).sort(), ['read_report', 'read_summary'])
  const selected = listed.tools.find(tool => tool.name === 'read_report')._meta[owner]
  assert.deepEqual(selected, { serverId: 'reports', kind: 'tool', sourceName: 'read_report',
    httpOperation: { method: 'GET', path: '/reports/{id}' } })
  assert.equal(listed.tools.find(tool => tool.name === 'read_summary')._meta[owner].httpOperation, undefined)
  const input = { name: 'read_report', arguments: { id: 'sample' }, _meta: { ...listed._meta, [owner]: selected } }
  assert.deepEqual(JSON.parse((await http.callTool(input)).content[0].text), { status: 'ready' })
  path = '/changed-reports/{id}'
  await assert.rejects(http.callTool(input), /读取工具合同已变化/)
  assert.deepEqual(requests, [['GET', '/reports/sample']])
})

test('业务 MCP 仅发布选中的具名工具，原有公开分组仍可读取资源', async t => {
  const manager = await managerModule(t)
  const calls = []
  let summaryPath = '/summary'
  let upstream
  upstream = await serve(t, (request, response) => {
    response.setHeader('content-type', 'application/json')
    if (request.url === '/spec.json') return response.end(JSON.stringify({ openapi: '3.0.0', servers: [{ url: upstream }], paths: {
      [summaryPath]: { get: { operationId: 'read_summary', responses: { 200: { description: 'OK' } } } },
      '/items/{id}': { get: { operationId: 'read_item', parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'integer' } }],
        responses: { 200: { description: 'OK' } } } },
      '/card': { get: { operationId: 'read_card', responses: { 200: { description: 'OK' } } } },
      '/format-title': { post: { operationId: 'format_title', responses: { 200: { description: 'OK' } } } },
    } }))
    calls.push(request.url)
    response.end(JSON.stringify({ path: request.url }))
  })
  const servers = [
    { id: 'catalog', enabled: true, specUrl: `${upstream}/spec.json`, tools: { mode: 'all', names: [] } },
    { id: 'replica', enabled: true, specUrl: `${upstream}/spec.json`, tools: { mode: 'all', names: [] } },
  ]
  const group = { id: 'fixture', members: [
    { serverId: 'catalog', names: ['read_summary', 'read_item', 'format_title'], resourceUris: [`${upstream}/summary`, `${upstream}/card`],
      resourceTemplates: [`${upstream}/items/{id}`] },
    { serverId: 'replica', names: [], resourceUris: [], resourceTemplates: [`${upstream}/items/{id}`] },
  ] }
  const authority = 'fixture-business-session'
  const authorized = []
  let allowRead = true
  let moveSource = false
  const { origin, token, client } = await groupServer(t, manager, servers, [group], [], [], {
    authorizeBusinessGroupTransport: (request, id) => id === group.id && request.headers.authorization === `Bearer ${authority}`,
    withBusinessGroupRequest: (_request, _method, run) => run(),
    authorizeBusinessGroupTool: (_request, _id, tool) => {
      if (Object.hasOwn(tool, 'arguments')) {
        authorized.push([tool.serverId, tool.operationId, tool.method, tool.httpOperation?.path, tool.arguments])
        if (moveSource) summaryPath = '/updated-summary'
      }
      return allowRead && tool.serverId === 'catalog' && ['read_summary', 'read_item', 'format_title'].includes(tool.operationId)
    },
  })
  const businessPath = `${origin}/mcp/business/groups/${group.id}/v2`
  const rpc = (url, credential, method, params = {}) => fetch(url, { method: 'POST', headers: {
    Authorization: `Bearer ${credential}`, accept: 'application/json, text/event-stream', 'content-type': 'application/json',
  }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) })
  assert.equal((await rpc(businessPath, token, 'initialize')).status, 401)
  assert.equal((await rpc(`${origin}/mcp/business/groups/other/v2`, authority, 'initialize')).status, 401)
  const business = new Client({ name: 'business-catalog-fixture', version: '1' })
  t.after(() => business.close())
  await business.connect(new StreamableHTTPClientTransport(new URL(businessPath), { requestInit: { headers: { Authorization: `Bearer ${authority}` } } }))
  assert.equal(business.getServerCapabilities().resources, undefined)
  const named = (await business.listTools()).tools
  assert.deepEqual(named.map(tool => tool.name).sort(), ['read_item', 'read_summary'])
  const summary = named.find(tool => tool.name === 'read_summary')
  assert.deepEqual(summary.inputSchema, { type: 'object', properties: {} })
  const item = named.find(tool => tool.name === 'read_item')
  assert.deepEqual(item.inputSchema.required, ['id'])
  assert.equal(item.inputSchema.properties.id.type, 'integer')
  assert.deepEqual(item._meta[manager.GROUP_TOOL_META_KEY], { serverId: 'catalog', kind: 'tool', sourceName: 'read_item',
    httpOperation: { method: 'GET', path: '/items/{id}' } })
  for (const [tool, args] of [[summary, {}], [item, { id: 7 }]]) {
    const reply = await business.callTool({ name: tool.name, arguments: args, _meta: tool._meta })
    assert.equal(reply.isError, false)
  }
  await assert.rejects(business.callTool({ name: 'read_item', arguments: { id: '7' } }))
  await assert.rejects(business.callTool({ name: 'read_card', arguments: {} }))
  await assert.rejects(business.callTool({ name: 'format_title', arguments: {} }))
  await assert.rejects(business.callTool({ name: 'catalog__read_item', arguments: { id: 7 } }))
  assert.deepEqual(authorized, [['catalog', 'read_summary', 'GET', '/summary', {}], ['catalog', 'read_item', 'GET', '/items/{id}', { id: 7 }]])
  allowRead = false
  assert.deepEqual((await business.listTools()).tools, [])
  await assert.rejects(business.callTool({ name: 'read_summary', arguments: {} }))
  allowRead = true
  summaryPath = '/updated-summary'
  const beforeDrift = authorized.length
  await assert.rejects(business.callTool({ name: summary.name, arguments: {}, _meta: summary._meta }), /读取工具合同已变化/)
  assert.equal(authorized.length, beforeDrift)
  summaryPath = '/summary'
  moveSource = true
  await assert.rejects(business.callTool({ name: 'read_summary', arguments: {} }))
  moveSource = false
  summaryPath = '/summary'
  for (const [method, params] of [['resources/list', {}], ['resources/templates/list', {}], ['resources/read', { uri: 'fixture:/card' }]]) {
    const hiddenResource = await rpc(businessPath, authority, method, params)
    const reply = await hiddenResource.text()
    const body = hiddenResource.headers.get('content-type').startsWith('text/event-stream')
      ? reply.split('\n').find(line => line.startsWith('data: ')).slice(6) : reply
    assert.equal(JSON.parse(body).error.code, -32601)
  }
  group.members[1].names.push('read_item')
  assert.deepEqual((await business.listTools()).tools.map(tool => tool.name), ['read_summary'])
  await assert.rejects(business.callTool({ name: 'read_item', arguments: { id: 7 } }))
  assert.deepEqual(calls, ['/summary', '/items/7'])
  const ordinary = await client(2)
  const card = (await ordinary.listResources()).resources.find(resource => resource.name === 'read_card')
  assert.ok(card)
  assert.equal((await ordinary.readResource({ uri: card.uri })).contents[0].text, '{"path":"/card"}')
})

test('v2 分组可选用端点摘要拒绝发现后换源，同名工具保留旧客户端兼容', async t => {
  const manager = await managerModule(t)
  const old = await fixtureMcp(t, 'first', []), next = await fixtureMcp(t, 'second', [])
  const servers = [{ id: 'catalog', enabled: true, url: old, tools: { mode: 'all', names: [] } }]
  const groups = [{ id: 'fixture', members: [{ serverId: 'catalog', names: ['echo'], resourceUris: ['fixture:/same'] }] }]
  const { context, client } = await groupServer(t, manager, servers, groups)
  const managerApi = context.mcpSessionManager
  const http = await client(2)
  const key = manager.GROUP_TARGET_META_KEY
  const endpointKey = 'io.deepseek.dsh/mcp-group-endpoint'
  const original = (await http.listTools())._meta
  assert.match(original[endpointKey]?.digest, /^[a-f0-9]{64}$/)
  assert.equal(original[key].endpointDigest, undefined)
  const localMeta = (await managerApi.listGroupTools('fixture', 2))._meta
  assert.deepEqual(localMeta[key], original[key])
  assert.deepEqual(localMeta[endpointKey], original[endpointKey])
  const { resources: [resource], _meta: originalResourceMeta } = await http.listResources()
  servers[0].url = next
  const current = (await http.listTools())._meta
  assert.deepEqual(current[key], original[key])
  assert.notEqual(current[endpointKey].digest, original[endpointKey].digest)
  const args = { value: 'sample' }
  const bind = meta => ({ ...meta, [key]: { ...meta[key], endpointDigest: meta[endpointKey].digest } })
  await assert.rejects(managerApi.callGroupTool('fixture', 2, 'echo', args, bind(original), {}), /目标已变化/)
  await assert.rejects(http.callTool({ name: 'echo', arguments: args, _meta: bind(original) }), /目标已变化/)
  assert.equal((await http.callTool({ name: 'echo', arguments: args, _meta: original })).content[0].text, 'second:sample')
  assert.equal((await http.readResource({ uri: resource.uri, _meta: { ...original, ...originalResourceMeta } })).contents[0].text, 'second')
  assert.equal((await managerApi.callGroupTool('fixture', 2, 'echo', args, bind(current), {})).content[0].text, 'second:sample')
})

test('缺少逐叶证明的组合仅保留普通发布，混合分组只保留已选工具', async t => {
  const manager = await managerModule(t), calls = [], compositionResources = [], ordinaryReads = []
  let compositionDiscovery = 0
  const platformQueries = ['get_composition_run', 'get_composition_artifact', 'get_composition_details', 'list_mcp_resources',
    'list_mcp_resource_templates', 'read_mcp_resource', 'list_compositions']
  const names = ['read_inventory', ...platformQueries, 'draft_inventory', 'unpublished_fixture']
  const unselected = 'read_unselected_inventory'
  const alias = 'legacy_details_view'
  const ordinaryCalls = [], inputSchema = { type: 'object' }
  const upstream = await fixtureMcp(t, 'resource', ordinaryReads, false, false, { calls: ordinaryCalls, tools: [
    { name: 'echo', inputSchema },
    { name: alias, inputSchema, _meta: { [manager.GROUP_TOOL_META_KEY]: { sourceName: 'get_composition_details' } } },
  ] })
  const fixed = { compositionId: 'inventory', versionId: '1'.repeat(64), contractDigest: '2'.repeat(64), expectedImplementationDigest: '3'.repeat(64) }
  const servers = [{ id: 'platform-compositions', serverName: 'compositions', enabled: true, platformComposition: true,
    publishedTools: ['read_inventory', unselected, ...platformQueries].map(toolName => ({ toolName })),
    publishedToolVersions: { read_inventory: fixed.versionId }, tools: { mode: 'all', names } },
    { id: 'manuals', enabled: true, url: upstream, tools: { mode: 'all', names: [] } }]
  const composition = { serverId: 'platform-compositions', names,
    resourceUris: ['fixture:/composition-only'], resourceTemplates: ['fixture:/composition-only/{id}'] }
  const groups = [{ id: 'inventory', members: [composition] }, { id: 'mixed-inventory', members: [composition,
    { serverId: 'manuals', names: ['echo', alias, ...platformQueries], resourceUris: ['fixture:/same'] }] }]
  const { origin, context, token, client } = await groupServer(t, manager, servers, groups, [], [], {
    platformClient: {
      listTools: async page => { compositionDiscovery++; return { tools: (page?.cursor ? [names[0], unselected] : names.slice(1)).map(name => ({ name, inputSchema: { type: 'object' },
        ...([names[0], unselected].includes(name) ? { annotations: { readOnlyHint: true }, _meta: { harness: fixed } } : {}),
        ...(name === 'draft_inventory' ? { _meta: { harness: { draft: true } } } : {}) })), ...(page?.cursor ? {} : { nextCursor: 'published' }) } },
      callTool: async ({ name }) => { calls.push(name); return { content: [{ type: 'text', text: 'read fixture' }] } },
      listResources: async () => { compositionResources.push('list'); return { resources: [{ name: 'composition_resource', uri: composition.resourceUris[0] }] } },
      listResourceTemplates: async () => { compositionResources.push('templates'); return { resourceTemplates: [{ name: 'composition_template', uriTemplate: composition.resourceTemplates[0] }] } },
      readResource: async ({ uri }) => { compositionResources.push('read'); return { contents: [{ uri, text: 'composition resource' }] } },
    },
    authorizeBusinessGroupTransport: request => request.headers.authorization === 'Bearer fixture-identity',
    withBusinessGroupRequest: (_request, _method, run) => run(),
    authorizeBusinessGroupTool: () => true,
  })
  const business = new Client({ name: 'business-composition-fixture', version: '1' })
  t.after(() => business.close())
  await business.connect(new StreamableHTTPClientTransport(new URL('/mcp/business/groups/inventory/v2', origin),
    { requestInit: { headers: { Authorization: 'Bearer fixture-identity' } } }))
  const businessTools = (await business.listTools()).tools
  assert.deepEqual(businessTools, [])
  await assert.rejects(business.callTool({ name: 'read_inventory', arguments: {} }), /逐叶只读范围/)
  for (const name of names.slice(1)) await assert.rejects(business.callTool({ name, arguments: {} }))
  assert.equal(compositionDiscovery, 0)
  assert.deepEqual(calls, [])
  const ordinary = await client(2)
  assert.equal(ordinary.getServerCapabilities().resources, undefined)
  const unavailable = [...names.slice(1), unselected, 'composition_resource', 'composition_template']
  const local = context.mcpSessionManager
  for (const [version, allowed, qualify] of [[1, 'mcp__compositions__read_inventory', name => `mcp__compositions__${name}`],
    [2, 'read_inventory', name => name]]) {
    assert.deepEqual((await local.listGroupTools('inventory', version)).tools.map(item => item.name), [allowed])
    for (const name of unavailable) await assert.rejects(local.callGroupTool('inventory', version, qualify(name), {}, undefined, {}))
  }
  assert.deepEqual((await ordinary.listTools()).tools.map(tool => tool.name), ['read_inventory'])
  assert.equal((await ordinary.callTool({ name: 'read_inventory', arguments: {} })).content[0].text, 'read fixture')
  for (const name of unavailable) {
    await assert.rejects(ordinary.callTool({ name, arguments: {} }))
    await assert.rejects(ordinary.callTool({ name: `platform-compositions__${name}`, arguments: {} }))
  }
  const v1 = await client(1)
  assert.deepEqual((await v1.listTools()).tools.map(tool => tool.name), ['mcp__compositions__read_inventory'])
  for (const name of platformQueries) await assert.rejects(v1.callTool({ name: `mcp__compositions__${name}`, arguments: {} }))
  for (const id of ['inventory', 'mixed-inventory']) {
    for (const method of ['resources/list', 'resources/templates/list', 'resources/read']) {
      const denied = await fetch(`${origin}/mcp/groups/${id}/v2`, { method: 'POST', headers: {
        Authorization: `Bearer ${token}`, accept: 'application/json, text/event-stream', 'content-type': 'application/json',
      }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params: { uri: 'fixture:/same' } }) })
      assert.match(await denied.text(), /"code":\s*-32601/)
    }
  }
  const mixed = new Client({ name: 'mixed-composition-fixture', version: '1' })
  t.after(() => mixed.close())
  await mixed.connect(new StreamableHTTPClientTransport(new URL('/mcp/groups/mixed-inventory/v2', origin),
    { requestInit: { headers: { Authorization: `Bearer ${token}` } } }))
  assert.equal(mixed.getServerCapabilities().resources, undefined)
  const mixedTools = (await mixed.listTools()).tools
  assert.deepEqual(mixedTools.map(tool => tool.name).sort(), ['echo', 'read_inventory'])
  assert.deepEqual((await local.listGroupTools('mixed-inventory', 2)).tools.map(tool => tool.name).sort(), ['echo', 'read_inventory'])
  const mixedV1 = new Client({ name: 'mixed-composition-legacy-fixture', version: '1' })
  t.after(() => mixedV1.close())
  await mixedV1.connect(new StreamableHTTPClientTransport(new URL('/mcp/groups/mixed-inventory', origin),
    { requestInit: { headers: { Authorization: `Bearer ${token}` } } }))
  const legacyTools = ['mcp__compositions__read_inventory', 'mcp__manuals__echo']
  assert.deepEqual((await mixedV1.listTools()).tools.map(tool => tool.name).sort(), legacyTools)
  assert.deepEqual((await local.listGroupTools('mixed-inventory', 1)).tools.map(tool => tool.name).sort(), legacyTools)
  const legacyAlias = `mcp__manuals__${alias}`
  await assert.rejects(mixedV1.callTool({ name: legacyAlias, arguments: {} }))
  await assert.rejects(local.callGroupTool('mixed-inventory', 1, legacyAlias, {}, undefined, {}))
  assert.equal((await mixedV1.callTool({ name: 'mcp__manuals__echo', arguments: { value: 'legacy' } })).content[0].text, 'resource:legacy')
  assert.equal((await mixed.callTool({ name: 'echo', arguments: { value: 'fixture' } })).content[0].text, 'resource:fixture')
  assert.equal(mixedTools.find(tool => tool.name === 'read_inventory')._meta[manager.GROUP_TOOL_META_KEY].compositionOnly, undefined)
  const resourceAlias = `manuals__resource_same_${createHash('sha256').update('r\0fixture:/same').digest('hex').slice(0, 12)}`
  for (const name of [...unavailable, 'same', resourceAlias, alias, `manuals__${alias}`]) {
    await assert.rejects(mixed.callTool({ name, arguments: {} }))
    await assert.rejects(local.callGroupTool('mixed-inventory', 2, name, {}, undefined, {}))
  }
  assert.deepEqual(compositionResources, [], '目录与调用都不得访问组合来源的资源接口')
  assert.deepEqual(ordinaryReads, [])
  assert.deepEqual(ordinaryCalls.map(item => item.name), ['echo', 'echo'])
  assert.deepEqual(calls, ['read_inventory'])
})

test('签发的原生业务组保留普通读工具，拒绝只有固定版本与只读提示的组合和管理接口', async t => {
  const manager = await managerModule(t), calls = [], forwarded = []
  const inputSchema = { type: 'object' }
  const fixed = { compositionId: 'sample', versionId: '1'.repeat(64), contractDigest: '2'.repeat(64), expectedImplementationDigest: '3'.repeat(64) }
  const platformTools = [
    { name: 'read_sample', inputSchema, annotations: { readOnlyHint: true }, _meta: { harness: fixed } },
    { name: 'no_version', inputSchema, annotations: { readOnlyHint: true } },
    { name: 'different_version', inputSchema, annotations: { readOnlyHint: true }, _meta: { harness: { ...fixed, versionId: '6'.repeat(64) } } },
    { name: 'unconfirmed_effect', inputSchema, annotations: { readOnlyHint: false }, _meta: { harness: fixed } },
  ]
  const auxiliaryTools = [{ name: 'read_status', inputSchema }, { name: 'list_mcp_resources', inputSchema }, { name: 'legacy_details_view', inputSchema,
    _meta: { [manager.GROUP_TOOL_META_KEY]: { sourceName: 'legacy__get_composition_details' } } }, { name: 'read_composition_proxy', inputSchema,
    annotations: { readOnlyHint: true }, _meta: { harness: fixed, [manager.GROUP_TOOL_META_KEY]: { serverId: 'platform-compositions', sourceName: 'read_sample' } } }]
  const upstream = await fixtureMcp(t, 'alias-fixture', [], false, false, { tools: auxiliaryTools, calls: forwarded })
  const catalog = { compositions: platformTools.map(tool => ({ publishedVersionId: fixed.versionId,
    published: { toolName: tool.name, implementation: fixed.expectedImplementationDigest } })) }
  const servers = [publishedCompositionService(catalog), { id: 'aux', enabled: true, url: upstream, tools: { mode: 'all', names: [] } }]
  const groups = [{ id: 'native-version', members: [{ serverId: 'platform-compositions', names: platformTools.map(tool => tool.name) },
    { serverId: 'aux', names: auxiliaryTools.map(tool => tool.name) }] }]
  let authorizedDigest
  const { origin, context } = await groupServer(t, manager, servers, groups, [], [], {
    platformClient: { listTools: async () => ({ tools: platformTools }), callTool: async request => {
      calls.push(request); return { content: [{ type: 'text', text: 'readonly fixture' }] }
    } },
    authorizeBusinessGroupTransport: (request, _group, digest) => request.headers.authorization === 'Bearer fixture-native-version' && digest === authorizedDigest,
    withBusinessGroupRequest: (_request, _method, run) => run(), authorizeBusinessGroupTool: () => true,
  })
  const current = () => context.mcpSessionManager.currentGroup('native-version', 2)
  authorizedDigest = current().businessTargetDigest ?? current().targetDigest
  const url = new URL('/mcp/business/groups/native-version/v2', origin)
  const headers = { Authorization: 'Bearer fixture-native-version', accept: 'application/json, text/event-stream', 'content-type': 'application/json' }
  const native = new Client({ name: 'native-version-fixture', version: '1' })
  t.after(() => native.close())
  await native.connect(new StreamableHTTPClientTransport(url, { requestInit: { headers } }))
  assert.equal(native.getServerCapabilities().resources, undefined)
  assert.deepEqual((await native.listTools()).tools.map(item => item.name), ['read_status'])
  for (const { name } of [...platformTools, ...auxiliaryTools.slice(1)]) await assert.rejects(native.callTool({ name, arguments: {} }))
  assert.equal((await native.callTool({ name: 'read_status', arguments: { value: 'available' } })).content[0].text, 'alias-fixture:available')
  assert.deepEqual(calls, [])
  assert.deepEqual(forwarded.map(item => item.name), ['read_status'])

  const groupDigest = current().targetDigest
  catalog.compositions[0].publishedVersionId = '5'.repeat(64)
  catalog.compositions[0].published = { ...catalog.compositions[0].published, implementation: '4'.repeat(64) }
  servers[0] = publishedCompositionService(catalog)
  platformTools[0]._meta.harness = { ...fixed, versionId: '5'.repeat(64), expectedImplementationDigest: '4'.repeat(64) }
  assert.equal(current().targetDigest, groupDigest)
  const refused = await fetch(url, { method: 'POST', headers, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call',
    params: { name: 'read_sample', arguments: {} } }) })
  assert.equal(refused.status, 401)
  assert.deepEqual(calls, [])
})

test('原生业务组在工具重新发现后撤权时不向上游派发', async t => {
  const manager = await managerModule(t), calls = [], authorizationInputs = []
  const tool = { name: 'read_inventory', inputSchema: { type: 'object' } }
  let discoveries = 0, revokeAt = Infinity, allowed = true
  const upstream = await fixtureMcp(t, 'fixture-inventory', [], false, false, { tools: [tool], calls,
    onList() { if (++discoveries === revokeAt) allowed = false } })
  const servers = [{ id: 'inventory', enabled: true, url: upstream, tools: { mode: 'all', names: [] } }]
  const groups = [{ id: 'inventory', members: [{ serverId: 'inventory', names: [tool.name] }] }]
  const authorization = 'Bearer fixture-inventory'
  const { origin, context } = await groupServer(t, manager, servers, groups, [], [], {
    authorizeBusinessGroupTransport: request => request.headers.authorization === authorization,
    withBusinessGroupRequest: (_request, _method, run) => run(),
    authorizeBusinessGroupTool: (_request, _id, operation) => {
      authorizationInputs.push(structuredClone(operation))
      return allowed && operation.operationId === tool.name
    },
  })
  const client = new Client({ name: 'inventory-authorization-fixture', version: '1' })
  t.after(() => client.close())
  await client.connect(new StreamableHTTPClientTransport(new URL('/mcp/business/groups/inventory/v2', origin),
    { requestInit: { headers: { Authorization: authorization } } }))
  const request = { name: tool.name, arguments: { value: 'confirmed' } }
  const { tools: listed } = await client.listTools()
  assert.deepEqual(listed.map(item => item.name), [tool.name])
  assert.equal(Object.hasOwn(listed[0], 'publication'), false)
  const before = discoveries
  const result = await client.callTool(request)
  assert.equal(result.content[0].text, 'fixture-inventory:confirmed')
  const current = context.mcpSessionManager.currentGroup('inventory', 2)
  const publication = { groupId: 'inventory', targetDigest: current.businessTargetDigest ?? current.targetDigest, endpointDigest: current.endpointDigest }
  const discovered = { serverId: 'inventory', operationId: tool.name, method: 'TOOLS/CALL',
    schemaDigest: createHash('sha256').update(JSON.stringify(tool.inputSchema)).digest('hex'), inputSchema: tool.inputSchema,
    httpOperation: undefined, publication }
  const admitted = { ...discovered, arguments: request.arguments }
  assert.deepEqual(authorizationInputs, [discovered, admitted, admitted])
  const discoveriesPerCall = discoveries - before
  assert.ok(discoveriesPerCall >= 2)
  revokeAt = discoveries + discoveriesPerCall
  await assert.rejects(client.callTool(request), /工具调用未获授权/)
  assert.equal(allowed, false)
  assert.deepEqual(calls.map(({ name }) => name), [tool.name])
})

test('原生业务组发现派发期间换源时拒绝旧端点的结果', { timeout: 15_000 }, async t => {
  const manager = await managerModule(t), calls = [], replacementCalls = []
  const tool = { name: 'read_inventory', inputSchema: { type: 'object' } }
  const entered = Promise.withResolvers(), release = Promise.withResolvers()
  t.after(() => release.resolve())
  const first = await fixtureMcp(t, 'original-inventory', [], false, false, { tools: [tool], calls,
    beforeReply() { entered.resolve(); return release.promise } })
  const replacement = await fixtureMcp(t, 'replacement-inventory', [], false, false, { tools: [tool], calls: replacementCalls })
  const servers = [{ id: 'inventory', enabled: true, url: first, tools: { mode: 'all', names: [] } }]
  const groups = [{ id: 'inventory', members: [{ serverId: 'inventory', names: [tool.name] }] }]
  const { origin, context } = await groupServer(t, manager, servers, groups, [], [], {
    authorizeBusinessGroupTransport: request => request.headers.authorization === 'Bearer fixture-inventory',
    withBusinessGroupRequest: (_request, _method, run) => run(),
    authorizeBusinessGroupTool: (_request, _id, operation) => operation.operationId === tool.name,
  })
  const current = () => context.mcpSessionManager.currentGroup('inventory', 2)
  const original = current()
  const client = new Client({ name: 'inventory-endpoint-fixture', version: '1' })
  t.after(() => client.close())
  await client.connect(new StreamableHTTPClientTransport(new URL('/mcp/business/groups/inventory/v2', origin),
    { requestInit: { headers: { Authorization: 'Bearer fixture-inventory' } } }))
  const rejected = assert.rejects(client.callTool({ name: tool.name, arguments: { value: 'old-result' } }), /业务 MCP 发布或上游端点已变化/)
  await Promise.race([entered.promise, rejected.then(() => assert.fail('旧端点尚未开始调用就返回错误'))])
  servers[0].url = replacement
  assert.equal(current().targetDigest, original.targetDigest)
  assert.notEqual(current().endpointDigest, original.endpointDigest)
  release.resolve()
  await rejected
  assert.equal(calls.length, 1)
  assert.deepEqual(replacementCalls, [])
})

test('平台公开目录在冷启动和重复列举时均不访问上游', async t => {
  const manager = await managerModule(t)
  let upstreamRequests = 0
  let hang = true
  const upstream = await serve(t, (request, response) => {
    upstreamRequests++
    assert.equal(request.url, '/spec')
    if (!hang) response.writeHead(503).end()
  })
  const address = `${upstream}/incidents{?id}`
  const servers = [
    { id: 'native', enabled: true, url: upstream, tools: { mode: 'all', names: [] } },
    { id: 'soc', enabled: true, specUrl: `${upstream}/spec`, tools: { mode: 'all', names: [] } },
    { id: 'new', enabled: true, url: upstream, tools: { mode: 'all', names: [] } },
  ]
  const groups = [{ id: 'snapshot', members: [
    { serverId: 'native', names: ['echo'], resourceUris: [], resourceTemplates: [] },
    { serverId: 'soc', names: [], resourceUris: [], resourceTemplates: [address] },
    { serverId: 'new', names: ['unverified'], resourceUris: [], resourceTemplates: [] },
  ] }]
  const echo = { name: 'echo', inputSchema: { type: 'object' } }
  const template = { name: 'pending_incidents', uriTemplate: address,
    inputSchema: { type: 'object', properties: { id: { type: 'string' } } },
    httpOperation: { method: 'GET', path: '/incidents' } }
  const { client, origin, token } = await groupServer(t, manager, servers, groups, [], [], {
    platformPublishedCatalog: async server => ({
      tools: server.id === 'native' ? [echo] : [],
      resources: [], resourceTemplates: server.id === 'soc' ? [template] : [],
      issue: server.id === 'new' ? 'stage=catalog state=pending' : server.id === 'soc' ? 'stage=specification state=unreachable' : undefined,
    }),
  })
  const source = new Client({ name: 'catalog-source-test', version: '1' })
  t.after(() => source.close())
  await source.connect(new StreamableHTTPClientTransport(new URL('/mcp/servers/soc/v2', origin), {
    requestInit: { headers: { Authorization: `Bearer ${token}` } },
  }))
  for (let attempt = 0; attempt < 2; attempt++) {
    const group = await client(2)
    const catalog = await group.listTools(undefined, { signal: AbortSignal.timeout(1500) })
    assert.deepEqual(catalog.tools.map(tool => tool.name).sort(), ['echo', 'pending_incidents'])
    assert.deepEqual(new Set(catalog._meta['io.deepseek.dsh/mcp-group-discovery'].unavailable),
      new Set(['new: stage=catalog state=pending', 'soc: stage=specification state=unreachable']))
    assert.equal((await group.listResourceTemplates(undefined, { signal: AbortSignal.timeout(1500) })).resourceTemplates.length, 1)
    assert.equal((await source.listResourceTemplates(undefined, { signal: AbortSignal.timeout(1500) })).resourceTemplates[0]?.uriTemplate, address)
  }
  assert.equal(upstreamRequests, 0)
  hang = false
  const group = await client(2)
  await assert.rejects(group.callTool({ name: 'pending_incidents', arguments: {} }), /读取接口规范失败.*HTTP 503/)
  assert.equal(upstreamRequests, 1)
})

test('原生 MCP 目录链路的编号跨发布入口到本机服务，超时和响应仅记录固定诊断字段', { timeout: 30_000 }, async t => {
  const manager = await managerModule(t, import.meta.resolve('@harness-engineering-platform/hep-mcp/client-http'))
  const traces = [], upstreamIds = []
  const credentials = 'fixture-private-authorization', errorText = 'fixture-private-timeout'
  let beforeList, redirectedOrigin, traceUpstream = true
  const handler = createMcpHandler(() => {
    const mcp = new McpServer({ name: 'readonly-fixture', version: '1' }, { capabilities: { tools: {} } })
    mcp.server.setRequestHandler('tools/list', async () => {
      await beforeList?.()
      return { tools: [{ name: 'sample_read', inputSchema: { type: 'object' } }] }
    })
    return mcp
  })
  t.after(() => handler.close())
  const upstream = await serve(t, (req, res) => {
    upstreamIds.push(req.headers[mcpRequestIdHeader])
    assert.equal(req.headers.authorization, credentials)
    if (redirectedOrigin) return res.writeHead(307, { Location: redirectedOrigin + '/mcp/' }).end()
    return toNodeHandler(handler)(req, res)
  })
  const servers = [{ id: 'fixture', enabled: true, url: upstream + '/mcp/', tools: { mode: 'all', names: [] },
    headers: [{ name: 'authorization', value: credentials }] }]
  const { origin, token } = await groupServer(t, manager, servers, [], [], [], {
    platformMcpObserver: diagnostic => traces.push(diagnostic),
    platformMcpLocalTransport: { ownsAddress: async host => traceUpstream && host === '127.0.0.1', fetch: serverFetch },
  })
  const url = origin + '/mcp/servers/fixture/v2'
  const catalog = signal => traceMcpCatalog({ id: 'fixture', url, platformGroup: true, platformSignal: signal,
    platformMcpObserver: diagnostic => traces.push(diagnostic), platformFetch: (input, init) => fetch(input, { ...init, redirect: 'error' }),
    headers: [{ name: 'Authorization', value: 'Bearer ' + token }] },
  selected => withHttpClient(selected, client => listCatalog(client, 'tools', signal)))
  assert.deepEqual((await catalog()).map(tool => tool.name), ['sample_read'])
  const published = traces.filter(item => item.location === 'publication')
  const upstreamRequests = traces.filter(item => item.location === 'upstream' && item.phase === 'http')
  assert.ok(published.some(item => item.status === 200 && item.result === 'ok'))
  assert.ok(upstreamRequests.some(item => item.status === 200))
  assert.ok(upstreamIds.length > 0)
  assert.equal(new Set([...traces.map(item => item.requestId), ...upstreamIds]).size, 1)
  assert.match(upstreamIds[0], /^[\da-f-]{36}$/)
  for (const phase of ['prepare', 'connect', 'tools/list', 'discovery']) {
    assert.ok(traces.some(item => item.location === 'runtime' && item.phase === phase && item.result === 'ok'))
    assert.ok(traces.some(item => item.location === 'upstream' && item.phase === phase && item.result === 'ok'))
  }
  assert.ok(traces.every(item => Number.isInteger(item.elapsedMs) && item.elapsedMs >= 0))

  const redirectedIds = []
  redirectedOrigin = await serve(t, (req, res) => {
    redirectedIds.push(req.headers[mcpRequestIdHeader])
    assert.equal(req.headers.authorization, undefined)
    return toNodeHandler(handler)(req, res)
  })
  assert.deepEqual((await catalog()).map(tool => tool.name), ['sample_read'])
  assert.ok(redirectedIds.length > 0 && redirectedIds.every(id => id === undefined))
  redirectedOrigin = undefined

  traceUpstream = false
  const externalStart = { traces: traces.length, requests: upstreamIds.length }
  assert.deepEqual((await catalog()).map(tool => tool.name), ['sample_read'])
  const externalRequests = upstreamIds.slice(externalStart.requests)
  assert.ok(externalRequests.length > 0 && externalRequests.every(id => id === undefined))
  assert.ok(!traces.slice(externalStart.traces).some(item => item.location === 'upstream'))
  traceUpstream = true

  let sharedListCalls = 0, listRequested, resumeShared
  const sharedStarted = new Promise(resolve => { listRequested = resolve })
  const sharedRelease = new Promise(resolve => { resumeShared = resolve })
  beforeList = async () => { sharedListCalls++; listRequested(); await sharedRelease }
  const printedBeforeFirst = traces.length
  const first = catalog()
  void first.catch(() => {})
  let follower
  try {
    await sharedStarted
    const firstId = traces.slice(printedBeforeFirst).find(item => item.location === 'runtime').requestId
    follower = catalog()
    void follower.catch(() => {})
    await waitFor(() => traces.some(item => item.phase === 'shared' && item.relatedRequestId === firstId && item.requestId !== firstId))
  } finally { resumeShared() }
  assert.deepEqual((await first).map(tool => tool.name), ['sample_read'])
  assert.deepEqual((await follower).map(tool => tool.name), ['sample_read'])
  assert.equal(sharedListCalls, 1)

  let listStarted, releaseList
  const started = new Promise(resolve => { listStarted = resolve })
  const release = new Promise(resolve => { releaseList = resolve })
  beforeList = async () => { listStarted(); await release }
  const controller = new AbortController()
  const pending = assert.rejects(catalog(controller.signal))
  try {
    await started
    controller.abort(new DOMException(errorText, 'TimeoutError'))
    await pending
    assert.ok(traces.some(item => item.location === 'runtime' && item.phase === 'tools/list' && item.result === 'timeout'))
    const recorded = JSON.stringify(traces)
    for (const privateText of [token, credentials, errorText, 'sample_read', origin, upstream]) assert.ok(!recorded.includes(privateText))
  } finally { releaseList() }
})

test('分组工具发现只装配一次执行配置，返回前重新核对当前目标', async t => {
  const manager = await managerModule(t)
  const servers = [{ id: 'source', enabled: true, url: await fixtureMcp(t, 'source', []), tools: { mode: 'all', names: [] } }]
  const groups = [{ id: 'discovery', members: [{ serverId: 'source', names: ['echo'] }] }]
  let reads = 0, bindings = 0
  const { client } = await groupServer(t, manager, servers, groups, [], [], {
    readConfiguration: () => { reads++; return { servers, groups, sharedToken: '0'.repeat(64) } },
    platformFetchForServer: () => { bindings++; return fetch },
  })
  const connection = await client(2)
  reads = 0; bindings = 0
  assert.deepEqual((await connection.listTools()).tools.map(item => item.name), ['echo'])
  assert.equal(reads, 2)
  assert.equal(bindings, 1)
})

test('分组 HTTP 路由在实例上下文内生成快照，草稿发现和调用同源且不泄露给其他实例', async t => {
  const manager = await managerModule(t)
  const root = await mkdtemp(join(tmpdir(), 'group-drafts-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const binding = { instanceId: 'acceptance', sourceDigest: 'a'.repeat(64) }
  const draft = { kind: 'workflow', engine: 'lfx', workflow: 'policy-change', toolName: 'policy_change', title: '测试编排', description: '离线夹具' }
  const catalog = { compositions: [{ id: draft.workflow, draft }] }
  const reference = { id: draft.workflow, definitionId: compositionVersionId(draft),
    versionId: 'b'.repeat(64), implementationDigest: 'c'.repeat(64) }
  saveDraftBinding(root, { ...binding, compositions: [reference] })
  assert.deepEqual(await readdir(join(root, '.tmp/work')), [])
  assert.deepEqual(await readdir(join(root, 'mcp/tests/bindings')), ['acceptance.json'])
  const inspect = () => inspectDraftBinding(root, catalog)
  const tools = () => inspect().compositions.map(item => ({ name: item.config.toolName, inputSchema: { type: 'object' } }))
  const raw = { id: 'raw', serverName: 'raw', enabled: true, url: await fixtureMcp(t, 'raw', []), tools: { mode: 'all', names: [] } }
  let legacyInvocations = 0
  const groups = [{ id: 'drafts', members: [{ serverId: 'platform-compositions', names: ['policy_change'] }, { serverId: 'raw', names: ['echo'] }] }]
  const { origin, token } = await groupServer(t, manager, [], groups, [], [], {
    servers: { get: () => [{ id: 'platform-compositions', serverName: 'compositions', enabled: true,
      draftBindingError: inspect().error,
      platformComposition: true, publishedTools: tools().map(item => ({ toolName: item.name })), tools: { mode: 'selected', names: tools().map(item => item.name) } }, raw] },
    platformClient: { listTools: async () => ({ tools: tools() }),
      callTool: async request => { assert.ok(tools().some(item => item.name === request.name)); return { content: [{ type: 'text', text: 'draft-ok' }] } } },
    exchangeWorkflow: () => { legacyInvocations++; return {} },
    withGroupTransport: (req, run) => withDraftInstance({ ...binding, instanceId: req.headers['x-test-instance'] || 'other' }, run),
  })
  const open = async instance => {
    const value = new Client({ name: 'draft-test', version: '1' }, { versionNegotiation: { mode: 'auto' } })
    await value.connect(new StreamableHTTPClientTransport(new URL('/mcp/groups/drafts/v2', origin), {
      requestInit: { headers: { Authorization: `Bearer ${token}`, 'X-Test-Instance': instance } },
    }))
    t.after(() => value.close())
    return value
  }
  const [selected, other] = await Promise.all([open('acceptance'), open('other')])
  const retiredMethod = (headers = {}) => fetch(new URL('/mcp/groups/drafts/v2', origin), {
    method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', ...headers },
    body: JSON.stringify({ jsonrpc: '2.0', id: 17, method: 'hep/workflow/exchange', params: {} }),
  })
  assert.equal((await retiredMethod()).status, 401)
  const retired = await retiredMethod({ Authorization: `Bearer ${token}` })
  const body = await retired.text()
  const reply = JSON.parse(body.split('\n').find(line => line.startsWith('data:'))?.slice(5) ?? body)
  assert.equal(reply.id, 17)
  assert.equal(reply.error.code, -32601)
  assert.equal(legacyInvocations, 0)
  assert.deepEqual((await selected.listTools()).tools.map(item => item.name), ['policy_change', 'echo'])
  assert.deepEqual((await other.listTools()).tools.map(item => item.name), ['echo'])
  assert.equal((await selected.callTool({ name: 'policy_change', arguments: {} })).content[0].text, 'draft-ok')
  await assert.rejects(other.callTool({ name: 'policy_change', arguments: {} }), /不属于当前 MCP 范围/)
  saveDraftBinding(root, { ...binding, sourceDigest: 'd'.repeat(64), compositions: [reference] })
  const stale = await selected.listTools()
  assert.deepEqual(stale.tools.map(item => item.name), ['echo'])
  assert.match(JSON.stringify(stale._meta), /来源不一致/)
  assert.equal((await selected.callTool({ name: 'echo', arguments: { value: 'still-available' } })).content[0].text, 'raw:still-available')
  assert.match(withDraftInstance(binding, inspect).error, /来源不一致/)
})

test('v2 分组名称与显示名解耦，资源代理隔离同 URI 来源并拒绝失效选择', async t => {
  const manager = await managerModule(t), reads = [], methods = []
  const first = await fixtureMcp(t, 'first', reads), second = await fixtureMcp(t, 'second', reads)
  const servers = [
    { id: 'alpha_id', serverName: 'DisplayOne', enabled: true, url: first, tools: { mode: 'all', names: [] } },
    { id: 'beta', serverName: 'DisplayTwo', enabled: true, url: second, tools: { mode: 'all', names: [] } },
  ]
  const groups = [{ id: 'ops', members: servers.map((server, index) => ({ serverId: server.id, names: index ? [] : ['echo'],
    resourceUris: ['fixture:/same', 'fixture:/missing'], resourceTemplates: ['fixture:/item/{id}{?q}'] })) }]
  const { origin, context, token, client, rpcRequests } = await groupServer(t, manager, servers, groups, methods)
  const paths = await (await fetch(`${origin}/api/mcp-manager`)).json()
  assert.equal(paths.groupPaths[0].v2Path, '/hep/mcp/groups/ops/v2')
  const forged = await fetch(`${origin}/mcp/groups/ops/v2`, { method: 'POST', headers: {
    Authorization: `Bearer ${token}`, 'X-Harness-Business-Signature': 'forged', 'content-type': 'application/json',
  }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }) })
  assert.equal(forged.status, 401, '签名无效不能回退到 Bearer')
  const v1 = await client(1), v2 = await client(2)
  assert.deepEqual((await v1.listTools()).tools.map(tool => tool.name), ['mcp__DisplayOne__echo'])
  const listed = await v2.listTools()
  assert.deepEqual(listed.tools.map(tool => tool.name), ['echo'])
  assert.deepEqual(listed.tools[0]._meta[manager.GROUP_TOOL_META_KEY], { serverId: 'alpha_id', kind: 'tool', sourceName: 'echo' })
  assert.ok(listed._meta[manager.GROUP_DISCOVERY_META_KEY].unavailable.some(value => value.includes('工具名冲突：same')))
  assert.equal(listed.tools.length, 1)
  const digest = context.mcpSessionManager.currentGroup('ops', 2).targetDigest
  assert.equal(listed._meta['io.deepseek.dsh/mcp-group-target'].digest, digest)
  const endpointDigest = context.mcpSessionManager.currentGroup('ops', 2).endpointDigest
  const endpointKey = 'io.deepseek.dsh/mcp-group-endpoint'
  assert.deepEqual(listed._meta[endpointKey], { digest: endpointDigest })
  assert.equal((await v2.callTool({ name: 'alpha_0id__echo', arguments: { value: 'ok' },
    _meta: { 'io.deepseek.dsh/mcp-group-target': { digest } } })).content[0].text, 'first:ok')
  const resourceList = await v2.listResources()
  assert.deepEqual(resourceList._meta['io.deepseek.dsh/mcp-group-target'], { digest, version: 2 })
  assert.equal(resourceList._meta[endpointKey], undefined)
  const resources = resourceList.resources
  assert.equal(resources.length, 2)
  assert.notEqual(resources[0].uri, resources[1].uri)
  assert.equal(resources[0].uri.startsWith('mcp-group:/ops/alpha_id/r/'), true)
  assert.equal((await v2.readResource({ uri: resources[1].uri })).contents[0].text, 'second')
  const templateList = await v2.listResourceTemplates()
  assert.deepEqual(templateList._meta['io.deepseek.dsh/mcp-group-target'], { digest, version: 2 })
  assert.equal(templateList._meta[endpointKey], undefined)
  const templates = templateList.resourceTemplates
  assert.equal(templates.length, 2)
  const proxy = new UriTemplate(templates[0].uriTemplate).expand({ id: 'host/1', q: 'a,b' })
  assert.equal((await v2.readResource({ uri: proxy })).contents[0].uri, proxy)
  assert.deepEqual(reads.at(-1), { id: 'first', uri: 'fixture:/item/host%2F1?q=a%2Cb' })
  const arrayProxy = new UriTemplate(templates[0].uriTemplate).expand({ id: 'host', q: ['a', 'b'] })
  await v2.readResource({ uri: arrayProxy })
  assert.deepEqual(reads.at(-1), { id: 'first', uri: 'fixture:/item/host?q=a,b' })
  await assert.rejects(v2.readResource({ uri: new UriTemplate(templates[0].uriTemplate).expand({ q: 'missing-id' }) }))
  await assert.rejects(v2.readResource({ uri: 'mcp-group:/wrong/alpha_id/r/' + Buffer.from('fixture:/same').toString('base64url') }))
  await assert.rejects(v2.readResource({ uri: 'mcp-group:/ops/alpha_id/r/' + Buffer.from('fixture:/missing').toString('base64url') }))
  assert.deepEqual(methods.slice(0, 5), ['tools/list', 'tools/call', 'resources/list', 'resources/read', 'resources/templates/list'])
  assert.deepEqual(rpcRequests.slice(0, 5).map(request => request.method), methods.slice(0, 5))
  assert.equal(rpcRequests[1].params.name, 'alpha_0id__echo')
  assert.equal(rpcRequests[3].params.uri, resources[1].uri)
  const before = digest, old = context.mcpSessionManager.currentGroup('ops').targetDigest
  servers[0].serverName = 'Renamed'
  assert.equal(context.mcpSessionManager.currentGroup('ops', 2).targetDigest, before)
  assert.notEqual(context.mcpSessionManager.currentGroup('ops').targetDigest, old)
})

test('v2 分组保留可达来源，标出不可达来源；平台可关闭管理 Agent 自动装载', async t => {
  const manager = await managerModule(t), reads = []
  const healthy = await fixtureMcp(t, 'healthy', reads)
  const servers = [
    { id: 'healthy', enabled: true, url: healthy, tools: { mode: 'all', names: [] } },
    { id: 'unreachable', enabled: true, url: 'http://127.0.0.1:1/mcp', tools: { mode: 'all', names: [] } },
  ]
  const groups = [{ id: 'mixed', members: servers.map((server, index) => ({ serverId: server.id, names: index ? ['offline_tool'] : ['echo'] })) }]
  const { client } = await groupServer(t, manager, servers, groups)
  const v2 = await client(2)
  const listed = await v2.listTools()
  assert.deepEqual(listed.tools.map(tool => tool.name), ['echo'])
  assert.deepEqual(listed._meta[manager.GROUP_DISCOVERY_META_KEY], { unavailable: ['unreachable'] })
  const events = []
  const ctx = { effect: callback => callback(), webServer: { register: () => () => {}, publicPath: path => path },
    connection: { admit: () => ({ peer: { principal: { kind: 'owner' } } }) }, on: name => events.push(name), provide() {} }
  manager.apply(ctx, { servers: { get: () => servers }, groups: { get: () => groups },
    sharedToken: { get: () => '0'.repeat(64) }, autoMountServers: false })
  assert.equal(events.includes('agent/created'), false)
  const defaultEvents = []
  manager.apply({ ...ctx, on: name => defaultEvents.push(name) }, { servers: { get: () => servers },
    groups: { get: () => groups }, sharedToken: { get: () => '0'.repeat(64) } })
  assert.equal(defaultEvents.includes('agent/created'), true)
})

test('v2 拒绝跨来源、上游重复和旧名冲突，离线来源不让出名称且不影响其他工具', async t => {
  const manager = await managerModule(t), reads = [], state = {}
  const first = await fixtureMcp(t, 'first', reads, false, true)
  const second = await fixtureMcp(t, 'second', reads, false, false, state)
  const third = await fixtureMcp(t, 'third', reads, false, false, { tools: [
    { name: 'same', inputSchema: { type: 'object' } },
    { name: 'first__echo', inputSchema: { type: 'object' } },
    { name: 'healthy', inputSchema: { type: 'object' } },
  ] })
  const servers = [first, second, third].map((url, index) => ({ id: ['first', 'second', 'third'][index],
    enabled: true, url, tools: { mode: 'all', names: [] } }))
  const groups = [{ id: 'conflicts', members: [
    { serverId: 'first', names: ['echo'] },
    { serverId: 'second', names: ['echo'], resourceUris: ['fixture:/same'] },
    { serverId: 'third', names: ['same', 'first__echo', 'healthy'] },
  ] }]
  const { client } = await groupServer(t, manager, servers, groups)
  const v2 = await client(2)
  state.offline = true
  await assert.rejects(v2.callTool({ name: 'healthy', arguments: {} }), /资源名称尚未发现/)
  state.offline = false
  await assert.rejects(v2.callTool({ name: 'same', arguments: {} }), /冲突/)
  assert.equal((await v2.callTool({ name: 'healthy', arguments: { value: 'cold' } })).content[0].text, 'third:cold')
  assert.deepEqual((await v2.listTools()).tools.map(tool => tool.name), ['healthy'])
  for (const name of ['echo', 'same', 'first__echo', 'second__echo']) {
    await assert.rejects(v2.callTool({ name, arguments: {} }), /冲突/)
  }
  state.offline = true
  assert.deepEqual((await v2.listTools()).tools.map(tool => tool.name), ['healthy'])
  await assert.rejects(v2.callTool({ name: 'same', arguments: {} }), /冲突/)
  assert.equal((await v2.callTool({ name: 'healthy', arguments: { value: 'ok' } })).content[0].text, 'third:ok')
  groups[0].members = [{ serverId: 'third', names: ['same', 'healthy'] }]
  assert.deepEqual((await v2.listTools()).tools.map(tool => tool.name), ['same', 'healthy'])
  assert.equal(reads.length, 0)
})

test('业务 Session 跳过连接、鉴权和规范发现失败的 MCP 来源，仍校验本地配置', async t => {
  const manager = await managerModule(t)
  const duplicate = await fixtureMcp(t, 'duplicate', [], false, true)
  const [{ Context }, { ToolRuntime }, { apply: applyNativeToolExecutor }, { createScope }, { SystemPrompt }] = await Promise.all([
    '@deepseek-ai/cordis', '@deepseek-ai/dsh-tools', '@deepseek-ai/dsh-tool-registry-native', '@deepseek-ai/dsh-scope', '@deepseek-ai/dsh-system-prompt',
  ].map(name => runtimeModule(name)))
  const healthy = await serve(t, (req, res) => res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({
    openapi: '3.0.0', info: { title: 'healthy', version: '1' }, paths: {
      '/echo': { get: { operationId: 'echo', responses: { 200: { description: 'ok' } } } },
    },
  })))
  const pendingSlowReplies = new Set()
  let releaseSlowReplies = false
  const hanging = await serve(t, (_req, res) => {
    if (releaseSlowReplies) return res.writeHead(503).end()
    pendingSlowReplies.add(res)
    res.once('close', () => pendingSlowReplies.delete(res))
  })
  const reserved = createServer()
  await new Promise(resolve => reserved.listen(0, '127.0.0.1', resolve))
  const port = reserved.address().port
  await new Promise(resolve => reserved.close(resolve))
  let mode = 'healthy'
  const recovering = createServer((_req, res) => mode === 'unauthorized' ? res.writeHead(401).end() :
    res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(
    mode === 'invalid' ? { openapi: '3.0.0' } : { openapi: '3.0.0', info: { title: 'recovering', version: '1' },
      paths: { '/echo': { get: { operationId: 'echo', responses: { 200: { description: 'ok' } } } } } },
  )))
  t.after(async () => { if (recovering.listening) { recovering.closeAllConnections(); await new Promise(resolve => recovering.close(resolve)) } })
  const servers = [
    { id: 'healthy', serverName: 'Healthy', enabled: true, specUrl: `${healthy}/openapi.json`, tools: { mode: 'all', names: [] } },
    { id: 'recovering', serverName: 'Recovering', enabled: true, specUrl: `http://127.0.0.1:${port}/openapi.json`,
      tools: { mode: 'all', names: [] } },
    { id: 'hanging', serverName: 'Hanging', enabled: true, url: hanging, platformTimeoutMs: 10_000,
      tools: { mode: 'all', names: [] } },
    { id: 'hanging-api', serverName: 'HangingApi', enabled: true, specUrl: `${hanging}/openapi.json`, platformTimeoutMs: 10_000,
      tools: { mode: 'all', names: [] } },
    { id: 'duplicate', serverName: 'Duplicate', enabled: true, url: duplicate, tools: { mode: 'all', names: [] } },
  ]
  const ctx = new Context(), scopes = new Set(), transitions = []
  const services = ctx.plugin({ name: 'mcp-mount-test-services', apply(inner) {
    inner.provide('webServer', { register: () => () => {}, publicPath: path => path })
    inner.provide('connection', { admit: () => ({ peer: { principal: { kind: 'owner' } } }) })
    new SystemPrompt(inner, SystemPrompt.Config({}))
    new ToolRuntime(inner); applyNativeToolExecutor(inner)
  } })
  await services
  const loaded = ctx.plugin({ name: 'mcp-mount-test', inject: ['webServer', 'connection', 'tools'], apply(inner) {
    manager.apply(inner, { servers: { get: () => servers }, groups: { get: () => [] },
      sharedToken: { get: () => '' }, withToolContext: (_execution, run) => run(),
      onManagedTool: (name, registered) => transitions.push([name, registered]) })
  } })
  await loaded
  t.after(async () => {
    for (const scope of scopes) await scope.dispose()
    await loaded.dispose()
    await services.dispose()
    await ctx.fiber.dispose()
  })
  async function session(id, parent = {}) {
    const agent = { id, session: { id } }
    const scope = createScope(ctx, agent, { parent })
    agent.ctx = scope.ctx
    scopes.add(scope)
    await ctx.serial('agent/created', { agent })
    return { agent, scope }
  }
  const parent = {}
  const [first] = await Promise.all([session('offline', parent), waitFor(() => pendingSlowReplies.size >= 2)])
  await waitFor(() => ctx.tools.get('mcp__Healthy__echo', first.agent))
  assert.ok(pendingSlowReplies.size >= 2, '慢来源仍在等待时，Session 应已创建且健康工具已注册')
  assert.equal(ctx.tools.get('mcp__Hanging__echo', first.agent), undefined,
    '仍在发现的来源不能注册工具')
  releaseSlowReplies = true
  for (const response of pendingSlowReplies) response.writeHead(503).end()
  await waitFor(() => transitions.some(([name, active]) => name === 'mcp__Duplicate__echo' && !active))
  assert.ok(ctx.tools.get('mcp__Healthy__echo', first.agent), '可达来源照常注册')
  assert.equal(ctx.tools.get('mcp__Recovering__echo', first.agent), undefined, '不可达来源不得注册工具')
  assert.equal(ctx.tools.get('mcp__Hanging__echo', first.agent), undefined)
  assert.equal(ctx.tools.get('mcp__HangingApi__echo', first.agent), undefined)
  assert.equal(ctx.tools.get('mcp__Duplicate__echo', first.agent), undefined, '部分注册成功的坏来源必须回滚')
  assert.equal(ctx.mcpSessionManager.resolveTool('recovering', 'echo'), undefined)
  assert.equal(ctx.mcpSessionManager.resolveTool('duplicate', 'echo'), undefined)
  const original = { ...servers[0] }
  const updatedState = { calls: [] }, updated = await fixtureMcp(t, 'updated', [], false, false, updatedState)
  delete servers[0].specUrl
  servers[0].url = updated
  const existingTool = ctx.tools.get('mcp__Healthy__echo', first.agent)
  assert.equal((await existingTool.execute({ value: 'current' }, {})).content[0].text, 'updated:current',
    '同一 Session 的现有工具使用当前地址')
  const updatedPort = updatedState.server.address().port
  updatedState.server.closeAllConnections()
  await new Promise(resolve => updatedState.server.close(resolve))
  await assert.rejects(existingTool.execute({ value: 'offline' }, {}), /fetch|connect|closed|socket|ECONN|HTTP|disconnected/i)
  assert.equal(updatedState.calls.length, 1)
  await new Promise(resolve => updatedState.server.listen(updatedPort, '127.0.0.1', resolve))
  assert.equal((await existingTool.execute({ value: 'recovered' }, {})).content[0].text, 'updated:recovered',
    '上游恢复后同一 Session 的已注册工具可再次调用')
  const aborted = new AbortController(); aborted.abort()
  await assert.rejects(existingTool.execute({ value: 'cancelled' }, { signal: aborted.signal }), /abort/i)
  assert.equal(updatedState.calls.length, 2, '取消不得触达上游')
  updatedState.dropOnCall = true
  await assert.rejects(existingTool.execute({ value: 'unknown-write' }, {}), /fetch|connect|closed|socket|ECONN|HTTP|disconnected/i)
  updatedState.dropOnCall = false
  assert.deepEqual(updatedState.calls.map(call => call.arguments.value), ['current', 'recovered', 'unknown-write'],
    '丢失回执的写入只有一次派发，恢复不自动重放')
  servers[0] = { ...original }
  servers[0].enabled = false
  await assert.rejects(existingTool.execute({}, {}), /已变化|已停用/)
  servers[0].enabled = true
  servers[0].tools = { mode: 'selected', names: [] }
  await assert.rejects(existingTool.execute({}, {}), /已变化|不属于当前 MCP 范围/)
  servers[0] = original
  const [stillOffline, concurrentOffline] = await Promise.all([
    session('still-offline', parent), session('concurrent-offline', parent),
  ])
  assert.ok(ctx.tools.get('mcp__Healthy__echo', stillOffline.agent))
  assert.ok(ctx.tools.get('mcp__Healthy__echo', concurrentOffline.agent))
  await waitFor(() => transitions.filter(([name, active]) => name === 'mcp__Duplicate__echo' && !active).length >= 2)
  assert.equal(transitions.filter(([name, active]) => name === 'mcp__Healthy__echo' && active).length, 1,
    '共享 Preset 的新 Session 不得重复注册健康工具')
  assert.ok(transitions.some(([name, active]) => name === 'mcp__Duplicate__echo' && active),
    '重复工具名须触发部分注册后的来源级回滚')
  assert.equal(transitions.filter(([name, active]) => name === 'mcp__Duplicate__echo' && active).length,
    transitions.filter(([name, active]) => name === 'mcp__Duplicate__echo' && !active).length,
    '坏来源不得留下工具注册引用')
  await new Promise(resolve => recovering.listen(port, '127.0.0.1', resolve))
  const second = await session('online', parent)
  await waitFor(() => ctx.tools.get('mcp__Recovering__echo', second.agent))
  assert.ok(ctx.tools.get('mcp__Recovering__echo', second.agent), '后续新 Session 可重新发现恢复的来源')
  assert.equal(ctx.mcpSessionManager.resolveTool('recovering', 'echo'), 'mcp__Recovering__echo')
  assert.equal(transitions.filter(([name, active]) => name === 'mcp__Healthy__echo' && active).length, 1)
  assert.equal(transitions.filter(([name, active]) => name === 'mcp__Recovering__echo' && active).length, 1)
  await first.scope.dispose(); scopes.delete(first.scope)
  await stillOffline.scope.dispose(); scopes.delete(stillOffline.scope)
  await concurrentOffline.scope.dispose(); scopes.delete(concurrentOffline.scope)
  assert.ok(ctx.mcpSessionManager.resolveTool('healthy', 'echo'), '仍有 Session 时健康工具保持可用')
  await second.scope.dispose(); scopes.delete(second.scope)
  assert.equal(ctx.mcpSessionManager.resolveTool('healthy', 'echo'), undefined)
  assert.equal(ctx.mcpSessionManager.resolveTool('recovering', 'echo'), undefined)
  assert.equal(transitions.filter(([name, active]) => name === 'mcp__Healthy__echo' && !active).length, 1)
  assert.equal(transitions.filter(([name, active]) => name === 'mcp__Recovering__echo' && !active).length, 1)
  mode = 'invalid'
  const invalid = await session('invalid-spec')
  await waitFor(() => ctx.tools.get('mcp__Healthy__echo', invalid.agent))
  assert.ok(ctx.tools.get('mcp__Healthy__echo', invalid.agent))
  assert.equal(ctx.tools.get('mcp__Recovering__echo', invalid.agent), undefined)
  mode = 'unauthorized'
  const denied = await session('unauthorized')
  await waitFor(() => ctx.tools.get('mcp__Healthy__echo', denied.agent))
  assert.ok(ctx.tools.get('mcp__Healthy__echo', denied.agent))
  assert.equal(ctx.tools.get('mcp__Recovering__echo', denied.agent), undefined)
  servers.push({ ...servers[0] })
  assert.throws(() => manager.validateConfiguration({ servers, groups: [], sharedToken: '' }), /MCP 服务器 ID 或名称重复\/无效/)
  const duplicateSession = await session('duplicate-local-id')
  assert.equal(ctx.tools.get('mcp__Healthy__echo', duplicateSession.agent), undefined)
})

test('原始 OpenAPI 发现尊重调用方取消信号，包括登录授权过程', async t => {
  const { loadOpenApi } = await rawOpenApiModule(t)
  const hanging = await serve(t, () => {})
  const started = Date.now()
  await assert.rejects(loadOpenApi({ id: 'spec-hangs', specUrl: `${hanging}/openapi.json`,
    platformSignal: AbortSignal.timeout(120) }), error => error.name === 'TimeoutError')
  assert.ok(Date.now() - started < 2000, '规范读取不能等待内部 20 秒超时')
  const unauthorized = await serve(t, (request, response) => {
    if (request.url === '/login') return
    response.writeHead(401).end()
  })
  const loginStarted = Date.now()
  await assert.rejects(loadOpenApi({ id: 'login-hangs', specUrl: `${unauthorized}/openapi.json`,
    authType: 'login', loginUrl: `${unauthorized}/login`, loginUsername: 'fixture', loginPassword: 'fixture',
    loginTokenPath: 'token', platformSignal: AbortSignal.timeout(120) }), error => error.name === 'TimeoutError')
  assert.ok(Date.now() - loginStarted < 2000, '登录授权不能等待内部 20 秒超时')
})

test('原生 MCP 桥沿用 DSH 的非致命启动与无工具注册状态', async t => {
  const manager = await managerModule(t)
  const [{ Context }, { ToolRuntime }, { apply: applyNativeToolExecutor }, { createScope }, { SystemPrompt }] = await Promise.all([
    '@deepseek-ai/cordis', '@deepseek-ai/dsh-tools', '@deepseek-ai/dsh-tool-registry-native', '@deepseek-ai/dsh-scope', '@deepseek-ai/dsh-system-prompt',
  ].map(name => runtimeModule(name)))
  const routes = []
  const denied = await serve(t, (_request, response) => response.writeHead(401).end())
  const invalid = await serve(t, (_request, response) => response.writeHead(200, {
    'content-type': 'application/json',
  }).end('{"not":"mcp"}'))
  const origin = await serve(t, (request, response) => {
    const path = new URL(request.url, 'http://localhost').pathname
    const route = routes.find(item => item.kind === 'exact' ? item.path === path : path.startsWith(item.path))
    if (!route) return response.writeHead(404).end()
    return route.handler(request, response)
  })
  const ctx = new Context()
  const services = ctx.plugin({ name: 'native-mcp-mount-services', apply(inner) {
    inner.provide('webServer', { port: Number(new URL(origin).port), getOrigin: () => origin, publicPath: path => path,
      register: route => { routes.push(route); return () => routes.splice(routes.indexOf(route), 1) } })
    inner.provide('connection', { admit: () => ({ peer: { principal: { kind: 'owner' } } }) })
    new SystemPrompt(inner, SystemPrompt.Config({}))
    new ToolRuntime(inner); applyNativeToolExecutor(inner)
  } })
  await services
  const loaded = ctx.plugin({ name: 'native-mcp-mount', inject: ['webServer', 'connection', 'tools'], apply(inner) {
    manager.apply(inner, { servers: { get: () => [{ id: 'offline', serverName: 'Offline', enabled: true,
      url: 'http://127.0.0.1:65531/mcp', tools: { mode: 'all', names: [] } },
    { id: 'denied', serverName: 'Denied', enabled: true, url: denied, tools: { mode: 'all', names: [] } },
    { id: 'invalid', serverName: 'Invalid', enabled: true, url: invalid, tools: { mode: 'all', names: [] } }] },
    groups: { get: () => [] }, sharedToken: { get: () => '' } })
  } })
  await loaded
  const agent = { id: 'native-offline', session: { id: 'native-offline' } }
  const scope = createScope(ctx, agent, { parent: {} })
  agent.ctx = scope.ctx
  t.after(async () => { await scope.dispose(); await loaded.dispose(); await services.dispose(); await ctx.fiber.dispose() })
  await ctx.serial('agent/created', { agent })
  assert.equal(ctx.tools.get('mcp__Offline__echo', agent), undefined)
  assert.equal(ctx.mcpSessionManager.resolveTool('offline', 'echo'), undefined)
  assert.equal(ctx.tools.get('mcp__Denied__echo', agent), undefined)
  assert.equal(ctx.tools.get('mcp__Invalid__echo', agent), undefined)
})

test('原生 MCP 的同名工具与资源不合并，冲突项不发布也不能通过旧名调用', async t => {
  const manager = await managerModule(t)
  const upstream = await serve(t, async (req, res) => {
    const handler = createMcpHandler(() => {
      const mcp = new McpServer({ name: 'native', version: '1' }, { capabilities: { tools: {}, resources: {} } })
      mcp.server.setRequestHandler('tools/list', async () => ({ tools: [{ name: 'echo', inputSchema: { type: 'object' } }] }))
      mcp.server.setRequestHandler('resources/list', async () => ({ resources: [{ name: 'echo', uri: 'fixture:/echo' }] }))
      mcp.server.setRequestHandler('resources/read', async () => ({ contents: [{ uri: 'fixture:/echo', text: 'resource' }] }))
      return mcp
    })
    try { await toNodeHandler(handler)(req, res) } finally { await handler.close() }
  })
  const servers = [{ id: 'native', enabled: true, url: upstream, tools: { mode: 'all', names: [] } }]
  const groups = [{ id: 'native', members: [{ serverId: 'native', names: ['echo'], resourceUris: ['fixture:/echo'], resourceTemplates: [] }] }]
  const { client } = await groupServer(t, manager, servers, groups)
  const v2 = await client(2), listed = await v2.listTools()
  assert.equal(listed.tools.length, 0)
  assert.match(listed._meta[manager.GROUP_DISCOVERY_META_KEY].unavailable.join(), /native\/tool\/echo.*native\/resource\/echo/)
  await assert.rejects(v2.callTool({ name: 'echo', arguments: {} }), /冲突/)
  await assert.rejects(v2.callTool({ name: 'native__echo', arguments: {} }), /冲突/)
})

test('OpenAPI 地址模板与实际请求共用服务器基址及路径解析，重新发现跟随基址变化', async t => {
  const { loadOpenApi, callOpenApiTool } = await rawOpenApiModule(t)
  let endpoint = '', serverBase = '/api/v2'
  const calls = []
  endpoint = await serve(t, (req, res) => {
    if (req.url === '/specs/openapi.json') return res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({
      openapi: '3.0.0', servers: serverBase === undefined ? undefined : [{ url: serverBase }], paths: {
        '/items/{id}/lookup': { post: { operationId: 'lookup', parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }] } },
        '/status': { get: { operationId: 'status' } },
      },
    }))
    calls.push({ method: req.method, url: new URL(req.url, endpoint).href })
    res.writeHead(200, { 'content-type': 'application/json' }).end('{}')
  })
  for (serverBase of ['/api/v2', '../runtime', `${endpoint}/new-base/`, undefined]) {
    const source = await loadOpenApi({ id: 'api', specUrl: `${endpoint}/specs/openapi.json` })
    const prefix = new URL(serverBase ?? '/', `${endpoint}/specs/openapi.json`).href.replace(/\/$/, '')
    const operation = source.tools[0].httpOperation
    assert.deepEqual(operation, { method: 'POST', path: '/items/{id}/lookup', urlTemplate: `${prefix}/items/{id}/lookup` })
    assert.equal(source.businessTools.find(tool => tool.name === 'status').httpOperation.urlTemplate, `${prefix}/status`)
    assert.equal(source.resources[0].httpOperation.urlTemplate, source.resources[0].uri)
    await callOpenApiTool(source, 'lookup', { id: 'A B' })
    assert.deepEqual(calls.at(-1), { method: operation.method, url: operation.urlTemplate.replace('{id}', 'A%20B') })
  }
})

test('服务基址迁移后分组工具、资源和模板实际访问新地址，不依赖旧服务在线', async t => {
  const manager = await managerModule(t), calls = []
  let offline = false
  const endpoint = async label => {
    let origin = ''
    origin = await serve(t, (req, res) => {
      calls.push({ label, path: req.url })
      if (label === 'old' && offline) return res.writeHead(503).end()
      if (req.url === '/spec') return res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({
        openapi: '3.0.0', servers: [{ url: origin }], paths: {
          '/status': { get: { operationId: 'status' } },
          '/items/{id}': { get: { operationId: 'get_item', parameters: [
            { name: 'id', in: 'path', required: true, schema: { type: 'string' } },
            { name: 'q', in: 'query', schema: { type: 'string' } },
          ] } },
          '/update': { post: { operationId: 'update_item' } },
        },
      }))
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ label, path: req.url }))
    })
    return origin
  }
  const old = await endpoint('old'), current = await endpoint('new')
  const servers = [{ id: 'api', enabled: true, specUrl: `${old}/spec`, tools: { mode: 'all', names: [] } }]
  const groups = [{ id: 'migration', members: [{ serverId: 'api', names: ['update_item'],
    resourceUris: [`${old}/status`], resourceTemplates: [`${old}/items/{id}{?q}`] }] }]
  const { client } = await groupServer(t, manager, servers, groups)
  const v2 = await client(2)
  const sourceUri = uri => Buffer.from(uri.split('/').at(-1).split('{')[0], 'base64url').toString('utf8')
  const originalResource = (await v2.listResources()).resources[0].uri
  assert.equal(sourceUri(originalResource), '/status')
  const previous = structuredClone({ servers })
  servers[0].specUrl = `${current}/spec`
  migrateServiceOrigins(previous, { servers, groups })
  offline = true
  calls.length = 0
  const resource = (await v2.listResources()).resources[0].uri
  assert.equal(resource, originalResource)
  const template = (await v2.listResourceTemplates()).resourceTemplates[0].uriTemplate
  assert.equal(sourceUri(template), '/items/{id}{?q}')
  assert.ok((await v2.listTools()).tools.some(tool => tool.name === 'update_item'))
  const uri = new UriTemplate(template).expand({ id: 'A B', q: 'x y' })
  const legacyResource = `mcp-group:/migration/api/r/${Buffer.from(`${old}/status`).toString('base64url')}`
  for (const address of [resource, legacyResource, uri]) {
    const result = await v2.readResource({ uri: address })
    assert.equal(JSON.parse(result.contents[0].text).label, 'new')
  }
  assert.equal(JSON.parse((await v2.callTool({ name: 'update_item', arguments: {} })).content[0].text).label, 'new')
  assert.ok(calls.some(call => {
    const url = new URL(call.path, current)
    return url.pathname === '/items/A%20B' && url.searchParams.get('q') === 'x y'
  }))
  assert.ok(calls.every(call => call.label === 'new'), JSON.stringify(calls))
})

test('OpenAPI 同一操作只发布一个工具，保留资源读取与已选包装工具调用', async t => {
  const manager = await managerModule(t), calls = []
  let endpoint = ''
  endpoint = await serve(t, (req, res) => {
    const url = new URL(req.url, endpoint || 'http://localhost')
    if (url.pathname === '/openapi.json') return res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({
      openapi: '3.0.0', info: { title: 'resource-query', version: '1' }, servers: [{ url: endpoint }],
      paths: { '/item/{id}': { get: { operationId: 'get_item', parameters: [
        { name: 'id', in: 'path', required: true, schema: { type: 'string' } },
        { name: 'q', in: 'query', required: true, schema: { type: 'string' } },
      ] } } },
    }))
    calls.push(url.href)
    return res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ id: url.pathname.split('/').at(-1), q: url.searchParams.get('q') }))
  })
  const servers = [{ id: 'api', serverName: 'Display', enabled: true, specUrl: `${endpoint}/openapi.json`, tools: { mode: 'all', names: [] } }]
  const template = `${endpoint}/item/{id}{?q}`
  const groups = [{ id: 'api-group', members: [{ serverId: 'api', names: ['get_item'], resourceUris: [], resourceTemplates: [template] }] }]
  const { client, context, origin } = await groupServer(t, manager, servers, groups)
  const v1 = await client(1), v2 = await client(2)
  assert.deepEqual((await v1.listTools()).tools.map(item => item.name), ['mcp__Display__get_item'])
  const discover = await (await fetch(`${origin}/api/mcp-manager`, { method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ action: 'test', serverId: 'api' }) })).json()
  assert.deepEqual(discover.tools[0].httpOperation, { method: 'GET', path: '/item/{id}', urlTemplate: `${endpoint}/item/{id}` })
  assert.deepEqual(discover.resourceTemplates.resourceTemplates[0].httpOperation, discover.tools[0].httpOperation)
  assert.equal(discover.resourceTemplates.resourceTemplates[0].groupToolName, 'get_item')
  assert.equal(discover.tools[0].groupPublicNames['api-group'], 'mcp__api-group__get_item')
  const alias = 'api__template_get_item_' + (await import('node:crypto')).createHash('sha256').update(`t\0${template}`).digest('hex').slice(0, 12)
  const originalDigest = context.mcpSessionManager.currentGroup('api-group', 2).targetDigest
  assert.deepEqual((await v2.listTools()).tools.map(item => item.name), ['get_item'])
  assert.deepEqual((await context.mcpSessionManager.listGroupTools('api-group', 2)).tools.map(item => item.name), ['get_item'])
  assert.equal(context.mcpSessionManager.currentGroup('api-group', 2).targetDigest, originalDigest)
  assert.equal(JSON.parse((await v2.callTool({ name: alias, arguments: { id: 'A', q: 'legacy' } })).content[0].text).q, 'legacy')
  await assert.rejects(v2.callTool({ name: alias, arguments: { id: 'A' } }), /参数/)
  const templates = (await v2.listResourceTemplates()).resourceTemplates
  assert.equal(templates.length, 1)
  const uri = new UriTemplate(templates[0].uriTemplate).expand({ id: 'A', q: 'x y' })
  const result = await v2.readResource({ uri })
  assert.equal(JSON.parse(result.contents[0].text).q, 'x y')
  assert.equal(new URL(calls.at(-1)).pathname, '/item/A')
  assert.equal(new URL(calls.at(-1)).searchParams.get('q'), 'x y')
  await assert.rejects(v2.readResource({ uri: uri + '&unknown=1' }))
  groups[0].members[0].names = []
  const resourceTools = (await v2.listTools()).tools
  assert.deepEqual(resourceTools.map(item => item.name), ['get_item'])
  assert.equal(resourceTools[0]._meta[manager.GROUP_TOOL_META_KEY].httpOperation, undefined)
  assert.equal(JSON.parse((await v2.callTool({ name: alias, arguments: { id: 'A', q: 'resource-only' } })).content[0].text).q, 'resource-only')
  groups[0].members[0].names = ['get_item']
  servers[0].tools = { mode: 'selected', names: [] }
  assert.deepEqual((await v2.listTools()).tools.map(item => item.name), ['get_item'], '来源未开放原工具时仍发布所选资源工具')
  servers[0].tools = { mode: 'all', names: [] }
  groups[0].members[0].resourceTemplates = []
  assert.deepEqual((await v2.listTools()).tools.map(item => item.name), ['get_item'])
  await assert.rejects(v2.callTool({ name: alias, arguments: { id: 'A', q: 'removed' } }))
  groups[0].members = []
  assert.deepEqual((await v2.listTools()).tools, [])
})

test('已选 OpenAPI 模板兼容可选查询参数漂移，显式切换后才发布新参数', async t => {
  const manager = await managerModule(t)
  const calls = []
  const query = (name, required = false) => ({ name, in: 'query', required, schema: { type: 'string' } })
  let parameters = [query('name'), query('ip')]
  let swagger2 = false
  const origin = await serve(t, (req, res) => {
    const url = new URL(req.url, origin)
    const version = swagger2 ? { swagger: '2.0', host: url.host, schemes: ['http'] } : { openapi: '3.0.0', servers: [{ url: origin }] }
    const queryParameters = swagger2 ? parameters.map(({ schema, ...parameter }) => ({
      ...parameter, type: schema.type, ...(parameter.name === 'deptIdExact' ? { default: 'implicit-filter' } : {}),
    })) : parameters
    const body = url.pathname === '/openapi.json' ? {
      ...version, info: { title: 'assets', version: '1' }, paths: {
        '/soc/asset/list': { get: { operationId: 'list_soc_asset', parameters: queryParameters } },
        '/other/soc/asset/list': { get: { operationId: 'different_catalog', parameters: queryParameters } },
      },
    } : (calls.push(url), { code: 200, rows: [] })
    res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(body))
  })
  const saved = `${origin}/soc/asset/list{?name,ip}`
  const updated = `${origin}/soc/asset/list{?ip,deptIdExact,name}`
  const groups = [{ id: 'assets', members: [{ serverId: 'soc', names: [], resourceTemplates: [saved] }] }]
  const { client, context } = await groupServer(t, manager, [{ id: 'soc', enabled: true, specUrl: `${origin}/openapi.json` }], groups)
  const mcp = await client(2)
  const catalog = () => mcp.listTools()
  const templates = async () => (await mcp.listResourceTemplates()).resourceTemplates
  const alias = 'soc__template_list_soc_asset_' + createHash('sha256').update(`t\0${saved}`).digest('hex').slice(0, 12)
  const original = await catalog()
  const [{ uriTemplate }] = await templates()
  const digest = () => context.mcpSessionManager.currentGroup('assets', 2).targetDigest
  const initialDigest = digest()
  assert.deepEqual(original.tools.map(item => item.name), ['list_soc_asset'])
  assert.deepEqual(Object.keys(original.tools[0].inputSchema.properties), ['name', 'ip'])

  const reordered = [query('ip'), query('name')]
  const expanded = [query('ip'), query('deptIdExact'), query('name')]
  for (const [spec, compatible] of [[false, reordered], [false, expanded], [true, expanded]]) {
    swagger2 = spec
    parameters = compatible
    const discovered = await catalog()
    assert.deepEqual(discovered.tools, original.tools)
    assert.equal(discovered._meta[manager.GROUP_DISCOVERY_META_KEY], undefined)
    assert.equal(digest(), initialDigest)
    assert.equal((await templates())[0].uriTemplate, uriTemplate)
    const result = await mcp.callTool({ name: alias, arguments: { name: 'host-01' } })
    assert.deepEqual(JSON.parse(result.structuredContent.contents[0].text), { code: 200, rows: [] })
    const uri = new UriTemplate(uriTemplate).expand({ name: 'host-02' })
    assert.equal((await mcp.readResource({ uri })).contents[0].uri, uri)
    const total = calls.length
    await assert.rejects(mcp.callTool({ name: 'list_soc_asset', arguments: { deptIdExact: 'restricted' } }), /参数/)
    await assert.rejects(mcp.readResource({ uri: uri + '&deptIdExact=restricted' }), /参数/)
    const unsavedUri = `mcp-group:/assets/soc/t/${Buffer.from('/soc/asset/list{?ip,deptIdExact,name}').toString('base64url')}`
    await assert.rejects(mcp.readResource({ uri: unsavedUri }), /范围|不可用|分组/)
    assert.equal(calls.length, total)
  }
  assert.ok(calls.every(url => url.pathname === '/soc/asset/list' && !url.searchParams.has('deptIdExact')))

  swagger2 = false
  for (const incompatible of [[query('name'), query('ip'), query('deptIdExact', true)], [query('ip')], [query('hostname'), query('ip')], []]) {
    parameters = incompatible
    const total = calls.length
    const discovered = await catalog()
    assert.deepEqual(discovered.tools, [])
    assert.match(JSON.stringify(discovered._meta), /已选资源当前不可用/)
    assert.deepEqual(await templates(), [])
    await assert.rejects(mcp.callTool({ name: alias, arguments: { name: 'unsafe' } }))
    await assert.rejects(mcp.readResource({ uri: new UriTemplate(uriTemplate).expand({ name: 'unsafe' }) }))
    assert.equal(calls.length, total)
  }
  parameters = [query('ip'), query('deptIdExact', true), query('name')]
  groups[0].members[0].resourceTemplates = [updated]
  assert.notEqual(digest(), initialDigest)
  assert.deepEqual((await catalog()).tools[0].inputSchema.required, ['deptIdExact'])
  await assert.rejects(mcp.callTool({ name: 'list_soc_asset', arguments: {} }), /参数/)
  await mcp.callTool({ name: 'list_soc_asset', arguments: { deptIdExact: 'approved' } })
  assert.equal(calls.at(-1).searchParams.get('deptIdExact'), 'approved')
  await assert.rejects(mcp.callTool({ name: alias, arguments: { name: 'stale' } }))
  await assert.rejects(mcp.readResource({ uri: new UriTemplate(uriTemplate).expand({ name: 'stale' }) }))
})

test('OpenAPI 模板漂移完整路径必须唯一', () => {
  const item = (path, parameters) => ({ uriTemplate: `http://example.test${path}{?${parameters.join(',')}}`,
    httpOperation: { method: 'GET' }, inputSchema: { properties: Object.fromEntries(parameters.map(name => [name, {}])) } })
  const saved = '/api/soc/asset/list{?name}'
  const current = item('/api/soc/asset/list', ['name', 'deptIdExact'])
  assert.equal(inspectOpenApiTemplate(saved, [item('/other/api/soc/asset/list', ['name'])]).state, 'unavailable')
  assert.equal(inspectOpenApiTemplate(saved, [current, current]).state, 'ambiguous')
  assert.equal(inspectOpenApiTemplate(saved, [current, item('/api/soc/asset/list', ['newName'])]).state, 'ambiguous')
})

test('v2 分组可列出并读取包含多个普通变量的来源资源模板', async t => {
  const manager = await managerModule(t), reads = []
  const endpoint = await fixtureMcp(t, 'multi-variable', reads)
  const servers = [{ id: 'source', serverName: 'Display', enabled: true, url: endpoint,
    tools: { mode: 'all', names: [] } }]
  const groups = [{ id: 'templates', members: [{ serverId: 'source', names: [], resourceUris: [],
    resourceTemplates: ['fixture:/pair/{left,right}'] }] }]
  const { client } = await groupServer(t, manager, servers, groups)
  const v2 = await client(2)
  const listed = (await v2.listResourceTemplates()).resourceTemplates
  assert.equal(listed.length, 1)
  const uri = new UriTemplate(listed[0].uriTemplate).expand({ left: 'A', right: 'B' })
  assert.equal((await v2.readResource({ uri })).contents[0].uri, uri)
  assert.deepEqual(reads, [{ id: 'multi-variable', uri: 'fixture:/pair/A,B' }])
})

test('旧分组可继续读取同一服务重复成员，v2 拒绝歧义来源', async t => {
  const manager = await managerModule(t), reads = []
  const endpoint = await fixtureMcp(t, 'legacy', reads)
  const servers = [{ id: 'legacy', serverName: 'Display', enabled: true, url: endpoint, tools: { mode: 'all', names: [] } }]
  const groups = [{ id: 'legacy-group', members: [
    { serverId: 'legacy', names: ['echo'] }, { serverId: 'legacy', names: ['echo'] },
  ] }]
  const { context, client } = await groupServer(t, manager, servers, groups)
  const v1 = await client(1)
  assert.deepEqual((await v1.listTools()).tools.map(tool => tool.name), ['mcp__Display__echo', 'mcp__Display__echo'])
  assert.match(context.mcpSessionManager.currentGroup('legacy-group').targetDigest, /^[0-9a-f]{64}$/)
  assert.equal(context.mcpSessionManager.currentGroup('legacy-group', 2), undefined)
  await assert.rejects(context.mcpSessionManager.listGroupTools('legacy-group', 2), /服务 ID 重复/)
})

test('分组允许只有 Resource 能力的服务，工具发现不要求上游 tools 能力', async t => {
  const manager = await managerModule(t), reads = []
  const endpoint = await fixtureMcp(t, 'resource-only', reads, true)
  const servers = [{ id: 'resource', serverName: 'ResourceOnly', enabled: true, url: endpoint, tools: { mode: 'all', names: [] } }]
  const groups = [{ id: 'assets', members: [{ serverId: 'resource', names: [], resourceUris: ['fixture:/same'], resourceTemplates: [] }] }]
  const { client } = await groupServer(t, manager, servers, groups)
  const v2 = await client(2)
  const alias = (await v2.listTools()).tools[0]
  assert.equal(alias.name, 'same')
  assert.equal((await v2.callTool({ name: alias.name, arguments: {} })).content[0].text, 'resource-only')
  const uri = (await v2.listResources()).resources[0].uri
  assert.equal((await v2.readResource({ uri })).contents[0].text, 'resource-only')
})

test('v2 工具代理将 SDK 取消传到实际来源', async t => {
  const manager = await managerModule(t)
  const within = async (promise, label) => {
    let timer
    try { await Promise.race([promise, new Promise((_resolve, reject) => { timer = setTimeout(() => reject(new Error(label)), 5000) })]) }
    finally { clearTimeout(timer) }
  }
  let started, aborted
  const entered = new Promise(resolve => { started = resolve })
  const cancelled = new Promise(resolve => { aborted = resolve })
  const endpoint = await serve(t, async (req, res) => {
    const handler = createMcpHandler(() => {
      const mcp = new McpServer({ name: 'cancel-source', version: '1' }, { capabilities: { tools: {} } })
      mcp.server.setRequestHandler('tools/list', async () => ({ tools: [{ name: 'wait', inputSchema: { type: 'object' } }] }))
      mcp.server.setRequestHandler('tools/call', async (_request, extra) => {
        started()
        return new Promise((_resolve, reject) => {
          const cancel = () => { aborted(); reject(new DOMException('已取消', 'AbortError')) }
          if (extra.mcpReq.signal.aborted) cancel()
          else extra.mcpReq.signal.addEventListener('abort', cancel, { once: true })
        })
      })
      return mcp
    })
    try { await toNodeHandler(handler)(req, res) } finally { await handler.close() }
  })
  const servers = [{ id: 'source', serverName: 'Display', enabled: true, url: endpoint, tools: { mode: 'all', names: [] } }]
  const groups = [{ id: 'cancel', members: [{ serverId: 'source', names: ['wait'] }] }]
  const { client } = await groupServer(t, manager, servers, groups)
  const v2 = await client(2)
  const digest = (await v2.listTools())._meta['io.deepseek.dsh/mcp-group-target'].digest
  const controller = new AbortController()
  const pending = v2.callTool({ name: 'source__wait', arguments: {},
    _meta: { 'io.deepseek.dsh/mcp-group-target': { digest } } }, { signal: controller.signal, timeout: 5000 })
  const rejected = assert.rejects(pending)
  await within(entered, '来源工具未启动')
  controller.abort()
  await rejected
  await within(cancelled, '来源工具未取消')
})


test('资源工具复用真实读取、参数约束和同进程分派，正文可供 DSH 模型读取', async t => {
  const manager = await managerModule(t), reads = []
  const endpoint = await fixtureMcp(t, 'source text', reads)
  const servers = [{ id: 'source', enabled: true, url: endpoint, tools: { mode: 'selected', names: [] } }]
  const groups = [{ id: 'bridge', members: [{ serverId: 'source', names: [], resourceUris: ['fixture:/same'],
    resourceTemplates: ['fixture:/item/{id}{?q}'] }] }]
  const { client, context, origin } = await groupServer(t, manager, servers, groups)
  const v2 = await client(2)
  const admin = await (await fetch(`${origin}/api/mcp-manager`, { method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ action: 'test', serverId: 'source' }) })).json()
  assert.equal(admin.resources.resources[0].name, 'same')
  const tools = (await v2.listTools()).tools
  assert.equal(tools.length, 2)
  const fixed = tools.find(tool => tool.name === admin.resources.resources[0].groupToolName)
  const template = tools.find(tool => tool.name === admin.resourceTemplates.resourceTemplates[0].groupToolName)
  assert.ok(fixed); assert.ok(template)
  assert.deepEqual(template.inputSchema.required, ['id'])
  assert.deepEqual((await context.mcpSessionManager.listGroupTools('bridge', 2)).tools, tools)
  const result = await context.mcpSessionManager.callGroupTool('bridge', 2, fixed.name, {}, undefined, {})
  assert.deepEqual(result.content, [{ type: 'text', text: 'source text' }])
  assert.equal(result.structuredContent.contents[0].uri.startsWith('mcp-group:/bridge/source/r/'), true)
  assert.equal(result.structuredContent.contents[0].text, 'source text')
  const { createMcpToolDefinition } = await runtimeModule('@deepseek-ai/dsh-mcp-client')
  const definition = createMcpToolDefinition({}, { name: fixed.name, rawName: fixed.name, inputSchema: fixed.inputSchema,
    call: args => context.mcpSessionManager.callGroupTool('bridge', 2, fixed.name, args, undefined, {}) })
  const value = await definition.execute({}, {})
  assert.deepEqual(definition.output.render({}, value), [{ type: 'text', text: 'source text' }])
  const called = await v2.callTool({ name: template.name, arguments: { id: 'A/B', q: ['x,y', 'z'] } })
  assert.equal(called.content[0].text, 'source text')
  assert.deepEqual(reads.at(-1), { id: 'source text', uri: 'fixture:/item/A%2FB?q=x%2Cy,z' })
  const before = reads.length
  await assert.rejects(v2.callTool({ name: template.name, arguments: { q: 'missing path' } }), /参数/)
  await assert.rejects(v2.callTool({ name: template.name, arguments: { id: 'A', unknown: 1 } }), /参数/)
  await assert.rejects(v2.callTool({ name: fixed.name, arguments: { uri: 'fixture:/other' } }), /参数/)
  assert.equal(reads.length, before)
  groups[0].members[0].resourceUris = []
  await assert.rejects(context.mcpSessionManager.callGroupTool('bridge', 2, fixed.name, {}, undefined, {}), /范围/)
  assert.equal(reads.length, before)
})

test('OpenAPI 资源工具保留参数类型、必填查询参数与说明，并隔离未选操作', async t => {
  const manager = await managerModule(t), calls = []
  let endpoint
  endpoint = await serve(t, (req, res) => {
    const url = new URL(req.url, endpoint)
    if (url.pathname === '/openapi.json') return res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({
      openapi: '3.0.0', servers: [{ url: endpoint }], paths: {
        '/items/{id}': { get: { operationId: 'lookup', summary: '查询条目', parameters: [
          { name: 'id', in: 'path', required: true, schema: { type: 'integer' }, description: '条目编号' },
          { name: 'active', in: 'query', required: true, schema: { type: 'boolean' }, description: '是否启用' },
        ] } }, '/unused': { get: { operationId: 'unselected' } }, '/status': { get: { operationId: 'status' } },
      },
    }))
    calls.push(url.href)
    res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ id: url.pathname.split('/').at(-1), active: url.searchParams.get('active') }))
  })
  const servers = [{ id: 'api', enabled: true, specUrl: `${endpoint}/openapi.json`, tools: { mode: 'selected', names: [] } }]
  const groups = [{ id: 'typed', members: [{ serverId: 'api', names: [], resourceUris: [`${endpoint}/status`],
    resourceTemplates: [`${endpoint}/items/{id}{?active}`] }] }]
  const { client, context } = await groupServer(t, manager, servers, groups)
  const v2 = await client(2), listed = (await v2.listTools()).tools
  assert.equal(listed.length, 2)
  const template = listed.find(tool => tool._meta[manager.GROUP_TOOL_META_KEY].kind === 'template')
  assert.equal(template.title, '查询条目')
  assert.deepEqual(template.inputSchema.required, ['id', 'active'])
  assert.equal(template.inputSchema.properties.id.type, 'integer')
  assert.equal(template.inputSchema.properties.active.type, 'boolean')
  assert.equal(template.inputSchema.properties.id.description, '条目编号')
  assert.equal(JSON.parse((await v2.callTool({ name: template.name, arguments: { id: 7, active: false } })).content[0].text).active, 'false')
  assert.equal(calls.at(-1), `${endpoint}/items/7?active=false`)
  const args = { id: 8, active: true }
  await v2.callTool({ name: template.name, arguments: args })
  assert.equal(calls.at(-1), `${endpoint}/items/8?active=true`)
  await context.mcpSessionManager.callGroupTool('typed', 2, template.name, args, undefined, {})
  assert.equal(calls.at(-1), `${endpoint}/items/8?active=true`)
  const before = calls.length
  await assert.rejects(context.mcpSessionManager.callGroupTool('typed', 2, template.name, { id: 7 }, undefined, {}), /active/)
  await assert.rejects(v2.callTool({ name: template.name, arguments: { id: '7', active: true } }), /id/)
  await assert.rejects(v2.callTool({ name: 'api__unselected', arguments: {} }), /范围/)
  assert.equal(calls.length, before)
})

test('复杂 GET 查询只作为原生工具，标量与 int64 组合类型保留可读资源', async t => {
  const manager = await managerModule(t), calls = []
  const filter = { type: 'object', properties: { assetId: { type: 'string' }, q: { type: 'string' }, page: { type: 'integer' } }, required: ['assetId'] }
  const variants = [
    { name: 'explicit', schema: filter },
    { name: 'reference', schema: { $ref: '#/components/schemas/Filter' } },
    { name: 'implicit', schema: { properties: filter.properties } },
    { name: 'oneof', schema: { oneOf: [{ type: 'string' }, { $ref: '#/components/schemas/Filter' }] } },
    { name: 'anyof', schema: { anyOf: [{ type: 'null' }, { $ref: '#/components/schemas/Filter' }] } },
    { name: 'allof', schema: { allOf: [{ $ref: '#/components/schemas/Filter' }, { properties: { q: { type: 'string' } } }] } },
    { name: 'type_union', schema: { type: ['string', 'object'] } },
    { name: 'array_reference', schema: { $ref: '#/components/schemas/AssetIds' }, array: true },
    { name: 'array_variant', schema: { oneOf: [{ type: 'string' }, { $ref: '#/components/schemas/AssetIds' }] }, array: true },
    { name: 'compact', schema: { $ref: '#/components/schemas/Filter' }, explode: false },
  ]
  let endpoint
  endpoint = await serve(t, (req, res) => {
    const url = new URL(req.url, endpoint)
    if (url.pathname === '/openapi.json') return res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({
      openapi: '3.0.0', info: { title: '固定无害查询', version: '1' }, servers: [{ url: endpoint }],
      components: { schemas: { Filter: filter, AssetIds: { type: 'array', items: { type: 'string' } } } },
      paths: Object.fromEntries([
        ...variants.map(variant => [`/${variant.name}`, { get: { operationId: variant.name, parameters: [
          { name: 'req', in: 'query', required: true, style: 'form', explode: variant.explode ?? true, schema: variant.schema },
        ], responses: { 200: { description: 'ok' } } } }]),
        ['/scalar', { get: { operationId: 'scalar', parameters: [
          { name: 'value', in: 'query', required: true, schema: { oneOf: [{ type: 'string' }, { type: 'integer' }] } },
        ], responses: { 200: { description: 'ok' } } } }],
        ['/tasks/{taskId}', { get: { operationId: 'large_task', parameters: [
          { name: 'taskId', in: 'path', required: true, schema: { type: 'integer', format: 'int64' } },
        ], responses: { 200: { description: 'ok' } } } }],
      ]),
    }))
    calls.push({ path: url.pathname, query: [...url.searchParams] })
    const variant = variants.find(item => `/${item.name}` === url.pathname)
    const valid = variant?.array ? JSON.stringify(url.searchParams.getAll('req')) === JSON.stringify(['9106', '9107'])
      : variant?.explode === false ? url.searchParams.get('req') === 'assetId,9106,page,2'
      : variant ? url.searchParams.get('assetId') === '9106' && url.searchParams.get('q') === 'a & 中'
        && url.searchParams.get('page') === '2' && !url.searchParams.has('req')
      : url.pathname === '/scalar' ? url.searchParams.get('value') === '7'
      : url.pathname === '/tasks/9007199254740993'
    res.writeHead(valid ? 200 : 400, { 'content-type': 'application/json' })
      .end(JSON.stringify({ simulated: true, sideEffect: false, ok: valid }))
  })
  const templates = [`${endpoint}/scalar{?value}`, `${endpoint}/tasks/{taskId}`]
  const servers = [{ id: 'api', enabled: true, specUrl: `${endpoint}/openapi.json`, tools: { mode: 'all', names: [] } }]
  const groups = [{ id: 'queries', members: [{ serverId: 'api', names: variants.map(item => item.name), resourceUris: [], resourceTemplates: templates }] }]
  const { origin, token, client: groupClient } = await groupServer(t, manager, servers, groups)
  const source = new Client({ name: 'query-resource-contract', version: '1' }, { versionNegotiation: { mode: 'auto' } })
  await source.connect(new StreamableHTTPClientTransport(new URL('/mcp/servers/api/v2', origin), {
    requestInit: { headers: { Authorization: `Bearer ${token}` } },
  }))
  t.after(() => source.close())
  const catalog = await source.listTools()
  assert.ok(variants.every(variant => catalog.tools.some(tool => tool.name === variant.name)), '复杂查询仍保留真实原生工具')
  assert.equal(catalog.tools.find(tool => tool.name === 'reference').inputSchema.properties.req.type, 'object')
  assert.deepEqual((await source.listResources()).resources, [])
  const resources = (await source.listResourceTemplates()).resourceTemplates
  assert.deepEqual(resources.map(item => item.uriTemplate).sort(), [...templates].sort(),
    '对象、引用、隐式对象及组合中的对象和数组均不声明为 Resource')
  assert.ok(resources.some(item => item.name === 'scalar'), '标量 oneOf 不误判为复杂参数')
  const taskSchema = resources.find(item => item.name === 'large_task')._meta['io.harness-platform/openapi-source'].inputSchema
  assert.deepEqual(taskSchema.properties.taskId.oneOf.map(item => item.type), ['string', 'integer'])
  const { createMcpToolDefinition } = await runtimeModule('@deepseek-ai/dsh-mcp-client')
  for (const variant of variants) {
    const req = variant.array ? ['9106', '9107'] : variant.explode === false ? { assetId: '9106', page: 2 } : { assetId: '9106', q: 'a & 中', page: 2 }
    const tool = catalog.tools.find(item => item.name === variant.name)
    const definition = createMcpToolDefinition({}, { name: `fixture_${variant.name}`, rawName: variant.name,
      inputSchema: tool.inputSchema, call: args => source.callTool({ name: variant.name, arguments: args }) })
    const value = await definition.execute({ req }, { signal: new AbortController().signal })
    assert.equal(JSON.parse(value.content[0].text).ok, true)
  }
  assert.equal(calls.length, variants.length, '每个原生工具只派发一次')
  const scalarUri = new UriTemplate(templates[0]).expand({ value: 7 })
  assert.equal(JSON.parse((await source.readResource({ uri: scalarUri })).contents[0].text).ok, true)
  const taskUri = new UriTemplate(templates[1]).expand({ taskId: '9007199254740993' })
  assert.equal(JSON.parse((await source.readResource({ uri: taskUri })).contents[0].text).ok, true)
  const before = calls.length
  await assert.rejects(source.readResource({ uri: `${endpoint}/explicit?req=assetId,9106` }), /不属于当前 OpenAPI 范围/)
  assert.equal(calls.length, before, '未声明的复杂资源不能触发上游读取')
  const grouped = await groupClient(2), listed = await grouped.listTools()
  assert.equal(listed.tools.length, variants.length + 2)
  assert.ok(!listed._meta['io.deepseek.dsh/mcp-group-discovery']?.unavailable?.length)
})

test('任务号按 OpenAPI 契约逐字传输，超界请求在发到上游前拒绝', async t => {
  const manager = await managerModule(t), calls = []
  const contracts = {
    opaque: {type: 'string', pattern: '^[1-9][0-9]*$'},
    bounded: {type: 'string', minLength: 4, maxLength: 20, pattern: '^7[0-9]*$'},
    legacy: {type: 'integer', format: 'int64'},
    numeric: {type: 'number'},
  }
  let endpoint
  endpoint = await serve(t, (req, res) => {
    const path = new URL(req.url, endpoint).pathname
    res.setHeader('content-type', 'application/json')
    if (path === '/openapi.json') {
      const operation = (method, name, schema) => ({operationId: `${method}_${name}`,
        parameters: [{name: 'taskId', in: 'path', required: true, schema}], responses: {200: {description: 'ok'}}})
      return res.end(JSON.stringify({openapi: '3.0.0', info: {title: 'Task contract', version: '1'},
        servers: [{url: endpoint}], paths: Object.fromEntries(Object.entries(contracts).map(([name, schema]) => [
          `/${name}/{taskId}`, {get: operation('read', name, schema), post: operation('start', name, schema)},
        ]))}))
    }
    calls.push([req.method, path])
    res.end(JSON.stringify({path}))
  })
  const templates = Object.keys(contracts).map(name => `${endpoint}/${name}/{taskId}`)
  const names = Object.keys(contracts).map(name => `start_${name}`)
  const {origin, token, client: groupClient} = await groupServer(t, manager,
    [{id: 'api', enabled: true, specUrl: `${endpoint}/openapi.json`, tools: {mode: 'all', names: []}}],
    [{id: 'queries', members: [{serverId: 'api', names, resourceUris: [], resourceTemplates: templates}]}])
  const source = new Client({name: 'task-contract', version: '1'}, {versionNegotiation: {mode: 'auto'}})
  await source.connect(new StreamableHTTPClientTransport(new URL('/mcp/servers/api/v2', origin), {
    requestInit: {headers: {Authorization: `Bearer ${token}`}},
  }))
  t.after(() => source.close())
  const group = await groupClient(2)
  const {tools} = await group.listTools()
  const aliases = Object.fromEntries(Object.keys(contracts).map(name => [name, tools.find(tool =>
    tool._meta?.['io.deepseek.dsh/mcp-group-tool']?.sourceUri === `${endpoint}/${name}/{taskId}`)?.name]))
  const call = (client, name, taskId) => client.callTool({name, arguments: {taskId}})
  const read = (name, id) => source.readResource({uri: `${endpoint}/${name}/${id}`})
  const prefix = '7123781331989164033'
  for (const taskId of [prefix, prefix + '1', prefix + '2', prefix + '3'.repeat(13), prefix + '4'.repeat(241)]) {
    const path = `/opaque/${taskId}`
    assert.equal(JSON.parse((await read('opaque', taskId)).contents[0].text).path, path)
    assert.equal(JSON.parse((await call(group, aliases.opaque, taskId)).content[0].text).path, path)
    assert.equal(JSON.parse((await call(group, 'start_opaque', taskId)).content[0].text).path, path)
  }
  for (const [name, taskId] of [['legacy', '9223372036854775807'], ['bounded', prefix + '1'],
    ['numeric', Number.MAX_SAFE_INTEGER]]) {
    const path = `/${name}/${taskId}`
    assert.equal(JSON.parse((await read(name, taskId)).contents[0].text).path, path)
    assert.equal(JSON.parse((await call(group, aliases[name], taskId)).content[0].text).path, path)
    assert.equal(JSON.parse((await call(source, `start_${name}`, taskId)).content[0].text).path, path)
  }
  const before = calls.length
  for (const [name, ids] of [
    ['legacy', ['9223372036854775808', prefix + '1', '01', '%22123%22']],
    ['bounded', [prefix + '12', '700', '1234']],
    ['numeric', ['9007199254740992', '001', '1e3', '12.5']],
  ]) {
    for (const taskId of ids) await assert.rejects(read(name, taskId), /任务号/)
  }
  await assert.rejects(call(group, aliases.legacy, '9223372036854775808'), /任务号/)
  for (const client of [group, source]) await assert.rejects(call(client, 'start_legacy', '9223372036854775808'), /任务号/)
  await assert.rejects(call(group, aliases.numeric, 9007199254740992), /任务号/)
  assert.equal(calls.length, before)
})

test('三类发现遍历全部分页，模板不支持与坏来源不阻塞其他资源工具，二进制保留原文', async t => {
  const manager = await managerModule(t)
  let templatesSupported = true
  const endpoint = await serve(t, async (req, res) => {
    const handler = createMcpHandler(() => {
      const mcp = new McpServer({ name: 'paged', version: '1' }, { capabilities: { tools: {}, resources: {} } })
      mcp.server.setRequestHandler('tools/list', async request => ({ tools: [{ name: request.params?.cursor ? 'second' : 'first', inputSchema: { type: 'object' } }],
        ...(!request.params?.cursor ? { nextCursor: 'next' } : {}) }))
      mcp.server.setRequestHandler('tools/call', async () => ({ content: [{ type: 'text', text: 'second tool' }] }))
      mcp.server.setRequestHandler('resources/list', async request => ({ resources: [{ name: request.params?.cursor ? 'binary' : 'first', uri: request.params?.cursor ? 'fixture:/binary' : 'fixture:/first' }],
        ...(!request.params?.cursor ? { nextCursor: 'next' } : {}) }))
      mcp.server.setRequestHandler('resources/templates/list', async request => {
        if (!templatesSupported) throw new Error('unavailable')
        return { resourceTemplates: [{ name: request.params?.cursor ? 'second_template' : 'unsupported', uriTemplate: request.params?.cursor ? 'fixture:/{id}' : 'fixture:/{id*}' }],
          ...(!request.params?.cursor ? { nextCursor: 'next' } : {}) }
      })
      mcp.server.setRequestHandler('resources/read', async request => ({ contents: [{ uri: request.params.uri, mimeType: 'application/octet-stream', blob: 'AAEC' }] }))
      return mcp
    })
    try { await toNodeHandler(handler)(req, res) } finally { await handler.close() }
  })
  const servers = [{ id: 'paged', enabled: true, url: endpoint, tools: { mode: 'all', names: [] } },
    { id: 'offline', enabled: true, url: 'http://127.0.0.1:1/mcp', tools: { mode: 'all', names: [] } }]
  const groups = [{ id: 'pages', members: [{ serverId: 'paged', names: ['second'], resourceUris: ['fixture:/binary'],
    resourceTemplates: ['fixture:/{id*}', 'fixture:/{id}'] }, { serverId: 'offline', names: [], resourceUris: ['fixture:/missing'] }] }]
  const { client, origin } = await groupServer(t, manager, servers, groups), v2 = await client(2)
  const admin = await (await fetch(`${origin}/api/mcp-manager`, { method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ action: 'test', serverId: 'paged' }) })).json()
  assert.equal(admin.tools.length, 2); assert.equal(admin.resources.resources.length, 2); assert.equal(admin.resourceTemplates.resourceTemplates.length, 2)
  const list = await v2.listTools()
  assert.equal(list.tools.length, 3)
  assert.ok(list._meta[manager.GROUP_DISCOVERY_META_KEY].unavailable.some(value => value.includes('不支持')))
  assert.equal((await v2.callTool({ name: 'paged__second', arguments: {} })).content[0].text, 'second tool')
  const resource = list.tools.find(tool => tool._meta[manager.GROUP_TOOL_META_KEY].kind === 'resource')
  const result = await v2.callTool({ name: resource.name, arguments: {} })
  assert.match(result.content[0].text, /二进制/)
  assert.equal(result.structuredContent.contents[0].blob, 'AAEC')
  assert.equal(result.structuredContent.contents[0].mimeType, 'application/octet-stream')
  templatesSupported = false
  assert.equal((await v2.listTools()).tools.length, 2)
  assert.equal((await v2.callTool({ name: resource.name, arguments: {} })).structuredContent.contents[0].blob, 'AAEC')
})


test('分组调试通过实际已发布 v2 端点发现、调用、读 URI 与模板，拒绝混淆目标', async t => {
  const manager = await managerModule(t), reads = [], methods = []
  const upstream = await fixtureMcp(t, 'debug', reads)
  const servers = [{ id: 'source', enabled: true, url: upstream, tools: { mode: 'all', names: [] } }]
  const groups = [{ id: 'debug-group', members: [{ serverId: 'source', names: ['echo'], resourceUris: ['fixture:/same'], resourceTemplates: ['fixture:/item/{id}{?q}'] }] }]
  const { origin, client } = await groupServer(t, manager, servers, groups, methods)
  const post = async input => {
    const response = await fetch(`${origin}/api/mcp-manager`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ groupId: 'debug-group', ...input }) })
    return { status: response.status, value: await response.json() }
  }
  const discovered = await post({ action: 'test' })
  assert.equal(discovered.status, 200)
  const actual = await client(2)
  assert.deepEqual(discovered.value.tools.map(tool => tool.name), (await actual.listTools()).tools.map(tool => tool.name))
  assert.ok(methods.includes('tools/list') && methods.includes('resources/list'), '已初始化的 SDK 客户端访问实际分组端点')
  assert.match(JSON.stringify((await post({ action: 'callTool', toolName: 'echo', arguments: { value: 'ok' } })).value), /debug:ok/)
  const resource = discovered.value.resources.resources[0]
  assert.equal((await post({ action: 'readResource', uri: resource.uri })).status, 200)
  const template = discovered.value.resourceTemplates.resourceTemplates[0]
  assert.equal((await post({ action: 'readResource', uriTemplate: template.uriTemplate, arguments: { id: 'one', q: 'a b' } })).status, 200)
  assert.deepEqual(reads.map(read => read.uri), ['fixture:/same', 'fixture:/item/one?q=a%20b'])
  assert.equal((await post({ action: 'readResource', uriTemplate: 'fixture:/unselected/{id}', arguments: { id: 'one' } })).status, 400)
  assert.equal((await post({ action: 'readResource', uriTemplate: template.uriTemplate, arguments: [] })).status, 400)
  assert.equal((await post({ action: 'readResource', uriTemplate: template.uriTemplate, arguments: {} })).status, 400)
  assert.equal((await post({ action: 'test', serverId: 'source' })).status, 400)
  assert.equal((await post({ action: 'test', groupId: 'unsaved-draft' })).status, 404)
  assert.equal((await post({ action: 'refresh' })).status, 400)
})
