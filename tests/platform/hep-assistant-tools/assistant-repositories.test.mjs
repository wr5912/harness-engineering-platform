import assert from 'node:assert/strict'
import test from 'node:test'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, mkdirSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { registerHooks } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { isolateBusinessEnvironment } from '../../support/business-workspace.mjs'
import { registerProgramPluginSources } from '../../support/program-plugin-sources.mjs'
import { runtimeModule } from '@harness-engineering-platform/hep-context/dsh-runtime'
import { createLiveSession, mountNativeSessionStorage } from '../../support/native-session-storage.mjs'
import { authenticatedUser, registerAuthenticatedUser } from '../../../packages/host/hep-context/contracts/authenticated-peer.ts'

isolateBusinessEnvironment(test)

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

const runtime = process.env.HEP_DSH || process.env.HARNESS_DSH_ENTRY
const { Context } = await runtimeModule('@deepseek-ai/cordis', runtime)
const { appendPluginRecord } = await runtimeModule('@deepseek-ai/dsh-session-store', runtime)
const { createUserMessage } = await runtimeModule('@deepseek-ai/dsh-llm', runtime)
const { assistantWorkspaceScope, workspaceIdentity } = await import('@harness-engineering-platform/hep-context/workspace')
const { currentRepositorySource, resolveRepository, listRepositories } = await import('../../../packages/host/hep-assistant-tools/src/repositories.ts')
const { createAssistant } = await import('../../../packages/host/hep-assistant-tools/src/assistant.ts')
const { bindConversationWorkspace } = await import('../../../packages/host/hep-web/src/conversation-workspace.ts')

