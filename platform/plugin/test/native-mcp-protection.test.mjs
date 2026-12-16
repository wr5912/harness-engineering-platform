import assert from 'node:assert/strict'
import { mkdtemp, rm, symlink } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { build } from 'esbuild'
import { McpServer, createMcpHandler } from '@modelcontextprotocol/server'
import { NodeStreamableHTTPServerTransport, toNodeHandler } from '@modelcontextprotocol/node'
import { runtimeModule } from '../../../packages/host/hep-context/contracts/dsh-runtime.ts'
import { buildBusinessNode, nativeBusinessRuntimeSource } from '../../../packages/tooling/hep-deploy/build/business-packages.mts'

const program = fileURLToPath(new URL('../../../', import.meta.url))

const [
  { Context }, { default: Loader }, { default: SessionStore }, { SessionProjectionRegistry }, { SystemPrompt }, { ToolRuntime },
  executor, { McpResourceRuntime }, { default: McpManager }, { createScope },
] = await Promise.all([
  '@deepseek-ai/cordis', '@deepseek-ai/cordis-plugin-loader', '@deepseek-ai/dsh-session',
  '@deepseek-ai/dsh-system-prompt', '@deepseek-ai/dsh-tools', '@deepseek-ai/dsh-tool-registry-native',
  '@deepseek-ai/dsh-mcp-resources', '@deepseek-ai/dsh-mcp-manager', '@deepseek-ai/dsh-scope',
].map(name => runtimeModule(name)))

const inventoryTool = 'mcp__inventory__read_inventory'
const inventoryUri = 'inventory:/sample'
const inventoryText = '样例库存 6'
const credential = 'Bearer zz-test-mcp'
const denial = '测试会话的库存只读许可已关闭'
const protocolSession = 'zz-test-mcp-session'

function createInventoryServer(inventoryReads) {
  const server = new McpServer({ name: 'inventory-fixture', version: '1' }, { capabilities: { tools: {}, resources: {} } })
  server.server.setRequestHandler('tools/list', async () => ({
    tools: [{ name: 'read_inventory', inputSchema: { type: 'object', properties: {}, additionalProperties: false } }],
  }))
  server.server.setRequestHandler('tools/call', async ({ params }) => {
    assert.equal(params.name, 'read_inventory')
    assert.deepEqual(params.arguments, {})
    inventoryReads.push('tool')
    return { content: [{ type: 'text', text: inventoryText }] }
  })
  server.server.setRequestHandler('resources/list', async () => ({
    resources: [{ uri: inventoryUri, name: '样例库存' }],
  }))
  server.server.setRequestHandler('resources/templates/list', async () => ({ resourceTemplates: [] }))
  server.server.setRequestHandler('resources/read', async ({ params }) => {
    assert.equal(params.uri, inventoryUri)
    inventoryReads.push('resource')
    return { contents: [{ uri: inventoryUri, text: inventoryText }] }
  })
  return server
}

