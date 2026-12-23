import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { runtimeModule } from '@harness-engineering-platform/hep-context/dsh-runtime'
import { registerAuthenticatedUser } from '../../../packages/host/hep-context/contracts/authenticated-peer.ts'
import { bindNativeSessionDownloads } from '../../../packages/host/hep-assistant-tools/src/native-session-download.ts'
import { currentBusinessContext } from '../../../packages/host/hep-business-control/src/runtime-control.ts'
import { createLiveSession, mountNativeSessionStorage } from '../../support/native-session-storage.mjs'
import { registerProgramPluginSources } from '../../support/program-plugin-sources.mjs'

const programSources = registerProgramPluginSources(new URL('../../../', import.meta.url))
test.after(() => programSources.deregister())
const [{ apply: installAssistant, inject: assistantServices }, { createComputeVariants },
  { createMcpManagementAuthority, managementRequest }, { createMcpAccess }] = await Promise.all([
  import('@harness-engineering-platform/hep-assistant-tools'),
  import('@harness-engineering-platform/hep-compute-variants'),
  import('@harness-engineering-platform/hep-business-control/management-request'),
  import('@harness-engineering-platform/hep-business-control/mcp-access'),
])

test('DSH 原生 Gateway 在提交输入前核对会话归属并保留发起人', async t => {
  const [{ Context, Service }, { default: Registry }, { default: RemoteAccess }, { default: Gateway },
    { default: SessionController }, { createUserMessage }, { appendPluginRecord }, { resolveSessionResource }] = await Promise.all([
    'cordis', 'dsh-typert-registry', 'dsh-api-remote-access', 'dsh-api-gateway',
    'dsh-api-session-controller', 'dsh-llm', 'dsh-session-store', 'dsh-api-session-controller/src/session-resource.ts',
  ].map(name => runtimeModule(`@deepseek-ai/${name}`)))
  const root = mkdtempSync(join(tmpdir(), 'assistant-native-session-'))
  const assetRoot = join(root, 'harness-engineering-platform-data')
  const legacyRoot = join(root, 'previous-data')
  const workspaceId = 'workspace-native-session-authority'
  mkdirSync(assetRoot)
  writeFileSync(join(assetRoot, 'workspace.json'), JSON.stringify({ schemaVersion: 1, id: workspaceId, legacyRoots: [legacyRoot], extensions: [] }))
  const host = new Context()
  t.after(async () => {
    await host.fiber.dispose()
    rmSync(root, { recursive: true, force: true })
  })
  await host.plugin(Registry)
  await host.plugin(RemoteAccess)
  await host.plugin(Gateway)
  await mountNativeSessionStorage(host, root)
  const agents = new Map(), inputs = [], dispatched = [], attachmentReads = [], audit = []
  const summaries = new Map()
  const list = () => [...agents.keys()].map(sessionId => ({ sessionId, ...summaries.get(sessionId) }))
  const searchPriority = []
  const rankedIds = () => [...new Set([...searchPriority, ...agents.keys()])]

  class TestSessionController extends SessionController {
    static inject = ['typert', 'sessions', 'remoteAccess']
    async [Service.init]() {
      this.ctx.typert.resources.register('session', { resolve: resolveSessionResource })
      this.commands = {
        create: async () => {
          const id = `native-session-${agents.size + 1}`
          const session = await createLiveSession(host, id, assetRoot)
          agents.set(id, { id, session })
          return { sessionId: id }
        },
        prompt: async (request, source) => {
          if (inputs.some(item => item.sessionId === request.sessionId && item.source.rpcId === source.rpcId)) return { accepted: true }
          const { session } = agents.get(request.sessionId)
          const message = createUserMessage({ content: request.content, source })
          session.append('user/message', message, { surfaceOp: 'append' })
          inputs.push({ sessionId: request.sessionId, source })
          return { accepted: true }
        },
        attachment: async request => {
          attachmentReads.push(request.sessionId)
          return { attachment: request.attachment, data: 'AQ==' }
        },
      }
      this.listState = { list, search: () => ({ items: rankedIds().slice(0, 20).map(sessionId => ({ sessionId })), hasMore: agents.size > 20 }) }
      this.historyController = { events: request => ({ owner: request.address.sessionId }) }
      this.webController = { async *follow(request) {
        yield { owner: request.address.sessionId, ...(request.activate !== undefined && { activate: request.activate }) }
      } }
      this.controlState = { async *control() {
        yield { type: 'baseline', value: { projections: Object.fromEntries(list().map(item => [item.sessionId, {}])) } }
        for (const item of list()) yield { type: 'projection', ...item }
      } }
    }
    async resolveAgent(id) { return { agent: agents.get(id) } }
  }
  await host.plugin(TestSessionController, {})
  const tools = new Map(), domains = new Map()
  const entered = Promise.withResolvers(), continueDispatch = Promise.withResolvers()
  let writes = 0, auditReady = true
  host.provide('platformComputeVariants', {
    forManagement: (_peer, signal, authorizeRecovery) => createComputeVariants(assetRoot, { signal, authorizeRecovery }),
  })
  assert.ok(assistantServices.includes('webServer'))
  const adapter = await host.plugin({ name: 'native-identity-test', inject: ['sessionController', 'sessionProjections', 'sessionData', 'sessions'], apply(ctx) {
    const scoped = ctx.extend({
      webServer: { publicPath: path => '/hep' + path },
      platformContext: { dataRoot: assetRoot },
      platformWeb: {
        register(_ctx, name, handler) { domains.set(name, handler) },
        notify() {}, degraded() {},
        async recordAudit(event) {
          if (!auditReady) throw new Error('审计服务离线')
          audit.push(event)
        },
        dispatch: (endpoint, input, signal, peer) => managementRequest(assetRoot, peer, async () => {
          if (endpoint === 'agents/eval/start' && input.agent_id === 'zz-test-task-revocation') {
            entered.resolve(signal)
            await continueDispatch.promise
            signal.throwIfAborted()
            writes++
          }
          dispatched.push({ endpoint, peer, subject: currentBusinessContext().subject })
          return { ok: true, value: [] }
        }),
      },
      tools: { register: tool => tools.set(tool.name, tool) },
      skills: {}, attachments: {},
      agents,
      sessionQuery: {
        async listSessions() { return [...agents.values()].map(({ session }) => ({ header: session.header })) },
        async searchSessions({ sessionFilters, limit }) {
          const [filter] = sessionFilters
          assert.equal(filter.kind, 'id')
          const ranked = rankedIds().filter(id => filter.values.includes(id))
          return { items: ranked.slice(0, limit).map(id => ({ header: agents.get(id).session.header,
            bestMatch: { sessionId: id, type: 'user/message', surface: 'current', snippet: 'test' } })),
          ...(ranked.length > limit && { nextCursor: 'fixture-next-page' }) }
        },
        observeSession(id) {
          const { session } = agents.get(id)
          return { header: session.header, inheritedEventCount: 0, events: session.snapshotEvents(), [Symbol.dispose]() {} }
        },
      },
    })
    return installAssistant(scoped)
  } })
  function login(user, { readExistingManagementHistory = false, platformRole, platformOperator } = {}) {
    const lifetime = new AbortController()
    const principal = platformRole === 'member' ? { kind: 'hep-platform-member', subject: user } : { kind: 'owner' }
    const peer = { id: user, ctx: host, principal, signal: lifetime.signal, interactions: 'answer', async dispose() {} }
    registerAuthenticatedUser(peer, () => user, { readExistingManagementHistory, platformRole, platformOperator })
    return { peer, lifetime }
  }
  const author = login('author', { readExistingManagementHistory: true }), other = login('other')
  const reviewer = login('reviewer', { platformRole: 'superadmin' })
  const call = (peer, method, request) => host.typertGateway.invoke({
    peer, namespace: 'session', method, args: method === 'list' ? { _request: request } : { request },
  })
  const stream = async (peer, method, request) => {
    const source = await host.typertGateway.stream({ peer, namespace: 'session', method, args: request ? { request } : {} })
    return Array.fromAsync(source)
  }
  const created = await call(author.peer, 'create', {})
  const sessionId = created.sessionId
  const secondId = (await call(other.peer, 'create', {})).sessionId
  const variantDirectory = join(assetRoot, '.hep/state/artifacts/variant-generations')
  mkdirSync(variantDirectory, { recursive: true })
  const variantRequest = { request_id: 'fixture-variant', agent_id: 'fixture-agent', expected_candidate_sha256: 'b'.repeat(64) }
  writeFileSync(join(variantDirectory, 'fixture-variant.json'), JSON.stringify({ ...variantRequest, session_id: sessionId,
    variant_id: 'VAR-fixture', asset_commit: 'a'.repeat(40), built_sha256: variantRequest.expected_candidate_sha256,
    variant: { id: 'VAR-fixture' } }))
  const recover = (peer, method) => domains.get('assistant')(`variant-generation/${method}`, variantRequest, AbortSignal.timeout(5000), peer)
  assert.equal((await recover(author.peer, 'status')).value.status, 'registered')
  assert.equal((await recover(author.peer, 'recover')).value.status, 'registered')
  for (const endpoint of ['status', 'recover']) {
    const refused = await recover(other.peer, endpoint)
    assert.equal(refused.ok, false)
    assert.equal(refused.error.code, 'forbidden')
    assert.equal(refused.value, undefined)
  }
  await assert.rejects(createComputeVariants(assetRoot).recoveryStatus(variantRequest), { code: 'forbidden' })
  const request = { sessionId, requestId: 'browser-first', mode: 'queue', content: [{ type: 'text', text: '查看实例' }] }
  const denied = { code: 'remote-access/denied' }
  const address = { kind: 'session', sessionId }
  assert.deepEqual((await call(author.peer, 'list', {})).items, [{ sessionId }])
  assert.deepEqual((await call(other.peer, 'search', { query: 'test' })).items, [{ sessionId: secondId, snippet: 'test' }])
  await assert.rejects(call(other.peer, 'events', { address }), denied)
  await assert.rejects(stream(other.peer, 'follow', { address }), denied)
  assert.deepEqual(await call(author.peer, 'events', { address }), { owner: sessionId })
  const image = { attachmentId: 'native-session-image', mediaType: 'image/png', bytes: 1, width: 1, height: 1 }
  const uploaded = createUserMessage({ content: [{ type: 'image', attachment: image }], source: { kind: 'ptc-mode' } })
  agents.get(sessionId).session.append('user/message', uploaded, { surfaceOp: 'append' })
  await assert.rejects(call(other.peer, 'attachment', { sessionId: secondId, attachment: image }), denied)
  await assert.rejects(call(other.peer, 'attachment', { sessionId, attachment: image }), denied)
  assert.deepEqual(attachmentReads, [])
  assert.deepEqual(await call(author.peer, 'attachment', { sessionId, attachment: image }), { attachment: image, data: 'AQ==' })
  assert.deepEqual(attachmentReads, [sessionId])
  const firstMember = login('author', { platformRole: 'member' }), secondMember = login('other', { platformRole: 'member' })
  function memberGrants(principal) {
    const snapshot = host.remoteAccess.snapshotFor(principal)
    assert.equal(snapshot.owner, false)
    return snapshot.grants
  }
  const grants = memberGrants(firstMember.peer.principal)
  assert.deepEqual(grants.filter(grant => grant.resource.kind === 'session').map(grant => grant.resource.id), [sessionId])
  assert.deepEqual(grants.find(grant => grant.resource.kind === 'global').actions, ['session/control', 'session/list', 'session/search'])
  assert.equal(grants.some(grant => grant.actions.includes('session/prompt')), false)
  assert.deepEqual(memberGrants({ ...firstMember.peer.principal }), [])
  assert.deepEqual(await call(firstMember.peer, 'events', { address }), { owner: sessionId })
  assert.deepEqual((await call(firstMember.peer, 'list', {})).items, [{ sessionId }])
  assert.deepEqual((await call(secondMember.peer, 'list', {})).items, [{ sessionId: secondId }])
  assert.deepEqual((await call(firstMember.peer, 'search', { query: 'test' })).items, [{ sessionId, snippet: 'test' }])
  assert.deepEqual(await call(firstMember.peer, 'events', { address }), { owner: sessionId })
  assert.deepEqual(await stream(firstMember.peer, 'follow', { address, activate: true }), [{ owner: sessionId, activate: false }])
  assert.deepEqual(await call(firstMember.peer, 'attachment', { sessionId, attachment: image }), { attachment: image, data: 'AQ==' })
  await assert.rejects(call(secondMember.peer, 'events', { address }), denied)
  await assert.rejects(call(secondMember.peer, 'attachment', { sessionId, attachment: image }), denied)
  await assert.rejects(call(firstMember.peer, 'attachment', { sessionId: secondId, attachment: image }), denied)
  assert.deepEqual(attachmentReads, [sessionId, sessionId])
  const anotherLogin = login('author', { platformRole: 'member' })
  assert.deepEqual(await call(anotherLogin.peer, 'events', { address }), { owner: sessionId })
  anotherLogin.lifetime.abort()
  assert.deepEqual(memberGrants(anotherLogin.peer.principal), [])
  await assert.rejects(call(anotherLogin.peer, 'events', { address }))
  await assert.rejects(call(anotherLogin.peer, 'attachment', { sessionId, attachment: image }))
  assert.deepEqual(await call(firstMember.peer, 'events', { address }), { owner: sessionId })
  await assert.rejects(call(firstMember.peer, 'prompt', request), denied)
  assert.deepEqual((await call(reviewer.peer, 'list', {})).items, [{ sessionId }, { sessionId: secondId }])
  assert.deepEqual((await call(reviewer.peer, 'search', { query: 'test' })).items, [{ sessionId, snippet: 'test' }, { sessionId: secondId, snippet: 'test' }])
  assert.deepEqual(await call(reviewer.peer, 'events', { address }), { owner: sessionId })
  assert.deepEqual(await call(reviewer.peer, 'attachment', { sessionId, attachment: image }), { attachment: image, data: 'AQ==' })
  assert.deepEqual(await stream(reviewer.peer, 'follow', { address, activate: true }), [{ owner: sessionId, activate: false }])
  await assert.rejects(call(reviewer.peer, 'prompt', request), denied)
  assert.equal((await domains.get('assistant')('status', { session_id: sessionId }, AbortSignal.timeout(5000), reviewer.peer)).ok, true)
  assert.deepEqual(audit.map(item => [item.actor, item.action, item.detail.sessionIds]), [
    ['reviewer', 'session/list', [sessionId, secondId]],
    ['reviewer', 'session/search', [sessionId, secondId]],
    ['reviewer', 'session/events', [sessionId]],
    ['reviewer', 'session/attachment', [sessionId]],
    ['reviewer', 'session/follow', [sessionId]],
    ['reviewer', 'assistant/status', [sessionId]],
  ])
  auditReady = false
  await assert.rejects(call(reviewer.peer, 'events', { address }), denied)
  assert.deepEqual(await call(author.peer, 'events', { address }), { owner: sessionId })
  auditReady = true
  assert.deepEqual(await stream(author.peer, 'follow', { address }), [{ owner: sessionId }])
  assert.deepEqual(await stream(author.peer, 'control'), [
    { type: 'baseline', value: { projections: { [sessionId]: {} } } },
    { type: 'projection', sessionId },
  ])
  const history = await createLiveSession(host, 'existing-management-session', assetRoot)
  agents.set(history.id, { id: history.id, session: history })
  const historyAddress = { kind: 'session', sessionId: history.id }
  assert.deepEqual(await call(author.peer, 'events', { address: historyAddress }), { owner: history.id })
  assert.deepEqual(await stream(author.peer, 'follow', { address: historyAddress, activate: true }), [{ owner: history.id, activate: false }])
  await assert.rejects(call(other.peer, 'events', { address: historyAddress }), denied)
  await assert.rejects(call(author.peer, 'prompt', { ...request, sessionId: history.id }), denied)
  await assert.rejects(call(other.peer, 'prompt', request), denied)
  assert.equal(inputs.length, 0)
  assert.deepEqual(await call(author.peer, 'prompt', request), { accepted: true })
  assert.deepEqual(await call(author.peer, 'prompt', request), { accepted: true })
  assert.equal(inputs.length, 1)
  await tools.get('platform_instances').execute({ action: 'list', input: {} }, { agent: agents.get(sessionId), signal: author.peer.signal })
  assert.deepEqual(dispatched, [{ endpoint: 'instances/list', peer: author.peer,
    subject: { id: 'author', kind: 'human', identitySource: 'platform-account' } }])

  // 宿主调用已开始但尚未执行，切换任务后旧调用必须立即失去授权。
  const pending = tools.get('platform_agents').execute({ action: 'eval/start', input: { agent_id: 'zz-test-task-revocation' } },
    { agent: agents.get(sessionId), signal: AbortSignal.timeout(5000) })
  void pending.catch(() => {})
  const active = await entered.promise
  try {
    const switched = await domains.get('assistant')('session', { session_id: sessionId, request_id: 'next-task',
      task: '编辑本地报告', context: { composition_id: 'local-report', version: 'draft' } },
      AbortSignal.timeout(5000), author.peer)
    assert.equal(switched.ok, true, JSON.stringify(switched.error))
    assert.equal(active.aborted, true)
    assert.equal(author.peer.signal.aborted, false)
  } finally { continueDispatch.resolve() }
  assert.equal((await pending).state, 'unknown')
  assert.equal(writes, 0)
  await tools.get('platform_instances').execute({ action: 'list', input: {} }, { agent: agents.get(sessionId), signal: author.peer.signal })
  assert.equal(dispatched.length, 2)
  const compositionTool = (action, input) => tools.get('platform_mcp').execute({ action, input },
    { agent: agents.get(sessionId), signal: author.peer.signal })
  const draft = { kind: 'workflow', engine: 'lfx', workflow: 'local-report', toolName: 'local_report', title: '本地报告', description: '' }
  for (const action of ['saveCompositionDraft', 'publishComposition', 'withdrawComposition', 'deleteComposition']) {
    await assert.rejects(compositionTool(action, { compositionId: 'another-report', ...(action === 'saveCompositionDraft' && { draft }) }),
      /任务选中的编排/)
  }
  await assert.rejects(compositionTool('saveCompositionDraft', { newId: 'other-draft', draft }), /任务选中的编排/)
  assert.equal(dispatched.length, 2)
  await compositionTool('publishComposition', { compositionId: 'local-report' })
  assert.equal(dispatched.at(-1).endpoint, 'mcp/publishComposition')
  assert.equal(dispatched.at(-1).subject.id, 'author')
  // 其他人的高排名结果占满原生结果上限时，成员仍应找到自己的会话。
  for (let index = 0; index < 20; index++) searchPriority.push((await call(other.peer, 'create', {})).sessionId)
  const mine = await call(firstMember.peer, 'search', { query: 'test' })
  assert.deepEqual(mine.items.map(item => item.sessionId), [sessionId])
  assert.equal(mine.hasMore, false)
  const reviewed = await call(reviewer.peer, 'search', { query: 'test' })
  assert.deepEqual(reviewed.items.map(item => item.sessionId), searchPriority)
  assert.equal(reviewed.hasMore, true)
  assert.deepEqual(audit.at(-1).detail.sessionIds, searchPriority)

  const sessionStatus = (peer, id) => domains.get('assistant')('status', { session_id: id }, AbortSignal.timeout(5000), peer)
  async function savedSession(id, cwd, savedWorkspaceId, repository) {
    const session = await createLiveSession(host, id, cwd)
    appendPluginRecord(session, 'plugin:harness-platform/assistant', {
      kind: 'actor-binding', owner_session_id: id, actor_id: 'author', ...(savedWorkspaceId && { workspace_id: savedWorkspaceId }),
    })
    if (repository) appendPluginRecord(session, 'plugin:harness-platform/assistant', { kind: 'repository', repository })
    agents.set(id, { id, session })
    return { kind: 'session', sessionId: id }
  }
  const previous = await savedSession('previous-layout-session', legacyRoot, workspaceId)
  const otherDirectory = await savedSession('other-directory-session', join(root, 'other-data'), undefined)
  const otherWorkspace = await savedSession('other-workspace-session', assetRoot, 'workspace-other')
  const freshMember = login('author', { platformRole: 'member' })
  assert.ok(rankedIds().indexOf(previous.sessionId) >= 20)
  assert.deepEqual(await call(freshMember.peer, 'events', { address: previous }), { owner: previous.sessionId })
  assert.deepEqual(await call(freshMember.peer, 'attachment', { sessionId, attachment: image }), { attachment: image, data: 'AQ==' })
  await assert.rejects(call(freshMember.peer, 'attachment', { sessionId: previous.sessionId, attachment: image }), denied)
  assert.deepEqual(await call(firstMember.peer, 'events', { address: previous }), { owner: previous.sessionId })
  assert.equal((await sessionStatus(author.peer, previous.sessionId)).ok, true)
  const checkList = async peer => (await call(peer, 'list', {})).items.map(item => item.sessionId)
  assert.deepEqual(await checkList(author.peer), [sessionId, history.id, previous.sessionId])
  assert.deepEqual(await checkList(firstMember.peer), [sessionId, previous.sessionId])
  const visibleToReviewer = await checkList(reviewer.peer)
  assert.ok(visibleToReviewer.includes(previous.sessionId))
  for (const address of [otherDirectory, otherWorkspace]) {
    assert.ok(!visibleToReviewer.includes(address.sessionId))
    await assert.rejects(call(firstMember.peer, 'events', { address }), denied)
    await assert.rejects(call(author.peer, 'events', { address }), denied)
    await assert.rejects(call(reviewer.peer, 'events', { address }), denied)
    assert.equal((await sessionStatus(author.peer, address.sessionId)).error.code, 'forbidden')
    await assert.rejects(call(author.peer, 'prompt', { ...request, sessionId: address.sessionId }), denied)
  }
  const memberSearch = await call(firstMember.peer, 'search', { query: 'test' })
  assert.deepEqual(memberSearch.items.map(item => item.sessionId), [sessionId, previous.sessionId])

  await t.test('本机运维仅回读当前工作区的升级状态字段', async () => {
    const operator = login('local-operator', { platformOperator: true })
    const activity = { workspace_id: workspaceId, running_proposals: 1, pending_submissions: 2 }
    const personal = { running: true, origin: 'subagent', cwd: assetRoot, updatedAt: 123, projections: { values: {
      harnessPlatformAssistant: { ...activity, pending_proposals: 3, session_id: sessionId },
      additionalProjection: { text: 'fixture private content' },
    } } }
    summaries.set(sessionId, personal)
    const auditCount = audit.length
    const operatorItems = (await call(operator.peer, 'list', {})).items
    assert.deepEqual(operatorItems.find(item => item.sessionId === sessionId), {
      sessionId, running: true, origin: 'subagent', projections: { values: { harnessPlatformAssistant: activity } },
    })
    assert.ok(operatorItems.some(item => item.sessionId === previous.sessionId))
    assert.ok(!operatorItems.some(item => [otherDirectory.sessionId, otherWorkspace.sessionId].includes(item.sessionId)))
    assert.deepEqual((await call(operator.peer, 'search', { query: 'test' })).items, [])
    await assert.rejects(call(operator.peer, 'events', { address }), denied)
    await assert.rejects(call(operator.peer, 'attachment', { sessionId, attachment: image }), denied)
    assert.equal(audit.length, auditCount)
    assert.deepEqual((await call(author.peer, 'list', {})).items.find(item => item.sessionId === sessionId), { sessionId, ...personal })
  })

  await t.test('分离布局中的会话按当前目标仓库判定续作权限', async () => {
    const manager = join(root, 'manager-workspace')
    const business = join(manager, 'business-agents')
    mkdirSync(business, { recursive: true })
    mkdirSync(join(root, '.hep'))
    writeFileSync(join(root, '.hep/sources.json'), JSON.stringify({ directory_layout_version: 3 }))
    const old = await savedSession('legacy-data-target', manager, workspaceId, { id: 'data', workspace: legacyRoot })
    const active = await savedSession('current-business-target', manager, workspaceId, { id: 'business-agents', workspace: business })
    assert.deepEqual(await call(author.peer, 'events', { address: old }), { owner: old.sessionId })
    assert.equal((await sessionStatus(author.peer, old.sessionId)).ok, true)
    await assert.rejects(call(author.peer, 'prompt', { ...request, sessionId: old.sessionId }), /仅供读取/)
    const reply = await domains.get('assistant')('context', { session_id: old.sessionId }, AbortSignal.timeout(5000), author.peer)
    assert.equal(reply.error.code, 'forbidden')
    assert.equal((await call(author.peer, 'prompt', { ...request, sessionId: active.sessionId })).accepted, true)
  })

  author.lifetime.abort()
  await assert.rejects(call(author.peer, 'prompt', { ...request, requestId: 'browser-next' }))
  assert.throws(() => managementRequest(assetRoot, author.peer, () => assert.fail('撤销身份不进入业务请求处理')))
  assert.equal(inputs.length, 3)
  await adapter.dispose()
  assert.deepEqual(memberGrants(firstMember.peer.principal), [])
  assert.equal(Object.hasOwn(host.sessionController, 'prompt'), false)
})

