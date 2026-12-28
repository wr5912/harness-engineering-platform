import { executeNative } from './fixtures/native-tool.mjs'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { managementSkills } from '../../../../../host/hep-assistant-tools/src/business-assets.ts'
import { useFileMcpRegistries, writeMcpFixture } from '../../../../../../tests/support/mcp.mts'
import { createPlatformContext } from '../../../../../host/hep-context/lib/index.js'
import { runtimeModule } from '../../../../../host/hep-context/contracts/dsh-runtime.ts'

test('平台管理 Session 不等待失联 MCP 来源，仍可调用平台工具', { timeout: 8000 }, async t => {
  useFileMcpRegistries(t)
  const directory = mkdtempSync(join(tmpdir(), 'mcp-management-isolation-'))
  const root = join(directory, 'data'), home = join(directory, 'platform-manager-dsh-home')
  const previousRoot = process.env.HARNESS_ASSET_ROOT
  const previousEntry = process.env.HARNESS_DSH_ENTRY
  const previousHome = process.env.HARNESS_MANAGER_DSH_HOME
  process.env.HARNESS_ASSET_ROOT = root
  process.env.HARNESS_MANAGER_DSH_HOME = home
  process.env.HARNESS_DSH_ENTRY ??= '/opt/dsh/npm/lib/node_modules/@deepseek-ai/dsh/package.json'
  const timers = new Set()
  let requests = 0
  const external = createServer((_req, res) => {
    requests++
    const timer = setTimeout(() => {
      timers.delete(timer)
      res.writeHead(503).end()
    }, 3000)
    timers.add(timer)
  })
  await new Promise(resolve => external.listen(0, '127.0.0.1', resolve))
  t.after(async () => {
    for (const timer of timers) clearTimeout(timer)
    external.closeAllConnections()
    await new Promise(resolve => external.close(resolve))
    if (previousRoot === undefined) delete process.env.HARNESS_ASSET_ROOT
    else process.env.HARNESS_ASSET_ROOT = previousRoot
    if (previousEntry === undefined) delete process.env.HARNESS_DSH_ENTRY
    else process.env.HARNESS_DSH_ENTRY = previousEntry
    if (previousHome === undefined) delete process.env.HARNESS_MANAGER_DSH_HOME
    else process.env.HARNESS_MANAGER_DSH_HOME = previousHome
    rmSync(directory, { recursive: true, force: true })
  })
  const [{ Context }, { SessionStore }, { SessionProjectionRegistry }, { SystemPrompt }, { ToolRuntime },
    { apply: applyNativeToolExecutor }, { createScope }, { MemorySessionDataService, createLiveSession }] = await Promise.all([
    '@deepseek-ai/cordis', '@deepseek-ai/dsh-session-store', '@deepseek-ai/dsh-session-projection', '@deepseek-ai/dsh-system-prompt',
    '@deepseek-ai/dsh-tools', '@deepseek-ai/dsh-tool-registry-native', '@deepseek-ai/dsh-scope', '@deepseek-ai/dsh-agent-loop-testkit',
  ].map(name => runtimeModule(name)))
  mkdirSync(join(root, 'config'), { recursive: true })
  mkdirSync(home)
  writeFileSync(join(home, 'AGENTS.md'), '管理当前测试数据工作区。')
  for (const name of managementSkills) {
    const path = join(home, 'skills', name, 'SKILL.md')
    mkdirSync(dirname(path), { recursive: true })
    writeFileSync(path, `---\nname: ${name}\ndescription: 管理测试技能\n---\n办理测试工作区的管理任务。`)
  }
  const source = `http://127.0.0.1:${external.address().port}/mcp`
  const offlineServer = { id: 'offline', serverName: 'Offline', enabled: true, url: source,
    tools: { mode: 'all', names: [] } }
  writeMcpFixture(join(root, 'config/mcp-manager.json'), { sharedToken: 'a'.repeat(64), servers: [offlineServer], groups: [] })

  const ctx = new Context(), agents = new Map(), scopes = [], platformCalls = [], preset = {}
  const services = ctx.plugin({ name: 'mcp-management-test-services', apply(inner) {
    inner.provide('platformContext', createPlatformContext(root))
    inner.provide('webServer', { publicPath: path => path, register: () => () => {} })
    inner.provide('connection', { requestRejection: () => undefined })
    new MemorySessionDataService(inner)
    new SessionStore(inner)
    new SessionProjectionRegistry(inner)
    new SystemPrompt(inner, SystemPrompt.Config({}))
    new ToolRuntime(inner); applyNativeToolExecutor(inner)
  } })
  await services
  const manager = await import('../../../../../host/hep-mcp/lib/index.js')
  const loaded = ctx.plugin({ name: 'mcp-management-test-manager', inject: ['webServer', 'connection', 'tools', 'platformContext'], apply(inner) {
    manager.apply(inner, { servers: { get: () => [offlineServer] }, groups: { get: () => [] },
      sharedToken: { get: () => 'a'.repeat(64) } })
  } })
  await loaded
  const controller = {
    async create() {
      const id = `management-${agents.size + 1}`
      const session = await createLiveSession(ctx, { id, meta: { cwd: root } })
      const agent = { id, session, status: 'idle' }
      const scope = createScope(ctx, agent, { parent: preset })
      agent.ctx = scope.ctx
      agents.set(id, agent)
      scopes.push(scope)
      await ctx.serial('agent/created', { agent })
      return { sessionId: id }
    },
    async resolveAgent(id) { return { agent: agents.get(id) } },
    async prompt() { return { accepted: true } },
    cancel() { return { accepted: true } },
  }
  const skills = { async get(name, options) {
    assert.equal(options.cwd, root)
    const path = join(root, 'skills', name, 'SKILL.md')
    return { name, path, content: readFileSync(path, 'utf8'), invocation: { modelInvocable: true } }
  } }
  let assistantHandler
  const assistantPorts = ctx.plugin({ name: 'mcp-management-test-assistant-ports', apply(inner) {
    inner.provide('platformWeb', { notify() {}, degraded(_id, reason) { assert.fail(reason) },
      async dispatch(endpoint, input) {
        platformCalls.push({ endpoint, input })
        return { ok: true, value: { endpoint } }
      },
      register(owner, route, handler) {
        assert.equal(route, 'assistant')
        owner.effect(() => { assistantHandler = handler; return () => { assistantHandler = undefined } })
      },
    })
    inner.provide('sessionController', controller)
    inner.provide('agents', agents)
    inner.provide('skills', skills)
    inner.provide('sessionPersistence', { async list() { return [] } })
    inner.provide('sessionProjectionCache', {})
    inner.provide('sessionQuery', {})
    inner.provide('attachments', {})
    inner.provide('fs', {})
  } })
  await assistantPorts
  const assistant = ctx.plugin(await import('@harness-engineering-platform/hep-assistant-tools'))
  await assistant
  t.after(async () => {
    await assistant.dispose()
    for (const scope of scopes) await scope.dispose()
    await loaded.dispose()
    await assistantPorts.dispose()
    await services.dispose()
    await ctx.fiber.dispose()
  })

  const deadline = AbortSignal.timeout(1500)
  const started = performance.now()
  const created = await Promise.race([
    assistantHandler('session', { task: '检查平台状态' }, new AbortController().signal),
    new Promise((_, reject) => deadline.addEventListener('abort', () => reject(new Error('管理 Session 等待外部 MCP 超时')), { once: true })),
  ])
  assert.equal(created.ok, true, JSON.stringify(created))
  assert.ok(performance.now() - started < 1500, '管理 Session 创建不得等待外部发现')
  const agent = agents.get(created.value.session_id)
  assert.equal(agent.session.header.cwd, root, '原生 Session 固定使用数据仓库工作区')
  assert.equal(requests, 0, '管理会话创建不能探测失联来源')
  assert.equal(ctx.tools.get('mcp__Offline__echo', agent), undefined)
  const listed = await executeNative(ctx, { name: 'platform_agents', arguments: { action: 'list', input: {} },
    callId: 'management-agents', agent, signal: new AbortController().signal })
  assert.equal(listed.isError, false, JSON.stringify(listed))
  assert.ok(platformCalls.some(call => call.endpoint === 'agents/list'), '平台工具仍能到达平台业务入口')
  assert.equal(requests, 0, '平台工具调用不能触发外部发现')
  assert.ok(ctx.tools.get('platform_agents', agent), '平台工具仍由原生 ToolRuntime 装载')
})
