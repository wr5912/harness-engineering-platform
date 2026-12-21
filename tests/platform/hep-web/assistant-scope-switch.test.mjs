import assert from 'node:assert/strict'
import childProcess from 'node:child_process'
import { EventEmitter } from 'node:events'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire, registerHooks, syncBuiltinESMExports } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import { fileURLToPath, pathToFileURL } from 'node:url'
import test from 'node:test'
import { isolateBusinessEnvironment } from '../../support/business-workspace.mjs'
import { registerProgramPluginSources } from '../../support/program-plugin-sources.mjs'

isolateBusinessEnvironment(test)

const programRoot = new URL('../../../', import.meta.url)
const platformDependencies = new URL('packages/tooling/hep-deploy/platform-support/plugin/package.json', programRoot)
const nativeDependencies = registerHooks({ resolve(name, context, next) {
  if (context.parentURL === import.meta.url && name.startsWith('@deepseek-ai/')) {
    return next(name, { ...context, parentURL: platformDependencies.href })
  }
  return next(name, context)
} })
const sources = registerProgramPluginSources(programRoot)
test.after(() => { sources.deregister(); nativeDependencies.deregister() })

const { Context } = await import('@deepseek-ai/cordis')
const { ConnectionAuthentication, HostConnectionService } = await import('@deepseek-ai/dsh-client-connection')
const { default: WebServer } = await import('../../../apps/web/dsh-adapter/lib/platform-webserver.mjs')
const { SessionProjectionRegistry } = await import('@deepseek-ai/dsh-session-projection')
const { SystemPrompt } = await import('@deepseek-ai/dsh-system-prompt')
const { ApprovalService } = await import('@deepseek-ai/dsh-user-approval')
const { LocalFileSystem } = await import('@deepseek-ai/dsh-fs-local')
const { registerShell } = await import('../../../packages/host/hep-web/src/register-shell.ts')
const assistantModule = await import('@harness-engineering-platform/hep-assistant-tools')
const platformContext = await import('@harness-engineering-platform/hep-context')
const { runtimeModule, runtimePackageManifest } = await import('@harness-engineering-platform/hep-context/dsh-runtime')
const { registerAuthenticatedUser } = await import('@harness-engineering-platform/hep-context/authenticated-peer')
const { apply: mountWebApp } = await runtimeModule('@deepseek-ai/dsh-web-app')
const { createMcpHandler } = await import('../../../packages/host/hep-mcp/src/composition-handler.ts')
const { executeNative } = await import('../../../packages/tooling/hep-deploy/platform-support/plugin/test/fixtures/native-tool.mjs')
const sessionRuntime = runtimePackageManifest('@deepseek-ai/dsh-agent-loop-testkit')
const { MemorySessionDataService, createLiveSession } = await runtimeModule('@deepseek-ai/dsh-agent-loop-testkit', sessionRuntime)
const { SessionStore, appendPluginRecord } = await runtimeModule('@deepseek-ai/dsh-session-store', sessionRuntime)
const { apply: applyNativeToolExecutor } = await runtimeModule('@deepseek-ai/dsh-tool-registry-native')

const require = createRequire(platformDependencies)
const sdkRequire = createRequire(require.resolve('@deepseek-ai/dsh-api-session-controller'))
const [{ ToolRuntime }, { createScope }, { createUserMessage }, { SkillRegistry }, { FileSystemSkillProvider }, { SessionQueryEngine }, { WorkingDirectoryService }] = await Promise.all([
  import(pathToFileURL(sdkRequire.resolve('@deepseek-ai/dsh-tools')).href),
  import(pathToFileURL(sdkRequire.resolve('@deepseek-ai/dsh-scope')).href),
  import(pathToFileURL(sdkRequire.resolve('@deepseek-ai/dsh-llm')).href),
  import(pathToFileURL(sdkRequire.resolve('@deepseek-ai/dsh-skill')).href),
  import(pathToFileURL(sdkRequire.resolve('@deepseek-ai/dsh-skill-filesystem')).href),
  import(pathToFileURL(sdkRequire.resolve('@deepseek-ai/dsh-session-query')).href),
  import(pathToFileURL(sdkRequire.resolve('@deepseek-ai/dsh-working-directory')).href),
])

// 精确历史读取复用原生 QueryEngine 和真实 SessionStore；此项不验证全文检索后端。
class ScopeSessionQuery extends SessionQueryEngine {
  async searchSessions() { assert.fail('作用域切换测试不搜索 Session') }
  async searchEvents() { assert.fail('作用域切换测试不搜索事件') }
}

