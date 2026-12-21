import assert from 'node:assert/strict'
import test from 'node:test'
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { registerHooks } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { registerProgramPluginSources } from '../../support/program-plugin-sources.mjs'

const programRoot = new URL('../../../', import.meta.url)
const platformDependencies = new URL('packages/tooling/hep-deploy/platform-support/plugin/package.json', programRoot).href
const nativeDependencies = registerHooks({
  resolve(name, context, next) {
    if (context.parentURL === import.meta.url && name.startsWith('@deepseek-ai/')) {
      return next(name, { ...context, parentURL: platformDependencies })
    }
    return next(name, context)
  },
})
const programSources = registerProgramPluginSources(programRoot)
test.after(() => {
  programSources.deregister()
  nativeDependencies.deregister()
})

const { Context } = await import('@deepseek-ai/cordis')
const { Session, SESSION_FORMAT_VERSION } = await import('@deepseek-ai/dsh-session')
const { SessionProjectionRegistry } = await import('@deepseek-ai/dsh-session-projection')
const { SystemPrompt } = await import('@deepseek-ai/dsh-system-prompt')
const { bindNewConversation, prepareConversation } = await import('../../../packages/client/hep-platform-client/src/conversation.ts')
const { bindConversationWorkspace, relocateManagementSession } = await import('../../../packages/host/hep-web/src/conversation-workspace.ts')
const { createAssistant } = await import('../../../packages/host/hep-assistant-tools/src/assistant.ts')
const { runtimeModule } = await import('@harness-engineering-platform/hep-context/dsh-runtime')
const { MemorySessionDataService, createLiveSession } = await runtimeModule('@deepseek-ai/dsh-agent-loop-testkit')
const { SessionStore, appendPluginRecord } = await runtimeModule('@deepseek-ai/dsh-session-store')

test('新建会话忽略当前历史工作区，保留原生选项并可卸载恢复', () => {
  const calls = [], options = { agentPreset: 'standard' }
  const uiWorkspace = { startSession(...args) { assert.equal(this, uiWorkspace); calls.push(args) } }
  const original = uiWorkspace.startSession
  const dispose = bindNewConversation({ uiWorkspace, workspaces: { list: { getSnapshot: () => ({ items: [{ workspaceId: 'current-data' }] }) } } })
  uiWorkspace.startSession('legacy-data', options)
  uiWorkspace.startSession()
  assert.deepEqual(calls, [['current-data', options], ['current-data', undefined]])
  dispose()
  assert.equal(uiWorkspace.startSession, original)
})

test('工作区排序改变时新建管理会话仍选择 manager-workspace', () => {
  const calls = [], options = { agentPreset: 'standard' }
  const uiWorkspace = { startSession(...args) { calls.push(args) } }
  const dispose = bindNewConversation({ uiWorkspace, workspaces: { list: { getSnapshot: () => ({ items: [
    { workspaceId: 'data', path: '/lab/manager-workspace/harness-engineering-platform-data' },
    { workspaceId: 'business', path: '/lab/manager-workspace/business-agents' },
    { workspaceId: 'manager', path: '/lab/manager-workspace' },
  ] }) } } })
  uiWorkspace.startSession('business', options)
  assert.deepEqual(calls, [['manager', options]])
  dispose()
})

