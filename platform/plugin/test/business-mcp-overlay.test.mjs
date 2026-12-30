import { executeNative } from './fixtures/native-tool.mjs'
import assert from 'node:assert/strict'
import { createHash, randomBytes } from 'node:crypto'
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import test from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { build } from 'esbuild'
import { load } from 'js-yaml'
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client'
import { harnessMcpConnections } from '../src/mcp/connections.ts'

// 沿用现有MCP测试的来源夹具，只在临时目录转译待测模块，不写lib/business制品。
async function sourceManager(t) {
  const directory = mkdtempSync(join(tmpdir(), 'business-manager-source-'))
  t.after(() => rmSync(directory, { recursive: true, force: true }))
  const pluginRoot = fileURLToPath(new URL('../', import.meta.url))
  symlinkSync(join(pluginRoot, 'node_modules'), join(directory, 'node_modules'), 'dir')
  const { managerSources } = await import('../build.mjs')
  const output = join(directory, 'manager.mjs')
  await build({ stdin: { contents: "export * from './src/mcp/manager.ts'; export { apply as applyPlatform } from './src/mcp/platform-manager.ts'; export { BusinessConnection } from './src/business-control/runtime.ts'; export { platformSourceUrl } from './src/business-control/group-link.ts'; export { resolveBusinessInstance } from './src/business-control/gateway.ts'",
    resolveDir: pluginRoot, loader: 'ts' }, outfile: output,
    bundle: true, platform: 'node', format: 'esm', packages: 'external', plugins: [managerSources],
    define: { __PLATFORM_MCP_IMPLEMENTATION_DIGEST__: JSON.stringify('fixture-only-source-module') } })
  return import(pathToFileURL(output).href)
}
import { configureBusinessControlStateRoot, getBusinessControl, sharedInstanceIdentity, withBusinessContext } from '../lib/business-control.js'
import { resolveBusinessInstance } from '../lib/business-gateway.js'
import { McpConfigStore, mcpRuntimeCatalogPath } from '../src/mcp/store.ts'
import { mcpCredentialPaths } from '../src/mcp/credential-path.ts'
import { businessAgentPath, workspaceConfigPath, workspaceIdentity } from '../src/workspace.ts'
import { runtimeModule } from '../../../runtime/adapters/dsh-web/src/resolve-runtime.ts'

const [{ Context }, { SystemPrompt }, { ToolRuntime }, { apply: applyNativeToolExecutor }, { createScope, scopeParentOf }] = await Promise.all([
  '@deepseek-ai/cordis', '@deepseek-ai/dsh-system-prompt', '@deepseek-ai/dsh-tools', '@deepseek-ai/dsh-tool-executor-native', '@deepseek-ai/dsh-scope',
].map(name => runtimeModule(name)))

async function platformProxy(t, apply, observe = () => {}) {
  const routes = []
  const server = createServer((request, response) => {
    observe(request)
    const path = new URL(request.url, 'http://localhost').pathname
    const route = routes.find(item => item.kind === 'exact' ? item.path === path : path.startsWith(item.path))
    if (!route) return response.writeHead(404).end()
    request.url = request.url.slice('/hep'.length)
    Promise.resolve(route.handler(request, response)).catch(error => {
      if (!response.headersSent) response.writeHead(500).end(String(error)); else response.destroy(error)
    })
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(async () => { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)) })
  const context = { get: () => undefined, effect: create => create(), on() {}, provide(name, value) { this[name] = value },
    webServer: { publicPath: path => `/hep${path}`, register: route => { routes.push({ ...route, path: `/hep${route.path}` }); return () => {} } },
    connection: { requestRejection: () => undefined, admit: () => ({ peer: { principal: { kind: 'owner' } } }) } }
  apply(context, { servers: { get: () => [] }, groups: { get: () => [] }, sharedToken: { get: () => '' } })
  return `http://127.0.0.1:${server.address().port}/hep/`
}

