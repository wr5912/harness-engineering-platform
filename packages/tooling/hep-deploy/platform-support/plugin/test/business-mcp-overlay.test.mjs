import { publishedMcpServices } from './fixtures/published-mcp.mjs'
import { bindPlatformEntry } from '../../../../../host/hep-context/contracts/platform-entry.ts'
import { executeNative } from './fixtures/native-tool.mjs'
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { once } from 'node:events'
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import test from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { build } from 'esbuild'
import { resolveBusinessInstance } from '@harness-engineering-platform/harness-platform/business-entry-contract'
import { linkPlatformFixtureModules } from '../../../../../../tests/support/testkit.mts'
import { useFileMcpRegistries, writeConvertedMcpFixture } from '../../../../../../tests/support/mcp.mts'
import { load } from 'js-yaml'
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client'
import { toNodeHandler } from '@modelcontextprotocol/node'
import { createMcpHandler, McpServer } from '@modelcontextprotocol/server'
import { mcpConnectionsFromPatches } from '@harness-engineering-platform/hep-mcp/harness-connections'
import { readNativeStandalonePaths, standaloneSourcePatches } from '../../../../../runtime/hep-business-runtime/adapter/standalone/source.mts'

// 沿用现有MCP测试的来源夹具，只在临时目录转译待测模块，不写lib/business制品。
async function sourceManager(t) {
  const directory = mkdtempSync(join(tmpdir(), 'business-manager-source-'))
  t.after(() => rmSync(directory, { recursive: true, force: true }))
  const programRoot = fileURLToPath(new URL('../../../../../../', import.meta.url))
  await linkPlatformFixtureModules(directory)
  const { managerSources } = await import('../../../build/runtime-bundles.mts')
  const output = join(directory, 'bundle', 'manager.mjs')
  await build({ stdin: { contents: [
    "export * from './packages/host/hep-mcp/src/manager-assembly.ts'",
    "export { apply as applyPlatform } from './packages/host/hep-mcp/src/index.ts'",
    "export { createPlatformContext } from './packages/host/hep-context/src/index.ts'",
    "export { BusinessConnection } from './packages/runtime/hep-business-runtime/src/index.ts'",
    "export { configureBusinessControlStateRoot, getBusinessControl, sharedInstanceIdentity, withBusinessContext } from '@harness-engineering-platform/hep-business-control/runtime-control'",
    "export { platformSourceUrl } from './packages/host/hep-mcp/contracts/platform-links.ts'",
  ].join('\n'),
    resolveDir: programRoot, loader: 'ts' }, outfile: output,
    bundle: true, platform: 'node', format: 'esm', packages: 'external', plugins: [managerSources],
    alias: { '@harness-engineering-platform/hep-business-control/managed-rpc': fileURLToPath(new URL('../../../../../host/hep-business-control/src/managed-rpc.ts', import.meta.url)) },
    define: { __PLATFORM_MCP_IMPLEMENTATION_DIGEST__: JSON.stringify('fixture-only-source-module') } })
  return import(pathToFileURL(output).href)
}
import { McpConfigStore } from '../../../../../host/hep-mcp/contracts/configuration-store.ts'
import { mcpRuntimeCatalogPath } from '../../../../../host/hep-mcp/contracts/runtime-catalog.ts'
import { platformMcpConfigurationScope } from '@harness-engineering-platform/hep-mcp/mcp-configuration-scope'
import { businessAgentsRoot, workspaceConfigPath, workspaceIdentity } from '../../../../../host/hep-context/contracts/workspace.ts'
import { runtimeModule } from '../../../../../host/hep-context/contracts/dsh-runtime.ts'

const [{ Context }, { SystemPrompt }, { ToolRuntime }, { apply: applyNativeToolExecutor }, { createScope, scopeParentOf }] = await Promise.all([
  '@deepseek-ai/cordis', '@deepseek-ai/dsh-system-prompt', '@deepseek-ai/dsh-tools', '@deepseek-ai/dsh-tool-registry-native', '@deepseek-ai/dsh-scope',
].map(name => runtimeModule(name)))

async function platformProxy(t, { applyPlatform, createPlatformContext }, observe = () => {}) {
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
  const root = process.env.HARNESS_ASSET_ROOT
  const context = { ...publishedMcpServices(root, createPlatformContext(root)), effect: create => create(), on() {}, provide(name, value) { this[name] = value },
    webServer: { publicPath: path => `/hep${path}`, register: route => { routes.push({ ...route, path: `/hep${route.path}` }); return () => {} } },
    connection: { requestRejection: () => undefined, admit: () => ({ peer: { principal: { kind: 'owner' } } }) } }
  applyPlatform(context, { servers: { get: () => [] }, groups: { get: () => [] }, sharedToken: { get: () => '' } })
  return `http://127.0.0.1:${server.address().port}/hep/`
}