test('目录迁移恢复旧会话有效 cwd，保留历史 header 且不接管无关目录', async t => {
  const base = mkdtempSync(join(tmpdir(), 'conversation-relocation-'))
  t.after(() => rmSync(base, { recursive: true, force: true }))
  const manager = join(base, 'manager-workspace'), root = join(manager, 'harness-engineering-platform-data')
  const old = join(base, 'harness-engineering-platform-data')
  mkdirSync(join(root, 'knowledge'), { recursive: true }); mkdirSync(join(manager, 'business-agents'))
  writeFileSync(join(root, 'workspace.json'), JSON.stringify({ schemaVersion: 1, id: 'workspace-moved', legacyRoots: [old] }))
  const header = { cwd: old }, events = [], agent = { session: { header }, cwd: join(old, 'knowledge') }
  const workingDirectory = { get: target => agent.cwd, async set(target, path) {
    assert.equal(target, agent); assert.equal(existsSync(path), true)
    agent.cwd = path; events.push({ type: 'working-directory/change', data: { cwd: path } }); return path
  } }
  await relocateManagementSession(root, workingDirectory, agent)
  assert.equal(agent.cwd, join(root, 'knowledge'))
  assert.equal(agent.session.header.cwd, old)
  assert.equal(events.length, 1)
  await relocateManagementSession(root, workingDirectory, agent)
  assert.equal(events.length, 1, '已迁移的有效目录不重复写事件')
  agent.cwd = join(base, 'unrelated-missing')
  await relocateManagementSession(root, workingDirectory, agent)
  assert.equal(events.length, 1, '未登记的旧目录保持原错误，不猜测映射')
})

test('默认管理对话保留数据根，未登记路径拒绝且旧会话不被改写', async t => {
  const directory = mkdtempSync(join(tmpdir(), 'conversation-workspaces-'))
  t.after(() => rmSync(directory, { recursive: true, force: true }))
  const currentPath = join(directory, 'current'), legacyPath = join(directory, 'legacy')
  mkdirSync(currentPath); mkdirSync(legacyPath)
  writeFileSync(join(legacyPath, 'history.txt'), '保留历史目录')
  const current = { id: 'current-data', path: currentPath, sessionIds: ['current-blank'] }
  const legacy = { id: 'legacy-data', path: legacyPath, sessionIds: ['legacy-session'] }
  let rows = [legacy], dispose
  const creations = []
  const services = {
    workspaceRegistry: {
      async create(path) { assert.equal(path, currentPath); if (!rows.includes(current)) rows.push(current); return current },
      list: () => rows,
      async delete(id) { rows = rows.filter(row => row.id !== id); return true },
    },
    workspaceController: { async delete() { assert.fail('绑定工作区不能移除') } },
    sessionController: { async create(request) { creations.push(request); return { sessionId: request.sessionId ?? 'new-session' } } },
  }
  const originalCreate = services.sessionController.create, originalRegister = services.workspaceRegistry.create
  await bindConversationWorkspace({ get: name => services[name], effect: callback => { dispose = callback() } }, currentPath)
  assert.deepEqual(rows, [current])
  assert.deepEqual(legacy.sessionIds, ['legacy-session'])
  assert.equal(readFileSync(join(legacyPath, 'history.txt'), 'utf8'), '保留历史目录')
  await assert.rejects(services.workspaceRegistry.create(legacyPath), /不能添加其他工作区/)
  await assert.rejects(services.workspaceRegistry.create('relative-path'), /不能添加其他工作区/)
  await assert.rejects(services.workspaceController.delete({ workspaceId: current.id }), /不能移除/)
  assert.equal(await services.workspaceRegistry.create(currentPath), current)
  for (const request of [{}, { sessionId: 'unknown-session' }]) {
    await services.sessionController.create({ ...request, agentPreset: 'standard' })
    assert.deepEqual(creations.at(-1), { ...request, agentPreset: 'standard', cwd: undefined, sessionId: undefined, workspaceId: current.id })
  }
  await assert.rejects(services.sessionController.create({ cwd: legacyPath }), /不能添加其他工作区/)
  await assert.rejects(services.sessionController.create({ workspaceId: legacy.id }), /目标工作区未登记/)
  assert.equal((await services.sessionController.create({ sessionId: 'current-blank', workspaceId: current.id })).sessionId, 'current-blank')
  assert.throws(() => services.sessionController.create({ cwd: currentPath, workspaceId: current.id }), /not both/)
  dispose()
  assert.equal(services.sessionController.create, originalCreate)
  assert.equal(services.workspaceRegistry.create, originalRegister)
})

test('进入管理对话只切回原生会话面板，保留侧栏与工作区分组偏好', () => {
  for (const activePanelId of [null, 'settings']) {
    const calls = []
    const layout = {
      panelInfo: { getSnapshot: () => ({ activePanelId }) },
      selectPanel: id => calls.push(id),
      toggleSidebar: () => assert.fail('不得更改侧栏偏好'),
    }
    prepareConversation(layout)
    assert.deepEqual(calls, activePanelId === null ? [] : [null])
  }
})