test('MCP 管理授权仅由宿主注入，业务实例拒绝相同 Peer', async t => {
  const { Context } = await runtimeModule('@deepseek-ai/cordis')
  const assetRoot = mkdtempSync(join(tmpdir(), 'host-mcp-authority-'))
  const ctx = new Context(), business = new Context()
  t.after(async () => {
    await ctx.fiber.dispose()
    await business.fiber.dispose()
    rmSync(assetRoot, { recursive: true, force: true })
  })
  let calls = 0
  const management = createMcpManagementAuthority(assetRoot, () => async () => {
    calls++
    return { ok: true, value: currentBusinessContext().subject.id }
  })
  const options = { assetRoot, servers: () => [],
    source: { acceptSourceTransport: () => false, withSourceRequest: () => undefined, allowsSourceOperation: () => undefined },
    readSharedToken: () => '', resolveGatewayInstance: () => assert.fail('无需业务实例'),
    publicationForGroup: () => undefined, withDraftInstance: (_binding, run) => run(), assertConnectionReady() {},
    host: { management, connectionOrigins: async () => new Set() } }
  const hostAccess = createMcpAccess(ctx, { ...options, businessRuntime: false })
  const businessAccess = createMcpAccess(business, { ...options, businessRuntime: true })
  const lifetime = new AbortController(), signal = lifetime.signal
  const peer = { principal: { kind: 'owner' }, signal }
  assert.equal(hostAccess.transport.isManagementPeer(peer), false)
  assert.equal((await hostAccess.control('status', {}, signal, peer)).error.code, 'forbidden')
  registerAuthenticatedUser(peer, () => 'author')
  assert.equal(hostAccess.transport.isManagementPeer(peer), true)
  assert.deepEqual(await hostAccess.control('status', {}, signal, peer), { ok: true, value: 'author' })
  assert.equal(businessAccess.transport.isManagementPeer(peer), false)
  assert.equal(businessAccess.control, undefined)
  assert.throws(() => businessAccess.transport.withManagement(() => assert.fail('业务运行不能进入管理入口'), peer), /不提供管理入口/)
  lifetime.abort()
  assert.equal(hostAccess.transport.isManagementPeer(peer), false)
  assert.equal((await hostAccess.control('status', {}, signal, peer)).error.code, 'forbidden')
  assert.equal(calls, 1)
})