function assertPublicationDirectories(root) {
  assert.deepEqual(readdirSync(root).sort(), ['.hep', '.tmp', 'config'])
  assert.deepEqual(readdirSync(join(root, '.tmp')).sort(), ['work'])
  assert.deepEqual(readdirSync(join(root, '.tmp/work')), [], '配置发布后应清除暂存文件')
  assert.deepEqual(readdirSync(join(root, '.hep/state')).sort(), ['instances', 'mcp'])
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
  useFileMcpRegistries(t)
  mkdirSync(join(root, 'config'))
  const stateRoot = mkdtempSync(join(tmpdir(), 'business-mcp-state-'))
  t.after(() => rmSync(stateRoot, { recursive: true, force: true }))
  const manager = await sourceManager(t)
  const { apply, configureBusinessControlStateRoot, getBusinessControl, sharedInstanceIdentity } = manager
  configureBusinessControlStateRoot(root, stateRoot)
  const binding = { workspaceId: workspaceIdentity(root).id, agentId: 'soc', instanceId: 'soc-instance',
    runtimeGeneration: 'generation-1', sourceDigest: `sha256:${'a'.repeat(64)}` }
  writeFileSync(join(root, 'config', 'sites.json'), JSON.stringify({ platform: '/hep/' }))
  writeFileSync(join(root, 'config', 'business-access.json'), JSON.stringify({ schemaVersion: 1, enabled: false,
    agents: [], gateway: { instances: [
      { agentId: binding.agentId, instanceId: binding.instanceId, sourceDigest: binding.sourceDigest,
        accessMode: 'anonymous', identityMode: 'published' },
    ] } }))
  mkdirSync(join(root, '.hep/state/instances/soc-instance'), { recursive: true })
  writeFileSync(join(root, '.hep/state/instances/soc-instance/instance.json'), JSON.stringify({ asset_root: root, source_id: 'business:soc',
    agent_id: 'soc', web_base_path: '/agents/soc/instances/soc-instance/', business_control: {
      runtime_generation: binding.runtimeGeneration, source_digest: binding.sourceDigest, origin: 'http://127.0.0.1:44001' } }))
  const control = getBusinessControl(root)
  control.registerInstance(binding)
  control.bindSession(control.createContext(sharedInstanceIdentity(binding), binding), 'session-fixture')
  const execution = { agent: { session: { id: 'session-fixture' } }, callId: 'fixture-call' }
  const configFile = join(root, 'config', 'mcp-manager.json')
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
  writeConvertedMcpFixture(configFile, { schemaVersion: 1, servers: platformServers, groups: [
    { id: 'platform-only-group', members: [{ serverId: 'platform-only', names: ['write'] }] },
  ] }, { schemaVersion: 1, sharedToken: 'a'.repeat(64), servers: { source: { apiKey: secret } } })
  const candidate = [
    { id: 'source', serverName: 'candidate-label', enabled: true, specUrl: 'http://127.0.0.1:1/old.json',
      tools: { mode: 'selected', names: ['echo', 'candidate-only'] } },
    { id: 'candidate-only', serverName: 'candidate-only', enabled: false,
      url: 'http://old-host:18120/hep/mcp/groups/candidate-only/v2', tools: { mode: 'all', names: [] } },
  ]
  const candidateGroups = [{ id: 'candidate-group', members: [{ serverId: 'source', names: ['echo'] }] }]
  const events = []
  const platformUrl = await platformProxy(t, manager)
  bindPlatformEntry(root, platformUrl)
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
  assert.equal(context.mcpSessionManager.currentGroup('platform-only-group', 2), undefined)
  const oldDigest = context.mcpSessionManager.currentGroup('candidate-group', 2).targetDigest
  const store = new McpConfigStore(platformMcpConfigurationScope(root), () => {})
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
  const saved = JSON.parse(readFileSync(configFile, 'utf8'))
  assert.equal(saved.schemaVersion, 2)
  assert.deepEqual(saved.servers[0].auth,
    { type: 'header', name: 'Authorization', value: 'fixture-replaced-credential' })
  assert.equal(statSync(configFile).mode & 0o777, 0o600)
  const runtime = readFileSync(mcpRuntimeCatalogPath(root), 'utf8')
  assert.ok(!runtime.includes(secret) && !runtime.includes('fixture-replaced-credential'))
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
  assertPublicationDirectories(root)
})

