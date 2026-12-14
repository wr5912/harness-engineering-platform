import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import test from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { McpServer, createMcpHandler } from '@modelcontextprotocol/server'
import { NodeStreamableHTTPServerTransport, toNodeHandler } from '@modelcontextprotocol/node'
import { MemorySessionDataService, createLiveSession } from '@deepseek-ai/dsh-agent-loop-testkit'
import { runtimeModule } from '../../../runtime/adapters/dsh-web/src/resolve-runtime.ts'
import { executeNative } from './fixtures/native-tool.mjs'

const [
  { Context }, { default: Loader }, { default: SessionStore }, { SessionProjectionRegistry }, { SystemPrompt }, { ToolRuntime },
  executor, { McpResourceRuntime }, { default: McpManager }, { createScope },
] = await Promise.all([
  '@deepseek-ai/cordis', '@deepseek-ai/cordis-plugin-loader', '@deepseek-ai/dsh-session-store',
  '@deepseek-ai/dsh-session-projection', '@deepseek-ai/dsh-system-prompt', '@deepseek-ai/dsh-tools', '@deepseek-ai/dsh-tool-registry-native',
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