test('业务仅投影声明重叠连接，地址更新保留组身份并使用当前目标', async t => {
  const root = mkdtempSync(join(tmpdir(), 'business-mcp-overlay-'))
  const previousRoot = process.env.HARNESS_ASSET_ROOT
  const previousEntry = process.env.HARNESS_DSH_ENTRY
  process.env.HARNESS_ASSET_ROOT = root
  process.env.HARNESS_DSH_ENTRY ??= new URL('../package.json', import.meta.url).pathname
  t.after(() => {
    if (previousRoot === undefined) delete process.env.HARNESS_ASSET_ROOT
    else process.env.HARNESS_ASSET_ROOT = previousRoot
    if (previousEntry === undefined) delete process.env.HARNESS_DSH_ENTRY
    else process.env.HARNESS_DSH_ENTRY = previousEntry
    rmSync(root, { recursive: true, force: true })
  })
  mkdirSync(join(root, 'config'))
  mkdirSync(mcpCredentialPaths(root).directory, { recursive: true })
  const stateRoot = mkdtempSync(join(tmpdir(), 'business-mcp-state-'))
  t.after(() => rmSync(stateRoot, { recursive: true, force: true }))
  configureBusinessControlStateRoot(root, stateRoot)
  const binding = { workspaceId: workspaceIdentity(root).id, agentId: 'soc', instanceId: 'soc-instance',
    runtimeGeneration: 'generation-1', sourceDigest: `sha256:${'a'.repeat(64)}` }
  writeFileSync(join(root, 'config', 'sites.json'), JSON.stringify({ platform: '/hep/' }))
  writeFileSync(join(root, 'config', 'business-access.json'), JSON.stringify({ schemaVersion: 1, enabled: false,
    agents: [], gateway: { managementUrl: 'http://127.0.0.1:18120/hep/', instances: [
      { agentId: binding.agentId, instanceId: binding.instanceId, sourceDigest: binding.sourceDigest,
        accessMode: 'anonymous', identityMode: 'published' },
    ] } }))
  mkdirSync(join(root, '.local/instances/soc-instance'), { recursive: true })
  writeFileSync(join(root, '.local/instances/soc-instance/instance.json'), JSON.stringify({ asset_root: root, source_id: 'business:soc',
    agent_id: 'soc', web_base_path: '/agents/soc/instances/soc-instance/', business_control: {
      runtime_generation: binding.runtimeGeneration, source_digest: binding.sourceDigest, origin: 'http://127.0.0.1:44001' } }))
  const control = getBusinessControl(root)
  control.registerInstance(binding)
  control.bindSession(control.createContext(sharedInstanceIdentity(binding), binding), 'session-fixture')
  const execution = { agent: { session: { id: 'session-fixture' } }, callId: 'fixture-call' }
  const publicFile = join(root, 'config', 'mcp-manager.json')
  const secretFile = mcpCredentialPaths(root).file
  const sourceCalls = [], upstream = createServer((request, response) => {
    response.setHeader('content-type', 'application/json')
    if (/^\/[ab]\/openapi\.json$/.test(request.url)) return response.end(JSON.stringify({ openapi: '3.0.0', info: { title: 'fixture', version: '1' },
      servers: [{ url: sourceOrigin + request.url.slice(0, 2) }], paths: { '/echo': { get: { operationId: 'echo', responses: { 200: { description: 'ok' } } } } } }))
    if (request.url !== '/b/echo') return response.writeHead(404).end()
    sourceCalls.push({ path: request.url, credential: request.headers.authorization === 'fixture-replaced-credential' })
    response.end(JSON.stringify({ simulated: true, sideEffect: false, reached: 'b' }))
  })
  await new Promise(resolve => upstream.listen(0, '127.0.0.1', resolve))
  t.after(async () => { upstream.closeAllConnections(); await new Promise(resolve => upstream.close(resolve)) })
  const sourceOrigin = `http://127.0.0.1:${upstream.address().port}`
  const sourceA = `${sourceOrigin}/a/openapi.json`, sourceB = `${sourceOrigin}/b/openapi.json`
  const secret = 'fixture-private-credential'
  const platformServers = [
    { id: 'source', serverName: 'platform-label', enabled: true, specUrl: sourceA,
      authType: 'credential', tools: { mode: 'selected', names: ['echo', 'platform-only'] } },
    { id: 'platform-only', enabled: true, url: 'http://127.0.0.1:18103/mcp', tools: { mode: 'all', names: [] } },
  ]
  writeFileSync(publicFile, JSON.stringify({ schemaVersion: 1, servers: platformServers, groups: [
    { id: 'platform-only-group', members: [{ serverId: 'platform-only', names: ['write'] }] },
  ] }))
  writeFileSync(secretFile, JSON.stringify({ schemaVersion: 1, sharedToken: 'a'.repeat(64),
    servers: { source: { apiKey: secret } } }), { mode: 0o600 })
  const candidate = [
    { id: 'source', serverName: 'candidate-label', enabled: true, specUrl: 'http://127.0.0.1:1/old.json',
      tools: { mode: 'selected', names: ['echo', 'candidate-only'] } },
    { id: 'candidate-only', serverName: 'candidate-only', enabled: false,
      url: 'http://old-host:18120/hep/mcp/groups/candidate-only/v2', tools: { mode: 'all', names: [] } },
  ]
  const candidateGroups = [{ id: 'candidate-group', members: [{ serverId: 'source', names: ['echo'] }] }]
  const events = []
  const manager = await sourceManager(t), { apply } = manager, platformUrl = await platformProxy(t, manager.applyPlatform)
  const accessPath = join(root, 'config/business-access.json'), access = JSON.parse(readFileSync(accessPath, 'utf8'))
  access.gateway.managementUrl = platformUrl; writeFileSync(accessPath, JSON.stringify(access))
  const connection = { businessConfig: { assetRoot: root, binding }, control }
  const businessRuntime = { binding, groupUrl: id => new URL(`mcp/groups/${id}/v2`, platformUrl).href,
    groupFetch: (id, session) => manager.BusinessConnection.prototype.groupFetch.call(connection, id, session),
    sourceUrl: id => manager.platformSourceUrl(root, id), sourceFetch: (id, session) => manager.BusinessConnection.prototype.sourceFetch.call(connection, id, session) }
  const context = {
    get: name => name === 'businessRuntime' ? businessRuntime : undefined,
    effect: effect => effect(),
    on: name => events.push(name),
    provide(name, value) { this[name] = value },
    webServer: { publicPath: path => path, register: () => () => {} },
    connection: { requestRejection: () => undefined },
  }
  apply(context, { servers: { get: () => candidate }, groups: { get: () => candidateGroups },
    sharedToken: { get: () => 'b'.repeat(64) } })
  assert.ok(events.includes('agent/created'), '业务 Runtime 必须保留新 Session 自动装载')
  assert.equal(context.platformMcp.configuration, undefined, '业务 Runtime 不提供平台编辑入口')
  const projected = context.platformMcp.servers.get()
  assert.deepEqual(projected.map(server => server.id), ['source', 'candidate-only'])
  assert.equal(projected[0].serverName, 'candidate-label')
  assert.equal(projected[0].specUrl, undefined)
  assert.equal(projected[0].url, businessRuntime.sourceUrl('source'))
  assert.equal(projected[0].platformSource.endpoint, sourceA)
  assert.deepEqual(projected[0].tools, { mode: 'selected', names: ['echo'] })
  assert.equal(projected[1].url, businessRuntime.groupUrl('candidate-only'), '分组身份不变，旧宿主地址由当前平台入口派生')
  assert.equal(projected[0].apiKey, undefined, '上游凭据只留平台宿主')
  assert.equal(createHash('sha256').update(JSON.parse(readFileSync(secretFile, 'utf8')).servers.source.apiKey).digest('hex'), createHash('sha256').update(secret).digest('hex'))
  assert.equal(context.mcpSessionManager.currentGroup('platform-only-group', 2), undefined)
  const oldDigest = context.mcpSessionManager.currentGroup('candidate-group', 2).targetDigest
  const store = new McpConfigStore(root, () => {})
  let view = store.view()
  view = store.mutate([{ op: 'set', path: ['servers', '0', 'specUrl'], value: sourceB },
    { op: 'set', path: ['servers', '0', 'apiKey'], value: 'fixture-replaced-credential' }], view.revision)
  assert.equal(context.platformMcp.servers.get()[0].platformSource.endpoint, sourceB, '保存后新目录应使用平台当前目标')
  assert.equal(context.mcpSessionManager.currentGroup('candidate-group', 2).targetDigest, oldDigest,
    '分组身份由服务和选择定义，不包含地址或凭据')
  const current = await context.mcpSessionManager.callGroupTool('candidate-group', 2, 'source__echo', {},
    { 'io.deepseek.dsh/mcp-group-target': { version: 2, digest: oldDigest } }, execution)
  assert.equal(JSON.parse(current.content[0].text).reached, 'b')
  assert.deepEqual(sourceCalls, [{ path: '/b/echo', credential: true }])
  const saved = JSON.parse(readFileSync(publicFile, 'utf8'))
  assert.equal(saved.schemaVersion, 2)
  assert.deepEqual(saved.servers[0].auth,
    { type: 'header', name: 'Authorization', value: 'fixture-replaced-credential' })
  assert.equal(statSync(publicFile).mode & 0o777, 0o600)
  assert.equal(JSON.parse(readFileSync(secretFile, 'utf8')).servers.source.apiKey, secret)
  assert.ok(!readFileSync(mcpRuntimeCatalogPath(root), 'utf8').includes('fixture-replaced-credential'))
  view = store.mutate([{ op: 'set', path: ['servers', '0', 'enabled'], value: false }], view.revision)
  assert.equal(context.platformMcp.servers.get()[0].enabled, false)
  await assert.rejects(context.mcpSessionManager.callGroupTool('candidate-group', 2, 'source__echo', {},
    { 'io.deepseek.dsh/mcp-group-target': { version: 2, digest: oldDigest } }, execution), /已变化|已停用|不属于当前 MCP 范围/)
  store.mutate([{ op: 'set', path: ['servers'], value: platformServers.slice(1) }], view.revision)
  assert.equal(context.platformMcp.servers.get()[0].enabled, false, '平台服务移除后不能回退 Candidate 旧地址')
  assert.equal(context.platformMcp.servers.get()[0].specUrl, undefined)
  const restarted = { get: context.get, effect: context.effect, on: context.on,
    provide: context.provide, webServer: context.webServer, connection: context.connection }
  apply(restarted, { servers: { get: () => candidate }, groups: { get: () => candidateGroups },
    sharedToken: { get: () => 'b'.repeat(64) } })
  assert.equal(restarted.platformMcp.servers.get()[0].enabled, false, '业务实例重启时缺少同 ID 平台服务仍须停用')
  assert.equal(restarted.platformMcp.servers.get()[0].specUrl, undefined)
  assert.equal(restarted.platformMcp.servers.get()[1].url, businessRuntime.groupUrl('candidate-only'), '重启仍使用当前平台入口')
  assert.deepEqual(readdirSync(root).sort(), ['.local', 'config', 'mcp'])
  assert.deepEqual(readdirSync(join(root, '.local')).sort(), ['credentials', 'instances'])
  assert.deepEqual(readdirSync(join(root, '.local/credentials')), ['mcp-manager'])
})

