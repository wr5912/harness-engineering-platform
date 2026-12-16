import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, symlinkSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import test from 'node:test'
import { build } from 'esbuild'
import { McpServer, createMcpHandler } from '@modelcontextprotocol/server'
import { toNodeHandler } from '@modelcontextprotocol/node'
import { runtimeModule } from '../../../packages/host/hep-context/contracts/dsh-runtime.ts'
import { mcpCatalogPolicy } from '../../../packages/host/hep-mcp/contracts/contract-catalog.ts'

const [{ Context }, { SystemPrompt }, { ToolRuntime }, { createScope }] = await Promise.all([
  '@deepseek-ai/cordis', '@deepseek-ai/dsh-system-prompt', '@deepseek-ai/dsh-tools', '@deepseek-ai/dsh-scope',
].map(name => runtimeModule(name)))
const { apply: applyNativeTools } = await runtimeModule('@deepseek-ai/dsh-tool-registry-native')

test('配置损坏与上游拒绝连接不阻断插件、依赖界面或原生 Session，修复后新 Session 恢复工具', async t => {
  const directory = mkdtempSync(join(tmpdir(), 'mcp-failure-isolation-'))
  t.after(() => rmSync(directory, { recursive: true, force: true }))
  const pluginRoot = fileURLToPath(new URL('../', import.meta.url))
  symlinkSync(join(pluginRoot, 'node_modules'), join(directory, 'node_modules'), 'dir')
  const { managerSources } = await import('../../../packages/tooling/hep-deploy/build/runtime-bundles.mts')
  const output = join(directory, 'manager.mjs')
  await build({ stdin: { contents: "export * from '@harness-engineering-platform/hep-mcp/platform-gateway'", resolveDir: pluginRoot, loader: 'ts' },
    outfile: output, bundle: true, platform: 'node', format: 'esm', packages: 'external', plugins: [managerSources] })
  const manager = await import(pathToFileURL(output).href)
  const routes = [], warnings = [], scopes = [], ctx = new Context(), preset = {}
  const server = createServer((request, response) => {
    const route = routes.find(route => route.path === request.url)
    if (route) return route.handler(request, response)
    response.writeHead(404).end()
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(async () => { await Promise.all(scopes.map(scope => scope.dispose())); await ctx.fiber.dispose(); server.closeAllConnections(); await new Promise(resolve => server.close(resolve)) })
  const origin = `http://127.0.0.1:${server.address().port}`
  let upstreamUnavailable = false
  let upstreamRequests = 0
  let requiresLabel = false
  let dropDiscoveryAt, onDroppedDiscovery
  const discoveryRequests = new Map()
  const serveMcp = toNodeHandler(createMcpHandler(() => {
    const mcp = new McpServer({ name: 'healthy-fixture', version: '1' }, { capabilities: { tools: {} } })
    mcp.server.setRequestHandler('tools/list', async () => ({ tools: [{ name: 'echo', inputSchema: { type: 'object',
      properties: { label: { type: 'string' } }, ...(requiresLabel ? { required: ['label'] } : {}) } }] }))
    mcp.server.setRequestHandler('tools/call', async () => ({ content: [{ type: 'text', text: 'healthy' }] }))
    return mcp
  }))
  const upstream = createServer((request, response) => {
    upstreamRequests++
    discoveryRequests.set(request.url, (discoveryRequests.get(request.url) ?? 0) + 1)
    if (request.url === dropDiscoveryAt) {
      dropDiscoveryAt = undefined
      onDroppedDiscovery?.()
      return
    }
    if (upstreamUnavailable) return response.writeHead(503).end()
    return serveMcp(request, response)
  })
  await new Promise(resolve => upstream.listen(0, '127.0.0.1', resolve))
  t.after(async () => { upstream.closeAllConnections(); await new Promise(resolve => upstream.close(resolve)) })
  const closed = createServer()
  await new Promise(resolve => closed.listen(0, '127.0.0.1', resolve))
  const closedPort = closed.address().port
  await new Promise(resolve => closed.close(resolve))
  let unavailable = false
  const servers = [{ id: 'healthy', url: `http://127.0.0.1:${upstream.address().port}/mcp`, enabled: true, tools: { mode: 'all', names: [] } }]
  let groups = [{ id: 'inspection-compositions', members: [{ serverId: 'missing-source', names: ['echo'] }] }]
  let contractTools
  const config = { platformRetainedTools: (...args) => contractTools?.retainedTools(...args),
    platformAssertToolContract: (...args) => contractTools?.assertContract(...args),
    servers: { get() { if (unavailable) throw new Error('MCP 本地凭据不存在：fixture'); return servers } },
    groups: { get: () => groups }, sharedToken: { get: () => 'a'.repeat(64) } }
  await ctx.plugin({ name: 'fixture-services', apply(inner) {
    inner.provide('agents', {})
    inner.provide('webServer', { register: route => { routes.push(route); return () => {} }, getOrigin: () => origin })
    inner.provide('connection', { admit: () => ({ peer: { principal: { kind: 'owner' } } }) })
    new SystemPrompt(inner, SystemPrompt.Config({})); new ToolRuntime(inner)
  } })
  await ctx.plugin({ name: 'fixture-native-tools', inject: ['tools'], apply: applyNativeTools })
  await ctx.plugin({ name: 'faulty-mcp', inject: ['tools', 'webServer', 'connection'], apply(inner) {
    Object.defineProperty(inner, 'logger', { value: { warn: message => warnings.push(message) } })
    manager.apply(inner, config)
  } })
  let uiReady = false
  await ctx.plugin({ name: 'dependent-ui', inject: ['mcpSessionManager'], apply(inner) {
    uiReady = true
    // 业务插件在创建和执行前查询可用绑定；不能只验证 MCP 自身的创建钩子。
    inner.on('agent/created', () => {
      inner.mcpSessionManager.resolveTool('healthy', 'echo')
      inner.mcpSessionManager.currentGroup('inspection-compositions', 2)
    })
  } })
  assert.equal(uiReady, true)
  assert.ok(ctx.mcpSessionManager)
  const newSession = async (id, parent = preset) => {
    const agent = { id, session: { id } }, scope = createScope(ctx, agent, { parent })
    agent.ctx = scope.ctx; scopes.push(scope)
    await ctx.serial('agent/created', { agent })
    return agent
  }
  const rejected = await newSession('invalid-member')
  await assert.rejects(() => ctx.mcpSessionManager.listGroupTools('inspection-compositions', 2), /missing-source/)
  await assert.rejects(() => ctx.mcpSessionManager.callGroupTool('inspection-compositions', 2, 'echo', {}, undefined, {}), /missing-source/)
  assert.equal(ctx.tools.get('mcp__healthy__echo', rejected), undefined)
  let response = await fetch(`${origin}/api/mcp-manager`)
  assert.equal(response.status, 400)
  assert.match((await response.json()).error, /inspection-compositions: 分组成员 missing-source 引用了不存在的 MCP 服务器/)
  groups = [{ id: 'bad-selection', members: [{ serverId: 'healthy', names: ['echo', 'echo'] }] }]
  await newSession('duplicate-selection')
  assert.throws(() => manager.validateConfiguration({ servers, groups, sharedToken: 'a'.repeat(64) }), /bad-selection: 分组成员 healthy 的 names 存在重复选择/)
  unavailable = true
  await newSession('missing-credentials')
  response = await fetch(`${origin}/api/mcp-manager`)
  assert.equal(response.status, 400)
  assert.match((await response.json()).error, /本地凭据不存在/)
  unavailable = false; groups = []
  servers.push({ id: 'offline', enabled: true, url: `http://127.0.0.1:${closedPort}/mcp`, tools: { mode: 'all', names: [] } })
  const repaired = await newSession('repaired')
  for (let i = 0; i < 500 && (!ctx.tools.get('mcp__healthy__echo', repaired) || !warnings.some(message => message.includes('offline'))); i++) await new Promise(resolve => setTimeout(resolve, 10))
  assert.equal(ctx.mcpSessionManager.resolveTool('healthy', 'echo'), 'mcp__healthy__echo')
  assert.ok(ctx.tools.get('mcp__healthy__echo', repaired), `修复后无需重启进程即可恢复健康工具：${warnings.join('\n')}`)
  assert.equal(ctx.tools.get('mcp__offline__echo', repaired), undefined)
  assert.ok(warnings.some(message => /missing-source/.test(message)))
  assert.ok(warnings.some(message => /names 存在重复选择/.test(message)))
  assert.ok(warnings.some(message => /本地凭据不存在/.test(message)))
  assert.ok(warnings.some(message => /MCP 服务 offline.*ECONNREFUSED/.test(message)), warnings.join('\n'))
  assert.equal((await fetch(`${origin}/api/mcp-manager`)).status, 200)

  await t.test('工具发现超时后原 Session 恢复，关闭 Session 或停用来源会阻止旧范围重试', { timeout: 10_000 }, async () => {
    const healthy = servers[0]
    const originalUrl = healthy.url
    const name = 'mcp__healthy__echo'
    const dropFirst = path => new Promise(resolve => {
      healthy.url = new URL(path, originalUrl).href
      dropDiscoveryAt = path
      onDroppedDiscovery = resolve
    })
    healthy.platformTimeoutMs = 400
    try {
      const lost = dropFirst('/mcp/recover-current')
      const current = await newSession('recover-current', {})
      await lost
      assert.equal(ctx.tools.get(name, current), undefined)
      for (let i = 0; i < 500 && !ctx.tools.get(name, current); i++) await new Promise(resolve => setTimeout(resolve, 10))
      assert.ok(ctx.tools.get(name, current), '无需创建新 Session 就能恢复同一已授权工具')

      const cancelled = dropFirst('/mcp/cancel-current')
      const closed = await newSession('cancel-current', {})
      await cancelled
      await scopes.at(-1).dispose()
      await new Promise(resolve => setTimeout(resolve, 300))
      assert.equal(discoveryRequests.get('/mcp/cancel-current'), 1, '关闭 Session 后停止旧作用域的发现与重试')
      assert.equal(ctx.tools.get(name, closed), undefined)

      const stale = dropFirst('/mcp/withdrawn-current')
      const withdrawn = await newSession('withdrawn-current', {})
      await stale
      const warningStart = warnings.length
      healthy.enabled = false
      const outdated = () => warnings.slice(warningStart).some(message => message.includes('MCP 当前连接或工具范围已变化'))
      for (let i = 0; i < 500 && !outdated(); i++) await new Promise(resolve => setTimeout(resolve, 10))
      assert.ok(outdated(), '重试之前应核对当前来源范围')
      assert.equal(discoveryRequests.get('/mcp/withdrawn-current'), 1)
      assert.equal(ctx.tools.get(name, withdrawn), undefined)
    } finally {
      healthy.enabled = true
      healthy.url = originalUrl
      delete healthy.platformTimeoutMs
      dropDiscoveryAt = onDroppedDiscovery = undefined
    }
  })

  await t.test('隔离 PostgreSQL 保存的 LKG 进入实际 Agent，工具不可达时不发送调用', {
    skip: !process.env.HEP_TEST_MCP_POSTGRES_FILE,
  }, async () => {
    const [{ openMcpContractStore }, { probeMcpContract, contractService }, { contractTools: createContractTools }] = await Promise.all([
      import('../../../packages/host/hep-persistence-postgres/contracts/mcp-contract-store.ts'), import('@harness-engineering-platform/hep-mcp/contract-probe'), import('../../../packages/host/hep-mcp/src/contract-tools.ts'),
    ])
    const contracts = await openMcpContractStore(fileURLToPath(new URL('../../../', import.meta.url)), directory,
      mcpCatalogPolicy, process.env.HEP_TEST_MCP_POSTGRES_FILE)
    contractTools = createContractTools(contracts)
    const healthy = servers[0]
    assert.equal((await contracts.observe(contractService(healthy), await probeMcpContract(healthy))).state, 'ready')
    upstreamUnavailable = true
    const name = 'mcp__healthy__echo'
    const agent = await newSession('retained', {})
    for (let i = 0; i < 500 && !ctx.tools.get(name, agent); i++) await new Promise(resolve => setTimeout(resolve, 10))
    const tool = ctx.tools.get(name, agent)
    assert.ok(tool, '已探测并落盘的工具应继续注册到真实 ToolRuntime')
    assert.match(tool.description, /unreachable/)
    assert.equal(tool.parameters.type, 'object')
    const execute = () => tool.execute({}, { agent, callId: 'fixture-echo', signal: AbortSignal.timeout(1500) })
    const beforeCall = upstreamRequests
    await assert.rejects(execute, /MCP 上游不可达（unreachable）/)
    assert.equal(upstreamRequests, beforeCall, '不可达工具调用在本机返回，未触达上游')
    upstreamUnavailable = false
    assert.equal((await contracts.observe(contractService(healthy), await probeMcpContract(healthy))).state, 'ready')
    const result = await execute()
    assert.match(JSON.stringify(result), /healthy/)
    requiresLabel = true
    assert.equal((await contracts.observe(contractService(healthy), await probeMcpContract(healthy))).state, 'spec_drift')
    const drifted = await newSession('drifted', {})
    for (let i = 0; i < 500 && !ctx.tools.get(name, drifted); i++) await new Promise(resolve => setTimeout(resolve, 10))
    const changedTool = ctx.tools.get(name, drifted)
    assert.match(changedTool.description, /spec_drift/)
    assert.ok(!changedTool.parameters.required?.includes('label'))
    const beforeDriftedCall = upstreamRequests
    await assert.rejects(() => changedTool.execute({}, { agent: drifted, callId: 'fixture-drift', signal: AbortSignal.timeout(1500) }), /spec_drift/)
    assert.equal(upstreamRequests, beforeDriftedCall)
  })
})