test('首页新任务按原生实际状态收起，不反向展开已折叠的侧栏', () => {
  for (const sidebarCollapsed of [true, false]) {
    let toggles = 0
    const layout = {
      panelInfo: { getSnapshot: () => ({ activePanelId: null }) },
      selectPanel: () => assert.fail('当前已经是会话面板'),
      toggleSidebar: () => toggles++,
    }
    prepareConversation(layout, sidebarCollapsed)
    assert.equal(toggles, sidebarCollapsed ? 0 : 1)
  }
})

test('助手写操作直接执行并写入原生记录，失败回执不标记成功', async t => {
  const root = new Context()
  const assetRoot = mkdtempSync(join(tmpdir(), 'conversation-data-'))
  writeFileSync(join(assetRoot, 'AGENTS.md'), '管理当前数据工作区的业务资产。')
  for (const name of ['workspace-management', 'user-facing-output']) {
    const directory = join(assetRoot, '.agents/skills', name)
    mkdirSync(directory, { recursive: true })
    writeFileSync(join(directory, 'SKILL.md'), `---\nname: ${name}\ndescription: 测试管理技能\n---\n仅处理本测试的业务请求。`)
  }
  const skills = { async get(name, options) {
    assert.equal(options.cwd, assetRoot)
    const path = join(assetRoot, '.agents/skills', name, 'SKILL.md')
    return existsSync(path) ? { name, path, content: readFileSync(path, 'utf8'), invocation: { modelInvocable: true } } : undefined
  } }
  new MemorySessionDataService(root)
  new SessionStore(root)
  const projections = new SessionProjectionRegistry(root)
  const session = await createLiveSession(root, { id: 'session-platform-test', meta: { cwd: assetRoot } })
  const signal = new AbortController().signal
  const peer = { principal: { kind: 'owner' }, signal }
  const calls = []
  const tools = new Map()
  const assistant = createAssistant(assetRoot, async (endpoint, input) => {
    calls.push({ endpoint, input })
    return { ok: false, error: { code: 'fixture_failure', message: '模拟操作失败', details: {} } }
  }, {
    authenticatedUser: candidate => candidate === peer ? 'platform-account:conversation-fixture' : undefined,
    controller: {
      create: async () => ({ sessionId: session.id }),
      resolveAgent: async () => ({ agent: { session } }),
      prompt: async request => {
        session.append('user/message', { id: request.requestId, role: 'user', content: request.content,
          source: { kind: 'user', rpcId: request.requestId } }, { surfaceOp: 'append' })
        return { accepted: true }
      },
    },
    projections, skills,
    record: (target, type, value) => appendPluginRecord(target, type, value),
    notify() {},
  })
  t.after(async () => { await assistant.dispose(); await root.fiber.dispose(); rmSync(assetRoot, { recursive: true, force: true }) })
  assistant.registerTools({ register: tool => tools.set(tool.name, tool) })
  const admitted = await assistant.handler('session', { task: '保存示例编排' }, signal, peer)
  assert.equal(admitted.ok, true, JSON.stringify(admitted))
  const draft = { toolName: 'basic_read', title: '基础查询', description: '仅基础模拟数据', connectionId: 'mock-basic' }
  const execution = tools.get('platform_mcp').execute({ action: 'saveCompositionDraft', input: { draft } }, { agent: { id: session.id, session }, signal })
  const status = async () => (await assistant.handler('status', { session_id: session.id }, signal, peer)).value
  assert.equal((await execution).state, 'failed')
  assert.equal((await status()).proposals[0].state, 'failed')
  assert.equal((await status()).proposals.some(item => item.state === 'awaiting_confirmation'), false)
  assert.deepEqual(calls, [{ endpoint: 'mcp/saveCompositionDraft', input: { draft, confirmed: true, receipt: 'compact' } }])
})