test('平台保存连接后同一业务 Session 使用最新目标，停用后拒绝调用', async t => {
  const directory = mkdtempSync(join(tmpdir(), 'business-mcp-session-'))
  const root = join(directory, 'runtime-inputs')
  mkdirSync(root)
  const previousRoot = process.env.HARNESS_ASSET_ROOT
  const previousEntry = process.env.HARNESS_DSH_ENTRY
  process.env.HARNESS_ASSET_ROOT = root
  process.env.HARNESS_DSH_ENTRY ??= new URL('../package.json', import.meta.url).pathname
  let loaded, services
  const ctx = new Context()
  const scopes = []
  t.after(async () => {
    for (const scope of scopes) await scope.dispose()
    await loaded?.dispose()
    await services?.dispose()
    await ctx.fiber.dispose()
    if (previousRoot === undefined) delete process.env.HARNESS_ASSET_ROOT
    else process.env.HARNESS_ASSET_ROOT = previousRoot
    if (previousEntry === undefined) delete process.env.HARNESS_DSH_ENTRY
    else process.env.HARNESS_DSH_ENTRY = previousEntry
    rmSync(directory, { recursive: true, force: true })
  })
  mkdirSync(join(root, 'config'))
  mkdirSync(mcpCredentialPaths(root).directory, { recursive: true })
  mkdirSync(join(root, '.local', 'instances', 'soc-instance'), { recursive: true })
  const calls = []
  let origin
  const source = createServer(async (request, response) => {
    response.setHeader('content-type', 'application/json')
    if (request.url === '/a/openapi.json' || request.url === '/b/openapi.json') {
      const prefix = request.url.slice(0, 2)
      return response.end(JSON.stringify({ openapi: '3.0.0', info: { title: '业务来源', version: '1' },
        servers: [{ url: origin }], paths: { [`${prefix}/echo`]: { get: { operationId: 'echo', responses: { 200: { description: 'ok' } } } } } }))
    }
    if (request.url === '/trust') {
      const chunks = []; for await (const chunk of request) chunks.push(chunk)
      const body = JSON.parse(Buffer.concat(chunks).toString())
      return response.end(JSON.stringify({ valid: true, subjectId: body.subjectId,
        expiresAt: new Date(Date.now() + 60_000).toISOString() }))
    }
    if (request.url === '/b/echo') {
      calls.push({ path: request.url, hasCurrentCredential: request.headers.authorization?.includes('fixture-current-private') === true })
      return response.end(JSON.stringify({ reached: 'b' }))
    }
    response.writeHead(404).end()
  })
  await new Promise(resolve => source.listen(0, '127.0.0.1', resolve))
  t.after(async () => { source.closeAllConnections(); await new Promise(resolve => source.close(resolve)) })
  origin = `http://127.0.0.1:${source.address().port}`
  const publicFile = join(root, 'config', 'mcp-manager.json')
  const secretFile = mcpCredentialPaths(root).file
  writeFileSync(publicFile, JSON.stringify({ schemaVersion: 1, servers: [
    { id: 'source', serverName: 'platform-name', enabled: true, specUrl: `${origin}/a/openapi.json`,
      authType: 'credential', tools: { mode: 'all', names: [] } },
    { id: 'extra', enabled: true, url: 'http://127.0.0.1:1/mcp', tools: { mode: 'all', names: [] } },
  ], groups: [] }))
  writeFileSync(secretFile, JSON.stringify({ schemaVersion: 1, sharedToken: 'a'.repeat(64),
    servers: { source: { apiKey: 'fixture-old-private' } } }), { mode: 0o600 })
  const sourceDigest = `sha256:${'a'.repeat(64)}`
  writeFileSync(join(root, '.local', 'instances', 'soc-instance', 'instance.json'), JSON.stringify({ asset_root: root, source_id: 'business:soc',
    agent_id: 'soc', web_base_path: '/agents/soc/instances/soc-instance/',
    business_control: { runtime_generation: 'generation-1', source_digest: sourceDigest, origin: 'http://127.0.0.1:44001' } }))
  const access = { schemaVersion: 1, enabled: true,
    agents: [{ agentId: 'soc', enabled: true, subjects: ['A'], actions: ['*'], sourceDigest }],
    authentication: { endpoint: `${origin}/authenticate` },
    identityTrust: { endpoint: `${origin}/trust` },
    operations: [{ serverId: 'source', operationId: 'echo', kind: 'resource', target: `${origin}/b/echo`, method: 'GET' }],
    gateway: { instances: [{ agentId: 'soc', instanceId: 'soc-instance', sourceDigest }],
      sharedSecretFile: join(directory, 'business.secret'), managementUrl: 'http://127.0.0.1:18120/hep/' },
  }
  writeFileSync(join(root, 'config', 'business-access.json'), JSON.stringify(access))
  writeFileSync(join(root, 'config', 'sites.json'), JSON.stringify({ platform: '/hep/' }))
  writeFileSync(join(directory, 'business.secret'), randomBytes(48))
  const { binding } = resolveBusinessInstance(root, { agentId: 'soc', instanceId: 'soc-instance' })
  configureBusinessControlStateRoot(root, join(directory, 'business-state'))
  const control = getBusinessControl(root)
  control.setAvailable(true)
  control.registerInstance(binding)
  control.recordAgentAuthentication(binding)
  const snapshot = control.issueSnapshot(binding.instanceId)
  control.acknowledge(binding.instanceId, snapshot.restrictionVersion, snapshot.leaseId)
  const expiresAt = new Date(Date.now() + 60_000).toISOString()
  const identity = { subject: { id: 'A', kind: 'human', identitySource: origin },
    evidence: { issuer: origin, externalSubject: 'A', method: 'fixture', verifiedAt: new Date().toISOString(), expiresAt }, expiresAt }
  const base = control.createContext(identity, binding)
  const candidate = [{ id: 'source', serverName: 'candidate-name', enabled: true,
    specUrl: 'http://127.0.0.1:1/old.json', tools: { mode: 'selected', names: ['echo'] } }]
  const businessManager = await sourceManager(t)
  access.gateway.managementUrl = await platformProxy(t, businessManager.applyPlatform)
  writeFileSync(join(root, 'config/business-access.json'), JSON.stringify(access))
  const runtimeConnection = { businessConfig: { assetRoot: root, binding, sharedSecretFile: join(directory, 'business.secret') }, control }
  services = ctx.plugin({ name: 'business-mcp-overlay-services', apply(inner) {
    inner.provide('webServer', { publicPath: path => path, register: () => () => {} })
    inner.provide('connection', { requestRejection: () => undefined })
    inner.provide('businessRuntime', { binding, groupUrl: id => new URL(`mcp/groups/${id}/v2`, access.gateway.managementUrl).href,
      groupFetch: (id, session) => businessManager.BusinessConnection.prototype.groupFetch.call(runtimeConnection, id, session),
      sourceUrl: id => businessManager.platformSourceUrl(root, id),
      sourceFetch: (id, session) => businessManager.BusinessConnection.prototype.sourceFetch.call(runtimeConnection, id, session) })
    new SystemPrompt(inner, {})
    new ToolRuntime(inner); applyNativeToolExecutor(inner)
  } })
  await services
  loaded = ctx.plugin({ name: 'business-mcp-overlay-test', inject: ['businessRuntime', 'webServer', 'connection', 'tools'],
    apply(inner) { businessManager.apply(inner, { servers: { get: () => candidate }, groups: { get: () => [] },
      sharedToken: { get: () => 'b'.repeat(64) } }) } })
  await loaded
  const preset = {}
  // 源码转译/后台发现可能超过控制通道2秒租期；夹具模拟真实网关心跳，不改生产期限或拒绝断言。
  function heartbeat() {
    control.recordAgentAuthentication(binding)
    const current = control.issueSnapshot(binding.instanceId)
    control.acknowledge(binding.instanceId, current.restrictionVersion, current.leaseId)
  }
  async function newSession(id) {
    heartbeat()
    const agent = { id, session: { id } }
    const scope = createScope(ctx, agent, { parent: preset })
    agent.ctx = scope.ctx
    assert.equal(scopeParentOf(agent), preset)
    scopes.push(scope)
    control.bindSession(base, id)
    await ctx.serial('agent/created', { agent })
    return agent
  }
  const name = 'mcp__candidate-name__echo'
  async function waitForTool(agent, previous) {
    for (let i = 0; i < 300 && (!ctx.tools.get(name, agent) || ctx.tools.get(name, agent) === previous); i++) await new Promise(resolve => setTimeout(resolve, 10))
    assert.ok(ctx.tools.get(name, agent), '后台发现完成后应注册工具')
    assert.notEqual(ctx.tools.get(name, agent), previous)
  }
  const first = await newSession('session-A')
  await waitForTool(first)
  await assert.rejects(ctx.tools.get(name, first).execute({}, {
    agent: { session: { id: 'unbound-authenticated-session' } }, callId: 'unknown-authenticated-call', signal: new AbortController().signal,
  }), /缺少受信 Session 归属/, '需要登录的实例仍拒绝未知 Session')
  assert.deepEqual(calls, [], '未知认证 Session 不得到达上游')
  assert.ok(ctx.mcpSessionManager, '业务 manager 应完成装载')
  assert.deepEqual(ctx.platformMcp.servers.get().map(server => server.id), ['source'])
  assert.ok(ctx.tools.get(name, first), `首个 Session 装载 Candidate 固定工具名，当前工具=${JSON.stringify(ctx.tools.schemas(first).map(tool => tool.name))}`)
  assert.equal(ctx.tools.get('mcp__platform-name__echo', first), undefined)
  assert.equal(ctx.tools.get('mcp__extra__echo', first), undefined)
  const store = new McpConfigStore(root, () => {})
  const previousTool = ctx.tools.get(name, first)
  let view = store.view()
  view = store.mutate([{ op: 'set', path: ['servers', '0', 'specUrl'], value: `${origin}/b/openapi.json` },
    { op: 'set', path: ['servers', '0', 'apiKey'], value: 'fixture-current-private' }], view.revision)
  heartbeat()
  const oldCall = await executeNative(ctx, { name, arguments: {}, callId: 'old-call', agent: first,
    signal: new AbortController().signal })
  assert.equal(oldCall.isError, false, JSON.stringify(oldCall))
  assert.deepEqual(calls, [{ path: '/b/echo', hasCurrentCredential: true }], '同一 Session 直接使用平台最新目标和凭据')
  const second = await newSession('session-B')
  await waitForTool(second, previousTool)
  assert.ok(ctx.tools.get(name, second), '保存后新 Session 保留 Candidate 工具名并装载新目标')
  heartbeat()
  const currentCall = await executeNative(ctx, { name, arguments: {}, callId: 'current-call', agent: second,
    signal: new AbortController().signal })
  assert.equal(currentCall.isError, false, JSON.stringify(currentCall))
  assert.deepEqual(calls, Array.from({ length: 2 }, () => ({ path: '/b/echo', hasCurrentCredential: true })))
  const saved = JSON.parse(readFileSync(publicFile, 'utf8'))
  assert.equal(saved.schemaVersion, 2)
  assert.deepEqual(saved.servers[0].auth,
    { type: 'header', name: 'Authorization', value: 'fixture-current-private' })
  assert.equal(statSync(publicFile).mode & 0o777, 0o600)
  assert.equal(JSON.parse(readFileSync(secretFile, 'utf8')).servers.source.apiKey, 'fixture-old-private')
  assert.ok(!readFileSync(mcpRuntimeCatalogPath(root), 'utf8').includes('fixture-current-private'))
  view = store.mutate([{ op: 'set', path: ['servers', '0', 'enabled'], value: false }], view.revision)
  heartbeat()
  const disabledCall = await executeNative(ctx, { name, arguments: {}, callId: 'disabled-call', agent: second,
    signal: new AbortController().signal })
  assert.equal(disabledCall.isError, true)
  assert.match(JSON.stringify(disabledCall), /目标已变化|已停用|连接或工具范围已变化/)
  assert.equal(calls.length, 2, '平台停用后旧 Session 不得继续触达目标')
  const third = await newSession('session-C')
  for (let i = 0; i < 300 && ctx.tools.get(name, third); i++) await new Promise(resolve => setTimeout(resolve, 10))
  assert.equal(ctx.tools.get(name, third), undefined, '停用后的新 Session 不得装载工具')
  assert.deepEqual(readdirSync(root).sort(), ['.local', 'config', 'mcp'], '业务读取根仅含真实挂载输入，不含 workspace.json/研究材料')
  assert.deepEqual(readdirSync(join(root, '.local')).sort(), ['credentials', 'instances'])
  assert.equal(JSON.parse(readFileSync(join(root, '.local/instances/soc-instance/instance.json'), 'utf8')).source_id, 'business:soc')
  assert.deepEqual(readdirSync(join(root, '.local/credentials')), ['mcp-manager'])
})