function fixture(t) {
  const lab = mkdtempSync(join(tmpdir(), 'assistant-repositories-')), manager = join(lab, 'manager-workspace'), root = join(manager, 'harness-engineering-platform-data'), repository = join(manager, 'business-agents')
  t.after(() => rmSync(lab, { recursive: true, force: true }))
  mkdirSync(join(root, 'config'), { recursive: true }); mkdirSync(repository)
  const git = (...args) => execFileSync('git', ['-C', repository, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
  git('init', '-b', 'main'); git('config', 'user.name', 'Fixture'); git('config', 'user.email', 'fixture@example.invalid')
  git('remote', 'add', 'origin', 'git@github.com:fixture/business.git')
  writeFileSync(join(repository, 'AGENTS.md'), '业务仓库项目规则。'); git('add', '.'); git('commit', '-m', 'fixture')
  const entry = { id: 'business-agents', url: 'git@github.com:fixture/business.git', ref: 'main', path: '../business-agents' }
  const save = () => {
    writeFileSync(join(root, 'config/repositories.json'), JSON.stringify({ schemaVersion: 1, repositories: [entry] }))
    writeFileSync(join(root, 'config/assistant-workspace.json'), JSON.stringify({
      schemaVersion: 1, kind: 'platform-assistant-business-workspace', defaultRepositoryId: 'manager-workspace', workspaceRoot: '..',
      allowedRepositoryIds: ['data', 'business-agents'], businessRepositoryId: 'business-agents',
      excludedRepositoryIds: ['harness-engineering-platform', 'platform-manager-dsh-home'], roles: {
        data: 'business-runtime-and-history', 'business-agents': 'business-definition-acceptance-and-harness',
        'harness-engineering-platform': 'tool-source-only', 'platform-manager-dsh-home': 'runtime-identity-only',
      },
    }))
  }
  save()
  return { root, manager, lab, repository, entry, git, save }
}

test('按真实 Git identity 解析目标并如实报告分支和工作树漂移', t => {
  const f = fixture(t)
  const before = resolveRepository(f.root, 'business-agents')
  assert.equal(before.workspace, f.repository); assert.equal(before.commit, f.git('rev-parse', 'HEAD')); assert.equal(before.dirty, false)
  writeFileSync(join(f.repository, 'draft.txt'), '未提交内容')
  assert.equal(resolveRepository(f.root, 'business-agents').dirty, true)
  f.git('switch', '-c', 'alternate')
  f.git('commit', '--allow-empty', '-m', 'alternate source')
  const drift = resolveRepository(f.root, 'business-agents')
  assert.equal(drift.dirty, true)
  assert.notEqual(drift.commit, before.commit)
  assert.ok(drift.warnings?.some(item => /HEAD 与登记 ref 不一致/.test(item)))
  const listed = listRepositories(f.root)
  assert.equal(listed.default_repository_id, 'manager-workspace')
  assert.equal(listed.repositories[0].id, 'manager-workspace'); assert.equal(listed.repositories[0].available, true)
  assert.equal(listed.repositories[1].id, 'data'); assert.equal(listed.repositories[1].available, true)
  assert.equal(listed.repositories[2].available, true)
  assert.throws(() => resolveRepository(f.root, '../business'), /未登记/)
  assert.throws(() => resolveRepository(f.root, 'harness-engineering-platform'), /业务工作区/)
  f.entry.agent_path = '../harness-engineering-platform-data'; f.save()
  assert.throws(() => resolveRepository(f.root, 'business-agents'), /相对路径/)
})

test('HTTP GitLab 主源与 GitHub 镜像并存时，按登记地址解析而不依赖 origin 名称', t => {
  const f = fixture(t)
  f.git('remote', 'rename', 'origin', 'github')
  f.entry.url = 'http://gitlab.example.invalid/ai-soc/business-agents.git'
  f.git('remote', 'add', 'gitlab', f.entry.url); f.save()
  assert.equal(resolveRepository(f.root, 'business-agents').url, f.entry.url)
  assert.equal(listRepositories(f.root).repositories.find(item => item.id === 'business-agents').available, true)
  f.git('remote', 'remove', 'gitlab')
  assert.throws(() => resolveRepository(f.root, 'business-agents'), /远端与登记不一致/)
  for (const url of ['http://user@gitlab.example.invalid/repo.git', 'http://gitlab.example.invalid/repo.git?token=private-value']) {
    f.entry.url = url; f.save()
    assert.throws(() => listRepositories(f.root), /不能携带凭据或查询参数/)
  }
})

test('业务仓使用项目登记主站，不从 GitHub 同名镜像接管', t => {
  const f = fixture(t)
  f.entry.url = 'http://172.16.138.233/ai-soc/business-agents.git'; f.save()
  f.git('remote', 'set-url', 'origin', 'git@github.com:wr5912/business-agents.git')
  assert.throws(() => resolveRepository(f.root, 'business-agents'), /远端与登记不一致/)
  assert.deepEqual(currentRepositorySource(f.root, 'business-agents'), { repository_id: 'business-agents', canonical_url: f.entry.url })
})

test('业务工作区只暴露 data 与 business-agents，程序仓和管理 HOME 保持运行时角色', t => {
  const f = fixture(t), scope = assistantWorkspaceScope(f.root)
  assert.deepEqual(scope.allowed_repository_ids, ['data', 'business-agents'])
  assert.deepEqual(scope.excluded_repository_ids, ['harness-engineering-platform', 'platform-manager-dsh-home'])
  assert.equal(scope.default_repository_id, 'manager-workspace')
  assert.equal(scope.business_repository_id, 'business-agents')
  assert.equal(scope.roots.data, f.root)
  assert.equal(scope.roots.business_agents, f.repository)
  assert.equal(scope.manager_workspace_root, f.manager)
  assert.equal(scope.roles['harness-engineering-platform'], 'tool-source-only')
  assert.equal(scope.roles['platform-manager-dsh-home'], 'runtime-identity-only')
  writeFileSync(join(f.root, 'config/assistant-workspace.json'), JSON.stringify({
    schemaVersion: 1, kind: 'platform-assistant-business-workspace', defaultRepositoryId: 'manager-workspace', workspaceRoot: '..',
    allowedRepositoryIds: ['data', 'business-agents', 'harness-engineering-platform'], businessRepositoryId: 'business-agents',
    excludedRepositoryIds: ['platform-manager-dsh-home'], roles: scope.roles,
  }))
  assert.throws(() => assistantWorkspaceScope(f.root), /契约无效/)
  writeFileSync(join(f.root, 'config/assistant-workspace.json'), JSON.stringify({
    schemaVersion: 1, kind: 'platform-assistant-business-workspace', defaultRepositoryId: 'manager-workspace', workspaceRoot: '..',
    allowedRepositoryIds: ['data', 'business-agents'], businessRepositoryId: 'business-agents',
    excludedRepositoryIds: ['harness-engineering-platform'], roles: scope.roles,
  }))
  assert.throws(() => assistantWorkspaceScope(f.root), /契约无效/)
})

test('管理工作区要求真实业务目录，目录链接不能代替迁移', t => {
  const f = fixture(t), outside = join(f.lab, 'old-business-agents')
  renameSync(f.repository, outside)
  symlinkSync(outside, f.repository, 'dir')
  assert.throws(() => assistantWorkspaceScope(f.root), /真实目录/)
})

test('分离目录中助手拒绝同源但未绑定的业务工作树', t => {
  const f = fixture(t), data = join(f.lab, 'harness-engineering-platform-data'), other = join(f.lab, 'unbound-business-agents')
  renameSync(f.root, data)
  mkdirSync(join(f.lab, '.hep'))
  writeFileSync(join(f.lab, '.hep/sources.json'), JSON.stringify({ directory_layout_version: 3 }))
  const scopeFile = join(data, 'config/assistant-workspace.json')
  const scope = JSON.parse(readFileSync(scopeFile, 'utf8'))
  writeFileSync(scopeFile, JSON.stringify({ ...scope, workspaceRoot: '../manager-workspace', allowedRepositoryIds: ['business-agents'],
    excludedRepositoryIds: ['data', ...scope.excludedRepositoryIds] }))
  const registry = join(data, 'config/repositories.json')
  const savePath = path => writeFileSync(registry, JSON.stringify({ schemaVersion: 1, repositories: [{ ...f.entry, path }] }))
  savePath('../manager-workspace/business-agents')
  assert.equal(resolveRepository(data, 'business-agents').workspace, f.repository)
  execFileSync('git', ['clone', '--quiet', '--', f.repository, other])
  execFileSync('git', ['-C', other, 'remote', 'set-url', 'origin', f.entry.url])
  savePath('../unbound-business-agents')
  assert.equal(assistantWorkspaceScope(data).roots.business_agents, f.repository)
  assert.throws(() => resolveRepository(data, 'business-agents'), /实际业务仓位置不同/)
  const unavailable = listRepositories(data).repositories.find(row => row.id === 'business-agents')
  assert.equal(unavailable.available, false)
  assert.equal(unavailable.workspace, undefined)
  assert.equal(currentRepositorySource(data, 'business-agents'), null)
})

async function sessionFixture(t) {
  const f = fixture(t), ctx = new Context()
  await mountNativeSessionStorage(ctx, f.lab)
  const sessions = new Map(), prompts = []; let count = 0
  const services = {
    controller: {
      async create({ cwd }) { const id = `session-${++count}`; sessions.set(id, await createLiveSession(ctx, id, cwd)); return { sessionId: id } },
      async resolveAgent(id) { return { agent: { id, session: sessions.get(id) } } },
      async prompt(request) {
        const session = sessions.get(request.sessionId)
        const message = createUserMessage({ content: request.content, source: { kind: 'user', rpcId: request.requestId } })
        session.append('user/message', message, { surfaceOp: 'append' })
        prompts.push(request)
      }, cancel() {},
    },
    authenticatedUser, skills: {}, projections: ctx.sessionProjections, record: appendPluginRecord, notify() {},
  }
  const peer = { principal: { kind: 'owner' }, signal: new AbortController().signal }
  registerAuthenticatedUser(peer, () => 'repository-test-account')
  return { f, ctx, sessions, prompts, services, peer }
}

test('管理提醒只写原会话，重复投递幂等，恢复后清除且不会自动发起模型任务', async t => {
  const { f, ctx, sessions, prompts, services, peer } = await sessionFixture(t)
  const status = { state: 'spec_drift', drift: ['update'], at: new Date().toISOString() }
  const consumer = { id: 'submit', name: '威胁研判提交', version: 'published', revision: 'v1', impact: { state: 'review', tools: ['update'] } }
  const feed = { workspace_id: workspaceIdentity(f.root).id, updates: [{ service: 'soc', status, consumers: [consumer] }] }
  const records = []
  const assistant = createAssistant(f.root, async (endpoint, input) => {
    assert.equal(endpoint, 'mcp/list')
    assert.equal(input.view, 'contract-updates')
    return { ok: true, value: feed }
  }, { ...services, record(target, type, value) {
    if (value.kind === 'notices') records.push(value)
    return appendPluginRecord(target, type, value)
  } })
  t.after(async () => { await assistant.dispose(); await ctx.fiber.dispose() })
  const call = (name, body = {}, actor = peer) => assistant.handler(name, body, peer.signal, actor)
  const created = await call('session', { task: '检查提交', context: { page: 'mcp', composition_id: 'submit' } })
  assert.equal(created.ok, true, JSON.stringify(created))
  const session_id = created.value.session_id
  assert.ok(sessions.has(session_id))
  const other = { ...peer }
  registerAuthenticatedUser(other, () => 'other-account')
  assert.equal((await call('sync-notices', { session_id }, other)).ok, false)
  assert.equal(records.length, 0)
  const feedResult = await call('notices')
  assert.equal(feedResult.value.owner, 'repository-test-account')
  assert.equal(feedResult.value.items.length, 2)
  const sync = () => call('sync-notices', { session_id, notices: [{ title: '伪造' }] })
  for (const reply of await Promise.all([sync(), sync()])) assert.equal(reply.ok, true, JSON.stringify(reply))
  assert.equal(records.length, 1)
  assert.deepEqual(records[0].notices.map(item => item.subject), ['composition:submit'])
  assert.equal(records[0].notices[0].continuation.label, '生成候选并验证')
  consumer.revision = 'v2'
  assert.ok((await sync()).ok)
  assert.notEqual(records[0].notices[0].revision, records[1].notices[0].revision)
  feed.updates = []
  assert.ok((await sync()).ok)
  assert.deepEqual(records[2].notices, [])
  feed.workspace_id = 'other'
  assert.equal((await call('notices')).ok, false)
  assert.equal(prompts.length, 1)
})

test('同一会话切换任务后丢弃迟到的提醒，续办必须匹配当前任务和提醒版本', { timeout: 15000 }, async t => {
  const { f, ctx, prompts, services, peer } = await sessionFixture(t)
  const send = services.controller.prompt
  let interrupted
  services.controller.prompt = async request => {
    const interruption = interrupted
    interrupted = undefined
    if (interruption === 'before') throw new Error('受理前中断')
    await send(request)
    if (interruption === 'after') throw new Error('受理后连接中断')
  }
  const waiting = Promise.withResolvers(), release = Promise.withResolvers()
  const status = { state: 'spec_drift', drift: ['update'], at: new Date().toISOString() }
  const consumer = { id: 'submit', version: 'published', revision: 'v1', impact: { state: 'review', tools: ['update'] } }
  const feed = { workspace_id: workspaceIdentity(f.root).id, updates: [{ service: 'soc', status, consumers: [consumer] }] }
  const deliveries = []
  let holdRead = false
  const assistant = createAssistant(f.root, async () => {
    if (holdRead) { holdRead = false; waiting.resolve(); await release.promise }
    return { ok: true, value: feed }
  }, { ...services, record(session, type, value) {
    if (value.kind === 'notices') deliveries.push(value)
    return appendPluginRecord(session, type, value)
  } })
  t.after(async () => { await assistant.dispose(); await ctx.fiber.dispose() })
  const call = (name, body = {}) => assistant.handler(name, body, t.signal, peer)
  const initial = await call('session', { task: '检查提交', context: { composition_id: 'submit' } })
  assert.equal(initial.ok, true, JSON.stringify(initial.error))
  const { session_id, context_id } = initial.value
  const item = (await call('notices')).value.items.find(item => item.continuation)
  holdRead = true
  const synchronization = call('sync-notices', { session_id })
  let next
  try {
    await waiting.promise
    // 对象仍相同，此次是一个新的任务。
    next = await call('session', { session_id, task: '单独核对服务', context: { composition_id: 'submit' } })
    assert.equal(next.ok, true, JSON.stringify(next.error))
  } finally { release.resolve() }
  assert.equal((await synchronization).ok, true)
  assert.equal(deliveries.length, 0)
  const resume = (request_id, expectedContext, revision = item.revision) => call('session', {
    session_id, request_id, task: '验证上游变化',
    context: { ...item.target, session_id, notice_continuation: { id: item.id, revision, context_id: expectedContext } },
  })
  assert.equal((await resume('stale-task', context_id)).error?.code, 'notice_changed')
  assert.equal((await resume('stale-revision', next.value.context_id, 'earlier')).error?.code, 'notice_changed')
  assert.equal(prompts.length, 2)
  const submitted = await resume('current-notice', next.value.context_id)
  assert.equal(submitted.ok, true, JSON.stringify(submitted.error))
  assert.deepEqual(await resume('current-notice', next.value.context_id), submitted)
  assert.equal(prompts.length, 3, '同一续办请求只投递一次')
  interrupted = 'before'
  const lost = await resume('interrupted-notice', submitted.value.context_id)
  assert.equal(lost.error?.message, '受理前中断')
  consumer.revision = 'v2'
  assert.equal((await resume('interrupted-notice', submitted.value.context_id)).error?.code, 'notice_changed')
  const report = await call('status', { session_id, request_id: 'interrupted-notice' })
  assert.equal(report.value.submission.state, 'rejected')
  consumer.revision = 'v1'
  assert.equal((await resume('interrupted-notice', submitted.value.context_id)).error?.code, 'notice_changed')
  assert.equal(prompts.length, 3)
  const current = report.value.task_context.context_id
  consumer.revision = 'v2'
  const updated = (await call('notices')).value.items.find(item => item.continuation)
  interrupted = 'after'
  const retry = {
    session_id, request_id: 'received-notice', task: '验证已经受理的变更',
    context: { ...updated.target, session_id, notice_continuation: { id: updated.id, revision: updated.revision, context_id: current } },
  }
  assert.equal((await call('session', retry)).error?.message, '受理后连接中断')
  consumer.revision = 'v3'
  const recovered = await call('session', retry)
  assert.equal(recovered.ok, true, JSON.stringify(recovered.error))
  assert.equal(prompts.length, 4, '重试回读原生受理记录')
})

test('目标仓库预备会话只创建不投递，续接固定来源且冷恢复不随当前选择漂移', async t => {
  const { f, ctx, sessions, prompts, services, peer } = await sessionFixture(t)
  let assistant = createAssistant(f.root, async () => ({ ok: true, value: {} }), services)
  t.after(async () => { await assistant.dispose(); await ctx.fiber.dispose() })
  const call = (action, body = {}) => assistant.handler(action, body, peer.signal, peer)
  const defaultSession = await call('prepare-session')
  assert.equal(defaultSession.ok, true, JSON.stringify(defaultSession))
  assert.equal(defaultSession.value.repository.id, 'manager-workspace')
  assert.equal(defaultSession.value.repository.kind, 'workspace')
  assert.equal(defaultSession.value.repository.commit, null, '父目录不是一个 Git 仓库')
  assert.equal(sessions.get(defaultSession.value.session_id).header.cwd, f.manager)
  const dataSession = await call('prepare-session', { repository_id: 'data' })
  assert.equal(dataSession.ok, true)
  assert.equal(sessions.get(dataSession.value.session_id).header.cwd, f.manager)
  assert.equal(dataSession.value.repository.workspace, f.root, '业务目标保留真实仓库路径，不注册为原生工作区')
  const prepared = await call('prepare-session', { repository_id: 'business-agents' })
  assert.equal(prepared.ok, true, JSON.stringify(prepared)); const id = prepared.value.session_id
  assert.equal(sessions.get(id).header.cwd, f.manager); assert.equal(prompts.length, 0)
  assert.equal(prepared.value.repository.workspace, f.repository)
  const status = await call('status', { session_id: id })
  assert.equal(status.ok, true, JSON.stringify(status)); assert.deepEqual(status.value.business_workspace.allowed_repository_ids, ['data', 'business-agents'])
  assert.deepEqual(status.value.business_workspace.excluded_repository_ids, ['harness-engineering-platform', 'platform-manager-dsh-home'])
  const task = { session_id: id, request_id: 'fixed-request', task: '读取仓库项目规则' }
  const first = await call('session', task)
  assert.equal(first.ok, true, JSON.stringify(first))
  assert.match(prompts[0].content[1].text, /当前项目登记的 Git 地址/)
  assert.match(prompts[0].content[1].text, /github\.com:fixture\/business/)
  assert.equal((await call('session', task)).ok, true); assert.equal(prompts.length, 1)
  assert.equal((await call('session', { ...task, repository_id: 'data' })).ok, false)
  assert.equal((await call('session', { cwd: '/tmp' })).ok, false)
  await assistant.dispose(); assistant = createAssistant(f.root, async () => ({ ok: true, value: {} }), services)
  f.git('commit', '--allow-empty', '-m', 'repository after session creation')
  const state = await call('status', { session_id: id })
  assert.equal(state.value.repository.commit, prepared.value.repository.commit)
  assert.equal(state.value.repository.workspace, f.repository)
  assert.equal((await call('session', { ...task, request_id: 'second-request', task: '继续原会话' })).ok, true)
  assert.equal(prompts.length, 2)
  const oldData = join(f.lab, 'old-data')
  writeFileSync(join(f.root, 'workspace.json'), JSON.stringify({ schemaVersion: 1, id: 'workspace-fixture', legacyRoots: [oldData] }))
  const legacy = await createLiveSession(ctx, 'legacy-session', oldData)
  appendPluginRecord(legacy, 'plugin:harness-platform/assistant', { kind: 'actor-binding', owner_session_id: legacy.id, actor_id: 'repository-test-account' })
  sessions.set(legacy.id, legacy)
  const resumed = await call('session', { session_id: 'legacy-session', task: '继续旧任务' })
  assert.equal(resumed.ok, false)
  assert.equal(resumed.error.code, 'forbidden')
  assert.equal(prompts.length, 2)
  assert.equal(sessions.get('legacy-session').header.cwd, oldData, '历史会话 cwd 不被改写')
  const history = await call('status', { session_id: 'legacy-session' })
  assert.equal(history.ok, true)
  assert.equal(history.value.workspace.session_cwd, oldData)
})

test('原生工作区只绑定 manager，清除其他登记且仅保护绑定工作区的删除', async t => {
  const f = fixture(t), creates = [], deleted = [], requests = []; let dispose
  const legacyData = { id: 'ws-data', path: f.root, sessionIds: ['legacy-data-session'] }
  const legacyBusiness = { id: 'ws-business', path: f.repository, sessionIds: ['legacy-business-session'] }
  const unrelated = join(f.lab, 'unrelated-workspace'); mkdirSync(unrelated)
  writeFileSync(join(unrelated, 'history.txt'), '保留其他目录和历史会话')
  const legacyOther = { id: 'ws-other', path: unrelated, sessionIds: ['legacy-other-session'] }
  const rows = [legacyData, legacyBusiness, legacyOther]
  const registry = {
    async create(path) { let row = rows.find(item => item.path === path); if (!row) { row = { id: 'ws-manager', path, sessionIds: [] }; rows.push(row) }; return row },
    list: () => rows, async delete(id) { const index = rows.findIndex(item => item.id === id); if (index < 0) return false; deleted.push(id); rows.splice(index, 1); return true },
  }
  const native = async request => { creates.push(request); return { sessionId: 'native-session' } }
  const nativeDelete = async function (request) {
    assert.equal(this, services.workspaceController)
    requests.push(request)
    if (!await registry.delete(request.workspaceId)) throw new Error('workspace/not-found')
    return { deleted: true }
  }
  const services = { workspaceRegistry: registry, workspaceController: { delete: nativeDelete }, sessionController: { create: native } }
  await bindConversationWorkspace({ get: name => services[name], effect: callback => { dispose = callback() } }, f.root)
  assert.deepEqual(rows.map(item => item.path), [f.manager])
  assert.deepEqual(deleted, ['ws-data', 'ws-business', 'ws-other'], '清理时不因原生数组原地删除而遗漏登记')
  const manager = rows[0]
  await services.sessionController.create({ agentPreset: 'standard' })
  assert.equal(creates.at(-1).workspaceId, manager.id)
  await services.sessionController.create({ cwd: f.manager, agentPreset: 'standard' })
  assert.equal(creates.at(-1).workspaceId, manager.id)
  assert.equal(creates.at(-1).cwd, undefined)
  for (const path of [f.root, f.repository, unrelated, tmpdir()]) {
    await assert.rejects(registry.create(path), /不能添加其他工作区/)
    await assert.rejects(services.sessionController.create({ cwd: path }), /不能添加其他工作区/)
  }
  for (const name of ['harness-engineering-platform', 'platform-manager-dsh-home']) {
    const path = join(f.lab, name); mkdirSync(path)
    await assert.rejects(registry.create(path), /不能添加其他工作区/)
  }
  await assert.rejects(services.workspaceController.delete({ workspaceId: manager.id }), /manager-workspace 不能移除/)
  assert.deepEqual(requests, [], '保护绑定工作区时不触发原生删除')
  rows.push(legacyOther)
  const request = { workspaceId: legacyOther.id }
  assert.deepEqual(await services.workspaceController.delete(request), { deleted: true })
  assert.equal(requests.at(-1), request, '其他工作区删除沿用原生请求和回执')
  await assert.rejects(services.workspaceController.delete({ workspaceId: 'missing' }), /workspace\/not-found/)
  assert.deepEqual(rows.map(item => item.path), [f.manager])
  assert.deepEqual(legacyData.sessionIds, ['legacy-data-session'])
  assert.deepEqual(legacyBusiness.sessionIds, ['legacy-business-session'])
  assert.deepEqual(legacyOther.sessionIds, ['legacy-other-session'])
  assert.equal(readFileSync(join(unrelated, 'history.txt'), 'utf8'), '保留其他目录和历史会话')
  dispose()
  assert.equal(services.sessionController.create, native)
  assert.equal(services.workspaceController.delete, nativeDelete)
  assert.equal(readFileSync(join(f.repository, 'AGENTS.md'), 'utf8'), '业务仓库项目规则。')
})

test('数据仓库无分支或无origin仍保留真实提交，地址中的凭据不进入回执', t => {
  const f = fixture(t)
  const git = (...args) => execFileSync('git', ['-C', f.root, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
  git('init', '-b', 'main'); git('config', 'user.name', 'Fixture'); git('config', 'user.email', 'fixture@example.invalid')
  git('add', '.'); git('commit', '-m', 'fixture'); const commit = git('rev-parse', 'HEAD')
  git('checkout', '--detach', 'HEAD')
  assert.equal(resolveRepository(f.root, 'data').commit, commit)
  git('remote', 'add', 'origin', 'https://account:private-password@example.invalid/data.git?token=private-token')
  const snapshot = resolveRepository(f.root, 'data')
  assert.equal(snapshot.commit, commit); assert.equal(snapshot.ref, null)
  assert.equal(snapshot.url, 'https://example.invalid/data.git')
  assert.doesNotMatch(JSON.stringify(snapshot), /private-password|private-token/)
})