test('原生 ZIP 和 Markdown 下载使用与会话查询相同的主体边界', async t => {
  const owners = new Map([['session-one', 'alice'], ['session-two', 'bob']])
  let middleware, calls = 0
  const ctx = {
    webServer: { publicPath: path => '/hep' + path },
    on: (_event, listener) => { middleware = listener },
    bail: (_service, _event, request) => request.headers['x-fixture-actor']
      ? { kind: 'allow', peer: { actor: request.headers['x-fixture-actor'] } } : { kind: 'deny', status: 401 },
  }
  bindNativeSessionDownloads(ctx, (peer, signal) => ({ signal,
    async access(sessionId) {
      if (owners.get(sessionId) === peer.actor) return 'owner'
      if (peer.actor === 'reviewer' && owners.has(sessionId)) return 'review'
    },
  }))
  const server = createServer((req, res) => {
    void middleware(req, res, () => { calls++; res.end('native fixture') })
  })
  server.listen(0, '127.0.0.1')
  t.after(() => new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve())))
  await once(server, 'listening')
  const base = `http://127.0.0.1:${server.address().port}`
  const download = (route, query, actor) => fetch(base + route + query, { headers: actor ? { 'x-fixture-actor': actor } : {} })
  const own = await download('/hep/api/session.export', '?sessionId=session-one', 'alice')
  assert.equal(await own.text(), 'native fixture')
  assert.equal(await (await download('/hep/login', '')).text(), 'native fixture')
  assert.equal((await download('/hep/api/session.markdown', '?sessionId=session-two', 'alice')).status, 403)
  assert.equal((await download('/hep/api/session.export', '?sessionId=session-two', 'reviewer')).status, 403)
  assert.equal((await download('/api/session.export', '?sessionId=session-two')).status, 401)
  assert.equal((await download('/hep/api/session.export', '?sessionId=session-one&sessionId=session-two', 'alice')).status, 400)
  assert.equal(calls, 2)
})