test('真实HTTP管理任务切换保留全部原生工具、Skill和权限决定', async t => {
  const ctx = new Context()
  const assetRoot = mkdtempSync(join(tmpdir(), 'assistant-scope-switch-'))
  const home = join(assetRoot, '.hep/state/platform-home')
  process.env.HARNESS_ASSET_ROOT = assetRoot
  process.env.HARNESS_PROGRAM_ROOT = join(assetRoot, 'program')
  process.env.HARNESS_MANAGER_DSH_HOME = home
  const previousRuntime = process.env.HARNESS_DSH_ENTRY
  process.env.HARNESS_DSH_ENTRY = sessionRuntime
  const agents = new Map(), scopes = [], calls = [], prompts = []
  const observers = []
  const spawn = childProcess.spawn
  const mockSpawn = t.mock.method(childProcess, 'spawn', (command, ...args) => {
    if (command !== 'docker') return spawn(command, ...args)
    assert.equal(args[0]?.[0], 'events')
    const observer = new EventEmitter()
    observer.stdout = new PassThrough()
    observer.kill = () => observer.stdout.destroy()
    observers.push(observer)
    return observer
  })
  syncBuiltinESMExports()
  let loaded, skillProvider
  t.after(async () => {
    try {
      await loaded?.dispose()
      for (const scope of scopes) await scope.dispose()
      await skillProvider?.dispose()
      await ctx.fiber.dispose()
    } finally {
      mockSpawn.mock.restore()
      syncBuiltinESMExports()
      for (const observer of observers) observer.stdout.destroy()
      rmSync(assetRoot, { recursive: true, force: true })
      if (previousRuntime === undefined) delete process.env.HARNESS_DSH_ENTRY
      else process.env.HARNESS_DSH_ENTRY = previousRuntime
    }
  })
  mkdirSync(home, { recursive: true })
  writeFileSync(join(home, 'AGENTS.md'), '管理当前测试数据工作区。')
  for (const name of ['workspace-management', 'user-facing-output', 'compute-variant-research', 'task-builder', 'kev-training']) {
    const directory = join(home, 'skills', name)
    mkdirSync(directory, { recursive: true })
    writeFileSync(join(directory, 'SKILL.md'), `---\nname: ${name}\ndescription: 作用域切换测试技能\n---\n仅办理本测试的管理任务。`)
  }
  const extensionSkills = join(home, 'skills')
  mkdirSync(join(extensionSkills, 'basic-data'), { recursive: true })
  writeFileSync(join(extensionSkills, 'basic-data/SKILL.md'), '---\nname: basic-data\ndescription: 声明扩展业务技能\n---\n读取基础模拟数据。')
  writeFileSync(join(assetRoot, 'workspace.json'), JSON.stringify({ schemaVersion: 1, id: 'workspace-scope-switch', extensions: [{ id: 'basic', path: 'extensions/basic' }] }))
  await ctx.plugin(WebServer, { host: '127.0.0.1', port: 0 })
  const origin = `http://127.0.0.1:${ctx.webServer.port}`
  const base = origin + '/hep/'
  await ctx.plugin({ name: 'scope-switch-services', apply(inner) {
    const authentication = new ConnectionAuthentication(inner)
    const connection = new HostConnectionService(inner.extend({ 'connection.authentication': authentication }), [])
    registerAuthenticatedUser(connection.browserPeer, () => 'platform-account:scope-fixture')
    authentication.register({ authenticate: request => request.headers.authorization === 'Bearer fixture' ? connection.browserPeer : undefined })
    new MemorySessionDataService(inner)
    new SessionStore(inner)
    inner.provide('sessionPersistence', { async list() { return [] } })
    new ScopeSessionQuery(inner)
    new SessionProjectionRegistry(inner)
    new SystemPrompt(inner, SystemPrompt.Config({}))
    new SkillRegistry(inner, {})
    inner.skills.registerProvider(control => skillProvider = new FileSystemSkillProvider(inner, control, {
      dshHome: home, agentsHome: join(home, 'shared-agents'), watch: false,
    }))
    new ToolRuntime(inner)
    applyNativeToolExecutor(inner)
    new ApprovalService(inner, { policy: 'never' })
    for (const name of ['skill', 'bash', 'read', 'write', 'spawn_agent']) inner.tools.register({
      name, description: '作用域回归工具', parameters: { type: 'object', additionalProperties: true },
      output: { schema: { type: 'object' }, render: () => [{ type: 'text', text: '{}' }] },
      execute(args, execution) { calls.push({ name, args, agentId: execution.agent.id }); return {} },
    })
    const compositions = createMcpHandler(assetRoot, { servers: () => [] })
    inner.provide('platformMcp', { servers: { get: () => [] }, groups: { get: () => [] },
      compositionHandler: compositions,
      async dispatch({ action, ...input }, signal) {
        const response = await compositions(action, input, signal)
        return response.ok ? { status: 200, value: response.value } : { status: 400, value: response.error }
      },
    })
    inner.provide('workspaceRegistry', {})
    inner.provide('platformBranding', () => ({ name: 'Harness 工程平台', subtitle: '' }))
    inner.provide('workspaceController', {})
    inner.provide('settingsController', {})
    inner.provide('agentDefaultModel', {})
    inner.provide('modelController', {})
    inner.provide('attachments', { fileHostPath: () => undefined, async *readFileStream() { throw new Error('此作用域测试未上传附件') } })
    new LocalFileSystem(inner, { cwd: assetRoot, diffBasisMaxBytes: 1024 * 1024 })
    new WorkingDirectoryService(inner, { defaultDirectory: assetRoot })
    inner.provide('llm', { listConfigurableProviders: () => [] })
    inner.provide('agents', { get: id => agents.get(id) })
    inner.provide('goals', { get: () => undefined })
    // 仅隔离会话调度与模型输入；HTTP、Session投影、插件入口和工具执行均使用真实实现。
    inner.provide('sessionController', {
      async create() {
        const id = `scope-session-${agents.size + 1}`
        const session = await createLiveSession(inner, { id, meta: { cwd: assetRoot } })
        const agent = { id, session, status: 'idle' }
        const scope = createScope(inner, agent)
        agent.ctx = scope.ctx
        agents.set(id, agent); scopes.push(scope)
        ctx.emit('agent/created', { agent })
        return { sessionId: id }
      },
      async resolveAgent(id) { return { agent: agents.get(id) } },
      async prompt(request) {
        prompts.push(request)
        const agent = agents.get(request.sessionId)
        agent.session.append('user/message', createUserMessage({ content: request.content,
          source: { kind: 'user', rpcId: request.requestId } }), { surfaceOp: 'append' })
        await inner.systemPrompt.assemble({ scope: agent, agent })
        return { accepted: true }
      },
      cancel() { return { accepted: true } },
    })
  } })
  loaded = ctx.plugin({ name: 'platform-shell-fixture', inject: ['connection', 'webServer'], apply(inner) {
    registerShell(inner, assetRoot, { fallback: new URL('/hep/', inner.webServer.getOrigin()).href })
  } })
  await loaded
  assert.equal(loaded.state, 2)
  await ctx.plugin({ inject: ['platformWeb', 'webServer'], apply(inner) {
    return mountWebApp(inner, { openBrowser: false, printUrl: false, surfaceContext: false, publicUrl: base })
  } })
  await ctx.plugin(platformContext)
  const mountedModule = ctx.plugin(assistantModule)
  await mountedModule
  assert.equal(mountedModule.state, 2)
  // 该夹具以真实的编排处理器替代原生 MCP 服务，仍走外壳的模块分派。
  await ctx.plugin({ inject: ['platformWeb', 'platformMcp'], apply(inner) {
    inner.platformWeb.register(inner, 'mcp', inner.platformMcp.compositionHandler)
  } })
  const request = async (method, payload) => {
    const response = await fetch(`${base}harness-platform/assistant/${method}`, {
      method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer fixture' },
      body: JSON.stringify({ type: 'client-request', rpcId: `scope-${method}`, method: `assistant/${method}`, payload }),
    })
    assert.equal(response.status, 200)
    return (await response.json()).result
  }
  const rpc = async (method, payload) => {
    const result = await request(method, payload)
    assert.equal(result.ok, true, JSON.stringify(result))
    return result.value
  }
  const created = await rpc('session', { task: '检查算力变体', context: { skill: 'compute-variant-research' } })
  const id = created.session_id, agent = agents.get(id)
  const schemas = async () => (await ctx.systemPrompt.assemble({ scope: agent, agent })).tools.map(tool => tool.name).sort()
  let sequence = 0
  const execute = (name, args = {}, target = agent) => executeNative(ctx, {
    name, arguments: args, callId: `scope-call-${++sequence}`, agent: target, signal: new AbortController().signal,
  })
  const assertManagement = async () => {
    const names = await schemas()
    for (const name of ['platform_agents', 'platform_instances', 'platform_mcp', 'skill', 'bash', 'read', 'write']) assert.ok(names.includes(name), `${name} 应可用`)
  }
  const assertCompute = async () => {
    const names = await schemas()
    for (const name of ['platform_agents', 'skill', 'bash', 'read', 'write', 'spawn_agent']) assert.ok(names.includes(name), `${name} 在专用任务中仍可用`)
    assert.equal((await execute('skill', { name: 'compute-variant-research' })).isError, false)
    assert.equal((await execute('skill', { name: 'task-builder' })).isError, false)
    for (const tool of ['bash', 'read', 'write', 'spawn_agent']) assert.equal((await execute(tool)).isError, false)
  }
  await assertCompute()
  await rpc('status', { session_id: id })
  await assertCompute()
  await rpc('session', { session_id: id, task: '继续固定任务，不重复发送context' })
  assert.equal((await rpc('status', { session_id: id })).task_context.skill, 'compute-variant-research')
  await assertCompute()

  await rpc('session', { session_id: id, task: '明确结束专用任务', context: {} })
  await rpc('status', { session_id: id })
  assert.ok(ctx.tools.get('bash', agent), '退出专用任务后使用原生 DSH 工具')
  await assertManagement()
  for (const name of ['bash', 'read', 'write']) assert.ok(ctx.tools.get(name, agent), `${name} 应可用`)
  assert.equal((await execute('skill', { name: 'workspace-management' })).isError, false)
  assert.equal((await execute('skill', { name: 'basic-data' })).isError, false, '通用管理允许实际装载的已声明扩展技能')
  const ordinary = agents.get((await ctx.sessionController.create()).sessionId)
  assert.ok((await ctx.systemPrompt.assemble({ scope: ordinary, agent: ordinary })).tools.some(tool => tool.name === 'read'))
  for (const name of ['bash', 'read', 'write']) assert.equal((await execute(name, {}, ordinary)).isError, false, '未激活管理身份的原生Session保持原能力')
  assert.equal((await execute('platform_mcp', { action: 'context', input: {} }, ordinary)).isError, true, '普通原生 Session 缺少当前管理任务授权')
  assert.equal((await execute('platform_mcp', { action: 'context', input: {} }, { ...ordinary, id })).isError, true, '管理任务授权绑定原生 Session')
  assert.equal((await execute('platform_mcp', { action: 'context', input: {} })).isError, false, '管理Session保持MCP工具访问')
  const listed = JSON.parse((await execute('platform_mcp', { action: 'list', input: {} })).content[0].text).result
  assert.equal(listed.ok, true, JSON.stringify(listed))
  const revision = JSON.parse((await execute('platform_mcp', { action: 'compositionRevision', input: {} })).content[0].text).result
  assert.equal(revision.ok, true, JSON.stringify(revision))
  const writeInput = { revision: revision.value.revision, draft: { toolName: 'native_permission_check', title: '原生权限验收', description: '', connectionId: 'fixture' } }
  const compositionsFile = join(assetRoot, 'config/mcp-compositions.json')
  let gate = 'deny'
  const disposeGate = ctx.on('tools/pre-execute', (execution, next) => execution.name === 'platform_mcp'
    ? { kind: gate, reason: 'native-policy-fixture' } : next())
  for (gate of ['deny', 'ask']) {
    assert.equal((await execute('platform_mcp', { action: 'context', input: {} })).isError, true, `${gate} 仍由真实原生权限链阻止；never 不代表全部放行`)
    assert.equal((await execute('platform_mcp', { action: 'saveCompositionDraft', input: writeInput })).isError, true)
    assert.equal(existsSync(compositionsFile), false, '原生拒绝或不允许询问时不能落盘')
  }
  gate = 'allow'
  assert.equal((await execute('platform_mcp', { action: 'context', input: {} })).isError, false, '原生许可后无需平台二次确认')
  assert.equal((await execute('platform_mcp', { action: 'saveCompositionDraft', input: writeInput })).isError, false)
  assert.equal(JSON.parse(readFileSync(compositionsFile, 'utf8')).compositions.length, 1, '原生许可后真实草稿只保存一次')
  assert.deepEqual((await rpc('status', { session_id: id })).proposals.map(item => item.state), ['completed'])
  disposeGate()
  await rpc('session', { session_id: id, task: '再次进入算力任务', context: { skill: 'compute-variant-research' } })
  await assertCompute()

  await rpc('session', { session_id: id, task: '切换普通构建任务', context: { skill: 'task-builder' } })
  await assertManagement()
  assert.equal((await execute('skill', { name: 'task-builder' })).isError, false)
  // 普通构建任务可读取数据工作区的实际业务技能；不存在的技能仍拒绝。
  assert.equal((await execute('skill', { name: 'compute-variant-research' })).isError, false)
  await rpc('status', { session_id: id })
  await schemas()

  await rpc('session', { session_id: id, task: '返回算力任务', context: { skill: 'compute-variant-research' } })
  await assertCompute()
  // 兼容现场已存在的空task_context记录：剩余execution应切换到普通任务，不能遗留compute声明。
  appendPluginRecord(agent.session, 'plugin:harness-platform/assistant', { kind: 'execution', owner_session_id: id,
    execution: { id: 'previous-task', state: 'cancelled', model_calls: 0, operations: [], plan: { kind: 'business', budget: { max_model_calls: 60 } } } })
  appendPluginRecord(agent.session, 'plugin:harness-platform/assistant', { kind: 'task', task: '历史空上下文', context: {} })
  await rpc('status', { session_id: id })
  await assertManagement()
  await rpc('session', { session_id: id, task: '重新选择算力任务', context: { skill: 'compute-variant-research' } })
  await assertCompute()
  for (const name of ['bash', 'read', 'write', 'spawn_agent']) {
    assert.ok(calls.some(call => call.agentId === id && call.name === name), `${name} 由内存替身记录调用`)
  }
  assert.equal(prompts.length, 7)
  await rpc('session', { session_id: id, task: '执行中算力训练', context: { skill: 'compute-variant-research', generation_intent: 'implement' } })
  for (const name of ['platform_agents', 'skill', 'bash', 'read', 'write']) assert.ok((await schemas()).includes(name), `${name} 执行阶段应可用`)
  assert.equal((await execute('bash', { command: 'fixture training command' })).isError, false, '明确执行继续使用原生工具')
  assert.ok(calls.some(call => call.agentId === id && call.name === 'bash' && call.args.command === 'fixture training command'))
  assert.equal((await execute('skill', { name: 'kev-training' })).isError, false, '明确执行可加载训练技能')
  const contract = await execute('platform_agents', { action: 'describe', input: { action: 'datasets/export' } })
  assert.equal(contract.isError, false, '明确执行可发现真实数据导出合同')
  assert.equal((await rpc('status', { session_id: id })).task_context.skill, 'compute-variant-research', '执行不清空任务身份')
  await rpc('session', { session_id: id, task: '返回仅策划', context: { skill: 'compute-variant-research', planning_intent: 'plan_only', generation_intent: 'implement' } })
  await assertCompute()
  const planningRevision = JSON.parse((await execute('platform_mcp', { action: 'compositionRevision', input: {} })).content[0].text).result
  assert.equal(planningRevision.ok, true, JSON.stringify(planningRevision))
  const plannedDraft = await execute('platform_mcp', { action: 'saveCompositionDraft', input: { revision: planningRevision.value.revision,
    draft: { toolName: 'plan_only_native_permission_check', title: '策划上下文原生许可验收', description: '', connectionId: 'fixture' } } })
  assert.equal(plannedDraft.isError, false, 'plan_only 不增加原生工具拦截；当前业务写入继续由原生权限决定')
  assert.equal(JSON.parse(readFileSync(compositionsFile, 'utf8')).compositions.length, 2, '原生许可后策划上下文的真实草稿只保存一次')
  assert.equal((await execute('platform_agents', { action: 'eval/start', input: {} })).isError, false, 'plan_only 的用户授权由 AGENTS.md 与 Skill 指导')
  const childSession = await createLiveSession(ctx, { id: 'native-fresh-child', meta: { cwd: assetRoot, parentSession: id, isSeeded: false } })
  const child = { id: childSession.header.id, session: childSession, status: 'idle' }
  const childScope = createScope(ctx, child)
  child.ctx = childScope.ctx
  agents.set(child.id, child); scopes.push(childScope)
  ctx.emit('agent/created', { agent: child })
  assert.equal(childSession.header.parentSession, id)
  assert.equal(childSession.inheritedEventCount, 0)
  assert.equal((await execute('platform_agents', { action: 'context', input: {} }, child)).isError, true, '父会话的当前任务授权不会转移给原生子会话')
  const childStatus = await request('status', { session_id: child.id })
  assert.equal(childStatus.ok, false)
  assert.equal(childStatus.error.code, 'forbidden')
  ctx.emit('agent/disposed', { agent })
  assert.ok(ctx.tools.get('bash', agent), 'agent disposed不改写原生工具')
  assert.ok(agent.ctx.tools.get('bash', agent), 'rc2 原生工具注册保持可读')
  await rpc('status', { session_id: id })
  await assertCompute()
  await loaded.dispose()
  assert.ok(ctx.tools.get('bash', agent), '插件卸载保持原生工具可用')
  assert.ok(agent.ctx.tools.get('bash', agent), '插件卸载后原生工具注册保持可读')
})