test('显式组引用仅投影所选成员，缺组/成员/取消/未知Session不分发且不新增主子客户端', async t => {
  const root = mkdtempSync(join(tmpdir(), 'business-group-reference-'))
  const previousRoot = process.env.HARNESS_ASSET_ROOT, previousEntry = process.env.HARNESS_DSH_ENTRY
  process.env.HARNESS_ASSET_ROOT = root
  process.env.HARNESS_DSH_ENTRY ??= new URL('../package.json', import.meta.url).pathname
  t.after(() => {
    if (previousRoot === undefined) delete process.env.HARNESS_ASSET_ROOT; else process.env.HARNESS_ASSET_ROOT = previousRoot
    if (previousEntry === undefined) delete process.env.HARNESS_DSH_ENTRY; else process.env.HARNESS_DSH_ENTRY = previousEntry
    rmSync(root, { recursive: true, force: true })
  })
  mkdirSync(join(root, 'config'))
  mkdirSync(mcpCredentialPaths(root).directory, { recursive: true })
  writeFileSync(mcpCredentialPaths(root).file, JSON.stringify({ schemaVersion: 1, sharedToken: 'a'.repeat(64), servers: { member: { apiKey: 'fixture-private' } } }))
  writeFileSync(join(root, 'config/sites.json'), JSON.stringify({ platform: '/hep/' }))
  writeFileSync(join(root, 'config/business-access.json'), JSON.stringify({ schemaVersion: 1, enabled: false, agents: [],
    gateway: { managementUrl: 'http://127.0.0.1:18120/hep/', instances: [{ agentId: 'soc', instanceId: 'fixture', sourceDigest: 'fixed', identityMode: 'development', accessMode: 'anonymous' }] } }))
  const names = ['one', 'two', 'three', 'four', 'five', 'six'], fetches = []
  const upstreamHandler = (request, response) => {
    const currentOrigin = `http://${request.headers.host}`
    response.setHeader('content-type', 'application/json')
    if (request.url === '/openapi') return response.end(JSON.stringify({ openapi: '3.0.0', info: { title: 'fixture', version: '1' }, servers: [{ url: currentOrigin }],
      paths: Object.fromEntries([...names.map(name => [`/${name}`, { post: { operationId: name, responses: { 200: { description: 'ok' } } } }]),
        ['/tasks/{taskId}', { get: { operationId: 'task', parameters: [{ name: 'taskId', in: 'path', required: true, schema: { type: 'integer' } }], responses: { 200: { description: 'ok' } } } }]]) }))
    fetches.push({ url: new URL(request.url, currentOrigin).href })
    response.end(JSON.stringify({ code: 200, data: { fixture: true }, simulated: true, sideEffect: false }))
  }
  const upstream = createServer(upstreamHandler)
  await new Promise(resolve => upstream.listen(0, '127.0.0.1', resolve))
  t.after(async () => { upstream.closeAllConnections(); await new Promise(resolve => upstream.close(resolve)) })
  const upstreamOrigin = `http://127.0.0.1:${upstream.address().port}`, uri = `${upstreamOrigin}/tasks/{taskId}`
  const group = { id: 'declared-reference', members: [{ serverId: 'member', names, resourceUris: [], resourceTemplates: [uri] }] }
  const platform = { schemaVersion: 1, servers: [{ id: 'member', enabled: true, authType: 'credential', specUrl: `${upstreamOrigin}/openapi`, tools: { mode: 'all', names: [] } }],
    groups: [group, { id: 'not-declared', members: [{ serverId: 'member', names: ['extra'] }] }] }
  const file = join(root, 'config/mcp-manager.json')
  writeFileSync(file, JSON.stringify(platform))
  const manager = await sourceManager(t), { apply, validateConfiguration } = manager
  assert.throws(() => validateConfiguration({ servers: [], groups: [group], sharedToken: '' }), /分组成员/,
    '孤立旧种子在缺成员连接时确实非法，不能单独部署')
  mkdirSync(join(root, '.local/instances/fixture'), { recursive: true })
  writeFileSync(join(root, '.local/instances/fixture/instance.json'), JSON.stringify({ asset_root: root, source_id: 'business:soc', agent_id: 'soc',
    web_base_path: '/agents/soc/instances/fixture/', business_control: { runtime_generation: 'one', source_digest: 'fixed', origin: 'http://127.0.0.1:44001' } }))
  const accessPath = join(root, 'config/business-access.json'), access = JSON.parse(readFileSync(accessPath, 'utf8'))
  access.gateway.managementUrl = await platformProxy(t, manager.applyPlatform)
  writeFileSync(accessPath, JSON.stringify(access))
  const control = getBusinessControl(root), { binding } = manager.resolveBusinessInstance(root, { agentId: 'soc', instanceId: 'fixture' })
  control.registerInstance(binding)
  control.bindSession(control.createContext(sharedInstanceIdentity(binding), binding), 'fixture-session')
  const connection = { businessConfig: { assetRoot: root, binding }, control }
  const handlers = {}, runtime = { groupUrl: id => new URL(`mcp/groups/${id}/v2`, access.gateway.managementUrl).href,
    groupFetch: (id, session) => manager.BusinessConnection.prototype.groupFetch.call(connection, id, session),
    sourceUrl: id => manager.platformSourceUrl(root, id),
    sourceFetch: (id, session) => manager.BusinessConnection.prototype.sourceFetch.call(connection, id, session) }
  const context = { get: key => key === 'businessRuntime' ? runtime : undefined, effect: create => create(),
    on(name, handler) { handlers[name] = handler }, provide(name, value) { this[name] = value },
    webServer: { publicPath: path => path, register: () => () => {} }, connection: { requestRejection: () => undefined } }
  const registered = []
  const agent = depth => ({ id: `agent-${depth}`, session: { id: 'fixture-session', header: { delegationDepth: depth } },
    ctx: { effect: create => create(), tools: { register: tool => { registered.push(tool.name); return () => {} } } } })
  apply(context, { servers: { get: () => [] }, groups: { get: () => [group] }, sharedToken: { get: () => '' } })
  assert.deepEqual(context.platformMcp.groups.get(), [group])
  assert.doesNotThrow(() => validateConfiguration({ servers: context.platformMcp.servers.get(),
    groups: context.platformMcp.groups.get(), sharedToken: '' }), '真实原生schema在依赖解析后通过，不放宽校验')
  assert.equal(context.platformMcp.servers.get().length, 1)
  assert.deepEqual(context.platformMcp.servers.get()[0].tools, { mode: 'selected', names })
  assert.equal(context.platformMcp.servers.get()[0].apiKey, undefined)
  assert.equal(context.platformMcp.servers.get()[0].url, runtime.sourceUrl('member'))
  assert.equal(context.platformMcp.servers.get()[0].platformSource.endpoint, `${upstreamOrigin}/openapi`)
  assert.equal(context.mcpSessionManager.currentGroup('not-declared', 2), undefined)
  const target = context.mcpSessionManager.currentGroup(group.id, 2)
  assert.ok(target?.targetDigest)
  await handlers['agent/created']({ agent: agent(0) })
  await handlers['agent/created']({ agent: agent(1) })
  assert.deepEqual(registered, [], '主子均不额外挂载组内部来源')
  const aborted = new AbortController(); aborted.abort()
  await assert.rejects(context.mcpSessionManager.callGroupTool(group.id, 2, 'one', {},
    { 'io.deepseek.dsh/mcp-group-target': { version: 2, digest: target.targetDigest } },
    { agent: agent(0), callId: 'cancelled', signal: aborted.signal }), /abort/i)
  await assert.rejects(context.mcpSessionManager.callGroupTool(group.id, 2, 'one', {},
    { 'io.deepseek.dsh/mcp-group-target': { version: 2, digest: target.targetDigest } },
    { agent: { id: 'unknown', session: { id: 'unbound' } }, callId: 'unknown' }), /Session/)
  assert.deepEqual(fetches, [])
  const directory = await withBusinessContext(control.contextForSession('fixture-session'), () => context.mcpSessionManager.listGroupTools(group.id, 2))
  assert.equal(directory.tools.length, 7, '六个已选工具和单模板，不包含未声明平台组')
  assert.equal(directory.tools.filter(tool => tool._meta['io.deepseek.dsh/mcp-group-tool'].kind === 'template').length, 1)
  assert.ok(directory.tools.every(tool => tool._meta['io.deepseek.dsh/mcp-group-tool'].serverId === 'member'))
  const selected = directory.tools.find(tool => tool.name === 'one')
  await context.mcpSessionManager.callGroupTool(group.id, 2, selected.name, {}, selected._meta,
    { agent: agent(0), callId: 'fixture-leaf', signal: new AbortController().signal })
  assert.equal(fetches.length, 1)
  assert.equal(fetches[0].url, `${upstreamOrigin}/one`)
  fetches.length = 0
  const movedUpstream = createServer(upstreamHandler)
  await new Promise(resolve => movedUpstream.listen(0, '127.0.0.1', resolve))
  t.after(async () => { movedUpstream.closeAllConnections(); await new Promise(resolve => movedUpstream.close(resolve)) })
  const movedOrigin = `http://127.0.0.1:${movedUpstream.address().port}`
  platform.servers[0].specUrl = `${movedOrigin}/openapi`
  platform.groups[0] = { ...group, members: [{ ...group.members[0], resourceTemplates: [`${movedOrigin}/tasks/{taskId}`] }] }
  writeFileSync(file, JSON.stringify(platform))
  const movedGroups = context.platformMcp.groups.get()
  assert.equal(movedGroups[0].members[0].resourceTemplates[0], `${movedOrigin}/tasks/{taskId}`,
    '旧来源 origin 的显式组引用按相同 path 与参数迁至平台当前资源')
  const movedDirectory = await withBusinessContext(control.contextForSession('fixture-session'), () => context.mcpSessionManager.listGroupTools(group.id, 2))
  assert.equal(movedDirectory.tools.length, 7, '上游端口变更后保持六工具和一个类型模板')
  const movedTask = movedDirectory.tools.find(tool => tool._meta['io.deepseek.dsh/mcp-group-tool'].kind === 'template')
  assert.equal(movedTask.inputSchema.properties.taskId.type, 'integer')
  await context.mcpSessionManager.callGroupTool(group.id, 2, movedTask.name, { taskId: 8001 }, movedTask._meta,
    { agent: agent(0), callId: 'fixture-moved-resource', signal: new AbortController().signal })
  assert.deepEqual(fetches, [{ url: `${movedOrigin}/tasks/8001` }])
  fetches.length = 0
  for (const change of [() => { platform.groups = [] }, () => { platform.groups = [{ ...group, members: [] }] }, () => { platform.groups = [{ ...group, members: [] }]; platform.servers = [] }]) {
    change(); writeFileSync(file, JSON.stringify(platform))
    if (!platform.servers.length) writeFileSync(mcpCredentialPaths(root).file, JSON.stringify({ schemaVersion: 1, sharedToken: 'a'.repeat(64), servers: {} }))
    assert.deepEqual(context.platformMcp.groups.get(), [])
    assert.deepEqual(context.platformMcp.servers.get(), [])
    assert.equal(context.mcpSessionManager.currentGroup(group.id, 2), undefined)
  }
  assert.deepEqual(fetches, [])
})