test('平台保存连接后结算失效在途调用，旧和新业务 Session 的下一次调用使用当前目标', async t => {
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
  useFileMcpRegistries(t)
  mkdirSync(join(root, 'config'))
  mkdirSync(join(root, '.hep/state', 'instances', 'soc-instance'), { recursive: true })
  const calls = []
  const releaseOldReply = Promise.withResolvers()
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
    if (request.url === '/a/echo') {
      calls.push({ path: request.url, hasOldCredential: request.headers.authorization?.includes('fixture-old-private') === true })
      source.emit('old-request-arrived')
      await releaseOldReply.promise
      return response.end(JSON.stringify({ reached: 'a' }))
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
  const configFile = join(root, 'config', 'mcp-manager.json')
  writeConvertedMcpFixture(configFile, { schemaVersion: 1, servers: [
    { id: 'source', serverName: 'platform-name', enabled: true, specUrl: `${origin}/a/openapi.json`,
      authType: 'credential', tools: { mode: 'all', names: [] } },
    { id: 'extra', enabled: true, url: 'http://127.0.0.1:1/mcp', tools: { mode: 'all', names: [] } },
  ], groups: [] }, { schemaVersion: 1, sharedToken: 'a'.repeat(64), servers: { source: { apiKey: 'fixture-old-private' } } })
  const sourceDigest = `sha256:${'a'.repeat(64)}`
  writeFileSync(join(root, '.hep/state', 'instances', 'soc-instance', 'instance.json'), JSON.stringify({ asset_root: root, source_id: 'business:soc',
    agent_id: 'soc', web_base_path: '/agents/soc/instances/soc-instance/',
    business_control: { runtime_generation: 'generation-1', source_digest: sourceDigest, origin: 'http://127.0.0.1:44001' } }))
  const access = { schemaVersion: 1, enabled: true,
    agents: [{ agentId: 'soc', enabled: true, subjects: ['A'], actions: ['*'], sourceDigest }],
    authentication: { endpoint: `${origin}/authenticate` },
    identityTrust: { endpoint: `${origin}/trust` },
    operations: [{ serverId: 'source', operationId: 'echo', kind: 'resource', target: `${origin}/{route}/echo`, method: 'GET' }],
    gateway: { instances: [{ agentId: 'soc', instanceId: 'soc-instance', sourceDigest }],
      sharedSecretFile: join(directory, 'business.secret') },
  }
  writeFileSync(join(root, 'config', 'business-access.json'), JSON.stringify(access))
  writeFileSync(join(root, 'config', 'sites.json'), JSON.stringify({ platform: '/hep/' }))
  writeFileSync(join(directory, 'business.secret'), randomBytes(48))
  const businessManager = await sourceManager(t)
  const { binding } = await resolveBusinessInstance(root, { agentId: 'soc', instanceId: 'soc-instance' })
  businessManager.configureBusinessControlStateRoot(root, join(directory, 'business-state'))
  const control = businessManager.getBusinessControl(root)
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
  const platformUrl = await platformProxy(t, businessManager)
  bindPlatformEntry(root, platformUrl)
  writeFileSync(join(root, 'config/business-access.json'), JSON.stringify(access))
  const runtimeConnection = { businessConfig: { assetRoot: root, binding, sharedSecretFile: join(directory, 'business.secret') }, control }
  const discovery = new Client({ name: 'instance-catalog', version: '1' })
  const sourceUrl = businessManager.platformSourceUrl(root, 'source')
  const discoveryFetch = businessManager.BusinessConnection.prototype.sourceFetch.call(runtimeConnection, 'source', 'unbound-session')
  await discovery.connect(new StreamableHTTPClientTransport(new URL(sourceUrl), { fetch: discoveryFetch }))
  t.after(() => discovery.close())
  assert.deepEqual((await discovery.listTools()).tools.map(tool => tool.name), ['echo'])
  await assert.rejects(discovery.callTool({ name: 'echo' }), /缺少当前 Session/)
  assert.deepEqual(calls, [])

  services = ctx.plugin({ name: 'business-mcp-overlay-services', apply(inner) {
    inner.provide('webServer', { publicPath: path => path, register: () => () => {} })
    inner.provide('connection', { requestRejection: () => undefined })
    inner.provide('businessRuntime', { binding, groupUrl: id => new URL(`mcp/groups/${id}/v2`, platformUrl).href,
      groupFetch: (id, session) => businessManager.BusinessConnection.prototype.groupFetch.call(runtimeConnection, id, session),
      sourceUrl: id => businessManager.platformSourceUrl(root, id),
      sourceFetch: (id, session) => businessManager.BusinessConnection.prototype.sourceFetch.call(runtimeConnection, id, session) })
    new SystemPrompt(inner, SystemPrompt.Config({}))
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
  assert.ok(ctx.tools.get(name, first), '首个 Session 装载 Candidate 固定工具名')
  assert.equal(ctx.tools.get('mcp__platform-name__echo', first), undefined)
  assert.equal(ctx.tools.get('mcp__extra__echo', first), undefined)
  const store = new McpConfigStore(platformMcpConfigurationScope(root), () => {})
  const previousTool = ctx.tools.get(name, first)
  let view = store.view()
  heartbeat()
  const observed = once(source, 'old-request-arrived', { signal: AbortSignal.timeout(4000) })
  const firstRequest = executeNative(ctx, { name, arguments: {}, callId: 'in-flight-call', agent: first,
    signal: AbortSignal.timeout(8000) })
  try {
    const reachedOldTarget = await Promise.race([observed.then(() => true), firstRequest.then(() => false)])
    assert.equal(reachedOldTarget, true, '先确认在途请求已经到达旧目标，再保存新地址')
    view = store.mutate([{ op: 'set', path: ['servers', '0', 'specUrl'], value: `${origin}/b/openapi.json` },
      { op: 'set', path: ['servers', '0', 'apiKey'], value: 'fixture-current-private' }], view.revision)
  } finally {
    releaseOldReply.resolve()
  }
  const inFlight = await firstRequest
  assert.equal(inFlight.isError, true, '接口不返回已撤销目标的在途结果')
  assert.match(inFlight.error?.message ?? '', /目标已变化或已停用/)
  assert.ok(!inFlight.content.some(part => part.text?.includes('"reached":"a"')), '旧来源结果未进入 Session')
  assert.deepEqual(calls, [{ path: '/a/echo', hasOldCredential: true }], '已发调用不重放到新目标')
  heartbeat()
  const oldCall = await executeNative(ctx, { name, arguments: {}, callId: 'old-call', agent: first,
    signal: new AbortController().signal })
  assert.equal(oldCall.isError, false, JSON.stringify(oldCall))
  assert.deepEqual(calls.slice(1), [{ path: '/b/echo', hasCurrentCredential: true }], '同一 Session 直接使用平台最新目标和凭据')
  const second = await newSession('session-B')
  await waitForTool(second, previousTool)
  assert.ok(ctx.tools.get(name, second), '保存后新 Session 保留 Candidate 工具名并装载新目标')
  heartbeat()
  const currentCall = await executeNative(ctx, { name, arguments: {}, callId: 'current-call', agent: second,
    signal: new AbortController().signal })
  assert.equal(currentCall.isError, false, JSON.stringify(currentCall))
  assert.deepEqual(calls.slice(1), Array.from({ length: 2 }, () => ({ path: '/b/echo', hasCurrentCredential: true })))
  const saved = JSON.parse(readFileSync(configFile, 'utf8'))
  assert.equal(saved.schemaVersion, 2)
  assert.deepEqual(saved.servers[0].auth,
    { type: 'header', name: 'Authorization', value: 'fixture-current-private' })
  assert.equal(statSync(configFile).mode & 0o777, 0o600)
  const runtime = readFileSync(mcpRuntimeCatalogPath(root), 'utf8')
  assert.ok(!runtime.includes('fixture-old-private') && !runtime.includes('fixture-current-private'))
  view = store.mutate([{ op: 'set', path: ['servers', '0', 'enabled'], value: false }], view.revision)
  heartbeat()
  const disabledCall = await executeNative(ctx, { name, arguments: {}, callId: 'disabled-call', agent: second,
    signal: new AbortController().signal })
  assert.equal(disabledCall.isError, true)
  assert.match(JSON.stringify(disabledCall), /目标已变化|已停用|连接或工具范围已变化/)
  assert.equal(calls.length, 3, '平台停用后旧 Session 不得继续触达目标')
  const third = await newSession('session-C')
  for (let i = 0; i < 300 && ctx.tools.get(name, third); i++) await new Promise(resolve => setTimeout(resolve, 10))
  assert.equal(ctx.tools.get(name, third), undefined, '停用后的新 Session 不得装载工具')
  assertPublicationDirectories(root)
  assert.equal(JSON.parse(readFileSync(join(root, '.hep/state/instances/soc-instance/instance.json'), 'utf8')).source_id, 'business:soc')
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
  useFileMcpRegistries(t)
  mkdirSync(join(root, 'config'))
  writeFileSync(join(root, 'config/sites.json'), JSON.stringify({ platform: '/hep/' }))
  writeFileSync(join(root, 'config/business-access.json'), JSON.stringify({ schemaVersion: 1, enabled: false, agents: [],
    gateway: { instances: [{ agentId: 'soc', instanceId: 'fixture', sourceDigest: 'fixed', identityMode: 'development', accessMode: 'anonymous' }] } }))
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
  const save = () => {
    const servers = platform.servers.length ? { member: { apiKey: 'fixture-private' } } : {}
    writeConvertedMcpFixture(file, platform, { schemaVersion: 1, sharedToken: 'a'.repeat(64), servers })
    new McpConfigStore(platformMcpConfigurationScope(root), () => {}).prepareRuntimeCatalog()
  }
  save()
  const manager = await sourceManager(t)
  const { apply, getBusinessControl, sharedInstanceIdentity, validateConfiguration, withBusinessContext } = manager
  assert.throws(() => validateConfiguration({ servers: [], groups: [group], sharedToken: '' }), /分组成员/,
    '孤立旧种子在缺成员连接时确实非法，不能单独部署')
  mkdirSync(join(root, '.hep/state/instances/fixture'), { recursive: true })
  writeFileSync(join(root, '.hep/state/instances/fixture/instance.json'), JSON.stringify({ asset_root: root, source_id: 'business:soc', agent_id: 'soc',
    web_base_path: '/agents/soc/instances/fixture/', business_control: { runtime_generation: 'one', source_digest: 'fixed', origin: 'http://127.0.0.1:44001' } }))
  const platformUrl = await platformProxy(t, manager)
  bindPlatformEntry(root, platformUrl)
  const control = getBusinessControl(root), { binding } = await resolveBusinessInstance(root, { agentId: 'soc', instanceId: 'fixture' })
  control.registerInstance(binding)
  control.bindSession(control.createContext(sharedInstanceIdentity(binding), binding), 'fixture-session')
  const connection = { businessConfig: { assetRoot: root, binding }, control }
  const handlers = {}, runtime = { groupUrl: id => new URL(`mcp/groups/${id}/v2`, platformUrl).href,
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
  save()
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
    change(); save()
    assert.deepEqual(context.platformMcp.groups.get(), [])
    assert.deepEqual(context.platformMcp.servers.get(), [])
    assert.equal(context.mcpSessionManager.currentGroup(group.id, 2), undefined)
  }
  assert.deepEqual(fetches, [])
})

test('托管分组装载禁止混合组的资源注册，普通组保留原生资源', async t => {
  const root = mkdtempSync(join(tmpdir(), 'business-mixed-mcp-'))
  const previousRoot = process.env.HARNESS_ASSET_ROOT
  process.env.HARNESS_ASSET_ROOT = root
  t.after(() => {
    if (previousRoot === undefined) delete process.env.HARNESS_ASSET_ROOT
    else process.env.HARNESS_ASSET_ROOT = previousRoot
    rmSync(root, { recursive: true, force: true })
  })
  useFileMcpRegistries(t)
  const protocol = createMcpHandler(() => {
    const remote = new McpServer({ name: 'managed-publication-fixture', version: '1' }, {
      capabilities: { tools: {}, resources: {} },
    })
    remote.server.setRequestHandler('tools/list', async () => ({
      tools: [{ name: 'read_sample', inputSchema: { type: 'object' } }],
    }))
    remote.server.setRequestHandler('resources/list', async () => ({
      resources: [{ name: '样例', uri: 'sample:/ordinary' }],
    }))
    return remote
  })
  const endpoint = createServer(toNodeHandler(protocol))
  await new Promise(resolve => endpoint.listen(0, '127.0.0.1', resolve))
  t.after(async () => {
    await protocol.close()
    endpoint.closeAllConnections()
    await new Promise(resolve => endpoint.close(resolve))
  })
  const base = `http://127.0.0.1:${endpoint.address().port}/hep/`
  bindPlatformEntry(root, base)
  const leaf = { serverId: 'fixture-source', names: ['read_sample'], resourceUris: ['sample:/ordinary'] }
  const groups = [
    { id: 'mixed', members: [leaf, { serverId: 'platform-compositions', names: ['read_composed_sample'] }] },
    { id: 'ordinary', members: [leaf] },
  ]
  writeConvertedMcpFixture(join(root, 'config/mcp-manager.json'), { schemaVersion: 1,
    groups, servers: [{ id: leaf.serverId, enabled: true, url: base, tools: { mode: 'all', names: [] } }],
  }, { schemaVersion: 1, sharedToken: 'a'.repeat(64), servers: {} })
  new McpConfigStore(platformMcpConfigurationScope(root), () => {}).prepareRuntimeCatalog()
  const manager = await sourceManager(t)
  const { McpResourceRuntime } = await runtimeModule('@deepseek-ai/dsh-mcp-resources')
  const ctx = new Context()
  t.after(() => ctx.fiber.dispose())
  const resourceServers = new Set()
  const groupUrl = id => new URL(`mcp/groups/${id}/v2`, base).href
  await ctx.plugin({ name: 'managed-group-fixture', apply(inner) {
    inner.provide('webServer', { publicPath: path => path, register: () => () => {} })
    inner.provide('connection', { requestRejection: () => undefined })
    inner.provide('businessRuntime', { groupUrl, groupFetch: () => fetch, resourceServers })
    new SystemPrompt(inner, SystemPrompt.Config({}))
    new ToolRuntime(inner)
    applyNativeToolExecutor(inner)
    new McpResourceRuntime(inner, {})
  } })
  const declared = groups.map(({ id }) => ({ id, enabled: true, url: groupUrl(id), tools: { mode: 'all', names: [] } }))
  await ctx.plugin({ name: 'managed-group-mount', inject: ['businessRuntime', 'webServer', 'connection', 'tools'], apply(inner) {
    manager.apply(inner, { servers: { get: () => declared }, groups: { get: () => [] }, sharedToken: { get: () => '' } })
  } })
  const agent = { id: 'managed-group-agent', session: { id: 'managed-group-agent' } }
  const scope = createScope(ctx, agent, { parent: {} })
  agent.ctx = scope.ctx
  t.after(() => scope.dispose())
  await ctx.serial('agent/created', { agent })
  const deadline = AbortSignal.timeout(4000)
  for (const id of ['mixed', 'ordinary']) {
    while (!ctx.tools.get(`mcp__${id}__read_sample`, agent)) {
      deadline.throwIfAborted()
      await new Promise(resolve => setTimeout(resolve, 10))
    }
  }
  assert.deepEqual([...resourceServers].sort(), ['ordinary'])
})

test('真实资产 Harness 经普通来源 v2 兼容路径保留六写四资源，空 selected 不放行', async t => {
  const assetRoot = process.env.HARNESS_ASSET_ROOT
  assert.ok(assetRoot, '专项测试通过 source packages/tooling/hep-deploy/platform-support/tool-env.sh 定位真实业务仓与平台配置')
  const agentRoot = join(businessAgentsRoot(assetRoot), 'agents/security-operations-expert')
  const declaration = readFileSync(join(agentRoot, 'harness.yaml'), 'utf8')
  const harness = load(declaration), assets = harness.loadable_assets
  const layout = readNativeStandalonePaths(declaration, assets.profile)
  assert.ok(layout)
  const managed = join(agentRoot, layout.plugins)
  const preset = load(readFileSync(join(agentRoot, layout.presets, assets.preset_id, 'agent.cordis.yml'), 'utf8'))
  const backendEntry = preset.find(plugin => plugin.id === 'asset-onboarding-runtime' && plugin.disabled !== true)
  const guardEntry = preset.find(plugin => plugin.id === 'security-operations-guard' && plugin.disabled !== true)
  assert.ok(backendEntry && guardEntry, '真实主 Preset 必须声明实际运行的 backend 与模型 Guard')
  const native = mcpConnectionsFromPatches(standaloneSourcePatches(agentRoot, managed, '', layout))
  const selected = native.servers.find(server => server.id === 'asset-management')
  assert.ok(selected, '必须测试真实 Harness 声明，不能以手工连接替代')
  assert.ok(!native.groups.some(group => group.id !== selected.id), '旧本地兼容组不能覆盖其他分组')
  const writes = ['create_soc_asset_probe', 'create_soc_discovery_identify', 'create_soc_discovery_tasks',
    'start_soc_discovery_tasks', 'create_soc_discovery_tasks_adopt', 'create_soc_asset']
  const reads = ['get_soc_discovery_tasks_by_task_id', 'get_soc_discovery_tasks_scope', 'get_soc_asset_by_asset_id', 'list_soc_asset']
  const saved = JSON.parse(readFileSync(workspaceConfigPath(assetRoot, 'mcp-manager.json'), 'utf8'))
  const savedGroup = saved.groups.find(group => group.id === selected.id)
  const member = savedGroup.members.find(row => row.serverId === 'ai-soc-master'), source = saved.servers.find(server => server.id === member.serverId)
  const compositionNames = ['discover_assets']
  assert.deepEqual(savedGroup.members.find(row => row.serverId === 'platform-compositions')?.names, compositionNames)
  assert.equal(member.serverId, 'ai-soc-master')
  assert.ok(writes.every(operation => member.names.includes(operation)))
  assert.ok(member.resourceTemplates?.length === reads.length || reads.every(operation => member.names.includes(operation)))

  const root = mkdtempSync(join(tmpdir(), 'asset-harness-overlay-'))
  const previousEntry = process.env.HARNESS_DSH_ENTRY
  process.env.HARNESS_ASSET_ROOT = root
  process.env.HARNESS_DSH_ENTRY ??= new URL('../package.json', import.meta.url).pathname
  t.after(() => {
    process.env.HARNESS_ASSET_ROOT = assetRoot
    if (previousEntry === undefined) delete process.env.HARNESS_DSH_ENTRY; else process.env.HARNESS_DSH_ENTRY = previousEntry
    rmSync(root, { recursive: true, force: true })
  })
  useFileMcpRegistries(t)
  // 读取 Preset 实际声明的 mjs 产物，只导出已审阅的公开纯函数，不执行 apply 或整个业务入口。
  const output = join(root, 'asset-backend.mjs')
  await build({ stdin: { contents: [
    `export { createAssetGroupBackend } from ${JSON.stringify(`./${basename(backendEntry.name)}`)}`,
    `export { createSecurityOperationsGuard } from ${JSON.stringify(`./${basename(guardEntry.name)}`)}`,
  ].join('\n'), resolveDir: managed, loader: 'js' }, outfile: output, bundle: true, treeShaking: true, platform: 'node', format: 'esm', packages: 'external' })
  const { createAssetGroupBackend, createSecurityOperationsGuard } = await import(pathToFileURL(output).href)
  const writePaths = ['/soc/asset/probe', '/soc/discovery/identify', '/soc/discovery/tasks',
    '/soc/discovery/tasks/{taskId}/start', '/soc/discovery/tasks/{taskId}/adopt', '/soc/asset']
  const readPaths = ['/soc/discovery/tasks/{taskId}', '/soc/discovery/tasks/{taskId}/scope', '/soc/asset/{assetId}', '/soc/asset/list']
  const hidden = 'fixture_unselected_asset_write', calls = [], routing = []
  const listTemplate = member.resourceTemplates?.find(uri => uri.includes('/soc/asset/list{?'))
  const listParameters = listTemplate?.match(/\{\?([^}]+)\}$/)?.[1].split(',') ?? ['pageNum', 'pageSize', 'ip']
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
  const legacyTemplates = readPaths.map((path, index) => origin + path + (index === 3 ? `{?${listParameters.join(',')}}` : ''))
  mkdirSync(join(root, 'config'))
  writeFileSync(join(root, 'config/sites.json'), JSON.stringify({ platform: '/hep/' }))
  const platformConfig = { schemaVersion: 1,
    servers: [{ id: source.id, enabled: source.enabled, specUrl: `${origin}/openapi.json`, tools: source.tools }],
    groups: [{ ...savedGroup, members: [{ ...member, names: writes, resourceTemplates: legacyTemplates }] }] }
  writeConvertedMcpFixture(join(root, 'mcp/manager.json'), platformConfig, { schemaVersion: 1, sharedToken: 'a'.repeat(64), servers: {} })
  const sourceDigest = `sha256:${'c'.repeat(64)}`, sessionId = 'asset-harness-session', instanceId = 'asset-harness-instance'
  const access = { schemaVersion: 1, enabled: false, agents: [], riskAssessment: { endpoint: origin, testRunId: 'asset-harness-fixture' },
    gateway: { instances: [{ agentId: harness.agent.id, instanceId, sourceDigest,
      accessMode: 'anonymous', identityMode: 'development' }] } }
  writeFileSync(join(root, 'config/business-access.json'), JSON.stringify(access))
  mkdirSync(join(root, '.hep/state/instances', instanceId), { recursive: true })
  writeFileSync(join(root, '.hep/state/instances', instanceId, 'instance.json'), JSON.stringify({ asset_root: root,
    source_id: `business:${harness.agent.id}`, agent_id: harness.agent.id, web_base_path: `/agents/${harness.agent.id}/instances/${instanceId}/`,
    business_control: { runtime_generation: 'one', source_digest: sourceDigest, origin: 'http://127.0.0.1:44001' } }))
  const manager = await sourceManager(t)
  const { configureBusinessControlStateRoot, getBusinessControl, sharedInstanceIdentity } = manager
  configureBusinessControlStateRoot(root, join(root, 'business-state'))
  const platformUrl = await platformProxy(t, manager, request => {
    const encoded = request.headers['x-harness-business-context']
    if (encoded) routing.push(JSON.parse(Buffer.from(encoded, 'base64url').toString()).routing)
  })
  bindPlatformEntry(root, platformUrl)
  const control = getBusinessControl(root), { binding } = await resolveBusinessInstance(root, { agentId: harness.agent.id, instanceId })
  control.registerInstance(binding)
  const business = control.createContext(sharedInstanceIdentity(binding), binding)
  control.bindSession(business, sessionId)
  const connection = { businessConfig: { assetRoot: root, binding }, control }
  let rewriteContents
  const runtime = { binding, groupUrl: id => new URL(`mcp/groups/${id}/v2`, platformUrl).href,
    groupFetch: (id, session) => {
      const fetcher = manager.BusinessConnection.prototype.groupFetch.call(connection, id, session)
      return async (input, init) => {
        const request = new Request(input, init)
        const rpc = rewriteContents && request.method === 'POST' ? await request.clone().json() : undefined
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
  candidate.servers.find(server => server.id === selected.id).tools = { mode: 'selected', names: [] }
  manager.apply(context, { servers: { get: () => candidate.servers }, groups: { get: () => candidate.groups }, sharedToken: { get: () => candidate.sharedToken } })
  const backend = createAssetGroupBackend(context)
  const exec = callId => ({ callId, signal: new AbortController().signal, agent: { id: sessionId, session: { id: sessionId,
    header: { id: sessionId, version: 4, createdAt: 0, isSeeded: false }, snapshotEvents: () => [{ type: 'turn/start' },
      { type: 'user/message', data: { id: 'fixture-user', source: { kind: 'user' }, content: [{ type: 'text', text: '仅专项夹具验证，不执行真实扫描或纳管' }] } }] } } })
  const client = new Client({ name: 'asset-harness-regression', version: '1' })
  await client.connect(new StreamableHTTPClientTransport(new URL(runtime.groupUrl(selected.id)), { fetch: runtime.groupFetch(selected.id, sessionId) }))
  t.after(() => client.close())
  const remote = await client.listTools()
  assert.deepEqual(new Set(remote.tools.map(tool => tool.name)), new Set([...writes, ...reads]))
  assert.equal(remote.tools.length, 10, '平台原生 v2 服务确实已有六工具四资源')

  await t.test('旧 seed 的 selected 空值返回零绑定并拒绝全部调用', async () => {
    const directory = await context.mcpSessionManager.listGroupTools(selected.id, 2)
    assert.deepEqual(directory.tools, [])
    const status = await backend.status(exec('empty-status'))
    assert.equal(status.tooling_ready, false)
    assert.equal(status.binding_error, 'ASSET_GROUP_BINDING_MISSING')
    assert.ok(status.interfaces.every(item => item.registered_count === 0 && !item.source_verified))
    for (const name of [...writes, ...reads]) await assert.rejects(context.mcpSessionManager.callGroupTool(selected.id, 2, name,
      { taskId: 8001, body: { autoAdopt: false } }, remote._meta, exec(`empty-${name}`)), /不属于当前 MCP 范围/)
    assert.deepEqual(calls, [], '失败发生在选择边界，不得触达 SOC 业务接口')
  })
  candidate = native // 正向严格消费真实 seed；不在测试内补齐正确 names。
  await t.test('修复后的真实 seed 唯一绑定六写四模板且 status 不发起业务写入', async () => {
    assert.deepEqual(selected.tools, { mode: 'selected', names: [...compositionNames, ...writes, ...reads] })
    assert.equal(context.platformMcp.servers.get().find(server => server.id === selected.id).url, runtime.groupUrl(selected.id))
    assert.equal(context.mcpSessionManager.currentGroup(selected.id, 2), undefined, '此路径必须经过远程连接，而非本地组捷径')
    const directory = await context.mcpSessionManager.listGroupTools(selected.id, 2)
    assert.equal(directory.tools.length, 10)
    assert.deepEqual(new Set(directory.tools.map(tool => tool.name)), new Set([...writes, ...reads]))
    for (const tool of directory.tools) assert.deepEqual(tool._meta['io.deepseek.dsh/mcp-group-tool'], {
      serverId: member.serverId, sourceName: tool.name, kind: writes.includes(tool.name) ? 'tool' : 'template',
      ...(!writes.includes(tool.name) ? { sourceUri: platformConfig.groups[0].members[0].resourceTemplates[reads.indexOf(tool.name)] } : {}),
    })
    const status = await backend.status(exec('ready-status'))
    assert.equal(status.interfaces_loaded, true)
    assert.equal(status.tooling_ready, false)
    assert.equal(status.discovery_composition.code, 'ASSET_GROUP_BINDING_MISSING', '仅有 SOC 接口的夹具不能证明资产发现编排已就绪')
    assert.ok(status.interfaces.every(item => item.registered_count === 1 && item.source_verified))
    assert.equal(status.task_query_template_count, 1)
    assert.equal(status.task_scope_template_count, 1)
    assert.ok(status.readonly_bindings.every(item => item.count === 1))
    assert.deepEqual(calls, [], '目录和 status 不启动扫描，也不自动纳管')
  })
  await t.test('业务 overlay 和远程 v2 均拒绝调用平台组合管理工具', async () => {
    const before = calls.length
    for (const [name, args] of [
      ['get_composition_run', { run_id: 'fixture-run' }],
      ['get_composition_artifact', { run_id: 'fixture-run', artifactId: 'report' }],
    ]) {
      await assert.rejects(context.mcpSessionManager.callGroupTool(selected.id, 2, name, args, remote._meta, exec(name)), /不属于当前 MCP 范围/)
      await assert.rejects(client.callTool({ name, arguments: args, _meta: remote._meta }), /不属于当前 MCP 范围/)
    }
    assert.equal(calls.length, before)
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
    const store = new McpConfigStore(platformMcpConfigurationScope(root), () => {})
    store.mutate([{ op: 'set', path: ['groups', '0', 'members', '0', 'names'], value: [...member.names, hidden] }], store.view().revision)
    assert.ok((await client.listTools()).tools.some(tool => tool.name === hidden), '外部远程目录真实提供反例工具')
    assert.ok(!(await context.mcpSessionManager.listGroupTools(selected.id, 2)).tools.some(tool => tool.name === hidden))
    const before = calls.length
    await assert.rejects(context.mcpSessionManager.callGroupTool(selected.id, 2, hidden, { body: { autoAdopt: false } }, undefined, exec('unselected')), /不属于当前 MCP 范围/)
    assert.equal(calls.length, before, '未选工具在本地范围边界拒绝，不向上游派发')
  })
  await t.test('具名发布保留任务读取和长 ID，旧目标与未选任务接口仍拒绝', async () => {
    const published = savedGroup.members.map(row => row.serverId === member.serverId
      ? { ...row, names: [...new Set([...row.names, ...reads])], resourceTemplates: [] } : row)
    const store = new McpConfigStore(platformMcpConfigurationScope(root), () => {})
    store.mutate([{ op: 'set', path: ['groups', '0', 'members'], value: published }], store.view().revision)
    candidate = native
    const directory = await context.mcpSessionManager.listGroupTools(selected.id, 2)
    const target = 'io.deepseek.dsh/mcp-group-target'
    assert.notEqual(directory._meta[target].digest, remote._meta[target].digest)
    const beforeStaleCall = calls.length
    await assert.rejects(context.mcpSessionManager.callGroupTool(selected.id, 2, reads[0], { taskId: 8001 },
      remote._meta, exec('named-old-digest')), /MCP 分组目标已变化/)
    assert.equal(calls.length, beforeStaleCall)
    for (const [index, name] of reads.entries()) {
      const entry = directory.tools.find(tool => tool.name === name)
      assert.deepEqual(entry?._meta['io.deepseek.dsh/mcp-group-tool'], {
        serverId: member.serverId, kind: 'tool', sourceName: name, httpOperation: { method: 'GET', path: readPaths[index] },
      })
    }
    const taskId = '9223372036854775807'
    const server = candidate.servers.find(entry => entry.id === selected.id)
    assert.ok(reads.every(operation => server?.tools.names.includes(operation)))
    const before = calls.length
    assert.equal((await backend.resource(taskId, exec('named-task'), reads[0])).taskId, taskId)
    assert.equal((await backend.resource(taskId, exec('named-scope'), reads[1])).taskId, taskId)
    const asset = await context.mcpSessionManager.callGroupTool(selected.id, 2, reads[2], { assetId: 9106 },
      directory._meta, exec('named-asset'))
    const page = await context.mcpSessionManager.callGroupTool(selected.id, 2, reads[3], { pageNum: 1, pageSize: 10 },
      directory._meta, exec('named-list'))
    assert.notEqual(asset.isError, true)
    assert.notEqual(page.isError, true)
    assert.deepEqual(calls.slice(before).map(call => [call.method, call.path]), [
      ['GET', `/soc/discovery/tasks/${taskId}`], ['GET', `/soc/discovery/tasks/${taskId}/scope`],
      ['GET', '/soc/asset/9106'], ['GET', '/soc/asset/list?pageNum=1&pageSize=10'],
    ])

    const taskOperations = reads.slice(0, 2)
    const restricted = published.map(row => row.serverId === member.serverId
      ? { ...row, names: row.names.filter(name => !taskOperations.includes(name)) } : row)
    store.mutate([{ op: 'set', path: ['groups', '0', 'members'], value: restricted }], store.view().revision)
    const beforeDenied = calls.length
    for (const operation of taskOperations) {
      await assert.rejects(backend.resource(taskId, exec(`unselected-${operation}`), operation), /ASSET_GROUP_BINDING_NOT_UNIQUE/)
    }
    assert.equal(calls.length, beforeDenied, '未选任务读取不得派发到上游')
  })
})