async function serveInventory(t, legacy) {
  const wire = [], inventoryReads = [], unexpectedHeaders = [], protocolSessions = new Set()
  const protocol = legacy ? createInventoryServer(inventoryReads) : createMcpHandler(() => createInventoryServer(inventoryReads))
  let handler
  if (legacy) {
    const transport = new NodeStreamableHTTPServerTransport({ sessionIdGenerator: () => protocolSession })
    await protocol.connect(transport)
    handler = async (request, response) => {
      if (request.method !== 'POST') return transport.handleRequest(request, response)
      const chunks = []
      for await (const chunk of request) chunks.push(chunk)
      const rpc = JSON.parse(Buffer.concat(chunks))
      wire.push(rpc.method)
      return transport.handleRequest(request, response, rpc)
    }
  } else handler = toNodeHandler(protocol)
  const server = createServer((request, response) => {
    if (request.url !== '/mcp' || request.headers.authorization !== credential) {
      response.writeHead(401).end()
      return
    }
    unexpectedHeaders.push(...Object.keys(request.headers).filter(name => name.startsWith('x-')))
    if (request.headers['mcp-session-id']) protocolSessions.add(request.headers['mcp-session-id'])
    if (!legacy && request.method === 'POST') {
      const chunks = []
      request.on('data', chunk => chunks.push(chunk))
      request.on('end', () => wire.push(JSON.parse(Buffer.concat(chunks)).method))
    }
    Promise.resolve(handler(request, response)).catch(() => response.destroy())
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(async () => {
    await protocol.close()
    server.closeAllConnections()
    await new Promise(resolve => server.close(resolve))
  })
  return { url: `http://127.0.0.1:${server.address().port}/mcp`, wire, inventoryReads, unexpectedHeaders, protocolSessions }
}

async function nativeInstance(t, url, state) {
  const ctx = new Context()
  t.after(() => ctx.fiber.dispose())
  for (const plugin of [Loader, MemorySessionDataService, SessionStore, SessionProjectionRegistry, SystemPrompt, ToolRuntime, executor, McpResourceRuntime]) {
    const loaded = ctx.plugin(plugin)
    await loaded
    assert.equal(loaded.state, 2, String(plugin?.name))
  }
  const unbound = await createLiveSession(ctx, { id: 'zz-test-unbound' })
  const allowed = await createLiveSession(ctx, { id: 'zz-test-allowed' })
  const denied = await createLiveSession(ctx, { id: 'zz-test-denied' })
  const approvals = new Map([[allowed, true], [denied, false]])
  const observed = []
  let active = false
  if (state !== 'uninstalled') {
    ctx.loader.builtins['zz-test-mcp-protection'] = {
      name: 'zz-test-mcp-protection',
      inject: ['tools'],
      apply(inner) {
        active = true
        inner.tools.guard(exec => {
          const session = exec.agent?.session
          observed.push({ session, name: exec.name })
          return approvals.get(session) === false ? denial : undefined
        })
      },
    }
    await ctx.loader.create({ id: 'protection', name: 'cordis:zz-test-mcp-protection', disabled: state === 'disabled' })
  }
  assert.equal([...ctx.loader.entries()].some(entry => entry.options.id === 'protection'), state !== 'uninstalled')
  assert.equal(active, state === 'enabled')
  await ctx.plugin(McpManager, { servers: { inventory: {
    transport: 'streamable-http', url, headers: { Authorization: credential },
  } } })
  const signal = AbortSignal.timeout(6000)
  for (;;) {
    const status = ctx.mcpManager.list()[0]?.status
    if (status?.state === 'connected') break
    if (signal.aborted) assert.fail(`原生 MCP 未连接：${JSON.stringify(status)}`)
    await delay(10)
  }
  let call = 0
  return {
    observed, unbound, allowed, denied,
    async execute(session, name, params = {}) {
      const agent = { id: session.id, session }
      const scope = createScope(ctx, agent)
      agent.ctx = scope.ctx
      try {
        return await executeNative(ctx, { callId: `zz-test-call-${++call}`, name, arguments: params, agent, signal })
      } finally {
        await scope.dispose()
      }
    },
  }
}

for (const [state, legacy] of [['uninstalled', false], ['disabled', false], ['enabled', false], ['enabled', true]]) {
  test(`原生 MCP 工具与资源保留协议边界（防护夹具 ${state}，${legacy ? '兼容协议' : '现代协议'}）`, async t => {
    const mcp = await serveInventory(t, legacy)
    const instance = await nativeInstance(t, mcp.url, state)
    // 兼容协议经探测回退到有状态连接。建连和发现均发生在会话工具执行之前。
    const discovered = legacy ? ['server/discover', 'initialize', 'notifications/initialized', 'tools/list']
      : ['server/discover', 'subscriptions/listen', 'tools/list']
    assert.deepEqual(mcp.wire, discovered)
    assert.deepEqual(instance.observed, [])
    const requests = [
      [inventoryTool, {}, 'tools/call'],
      ['list_mcp_resources', { server: 'inventory' }, 'resources/list'],
      ['list_mcp_resource_templates', { server: 'inventory' }, 'resources/templates/list'],
      ['read_mcp_resource', { server: 'inventory', uri: inventoryUri }, 'resources/read'],
    ]
    for (const [tool, params] of requests) {
      const unbound = await instance.execute(instance.unbound, tool, params)
      const allowed = await instance.execute(instance.allowed, tool, params)
      assert.equal(allowed.isError, false)
      assert.deepEqual(allowed.value, unbound.value)
      if (tool === inventoryTool || tool === 'read_mcp_resource') assert.match(JSON.stringify(allowed.value), /样例库存 6/)
    }
    const permitted = [...discovered, ...requests.flatMap(([, , method]) => [method, method])]
    assert.deepEqual(mcp.wire, permitted)
    const expectedReads = ['tool', 'tool', 'resource', 'resource']
    assert.deepEqual(mcp.inventoryReads, expectedReads)
    for (const [tool, params] of requests) {
      const outcome = await instance.execute(instance.denied, tool, params)
      assert.equal(outcome.isError, state === 'enabled')
      if (state === 'enabled') assert.equal(outcome.error.message, denial)
    }
    assert.deepEqual(mcp.wire, state === 'enabled' ? permitted : [...permitted, ...requests.map(([, , method]) => method)])
    assert.deepEqual(mcp.inventoryReads, state === 'enabled' ? expectedReads : [...expectedReads, 'tool', 'resource'])
    assert.deepEqual(instance.observed, state === 'enabled' ? [
      ...requests.flatMap(([name]) => [{ session: instance.unbound, name }, { session: instance.allowed, name }]),
      ...requests.map(([name]) => ({ session: instance.denied, name })),
    ] : [])
    assert.deepEqual(mcp.unexpectedHeaders, [])
    assert.deepEqual([...mcp.protocolSessions], legacy ? [protocolSession] : [])
  })
}


test('仅组合运行时隐藏迟到和重连的平台接口，保留其他 Agent 和资源服务', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'zz-test-business-tool-visibility-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  await symlink(new URL('../node_modules', import.meta.url).pathname, join(directory, 'node_modules'), 'dir')
  const runtime = join(directory, 'index.js')
  await buildBusinessNode(program, build, nativeBusinessRuntimeSource(program), runtime)
  const { registerCompositionMcpVisibility } = await import(pathToFileURL(runtime).href)
  const ctx = new Context()
  t.after(() => ctx.fiber.dispose())
  for (const plugin of [SystemPrompt, ToolRuntime, executor, McpResourceRuntime]) await ctx.plugin(plugin)
  const policy = await ctx.plugin({ name: 'composition-resource-visibility', inject: ['tools'], apply: registerCompositionMcpVisibility })
  const agent = { id: 'zz-test-composition-tools' }, other = { id: 'zz-test-resource-consumer' }
  const preset = {}
  let a, b, providers
  await ctx.plugin({ name: 'composition-agent-scopes', inject: ['tools', 'systemPrompt', 'mcpResources'], apply(inner) {
    a = createScope(inner, agent, { parent: preset })
    b = createScope(inner, other, { parent: preset })
    providers = createScope(inner, preset)
  } })
  agent.ctx = a.ctx
  other.ctx = b.ctx
  t.after(async () => { await a.dispose(); await b.dispose(); await providers.dispose() })
  const definition = name => ({ name, description: '固定夹具', parameters: { type: 'object' }, execute: () => 'fixture',
    output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: value }] } })
  ctx.tools.register(definition('read_inventory'))
  ctx.tools.register(definition('unrelated_tool'))
  a.ctx.tools.restrict({ deny: ['unrelated_tool'] })
  ctx.emit('agent/created', { agent })
  const platformQueries = ['list_compositions', 'mcp__legacy__get_composition_details']
  const reserved = ['list_mcp_resource_templates', 'list_mcp_resources', 'read_mcp_resource', ...platformQueries]
  for (const name of platformQueries) providers.ctx.tools.register(definition(name))
  const requests = []
  const resources = { request: async request => {
    requests.push(request.method)
    return { contents: [{ uri: inventoryUri, text: inventoryText }] }
  } }
  const first = providers.ctx.mcpResources.register('inventory-fixture', resources)
  assert.deepEqual(ctx.tools.schemas(agent).map(row => row.name), ['read_inventory'])
  assert.ok(reserved.every(name => ctx.tools.get(name, other)))
  const model = await ctx.systemPrompt.assemble({ scope: agent })
  assert.deepEqual(model.tools.map(row => row.name), ['read_inventory'])
  assert.ok(model.sections.every(section => section.name !== 'mcp-resource-servers'))

  first()
  providers.ctx.mcpResources.register('inventory-fixture', resources)
  assert.deepEqual(ctx.tools.schemas(agent).map(row => row.name), ['read_inventory'])
  const scopedQuery = 'mcp__legacy__get_composition_run'
  const releaseLocal = a.ctx.tools.register(definition(scopedQuery))
  assert.ok(ctx.tools.get(scopedQuery, agent), '同层原生工具不会被全局过滤器屏蔽')
  const next = async () => ({ kind: 'enter', messages: [] })
  assert.deepEqual(await ctx.waterfall('agent/pre-step', { agent }, next), { kind: 'reject' })
  releaseLocal()
  assert.deepEqual(await ctx.waterfall('agent/pre-step', { agent }, next), { kind: 'enter', messages: [] })
  const calls = [{ id: 'read-resource-fixture', name: 'read_mcp_resource', arguments: JSON.stringify({ server: 'inventory-fixture', uri: inventoryUri }) }]
  const result = await ctx.tools.execute({ agent: other, calls, signal: AbortSignal.timeout(2000) })
  assert.equal(result.results[0].result.isError, false)
  assert.deepEqual(requests, ['resources/read'])

  await policy.dispose()
  assert.ok(reserved.every(name => ctx.tools.get(name, agent)), '释放本插件的限制')
  assert.equal(ctx.tools.get('unrelated_tool', agent), undefined, '其它入口设置的限制必须保留')
})