test('真实资产 Harness 经业务 overlay 和远程 v2 保留 SOC 与资产发现组合绑定', async t => {
  const assetRoot = process.env.HARNESS_ASSET_ROOT
  assert.ok(assetRoot, '专项测试通过 source platform/tool-env.sh 定位真实业务仓与平台配置')
  const agentRoot = dirname(businessAgentPath(assetRoot, 'security-operations-expert', 'harness.yaml'))
  const harness = load(readFileSync(join(agentRoot, 'harness.yaml'), 'utf8'))
  const managed = join(agentRoot, harness.loadable_assets.managed_root)
  const preset = load(readFileSync(join(agentRoot, harness.loadable_assets.preset_root, harness.loadable_assets.preset_file), 'utf8'))
  const backendEntry = preset.find(plugin => plugin.id === 'asset-onboarding-runtime' && plugin.disabled !== true)
  const guardEntry = preset.find(plugin => plugin.id === 'security-operations-guard' && plugin.disabled !== true)
  assert.ok(backendEntry && guardEntry, '真实主 Preset 必须声明实际运行的 backend 与模型 Guard')
  const native = harnessMcpConnections(managed, basename(harness.loadable_assets.profile_patch))
  const selected = native.servers.find(server => server.id === 'asset-management')
  assert.ok(selected, '必须测试真实 Harness 声明，不能以手工连接替代')
  assert.deepEqual(native.groups, [], '真实业务仅使用远程分组，不添加本地组绕过选择')
  const writes = ['create_soc_asset_probe', 'create_soc_discovery_identify', 'create_soc_discovery_tasks',
    'start_soc_discovery_tasks', 'create_soc_discovery_tasks_adopt', 'create_soc_asset']
  const reads = ['get_soc_discovery_tasks_by_task_id', 'get_soc_discovery_tasks_scope', 'get_soc_asset_by_asset_id', 'list_soc_asset']
  const discoveryTools = ['discover_assets', 'get_composition_run', 'get_composition_artifact']
  const socTools = [...writes, ...reads], allTools = [...socTools, ...discoveryTools].sort()
  const readPaths = ['/soc/discovery/tasks/{taskId}', '/soc/discovery/tasks/{taskId}/scope', '/soc/asset/{assetId}', '/soc/asset/list']
  const saved = JSON.parse(readFileSync(workspaceConfigPath(assetRoot, 'mcp-manager.json'), 'utf8'))
  const savedGroup = saved.groups.find(group => group.id === selected.id)
  assert.ok(savedGroup, '数据仓必须登记资产 MCP 分组')
  assert.deepEqual(savedGroup.members.map(member => member.serverId).sort(), ['ai-soc-master', 'platform-compositions'])
  const socMemberIndex = savedGroup.members.findIndex(member => member.serverId === 'ai-soc-master')
  const member = savedGroup.members[socMemberIndex]
  const compositionMember = savedGroup.members.find(member => member.serverId === 'platform-compositions')
  const source = saved.servers.find(server => server.id === member.serverId)
  assert.ok(source?.specUrl && source.enabled !== false, 'SOC 来源必须登记为已启用的 OpenAPI 服务')
  assert.deepEqual([...member.names].sort(), [...writes].sort())
  assert.deepEqual([...compositionMember.names].sort(), [...discoveryTools].sort())
  const templates = new Map(member.resourceTemplates.map(uri => {
    const relativeUri = uri.replace(/^https?:\/\/[^/]+/, '')
    return [relativeUri.split('{?')[0], relativeUri]
  }))
  assert.equal(member.resourceTemplates.length, readPaths.length)
  assert.deepEqual([...templates.keys()].sort(), [...readPaths].sort())

  const catalogFile = workspaceConfigPath(assetRoot, 'mcp-compositions.json')
  const catalog = JSON.parse(readFileSync(catalogFile, 'utf8'))
  const discoveryPackage = catalog.compositions.find(entry => entry.id === 'asset-discovery')
  assert.ok(discoveryPackage, '数据仓必须登记已发布的资产发现组合包')
  const manifest = readFileSync(join(dirname(catalogFile), discoveryPackage.path), 'utf8')
  const { published } = JSON.parse(manifest)
  assert.equal(published?.toolName, discoveryTools[0])

  const root = mkdtempSync(join(tmpdir(), 'asset-harness-overlay-'))
  const previousEntry = process.env.HARNESS_DSH_ENTRY
  process.env.HARNESS_ASSET_ROOT = root
  process.env.HARNESS_DSH_ENTRY ??= new URL('../package.json', import.meta.url).pathname
  t.after(() => {
    process.env.HARNESS_ASSET_ROOT = assetRoot
    if (previousEntry === undefined) delete process.env.HARNESS_DSH_ENTRY; else process.env.HARNESS_DSH_ENTRY = previousEntry
    rmSync(root, { recursive: true, force: true })
  })
  // 读取 Preset 实际声明的 mjs 产物，只导出已审阅的公开纯函数，不执行 apply 或整个业务入口。
  const output = join(root, 'asset-backend.mjs')
  await build({ stdin: { contents: [
    `export { createAssetGroupBackend } from ${JSON.stringify(`./${basename(backendEntry.name)}`)}`,
    `export { createSecurityOperationsGuard } from ${JSON.stringify(`./${basename(guardEntry.name)}`)}`,
  ].join('\n'), resolveDir: managed, loader: 'js' }, outfile: output, bundle: true, treeShaking: true, platform: 'node', format: 'esm', packages: 'external' })
  const { createAssetGroupBackend, createSecurityOperationsGuard } = await import(pathToFileURL(output).href)
  const writePaths = ['/soc/asset/probe', '/soc/discovery/identify', '/soc/discovery/tasks',
    '/soc/discovery/tasks/{taskId}/start', '/soc/discovery/tasks/{taskId}/adopt', '/soc/asset']
  const hidden = 'fixture_unselected_asset_write', calls = [], routing = []
  const listParameters = templates.get('/soc/asset/list').match(/\{\?([^}]+)\}$/)[1].split(',')
  const parameters = path => [...(path.includes('{taskId}') ? [{ name: 'taskId', in: 'path', required: true, schema: { type: 'integer', format: 'int64' } }] : []),
    ...(path.includes('{assetId}') ? [{ name: 'assetId', in: 'path', required: true, schema: { type: 'integer' } }] : [])]
  const paths = Object.fromEntries([...writes, hidden].map((operationId, index) => {
    const path = writePaths[index] ?? '/fixture-unselected'
    return [path, { post: { operationId, parameters: parameters(path), requestBody: { required: true, content: { 'application/json': {
      schema: { type: 'object', properties: { autoAdopt: { type: 'boolean', enum: [false] } }, required: ['autoAdopt'] },
    } } }, responses: { 200: { description: 'fixture only' } } } }]
  }))
  for (const [index, operationId] of reads.entries()) {
    const path = readPaths[index]
    paths[path] = { ...paths[path], get: { operationId, parameters: [...parameters(path),
      ...(index === 3 ? listParameters.map(name => ({ name, in: 'query', schema: { type: ['pageNum', 'pageSize'].includes(name) ? 'integer' : 'string' } })) : [])],
      responses: { 200: { description: 'fixture only' } } } }
  }
  const upstream = createServer(async (request, response) => {
    const url = new URL(request.url, `http://${request.headers.host}`)
    response.setHeader('content-type', 'application/json')
    if (url.pathname === '/openapi.json') return response.end(JSON.stringify({ openapi: '3.0.0', info: { title: '无外部副作用的 SOC 边界夹具', version: '1' },
      servers: [{ url: url.origin }], paths }))
    const chunks = []; for await (const chunk of request) chunks.push(chunk)
    const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString()) : undefined
    calls.push({ method: request.method, path: request.url, body, subject: request.headers['x-control-subject-id'] })
    const data = url.pathname === '/soc/asset/list' ? { rows: [{ assetId: 9106, ip: '192.0.2.1' }], total: 1 }
      : { taskId: /^\/soc\/discovery\/tasks\/(\d+)/.exec(url.pathname)?.[1] ?? '8001', assetId: 9106,
        stage: 'preview', autoAdopt: false, fixture: true, sideEffect: false }
    response.end(JSON.stringify({ code: 200, data }))
  })
  await new Promise(resolve => upstream.listen(0, '127.0.0.1', resolve))
  t.after(async () => { upstream.closeAllConnections(); await new Promise(resolve => upstream.close(resolve)) })
  const origin = `http://127.0.0.1:${upstream.address().port}`
  const resourceTemplates = [...templates.values()].map(uri => `${origin}${uri}`)
  const platformConfig = { schemaVersion: 1,
    servers: [{ id: source.id, enabled: source.enabled, specUrl: `${origin}/openapi.json`, tools: source.tools }],
    groups: [{ ...savedGroup, members: savedGroup.members.map(item => item === member ? { ...item, resourceTemplates } : item) }] }
  const fixtureManifest = join(root, 'mcp', discoveryPackage.path)
  mkdirSync(dirname(fixtureManifest), { recursive: true })
  writeFileSync(fixtureManifest, manifest)
  writeFileSync(join(root, 'mcp/compositions.json'), JSON.stringify({ ...catalog, compositions: [discoveryPackage] }))
  writeFileSync(join(root, 'mcp/manager.json'), JSON.stringify(platformConfig))
  mkdirSync(join(root, 'config'))
  mkdirSync(mcpCredentialPaths(root).directory, { recursive: true })
  writeFileSync(mcpCredentialPaths(root).file, JSON.stringify({ schemaVersion: 1, sharedToken: 'a'.repeat(64), servers: {} }))
  writeFileSync(join(root, 'config/sites.json'), JSON.stringify({ platform: '/hep/' }))
  const sourceDigest = `sha256:${'c'.repeat(64)}`, sessionId = 'asset-harness-session', instanceId = 'asset-harness-instance'
  const access = { schemaVersion: 1, enabled: false, agents: [], riskAssessment: { endpoint: origin, testRunId: 'asset-harness-fixture' },
    gateway: { managementUrl: 'http://127.0.0.1:18120/hep/', instances: [{ agentId: harness.agent.id, instanceId, sourceDigest,
      accessMode: 'anonymous', identityMode: 'development' }] } }
  writeFileSync(join(root, 'config/business-access.json'), JSON.stringify(access))
  mkdirSync(join(root, '.local/instances', instanceId), { recursive: true })
  writeFileSync(join(root, '.local/instances', instanceId, 'instance.json'), JSON.stringify({ asset_root: root,
    source_id: `business:${harness.agent.id}`, agent_id: harness.agent.id, web_base_path: `/agents/${harness.agent.id}/instances/${instanceId}/`,
    business_control: { runtime_generation: 'one', source_digest: sourceDigest, origin: 'http://127.0.0.1:44001' } }))
  configureBusinessControlStateRoot(root, join(root, 'business-state'))
  const manager = await sourceManager(t)
  const applyAssetPlatform = (context, config) => {
    manager.applyPlatform(context, config)
    // 发布目录和组合查询走原生服务，隔离工作流执行入口。
    context.platformMcp.compositionExtension.workflows = { [published.workflow]: {
      inputSchema: { type: 'object' }, sourceDigest: published.implementation,
      connections: config => Object.values(config.connections),
      execute() { assert.fail('本用例不得执行资产发现工作流') },
    } }
  }
  access.gateway.managementUrl = await platformProxy(t, applyAssetPlatform, request => {
    const encoded = request.headers['x-harness-business-context']
    if (encoded) routing.push(JSON.parse(Buffer.from(encoded, 'base64url').toString()).routing)
  })
  writeFileSync(join(root, 'config/business-access.json'), JSON.stringify(access))
  const control = getBusinessControl(root), { binding } = manager.resolveBusinessInstance(root, { agentId: harness.agent.id, instanceId })
  control.registerInstance(binding)
  const business = control.createContext(sharedInstanceIdentity(binding), binding)
  control.bindSession(business, sessionId)
  const connection = { businessConfig: { assetRoot: root, binding }, control }
  const remoteCalls = []
  let rewriteContents
  const runtime = { binding, groupUrl: id => new URL(`mcp/groups/${id}/v2`, access.gateway.managementUrl).href,
    groupFetch: (id, session) => {
      const fetcher = manager.BusinessConnection.prototype.groupFetch.call(connection, id, session)
      return async (input, init) => {
        const request = new Request(input, init)
        const rpc = request.method === 'POST' ? await request.clone().json() : undefined
        if (rpc?.method === 'tools/call') remoteCalls.push(rpc.params.name)
        const response = await fetcher(request)
        if (!rewriteContents || rpc?.method !== 'tools/call' || !reads.slice(0, 2).includes(rpc.params.name)) return response
        // 只在远程 MCP HTTP 回执边界注入错误；实际目录、摘要、选择及派发均由原生 manager 执行。
        let rewritten = false
        const rewrite = payload => {
          if (payload.result?.structuredContent?.contents) {
            payload.result.structuredContent.contents = rewriteContents(payload.result.structuredContent.contents)
            rewritten = true
          }
          return JSON.stringify(payload)
        }
        const text = await response.text(), headers = new Headers(response.headers)
        const body = headers.get('content-type')?.includes('application/json') ? rewrite(JSON.parse(text))
          : text.replace(/^data: ?([^\r\n]+)/gm, (_line, data) => `data: ${rewrite(JSON.parse(data))}`)
        assert.equal(rewritten, true, '错误夹具必须改变真实 MCP 工具回执，不能仅触发前置失败')
        headers.delete('content-length')
        return new Response(body, { status: response.status, headers })
      }
    },
    sourceUrl: id => manager.platformSourceUrl(root, id), sourceFetch: (id, session) => manager.BusinessConnection.prototype.sourceFetch.call(connection, id, session) }
  const context = { get: key => key === 'businessRuntime' ? runtime : undefined, effect: create => create(), on() {},
    provide(name, value) { this[name] = value }, webServer: { publicPath: path => path, register: () => () => {} }, connection: { requestRejection: () => undefined } }
  let candidate = structuredClone(native)
  const fixtureSelection = candidate.servers.find(server => server.id === selected.id)
  manager.apply(context, { servers: { get: () => candidate.servers }, groups: { get: () => candidate.groups }, sharedToken: { get: () => candidate.sharedToken } })
  const backend = createAssetGroupBackend(context)
  const exec = callId => ({ callId, signal: new AbortController().signal, agent: { id: sessionId, session: { id: sessionId,
    header: { id: sessionId, version: 4, createdAt: 0, isSeeded: false }, snapshotEvents: () => [{ type: 'turn/start' },
      { type: 'user/message', data: { id: 'fixture-user', source: { kind: 'user' }, content: [{ type: 'text', text: '仅专项夹具验证，不执行真实扫描或纳管' }] } }] } } })
  const client = new Client({ name: 'asset-harness-regression', version: '1' })
  await client.connect(new StreamableHTTPClientTransport(new URL(runtime.groupUrl(selected.id)), { fetch: runtime.groupFetch(selected.id, sessionId) }))
  t.after(() => client.close())
  const remote = await client.listTools()
  const assertDirectory = tools => {
    assert.deepEqual(tools.map(tool => tool.name).sort(), allTools)
    for (const tool of tools) {
      const readIndex = reads.indexOf(tool.name)
      assert.deepEqual(tool._meta['io.deepseek.dsh/mcp-group-tool'], {
        serverId: discoveryTools.includes(tool.name) ? compositionMember.serverId : member.serverId,
        sourceName: tool.name, kind: readIndex < 0 ? 'tool' : 'template',
        ...(readIndex < 0 ? {} : { sourceUri: `${origin}${templates.get(readPaths[readIndex])}` }),
      })
    }
  }
  assertDirectory(remote.tools)

  for (const { label, visible, denied } of [
    { label: '空 selected 返回零绑定并拒绝全部 13 项', visible: [], denied: allTools },
    { label: '仅选择 SOC 时资产发现缺少绑定且拒绝三个组合工具', visible: socTools, denied: discoveryTools },
  ]) await t.test(label, async () => {
    fixtureSelection.tools = { mode: 'selected', names: [...visible] }
    const directory = await context.mcpSessionManager.listGroupTools(selected.id, 2)
    assert.deepEqual(directory.tools.map(tool => tool.name).sort(), [...visible].sort())
    const status = await backend.status(exec('missing-discovery-status'))
    assert.equal(status.tooling_ready, false)
    assert.equal(status.discovery_composition.ready, false)
    assert.equal(status.binding_error, 'ASSET_GROUP_BINDING_MISSING')
    assert.deepEqual(status.binding_details, { operation: discoveryTools[0], missing_operations: discoveryTools })
    const socSelected = visible.length > 0
    assert.equal(status.interfaces_loaded, socSelected)
    for (const { operation, registered_count, source_verified } of status.interfaces) {
      assert.equal(registered_count, Number(socSelected), operation)
      assert.equal(source_verified, socSelected, operation)
    }
    for (const name of denied) await assert.rejects(context.mcpSessionManager.callGroupTool(selected.id, 2, name,
      { taskId: 8001, body: { autoAdopt: false } }, remote._meta, exec(`denied-${name}`)), /不属于当前 MCP 范围/)
    assert.deepEqual(remoteCalls, [], '未选择的工具不得进入远程派发')
    assert.deepEqual(calls, [], '目录和未就绪状态不得触达 SOC 业务接口')
  })
  candidate = native // 正向严格消费真实 seed；不在测试内补齐正确 names。
  await t.test('真实 seed 绑定六写四模板和三个组合工具，status 仅查询目录', async () => {
    assert.equal(selected.tools.mode, 'selected')
    assert.deepEqual([...selected.tools.names].sort(), allTools)
    assert.equal(context.platformMcp.servers.get().find(server => server.id === selected.id).url, runtime.groupUrl(selected.id))
    assert.equal(context.mcpSessionManager.currentGroup(selected.id, 2), undefined, '此路径必须经过远程连接，而非本地组捷径')
    const directory = await context.mcpSessionManager.listGroupTools(selected.id, 2)
    assertDirectory(directory.tools)
    const status = await backend.status(exec('ready-status'))
    assert.equal(status.tooling_ready, true)
    assert.equal(status.binding_error, null)
    assert.deepEqual(status.discovery_composition, { ready: true, tool: discoveryTools[0],
      target_digest: remote._meta['io.deepseek.dsh/mcp-group-target'].digest })
    assert.ok(status.interfaces.every(item => item.registered_count === 1 && item.source_verified))
    assert.equal(status.task_query_template_count, 1)
    assert.equal(status.task_scope_template_count, 1)
    assert.ok(status.readonly_bindings.every(item => item.count === 1))
    assert.deepEqual(remoteCalls, [], '就绪检查只读取远程目录')
    assert.deepEqual(calls, [], '目录和就绪状态不得触达 SOC 业务接口')
  })
  await t.test('四资源经真实 backend 与远程 MCP 读派发', async () => {
    const wire = await client.callTool({ name: reads[0], arguments: { taskId: 8001 }, _meta: remote._meta })
    assert.equal(wire.structuredContent.contents[0].uri,
      `mcp-group:/${selected.id}/${member.serverId}/t/${Buffer.from(readPaths[0]).toString('base64url')}`,
      '真实 OpenAPI 分组回执使用不含部署 origin 的稳定代理 URI')
    const before = calls.length, failures = []
    for (const [index, operation] of reads.entries()) {
      try {
        const result = index < 2 ? await backend.resource(8001, exec(operation), operation)
          : await backend.readAsset(operation, index === 2 ? { assetId: 9106 } : { ip: '192.0.2.1', pageNum: 1, pageSize: 10 }, exec(operation))
        assert.equal(index < 2 ? result.taskId : index === 2 ? result.assetId : result.rows[0].assetId, index < 2 ? '8001' : 9106)
      } catch (error) { failures.push(`${operation}: ${error.message}`) }
    }
    assert.deepEqual(calls.slice(before).map(call => [call.method, call.path]), [
      ['GET', '/soc/discovery/tasks/8001'], ['GET', '/soc/discovery/tasks/8001/scope'],
      ['GET', '/soc/asset/9106'], ['GET', '/soc/asset/list?pageNum=1&pageSize=10&ip=192.0.2.1'],
    ])
    assert.deepEqual(failures, [])
  })
  await t.test('19 位 taskId 经 int64 模板与 backend 查询不丢精度', async () => {
    const taskId = '9223372036854775807', before = calls.length, failures = []
    for (const operation of reads.slice(0, 2)) {
      try { assert.equal((await backend.resource(taskId, exec(`long-${operation}`), operation)).taskId, taskId) }
      catch (error) { failures.push(`${operation}: ${error.message}`) }
    }
    assert.deepEqual(calls.slice(before).map(call => [call.method, call.path]), [
      ['GET', `/soc/discovery/tasks/${taskId}`], ['GET', `/soc/discovery/tasks/${taskId}/scope`],
    ])
    assert.deepEqual(failures, [])
  })
  await t.test('错误 group/source/taskId、无关模板和重复正文不能冒充已绑定任务资源', async () => {
    const faults = [
      ['wrong-group', entries => entries.map(item => ({ ...item, uri: item.uri.replace(`/${selected.id}/`, '/wrong-group/') }))],
      ['wrong-source', entries => entries.map(item => ({ ...item, uri: item.uri.replace(`/${member.serverId}/`, '/wrong-source/') }))],
      ['wrong-task', entries => entries.map(item => ({ ...item, uri: `${item.uri}?taskId=8002` }))],
      ['unrelated-template', entries => entries.map(item => ({ ...item,
        uri: `mcp-group:/${selected.id}/${member.serverId}/t/${Buffer.from(readPaths[2]).toString('base64url')}` }))],
      ['duplicate-content', entries => [...entries, { ...entries[0] }]],
    ]
    try {
      for (const [label, corrupt] of faults) for (const operation of reads.slice(0, 2)) {
        rewriteContents = corrupt
        const before = calls.length
        await assert.rejects(backend.resource(8001, exec(`${label}-${operation}`), operation), /回执与已绑定资源URI不匹配/)
        assert.equal(calls.length, before + 1, '必须在真实派发后的回执绑定边界拒绝')
      }
    } finally { rewriteContents = undefined }
  })
  await t.test('旧绝对 URI 仅兼容已核来源、模板及本次 taskId', async () => {
    try {
      for (const operation of reads.slice(0, 2)) for (const query of ['', '?taskId=8001']) {
        const uri = remote.tools.find(tool => tool.name === operation)._meta['io.deepseek.dsh/mcp-group-tool'].sourceUri
        rewriteContents = entries => entries.map(item => ({ ...item,
          uri: `mcp-group:/${selected.id}/${member.serverId}/t/${Buffer.from(uri).toString('base64url')}${query}` }))
        assert.equal((await backend.resource(8001, exec(`legacy-${operation}-${query}`), operation)).taskId, '8001')
      }
    } finally { rewriteContents = undefined }
  })
  await t.test('六写可由受信 backend 派发，但模型直调 Guard 仍拒绝且自动纳管关闭', async () => {
    const guard = createSecurityOperationsGuard()
    for (const operation of writes) {
      for (const sourceId of [selected.id, member.serverId]) assert.match(guard.decide({ ...exec(`model-${operation}`),
        name: `mcp__${sourceId}__${operation}`, arguments: {} }), /受信纳管流程/)
      const result = await backend.call(operation, { ...(['start_soc_discovery_tasks', 'create_soc_discovery_tasks_adopt'].includes(operation) ? { taskId: 8001 } : {}),
        body: { autoAdopt: false } }, exec(`runtime-${operation}`))
      assert.equal(result.sideEffect, false)
    }
    const dispatched = calls.filter(call => call.method === 'POST')
    assert.equal(dispatched.length, 6, '仅有六次显式夹具调用，不自动追加 adopt/create')
    assert.deepEqual(dispatched.map(call => call.path), writePaths.map(path => path.replace('{taskId}', '8001')))
    assert.ok(dispatched.every(call => call.body.autoAdopt === false))
    assert.ok(calls.every(call => call.subject === business.subject.id), '实际叶子请求保留业务主体，不能降级为平台管理身份')
    assert.ok(routing.some(value => value.sessionId === sessionId && value.invocationId === `runtime-${writes[0]}`))
  })
  await t.test('远端新增工具不扩大真实 seed 的 selected 范围', async () => {
    const store = new McpConfigStore(root, () => {})
    store.mutate([{ op: 'set', path: ['groups', '0', 'members', String(socMemberIndex), 'names'], value: [...member.names, hidden] }], store.view().revision)
    assert.ok((await client.listTools()).tools.some(tool => tool.name === hidden), '外部远程目录真实提供反例工具')
    assert.ok(!(await context.mcpSessionManager.listGroupTools(selected.id, 2)).tools.some(tool => tool.name === hidden))
    const before = calls.length, remoteBefore = remoteCalls.length
    await assert.rejects(context.mcpSessionManager.callGroupTool(selected.id, 2, hidden, { body: { autoAdopt: false } }, undefined, exec('unselected')), /不属于当前 MCP 范围/)
    assert.equal(remoteCalls.length, remoteBefore)
    assert.equal(calls.length, before, '未选工具在本地范围边界拒绝，不向上游派发')
  })
})
