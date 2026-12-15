import { bindPlatformEntry } from '../src/platform-entry.ts'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, readdirSync, writeFileSync, readFileSync, symlinkSync, rmSync } from 'node:fs'
import { hostname, tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { randomBytes, randomUUID } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { setTimeout as delay } from 'node:timers/promises'
import { format } from 'node:util'
import { once } from 'node:events'
import http, { createServer, request as httpRequest } from 'node:http'
import { buildSessionHeader, SessionId } from '@deepseek-ai/dsh-session'
import { createLiveSession, MemorySessionDataService } from '@deepseek-ai/dsh-agent-loop-testkit'
import SessionStore, { Session } from '@deepseek-ai/dsh-session-store'
import ApprovalService from '@deepseek-ai/dsh-user-approval'
import SessionProjections from '@deepseek-ai/dsh-session-projection'
import test from 'node:test'
import { BUSINESS_TRANSPORT_HEADER, BUSINESS_TRANSPORT_VERSION, businessFeedbackPath } from '../src/business-control/contracts.ts'
import { Context, Service } from '@deepseek-ai/cordis'
import { ConnectionAuthentication } from '@deepseek-ai/dsh-client-connection'
import WebServer from '@deepseek-ai/dsh-host-webserver'
import { createMountedWebServer } from '../../../runtime/adapters/dsh-web/lib/index.mjs'
import TypertRegistry from '@deepseek-ai/dsh-typert-registry'
import RemoteAccessService from '@deepseek-ai/dsh-api-remote-access'
import TypertGateway from '@deepseek-ai/dsh-api-gateway'
import WorkspaceController from '@deepseek-ai/dsh-api-workspace-controller'
import { bindTypertRemote, Remote } from '@deepseek-ai/dsh-typert-protocol'
import { createRequire } from 'node:module'
import { runtimeModule } from '../../../runtime/adapters/dsh-web/src/resolve-runtime.ts'
import { executeNative } from './fixtures/native-tool.mjs'
import { McpConfigStore } from '../src/mcp/store.ts'
import { writeMcpFixture } from '../../testkit/mcp.mts'
import { overrideProgramRoot, temporaryDirectory } from '../../testkit/index.mts'
import { setEnvironment } from '../../env/config.mts'
import { createStore, migrateStore, inspectStore, readDatabaseUrl } from '../../store/store.mts'
import { refreshInstanceGatewayProjection } from '../../store/instances.mts'
import { refreshBusinessProjection } from '../../store/business-control.mts'
import { workspaceLocalPath } from '../../paths.mts'
const stagedBundle = name => process.env.HEP_TEST_GATEWAY_BUNDLE_DIR
  ? pathToFileURL(join(process.env.HEP_TEST_GATEWAY_BUNDLE_DIR, name)) : new URL(`../lib/${name}`, import.meta.url)
const { getBusinessControl, withBusinessContext, configureBusinessControlStateRoot, sharedInstanceIdentity } = await import(stagedBundle('business-control.js'))
const Runtime = await import(stagedBundle('business-runtime.js'))
const { businessAssertionHeaders, readBusinessAssertion, signBusinessAssertion, verifyBusinessAssertion,
  registerBusinessReport, setBusinessReportHeaderResolver, allowedBusinessPath, startBusinessGateway } = await import(stagedBundle('business-gateway.js'))
const wsRequire = createRequire(createRequire(import.meta.url).resolve('@deepseek-ai/dsh-api-gateway/package.json'))
const WebSocket = wsRequire('ws')
const NativeRemotes = await import(wsRequire.resolve('@deepseek-ai/dsh-api-remotes'))
test.after(overrideProgramRoot(temporaryDirectory(test, 'hep-gateway-test-program-')))
const binding = { workspaceId: 'workspace-business-test', agentId: 'soc', instanceId: 'soc-business', runtimeGeneration: 'generation-1', sourceDigest: 'sha256:' + 'a'.repeat(64) }
const identity = id => ({ subject: { id, kind: 'human', identitySource: 'http://identity-fixture.invalid' }, evidence: { issuer: 'http://identity-fixture.invalid', externalSubject: id, method: 'bearer', verifiedAt: new Date().toISOString(), expiresAt: new Date(Date.now() + 60000).toISOString(), credentialRef: `credential-${id}` }, expiresAt: new Date(Date.now() + 60000).toISOString() })
async function nativeSessionServices(ctx, root, { nativeFilesystem = false } = {}) {
  const modules = await Promise.all(['dsh-llm', 'dsh-session-projection', 'dsh-system-prompt', 'dsh-tools', 'dsh-agent', 'dsh-agent-loop',
    'dsh-session-persistence-jsonl', 'dsh-session-query-sqlite', 'dsh-agent-default-model', 'dsh-api-session-controller',
    'dsh-session-data-persisted', 'dsh-tool-registry-native'].map(name => runtimeModule('@deepseek-ai/' + name)))
  const [llm, projections, prompt, tools, agents, loop, persistence, query, model, controller, data, toolRegistry] = modules
  for (const plugin of [llm.default, data.default, SessionStore, projections.default, prompt.default, tools.default, toolRegistry, agents.default]) await ctx.plugin(plugin)
  await ctx.plugin(loop.default)
  await ctx.plugin(persistence, { root: join(root, 'native-sessions'), compression: 'none' })
  await ctx.plugin(query.default, { path: ':memory:', openAt: 'never' })
  await ctx.plugin(model.default, { provider: 'unused-fixture', model: 'unused-fixture' })
  if (nativeFilesystem) await ctx.plugin((await runtimeModule('@deepseek-ai/dsh-fs-local')).default)
  // 本用例不访问文件或附件；这些无关入口若被误触必须失败。
  await ctx.plugin({ name: 'native-session-unused-ports', apply(ctx) {
    ctx.provide('attachments', { imageLimits: { maxImageBytes: 1, maxImagesPerMessage: 1, maxMessageImageBytes: 1, maxImagePixels: 1, maxImageDimension: 1, mediaTypes: [] } })
    ctx.provide('fileUploads', { registerAgentResolver: () => () => {} })
    if (!nativeFilesystem) ctx.provide('fs', new Proxy({}, { get() { throw new Error('报告确认不应访问文件服务') } }))
  } })
  return controller.default
}
function thirdPartyRiskFixture() {
  const calls = [], versions = new Map()
  return { calls, assess(input, expiresAt) {
    calls.push(input)
    // 测试输入的含义只由第三方 HTTP 夹具返回，平台没有本地标记检测。
    const text = JSON.stringify(input.input) ?? ''
    const deniedOperations = input.phase === 'input' && text.includes('MOCK_CONTROL_DENY_INPUT') ? ['*']
      : input.phase === 'report' && text.includes('SYNTHETIC-BLOCK') ? ['publish'] : []
    const scope = { subjectId: input.subjectId, ...(input.sessionId ? { sessionId: input.sessionId } : {}) }
    const level = deniedOperations.length ? 'high' : 'low', key = JSON.stringify(scope), meaning = JSON.stringify([level, deniedOperations])
    const previous = versions.get(key), version = previous ? previous.version + Number(previous.meaning !== meaning) : 1
    versions.set(key, { version, meaning })
    return { version, scope, level, constraints: { deniedOperations }, reasons: ['third-party-fixture'], expiresAt }
  } }
}
const initializers = []
function mark(name, options) { (options ? Remote(options) : Remote(name))(Fixture.prototype[name], { kind: 'method', name, private: false, static: false, addInitializer: fn => initializers.push(fn) }) }
class Fixture extends Service {
  static inject = ['remoteAccess']
  rows = new Map(); seen = []; queued = []; createdRequests = []
  constructor(ctx) { super(ctx, 'sessionFixture'); this.typertRemote = bindTypertRemote(this, 'sessionFixture', { namespace: 'session' }); for (const initialize of initializers) initialize.call(this) }
  create(request) { this.seen.push(this.ctx.invocation.peer.principal.kind); this.createdRequests.push(request); const sessionId = `session-${this.rows.size + 1}`; this.rows.set(sessionId, { sessionId }); return { sessionId } }
  rename(request) { this.rows.get(request.sessionId).title = request.title; return { title: request.title, seq: 1 } }
  list(request) { return { items: [...this.rows.values()].filter(item => this.ctx.remoteAccess.allows({ kind: 'session', id: item.sessionId })) } }
  page(request) { return this.rows.get(request.address?.sessionId ?? request.address?.childSessionId ?? request.sessionId) }
  updateQueue(request) { this.queued.push(request); return { accepted: true } }
  async *follow(request, signal) { yield { sessionId: request.address?.sessionId ?? request.sessionId, kind: this.ctx.invocation.peer.principal.kind }; await new Promise(resolve => signal.addEventListener('abort', resolve, { once: true })) }
}
mark('create'); mark('list'); mark('updateQueue'); mark('rename', { resources: { session: request => request.sessionId } }); mark('page', { resources: { session: request => request.address?.sessionId ?? request.address?.childSessionId ?? request.sessionId } }); mark('follow', { mode: 'stream', resources: { session: request => request.address?.sessionId ?? request.address?.childSessionId ?? request.sessionId } })
async function setup(t, { localTools = [], emptyWorkspace = false, registrationFailure = false, sharedDevelopment = false, sharedPublished = false, development = sharedDevelopment, noSecret = false, disabled = false, proxyOrigin, nativeSessions = false, runtimeInputsOnly = false, presetId, feedbackMode = false, nativeFilesystem = feedbackMode, nativeSchedule = false, prepareAuthority } = {}) {
  const sharedAnonymous = sharedDevelopment || sharedPublished
  const fixtureRoot = mkdtempSync(join(tmpdir(), 'business-native-'))
  const assetRoot = runtimeInputsOnly ? join(fixtureRoot, 'runtime-inputs') : fixtureRoot
  mkdirSync(join(assetRoot, 'config'), { recursive: true })
  const revokedSubjects = new Set(), trustDelays = new Map(), trustCalls = new Map(), riskProvider = thirdPartyRiskFixture()
  const provider = createServer(async (req, res) => {
    let text = ''; for await (const bytes of req) text += bytes
    const input = JSON.parse(text), expiresAt = new Date(Date.now() + 60000).toISOString()
    if (req.url === '/trust') { trustCalls.set(input.subjectId, (trustCalls.get(input.subjectId) || 0) + 1); if (trustDelays.has(input.subjectId)) await new Promise(resolve => setTimeout(resolve, trustDelays.get(input.subjectId))) }
    res.setHeader('content-type', 'application/json')
    res.end(JSON.stringify(req.url === '/risk' ? riskProvider.assess(input, expiresAt) : { valid: !revokedSubjects.has(input.subjectId), subjectId: input.subjectId, expiresAt }))
  }); provider.listen(0, '127.0.0.1'); await once(provider, 'listening'); t.after(() => new Promise(resolve => provider.close(resolve)))
  writeFileSync(join(assetRoot, 'config/business-access.json'), JSON.stringify({ schemaVersion: 1, enabled: true, authentication: { endpoint: `http://127.0.0.1:${provider.address().port}/auth` }, identityTrust: { endpoint: `http://127.0.0.1:${provider.address().port}/trust` }, riskAssessment: { endpoint: `http://127.0.0.1:${provider.address().port}/risk` }, operations: [{ serverId: 'writes', operationId: 'update', kind: 'write', method: 'POST', target: 'https://business.test/item', confirmation: true }], agents: [{ agentId: 'soc', enabled: true, sourceDigest: binding.sourceDigest, subjects: ['A', 'B'], actions: ['*'] }] }))
  const secret = randomBytes(48); const secretPath = join(fixtureRoot, 'business.secret'); writeFileSync(secretPath, secret)
  if (noSecret) rmSync(secretPath)
  const mcpFile = join(assetRoot, 'config/mcp-manager.json')
  writeMcpFixture(mcpFile, { sharedToken: 'fixture-token', servers: [], groups: [] })
  const setupConfigPath = join(assetRoot, 'config/business-access.json'), setupConfig = JSON.parse(readFileSync(setupConfigPath, 'utf8'))
  setupConfig.gateway = { host: '127.0.0.1', port: 0, publicOrigin: 'http://business.localhost:0', sharedSecretFile: secretPath, instances: [{ agentId: binding.agentId, instanceId: binding.instanceId }] }
  if (proxyOrigin) setupConfig.gateway.proxyOrigin = proxyOrigin
  if (sharedAnonymous) Object.assign(setupConfig.gateway.instances[0], { accessMode: 'anonymous', identityMode: sharedPublished ? 'published' : 'development', sourceDigest: binding.sourceDigest })
  if (development) Object.assign(setupConfig.gateway.instances[0], { identityMode: 'development', sourceDigest: binding.sourceDigest })
  if (disabled) setupConfig.enabled = false
  writeFileSync(setupConfigPath, JSON.stringify(setupConfig))
  const ctx = new Context(); t.after(async () => { await ctx.fiber.dispose(); rmSync(fixtureRoot, { recursive: true, force: true }) })
  const basePath = proxyOrigin || nativeSchedule ? '/agents/soc/instances/soc-business/' : undefined
  await ctx.plugin(basePath ? createMountedWebServer(WebServer, basePath) : WebServer, { host: '127.0.0.1', port: 0 }); await ctx.plugin(TypertRegistry); if (!nativeSessions) ctx.typert.resources.register('session', { field: 'sessionId' }); await ctx.plugin(RemoteAccessService)
  const toolGuards = []
  const agents = new Map()
  let NativeSessionController
  if (nativeSessions) NativeSessionController = await nativeSessionServices(ctx, fixtureRoot, { nativeFilesystem })
  else {
    await ctx.plugin({ name: 'fixture-tools', apply(ctx) { ctx.provide('tools', { guard(check) { toolGuards.push(check) } }) } })
    await ctx.plugin({ name: 'fixture-agents', apply(ctx) { ctx.provide('agents', { get: id => agents.get(id) }) } })
    await ctx.plugin((await runtimeModule('@deepseek-ai/dsh-session-data-persisted')).default)
    await ctx.plugin(SessionStore)
    await ctx.plugin(SessionProjections)
  }
  await ctx.plugin(ApprovalService, { policy: 'ask' })
  const workspacePath = join(fixtureRoot, 'workspace'); mkdirSync(workspacePath)
  await ctx.plugin({ name: 'fixture-business-file-services', apply(inner) {
    inner.provide('workingDirectory', { ensure: async () => workspacePath })
    if (!nativeSessions) inner.provide('fs', { resolve() { assert.fail('路由夹具不得读写文件') } })
  } })
  const workspaceRows = emptyWorkspace ? [] : [
    { id: 'native-fixed-workspace', path: workspacePath, title: '固定业务工作区', sessionIds: [], createdAt: Date.now(), updatedAt: Date.now() },
    { id: 'native-hidden-workspace', path: join(assetRoot, 'other'), title: 'OTHER_PRIVATE_WORKSPACE', sessionIds: [], createdAt: Date.now(), updatedAt: Date.now() },
  ]
  const registrationConnections = []
  const workspaceRegistry = { list: () => workspaceRows, resolveByPath: path => workspaceRows.find(item => item.path === path), async create(path) {
    registrationConnections.push(Boolean(ctx.get('connection')))
    if (registrationFailure) throw new Error('EACCES: 固定工作区不可读')
    if (path !== workspacePath) throw new Error('不应登记其他目录')
    let row = workspaceRows.find(item => item.path === path)
    if (!row) { row = { id: 'native-fixed-workspace', path, title: '固定业务工作区', sessionIds: [], createdAt: Date.now(), updatedAt: Date.now() }; workspaceRows.unshift(row) }
    return row
  }, archivedSessionIds: [], pinnedSessionIds: [] }
  await ctx.plugin({ name: 'fixture-workspace-storage', apply(ctx) { ctx.provide('workspaceRegistry', workspaceRegistry) } })
  if (feedbackMode) await ctx.plugin((await runtimeModule('@deepseek-ai/dsh-message-feedback')).default, { maxNoteBytes: 8192 })
  if (nativeSchedule) {
    const [storage, jsonStore, domain, schedule] = await Promise.all(['storage', 'storage-json', 'storage-domain', 'schedule']
      .map(name => runtimeModule(`@deepseek-ai/dsh-${name}`)))
    await ctx.plugin(storage.default)
    await ctx.plugin(jsonStore, { root: join(fixtureRoot, 'native-schedule-storage') })
    await ctx.plugin(domain, { backend: 'json' })
    await ctx.plugin(schedule.default, {})
    await ctx.plugin(await runtimeModule('@deepseek-ai/dsh-tool-schedule'))
  }
  const centerRoot = join(fixtureRoot, 'center-assets')
  mkdirSync(join(centerRoot, 'config'), { recursive: true })
  mkdirSync(join(centerRoot, '.hep/state/instances/soc-business'), { recursive: true })
  symlinkSync(join(assetRoot, 'config/business-access.json'), join(centerRoot, 'config/business-access.json'))
  writeFileSync(join(centerRoot, 'workspace.json'), JSON.stringify({ schemaVersion: 1, id: binding.workspaceId }))
  const registration = { name: binding.instanceId, workspace_id: binding.workspaceId, source_id: 'business:soc',
    asset_root: centerRoot, agent_id: binding.agentId, web_base_path: '/agents/soc/instances/soc-business/',
    business_control: { runtime_generation: binding.runtimeGeneration, source_digest: binding.sourceDigest,
      origin: `http://127.0.0.1:${ctx.webServer.port}` } }
  writeFileSync(join(centerRoot, '.hep/state/instances/soc-business/instance.json'), JSON.stringify(registration))
  await prepareAuthority?.(centerRoot, registration)
  const coordinator = getBusinessControl(centerRoot)
  coordinator.registerInstance(binding)
  const gateway = await startBusinessGateway(centerRoot, { ...setupConfig.gateway, sharedSecretFile: secretPath })
  t.after(() => gateway.close())
  writeFileSync(join(centerRoot, 'config/mcp-manager.json'), readFileSync(mcpFile), { mode: 0o600 })
  const loaded = ctx.plugin(Runtime, { assetRoot, stateRoot: join(fixtureRoot, 'runtime-state'), ...(!noSecret ? { sharedSecretFile: secretPath } : {}), coordinatorOrigin: `http://127.0.0.1:${gateway.server.address().port}`, basePath, workspacePath, binding, localTools, presetId, feedbackMode })
  if (registrationFailure) {
    await assert.rejects(async () => { await loaded }, /业务固定工作区登记失败.*EACCES/)
    return { ctx, workspaceRows, registrationConnections }
  }
  await loaded
  assert.equal(loaded.state, 2, format(loaded.error))
  await ctx.get('connection').refresh(); await ctx.get('connection').refresh()
  await ctx.plugin(TypertGateway, {})
  if (NativeSessionController) {
    const controller = ctx.plugin(NativeSessionController, {})
    await controller
    assert.equal(controller.state, 2, format(controller.error))
  } else await ctx.plugin(Fixture)
  await ctx.plugin(WorkspaceController); const fixture = ctx.get('sessionFixture'); const control = getBusinessControl(assetRoot)
  const context = id => { const value = sharedAnonymous ? sharedInstanceIdentity(binding) : identity(id); if (!sharedAnonymous) { value.subject.identitySource = `http://127.0.0.1:${provider.address().port}`; value.evidence.issuer = value.subject.identitySource }; return control.createContext(value, binding) }
  const headers = (id, path, method = 'POST') => control.isUnrestrictedInstance(binding) ? businessAssertionHeaders({ binding, context: context(id) })
    : signBusinessAssertion(secret, { binding, context: context(id), snapshot: coordinator.issueSnapshot(binding.instanceId), nonce: randomBytes(24).toString('base64url'), issuedAt: Date.now() }, method, path)
  const rpc = async (id, endpoint, request) => { const path = `/api/${endpoint}`; return fetch(`http://127.0.0.1:${ctx.webServer.port}${path}`, { method: 'POST', headers: { 'content-type': 'application/json', ...headers(id, path) }, body: JSON.stringify({ type: 'client-request', rpcId: randomBytes(8).toString('hex'), method: endpoint, payload: { args: { request } } }) }) }
  return { ctx, control, fixture, headers, rpc, context, secret, coordinator, gateway, centerRoot, workspacePath, workspaceRows, workspaceRegistry, registrationConnections, toolGuards, agents, trustCalls, riskCalls: riskProvider.calls, delayTrust: (id, delay) => trustDelays.set(id, delay), revoke: id => revokedSubjects.add(id) }
}

test('隔离原生定时任务关联三阶段日志，确认失败不写任务', { skip: !process.env.HEP_TEST_POSTGRES_IMAGE }, async t => {
  const image = process.env.HEP_TEST_POSTGRES_IMAGE
  const container = `zz-test-schedule-${randomUUID()}`
  const docker = (...args) => execFileSync('docker', args, { encoding: 'utf8', timeout: 20000 }).trim()
  docker('run', '-d', '--pull', 'never', '--name', container, '-p', '127.0.0.1::5432',
    '--label', 'io.hep.retention=ephemeral', '-e', 'POSTGRES_PASSWORD=schedule-test-only', image)
  const port = docker('port', container, '5432/tcp').split(':').at(-1)
  const program = temporaryDirectory(t, 'hep-native-schedule-program-')
  const urlFile = join(program, 'fixture-db.url')
  writeFileSync(urlFile, `postgresql://postgres:schedule-test-only@127.0.0.1:${port}/postgres\n`, { mode: 0o600 })
  mkdirSync(join(program, 'platform/plugin'), { recursive: true })
  symlinkSync(fileURLToPath(new URL('../../store', import.meta.url)), join(program, 'platform/store'))
  symlinkSync(fileURLToPath(new URL('../node_modules', import.meta.url)), join(program, 'platform/plugin/node_modules'))
  setEnvironment({ root: program, entries: ['HEP_DATABASE_URL_FILE=' + urlFile, 'HEP_INSTANCE_PG_ENABLED=true', 'HEP_BUSINESS_CONTROL_PG_ENABLED=true'] })
  const restoreProgram = overrideProgramRoot(program)
  const db = createStore(readDatabaseUrl(urlFile))
  t.after(async () => { restoreProgram(); try { await db.destroy() } finally { docker('rm', '-f', '-v', container) } })
  const { sql } = createRequire(import.meta.url)('kysely')
  const deadline = Date.now() + 20000
  let state
  do {
    state = (await inspectStore(urlFile)).state
    if (state !== 'unreachable') break
    await delay(200)
  } while (Date.now() < deadline)
  assert.equal(state, 'schema_mismatch', docker('logs', '--tail', '20', container))
  await migrateStore(urlFile)
  const prepareAuthority = async (root, registration) => {
    Object.assign(registration.business_control, { access_mode: 'anonymous', identity_mode: 'development' })
    await sql`insert into hep.workspaces (id, root, host) values (${binding.workspaceId}, ${root}, ${hostname()})`.execute(db)
    await sql`insert into hep.domain_imports (workspace_id, domain, source_digest, row_count, activated_at)
      values (${binding.workspaceId}, 'instances', ${'a'.repeat(64)}, 1, now()), (${binding.workspaceId}, 'business-control', ${'b'.repeat(64)}, 0, now())`.execute(db)
    await sql`insert into hep.instances (id, workspace_id, name, agent_id, mode, status, payload)
      values ('schedule-test-instance', ${binding.workspaceId}, ${binding.instanceId}, ${binding.agentId}, 'managed', 'running', ${JSON.stringify(registration)}::jsonb)`.execute(db)
    await sql`insert into hep.business_control_epochs (workspace_id, restriction_version) values (${binding.workspaceId}, 0)`.execute(db)
    await refreshInstanceGatewayProjection(root, urlFile)
    await refreshBusinessProjection(root, urlFile)
  }
  const { ctx, control, context, workspacePath } = await setup(t, { sharedDevelopment: true, nativeSessions: true,
    nativeFilesystem: true, nativeSchedule: true, prepareAuthority, localTools: ['schedule_create_interval'] })
  // 不启动模型轮次：通过原生工具执行器直接提交一条固定调用，复用实际会话及业务控制网关。
  const createAgent = async () => {
    const sessionId = SessionId(`session-${randomUUID()}`)
    const { agent, dispose } = await ctx.agents.create({ sessionId, meta: { cwd: workspacePath } })
    t.after(dispose)
    control.bindSession(context('A'), sessionId)
    return agent
  }
  const agent = await createAgent(), sessionId = agent.session.id
  const logs = []
  for (const method of ['info', 'warn']) t.mock.method(console, method, (...args) => {
    const text = format(...args)
    if (text.startsWith('[business-schedule]')) logs.push(text)
  })
  const prompt = '仅输出 SCHEDULE_DIAGNOSTIC_OK，不调用任何工具。'
  const startAt = Math.floor((Date.now() + 600_000) / 1000) * 1000
  const start = new Date(startAt + 8 * 3_600_000).toISOString().replace(/[-:]/g, '').slice(0, 15)
  const run = (name, args, caller = agent) => executeNative(ctx, { agent: caller, signal: AbortSignal.timeout(10000),
    callId: `call-${randomUUID()}`, name, arguments: args })
  const request = { title: '隔离诊断测试', prompt, rrule: `DTSTART;TZID=Asia/Shanghai:${start}\nRRULE:FREQ=DAILY;COUNT=1`, target: 'this_session' }
  const created = await run('schedule_create', request)
  assert.ok(!created.isError && created.value?.id, JSON.stringify({ created, logs }))
  const taskId = created.value.id
  const task = await ctx.get('schedule').view({ id: taskId })
  assert.equal(task.prompt, prompt)
  assert.equal(Date.parse(task.scheduledAt), startAt)
  assert.equal(task.lastDelivery ?? null, null)
  assert.equal((await sql`select 1 from hep.business_sessions where session_id = ${sessionId}`.execute(db)).rows.length, 1)
  assert.equal((await sql`select 1 from hep.native_schedule_registrations where task_id = ${taskId} and session_id = ${sessionId}`.execute(db)).rows.length, 1)
  const successful = logs.find(line => /phase=runtime kind=check stage=session-sync outcome=ok/.test(line))
  assert.ok(successful, logs.join('\n'))
  const requestId = /request=(\S+)/.exec(successful)[1]
  const sameRequest = logs.filter(line => line.includes(`request=${requestId} `))
  for (const marker of ['stage=session-sync outcome=ok', 'stage=ownership-save outcome=ok',
    'kind=check stage=ownership-confirm outcome=ok', 'kind=register stage=ownership-confirm outcome=ok']) {
    assert.ok(sameRequest.some(line => line.includes(marker) && /elapsed_ms=\d+/.test(line)), sameRequest.join('\n'))
  }
  assert.ok(sameRequest.every(line => !line.includes(prompt) && !line.includes(sessionId)))
  assert.equal((await run('schedule_edit', { action: 'delete', id: taskId })).isError, false)
  assert.equal((await ctx.get('schedule').list()).total, 0)
  const intervalRequest = { title: '相对间隔测试', prompt, interval_minutes: 3 }
  const before = Date.now()
  const interval = await run('schedule_create_interval', intervalRequest)
  const after = Date.now()
  assert.equal(interval.isError, false, JSON.stringify(interval))
  assert.equal(interval.value.kind, 'every')
  assert.equal(interval.value.everySeconds, 180)
  const intervalTask = await ctx.get('schedule').view({ id: interval.value.id })
  assert.equal(intervalTask.target.sessionId, sessionId)
  assert.equal(intervalTask.scheduledAt, interval.value.scheduledAt)
  assert.ok(Date.parse(intervalTask.scheduledAt) >= before + 180_000 && Date.parse(intervalTask.scheduledAt) <= after + 180_000)
  assert.equal((await sql`select 1 from hep.native_schedule_registrations where task_id = ${intervalTask.id} and session_id = ${sessionId}`.execute(db)).rows.length, 1)
  assert.equal((await run('schedule_view', { id: intervalTask.id })).value.everySeconds, 180)
  if (process.env.HEP_TEST_SCHEDULE_DELIVERY === '1') {
    // 走真实原生时钟、投递及会话落盘；测试层拦截推理，不连接模型或业务服务。
    const stopResolve = ctx.on('schedule/resolve-agent', (id, next) => id === sessionId ? Promise.resolve(agent) : next())
    const stopInference = ctx.on('llm/stream', async function* () {
      const text = 'SCHEDULE_DIAGNOSTIC_OK'
      yield { type: 'block-start', index: 0, blockType: 'text' }
      yield { type: 'text-delta', index: 0, text }
      yield { type: 'block-end', index: 0, block: { type: 'text', text } }
      yield { type: 'finish', reason: { kind: 'stop' } }
    }, { prepend: true })
    t.after(stopResolve)
    t.after(stopInference)
    const schedule = ctx.get('schedule')
    const waitForDelivery = async (expected, previous) => {
      const deadline = Date.parse(expected) + 30_000
      do {
        const task = await schedule.view({ id: intervalTask.id })
        const receipt = task.lastDelivery
        if (receipt?.messageId && receipt.messageId !== previous) {
          assert.equal(receipt.scheduledAt, expected)
          assert.equal(receipt.targetSessionId, sessionId)
          assert.equal(Date.parse(task.scheduledAt), Date.parse(expected) + 180_000)
          t.diagnostic(`scheduled=${receipt.scheduledAt} delivered=${receipt.deliveredAt}`)
          return task
        }
        await delay(250)
      } while (Date.now() < deadline)
      assert.fail(`未收到预期投递：${expected}\n${logs.join('\n')}`)
    }
    const first = await waitForDelivery(intervalTask.scheduledAt)
    await waitForDelivery(first.scheduledAt, first.lastDelivery.messageId)
  }
  assert.equal((await run('schedule_edit', { action: 'delete', id: intervalTask.id })).isError, false)
  for (const invalid of [{ ...intervalRequest, rrule: request.rrule }, { ...intervalRequest, interval_minutes: 0 },
    { ...intervalRequest, interval_minutes: 1.5 }, { ...intervalRequest, interval_minutes: 525601 }]) {
    assert.equal((await run('schedule_create_interval', invalid)).isError, true)
  }
  assert.equal((await ctx.get('schedule').list()).total, 0)
  logs.length = 0
  await sql`alter table hep.native_schedule_registrations rename to unavailable_schedule_registrations`.execute(db)
  const failed = await run('schedule_create', request)
  assert.equal(failed.isError, true)
  assert.equal((await ctx.get('schedule').list()).total, 0)
  const gatewayFailure = logs.find(line => /phase=gateway kind=check stage=ownership-confirm outcome=failed cause=database_table_missing/.test(line))
  assert.ok(gatewayFailure, logs.join('\n'))
  const failedRequestId = /request=(\S+)/.exec(gatewayFailure)[1]
  assert.ok(logs.some(line => line.includes(`request=${failedRequestId} `) && /phase=runtime kind=check stage=ownership-confirm outcome=failed cause=http_rejected/.test(line)), logs.join('\n'))
  const confirmationFailure = logs.filter(line => line.includes(`request=${failedRequestId} `))
  await sql`alter table hep.unavailable_schedule_registrations rename to native_schedule_registrations`.execute(db)
  await sql`alter table hep.business_sessions rename to unavailable_business_sessions`.execute(db)
  const nextAgent = await createAgent()
  logs.length = 0
  assert.equal((await run('schedule_create', request, nextAgent)).isError, true)
  assert.equal((await ctx.get('schedule').list()).total, 0)
  const saveFailure = logs.find(line => /stage=ownership-save outcome=failed cause=database_table_missing .*step=check:write-sessions/.test(line))
  assert.ok(saveFailure, logs.join('\n'))
  const saveRequestId = /request=(\S+)/.exec(saveFailure)[1]
  const saveFailureLogs = logs.filter(line => line.includes(`request=${saveRequestId} `))
  t.diagnostic([...sameRequest, ...confirmationFailure, ...saveFailureLogs].join('\n'))
})

async function coldSession(ctx, id, cwd, writeEvents) {
  const header = buildSessionHeader(id, { cwd })
  const memory = new Context()
  try {
    const data = await new MemorySessionDataService(memory).create(header)
    const session = Session.fromData(data, { mode: 'create' })
    writeEvents(session)
    const events = session.snapshotEvents()
    const stored = await ctx.sessionPersistence.create(header)
    try {
      if (events.length) await stored.append(events)
      else await stored.flush()
    } finally {
      await stored.close()
    }
    return events
  } finally {
    await memory.fiber.dispose()
  }
}

test('真实 DSH 原生评分经 Runtime 保存和读取所选回复，其他主体无法读写', async t => {
  const { ctx, control, context, workspacePath, headers, rpc } = await setup(t, { development: true, nativeSessions: true, feedbackMode: true })
  const { createUserMessage, createAssistantMessage } = await runtimeModule('@deepseek-ai/dsh-llm')
  const sessionId = SessionId('feedback-native-session')
  const question = createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: '按固定记录汇总演示设备' }] })
  const reply = createAssistantMessage({ source: { kind: 'model', provider: 'fixture', model: 'fixture' }, content: [{ type: 'text', text: '演示设备未核验' }] })
  await coldSession(ctx, sessionId, workspacePath, session => {
    session.append('turn/start', { turn: 1 })
    session.append('step/start', { turn: 1, step: 1 })
    session.append('user/message', question, { surfaceOp: 'append' })
    session.append('assistant/message', { turn: 1, step: 1, message: reply, stream: [] }, { surfaceOp: 'append' })
    session.append('step/end', { turn: 1, step: 1 })
    session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
  })
  control.bindSession(context('A'), sessionId)
  const rating = { sessionId, messageId: reply.id, rating: 'negative', note: '需要核对遗漏的检查项', ifVersion: null }
  assert.equal((await rpc('B', 'messageFeedback/put', rating)).status, 403)
  const nativePut = await rpc('A', 'messageFeedback/put', rating)
  assert.equal(nativePut.status, 200, await nativePut.clone().text())
  const putEnvelope = await nativePut.json()
  const saved = putEnvelope.result.value
  assert.ok(saved, JSON.stringify(putEnvelope))
  assert.equal(saved.ok, true, JSON.stringify(saved))
  const body = { session_id: sessionId, message_id: reply.id }
  const call = (owner, payload) => fetch(`http://127.0.0.1:${ctx.webServer.port}${businessFeedbackPath}`, {
    method: 'POST', headers: { 'content-type': 'application/json', ...headers(owner, businessFeedbackPath) }, body: JSON.stringify(payload),
  })
  assert.equal((await call('B', body)).status, 403)
  const response = await call('A', body)
  assert.equal(response.status, 200, await response.clone().text())
  const selection = await response.json()
  assert.equal(selection.turns[0].inputs[0].text, '按固定记录汇总演示设备')
  assert.equal(selection.turns[0].replies[0].id, reply.id)
  const projection = await call('A', { ...body, native_version: saved.value.version, expected_selection_sha256: selection.selection_sha256 })
  assert.equal(projection.status, 200)
  assert.equal((await projection.json()).item.version, saved.value.version)
  assert.equal((await rpc('B', 'messageFeedback/list', { sessionId })).status, 403)
  const nativeList = (await (await rpc('A', 'messageFeedback/list', { sessionId })).json()).result.value
  assert.deepEqual(nativeList.value.items, [saved.value])
  assert.deepEqual((await ctx.messageFeedback.list({ sessionId })).value.items, [saved.value])
  const positive = await rpc('A', 'messageFeedback/put', { ...rating, rating: 'positive', note: '固定示例已说明限制', ifVersion: saved.value.version })
  assert.equal(positive.status, 200)
  assert.equal((await positive.json()).result.value.value.rating, 'positive')
  const stale = await call('A', { ...body, native_version: saved.value.version, expected_selection_sha256: selection.selection_sha256 })
  assert.equal(stale.status, 409)
})

for (const mode of ['development', 'feedback', 'published']) test(`业务文件预览从实例目录读取并保留 Session 归属（${mode}）`, async t => {
  const { ctx, control, context, workspacePath, headers } = await setup(t, {
    development: mode !== 'published', feedbackMode: mode === 'feedback', nativeSessions: true, nativeFilesystem: true,
    localTools: ['read', 'write'],
  })
  const oldWorkspace = join(workspacePath, '..', 'legacy-workspace')
  mkdirSync(oldWorkspace)
  const reference = join(oldWorkspace, 'report.md')
  writeFileSync(reference, '历史目录对照文件')
  writeFileSync(join(workspacePath, 'report.md'), '当前任务文档')
  await ctx.plugin({ name: 'fixture-workspace-file-policy', apply(inner) {
    inner.provide('sandboxPolicy', { workspaceRoot: oldWorkspace })
  } })
  await ctx.plugin((await runtimeModule('@deepseek-ai/dsh-api-workspace-files')).default, {})
  const sessionId = SessionId('workspace-file-session')
  await coldSession(ctx, sessionId, oldWorkspace, session => {
    session.append('turn/start', { turn: 1 })
    session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
  })
  assert.equal((await ctx.sessionPersistence.stat(sessionId))?.header.cwd, oldWorkspace)
  control.bindSession(context('A'), sessionId)

  const path = '/api/workspaceFiles/read'
  const read = (subject, filename) => fetch(`http://127.0.0.1:${ctx.webServer.port}${path}`, {
    method: 'POST', headers: { 'content-type': 'application/json', ...headers(subject, path) },
    body: JSON.stringify({ type: 'client-request', rpcId: randomBytes(8).toString('hex'), method: 'workspaceFiles/read',
      payload: { args: { workspaceFileScopeId: sessionId, path: filename, range: {} } } }),
  })
  const response = await read('A', 'report.md')
  assert.equal(response.status, 200)
  const receipt = await response.json()
  assert.equal(receipt.result.ok, true, JSON.stringify(receipt.result))
  assert.match(receipt.result.value.text, /当前任务文档/)
  assert.equal((await read('A', reference)).status, 403)
  assert.equal((await read('B', 'report.md')).status, 403)

  await ctx.plugin(await runtimeModule('@deepseek-ai/dsh-tool-fs'), { readImage: false, edit: false })
  const { agent, dispose } = await ctx.agents.create({ sessionId: SessionId(`session-${randomUUID()}`), meta: { cwd: workspacePath } })
  t.after(dispose)
  control.bindSession(context('A'), agent.session.id)
  const native = (name, args) => executeNative(ctx, { agent, name, arguments: args,
    callId: `call-${randomUUID()}`, signal: AbortSignal.timeout(10000) })
  const outside = await native('read', { file_path: reference })
  assert.equal(Boolean(outside.isError), false, JSON.stringify(outside))
  assert.match(outside.content.map(part => part.text).join(''), /历史目录对照文件/u)
  const write = await native('write', { file_path: 'result.md', content: '原生文件工具写入' })
  assert.equal(Boolean(write.isError), false, JSON.stringify(write))
  assert.equal(readFileSync(join(workspacePath, 'result.md'), 'utf8'), '原生文件工具写入')
})

for (const options of [{ sharedDevelopment: true }, { development: true, noSecret: true }]) test('业务原生 Fetch 首页在拒绝和放行时都报告实际接入版本', async t => {
  const { ctx, workspacePath, headers } = await setup(t, options)
  const index = join(workspacePath, 'index.html')
  writeFileSync(index, '<html><head></head><body>业务对话</body></html>')
  await ctx.plugin(await runtimeModule('@deepseek-ai/dsh-host-frontend-static'), { distIndex: index })
  const url = `http://127.0.0.1:${ctx.webServer.port}/`
  const denied = await fetch(url)
  assert.equal(denied.status, 403)
  assert.equal(await denied.text(), 'forbidden')
  assert.equal(denied.headers.get(BUSINESS_TRANSPORT_HEADER), BUSINESS_TRANSPORT_VERSION)
  const response = await fetch(url, { headers: headers('A', '/', 'GET') })
  assert.equal(response.status, 200)
  assert.match(await response.text(), new RegExp(`<meta name="${BUSINESS_TRANSPORT_HEADER}" content="${BUSINESS_TRANSPORT_VERSION}">`))
})

test('仅配置与 MCP 专用目录可装载真实 Runtime 和 manager，分组与直连保留凭据原子热更新', async t => {
  const { ctx, control, context, headers } = await setup(t, { sharedDevelopment: true, noSecret: true, runtimeInputsOnly: true })
  const root = control.assetRoot, calls = [], sourceRoutes = []
  let origin
  const upstream = createServer(async (request, response) => {
    response.setHeader('content-type', 'application/json')
    if (/^\/[ab]\/spec$/.test(request.url)) {
      const prefix = request.url.slice(0, 2)
      return response.end(JSON.stringify({ openapi: '3.0.0', info: { title: '直连 fixture', version: '1' },
        servers: [{ url: origin }], paths: { [`${prefix}/echo`]: { get: { operationId: 'echo', responses: { 200: { description: 'ok' } } } } } }))
    }
    if (request.url === '/hep/mcp/groups/remote/v2') {
      calls.push({ kind: 'group', currentToken: request.headers.authorization === `Bearer ${'b'.repeat(64)}`,
        initialToken: request.headers.authorization === `Bearer ${'a'.repeat(64)}`,
        hasContext: typeof request.headers['x-harness-business-context'] === 'string' })
      for await (const _chunk of request) { /* 真实 Runtime 发送的 MCP 请求体已由 groupFetch 读取校验。 */ }
      return response.end(JSON.stringify({ jsonrpc: '2.0', id: 1, result: { tools: [] } }))
    }
    if (/^\/[ab]\/echo$/.test(request.url)) {
      calls.push({ kind: 'direct', path: request.url, currentKey: request.headers.authorization === 'fixture-new-key' })
      return response.end(JSON.stringify({ ok: true }))
    }
    const path = new URL(request.url, origin).pathname
    const route = sourceRoutes.find(item => item.kind === 'exact' ? item.path === path : path.startsWith(item.path))
    if (route) {
      request.url = request.url.slice('/hep'.length)
      return route.handler(request, response)
    }
    response.writeHead(404).end()
  })
  await new Promise(resolve => upstream.listen(0, '127.0.0.1', resolve))
  t.after(async () => { upstream.closeAllConnections(); await new Promise(resolve => upstream.close(resolve)) })
  origin = `http://127.0.0.1:${upstream.address().port}`
  bindPlatformEntry(root, `${origin}/hep/`)
  writeFileSync(join(root, 'config/sites.json'), JSON.stringify({ platform: '/hep/' }))
  writeFileSync(join(root, 'config/mcp-compositions.json'), JSON.stringify({ schema_version: '1.0', compositions: [] }))
  writeMcpFixture(join(root, 'config/mcp-manager.json'), { sharedToken: 'a'.repeat(64), servers: [
    { id: 'source', enabled: true, specUrl: `${origin}/a/spec`, authType: 'credential', apiKey: 'fixture-old-key', tools: { mode: 'all', names: [] } },
  ], groups: [] })
  const previousRoot = process.env.HARNESS_ASSET_ROOT
  process.env.HARNESS_ASSET_ROOT = root
  t.after(() => { if (previousRoot === undefined) delete process.env.HARNESS_ASSET_ROOT; else process.env.HARNESS_ASSET_ROOT = previousRoot })
  const manager = await import(stagedBundle('mcp-manager.js'))
  const platformManager = await import(stagedBundle('platform-mcp-manager.js'))
  const platform = { get: () => undefined, webServer: { publicPath: path => `/hep${path}`,
    register: route => { sourceRoutes.push({ ...route, path: `/hep${route.path}` }); return () => {} } },
    connection: { requestRejection: () => undefined, admit: () => ({ peer: { principal: { kind: 'owner' } } }) },
    effect: create => create(), on() {}, provide(name, value) { this[name] = value } }
  platformManager.apply(platform, { servers: { get: () => [] }, groups: { get: () => [] }, sharedToken: { get: () => '' } })
  const loaded = ctx.plugin({ name: 'projected-real-business-manager', inject: ['businessRuntime', 'agents', 'tools'], apply(inner) {
    manager.apply(inner, { servers: { get: () => [{ id: 'source', serverName: 'candidate-source', enabled: true,
      specUrl: 'http://127.0.0.1:1/old', tools: { mode: 'all', names: [] } }] },
    groups: { get: () => [{ id: 'candidate', members: [{ serverId: 'source', names: ['echo'] }] }] }, sharedToken: { get: () => '' } })
  } })
  await loaded
  assert.equal(loaded.state, 2)
  assert.equal(typeof ctx.get('mcpSessionManager')?.listGroupTools, 'function')
  const managementPath = '/api/mcp-manager'
  assert.ok(sourceRoutes.some(route => route.path === '/hep' + managementPath))
  const localManagement = await fetch(`http://127.0.0.1:${ctx.webServer.port}${managementPath}`, {
    headers: headers('A', managementPath, 'GET'),
  })
  assert.equal(localManagement.status, 404)
  const sessionId = 'projected-real-session'
  control.bindSession(context('A'), sessionId)
  const runtime = ctx.get('businessRuntime')
  const group = () => runtime.groupFetch('remote', sessionId)(runtime.groupUrl('remote'), { method: 'POST',
    headers: { authorization: 'Bearer forged', 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }) })
  assert.equal((await group()).status, 200)
  assert.deepEqual(calls.at(-1), { kind: 'group', currentToken: false, initialToken: true, hasContext: true })
  const store = new McpConfigStore(root, () => {})
  store.mutate([{ op: 'set', path: ['sharedToken'], value: 'b'.repeat(64) },
    { op: 'set', path: ['servers', '0', 'specUrl'], value: `${origin}/b/spec` },
    { op: 'set', path: ['servers', '0', 'apiKey'], value: 'fixture-new-key' }], store.view().revision)
  assert.equal((await group()).status, 200)
  assert.deepEqual(calls.at(-1), { kind: 'group', currentToken: true, initialToken: false, hasContext: true })
  const discovery = await ctx.mcpSessionManager.listGroupTools('candidate', 2)
  const result = await ctx.mcpSessionManager.callGroupTool('candidate', 2, 'echo', {}, discovery._meta,
    { agent: { session: { id: sessionId } }, callId: 'projected-real-direct', signal: new AbortController().signal })
  assert.notEqual(result.isError, true, JSON.stringify(result))
  assert.deepEqual(calls.at(-1), { kind: 'direct', path: '/b/echo', currentKey: true })
  assert.deepEqual(readdirSync(root).sort(), ['.hep', 'config', 'mcp'])
  assert.deepEqual(readdirSync(workspaceLocalPath(root, 'mcp', 'runtime')), ['manager.json'])
})

for (const sharedDevelopment of [true, false]) test(`原生二进制上传保留大文件、中文名称及回执，跨会话拒绝发生在存储前（共享开发=${sharedDevelopment}）`, async t => {
  const { ctx, rpc, headers, agents } = await setup(t, { sharedDevelopment })
  const { default: FileUploads } = await runtimeModule('@deepseek-ai/dsh-client-file-upload')
  const stored = []
  await ctx.plugin({ name: 'native-upload-storage-fixture', apply(inner) {
    inner.provide('commands', { registerFileReceiptResolver: () => () => {} })
    inner.provide('attachments', { isAttachmentError: () => false, async saveFileStream({ data, name, signal }) {
      const chunks = []
      for await (const chunk of data) { signal?.throwIfAborted(); chunks.push(Buffer.from(chunk)) }
      stored.push({ bytes: Buffer.concat(chunks), name })
      return { type: 'file', path: `/fixture/${stored.length}`, name }
    } })
  } })
  await ctx.plugin(FileUploads)
  const created = await (await rpc('A', 'session/create', {})).json()
  const sessionId = created.result.value.sessionId
  const agent = { id: sessionId, session: { id: sessionId, header: { origin: 'user' } } }
  agents.set(sessionId, agent)
  const bytes = randomBytes(2 * 1024 * 1024 + 13), name = '策略配置内容.xlsx'
  const upload = async (id, query, body = bytes, contentType = 'application/octet-stream') => {
    const path = `/api/session/uploadFileBinary?${new URLSearchParams(query)}`
    return fetch(`http://127.0.0.1:${ctx.webServer.port}${path}`, { method: 'POST',
      headers: { 'content-type': contentType, ...headers(id, path) }, body })
  }
  const result = await upload('A', { sessionId, name })
  assert.equal(result.status, 200)
  const receipt = await result.json()
  assert.equal(receipt.ok, true, JSON.stringify(receipt))
  assert.deepEqual(stored, [{ bytes, name }])
  assert.deepEqual(ctx.get('fileUploads').resolve(agent, receipt.value.receiptId), { type: 'file', attachment: receipt.value.file })
  assert.equal(ctx.get('fileUploads').resolve({ session: {} }, receipt.value.receiptId), undefined)
  assert.equal((await upload('A', { sessionId, name }, Buffer.alloc(0), 'text/plain')).status, 415)
  assert.equal((await upload('A', { name }, Buffer.alloc(0))).status, 400)
  assert.equal((await upload('A', { sessionId: 'foreign-session', name }, Buffer.alloc(0))).status, 403)
  if (!sharedDevelopment) assert.equal((await upload('B', { sessionId, name }, Buffer.alloc(0))).status, 403)
  assert.equal(stored.length, 1)
  assert.equal((await rpc('A', 'session/page', { sessionId })).status, 200)
})

test('门户代理保留路径并使用 HTTPS 来源连接原生 API 与 WebSocket，直连入口仍可用', { timeout: 5000 }, async t => {
  const { gateway } = await setup(t, { sharedDevelopment: true, proxyOrigin: 'https://portal.localhost:18060' })
  const target = `http://127.0.0.1:${gateway.server.address().port}`, base = '/agents/soc/instances/soc-business/'
  const portalHeaders = { host: 'portal.localhost', 'x-forwarded-proto': 'https', origin: 'https://portal.localhost:18060' }
  const frontFetch = (path, options = {}) => new Promise((resolve, reject) => {
    const request = httpRequest(target + path, options, response => {
      const chunks = []; response.on('data', data => chunks.push(data))
      response.on('end', () => resolve(new Response(Buffer.concat(chunks), { status: response.statusCode })))
    })
    request.on('error', reject); request.end(options.body)
  })
  for (const headers of [portalHeaders, { ...portalHeaders, host: 'portal.localhost:18060' }, { host: 'business.localhost:0' }]) {
    const response = await frontFetch(base + 'api/session/list', { method: 'POST', headers: { ...headers, 'content-type': 'application/json' },
      body: JSON.stringify({ type: 'client-request', rpcId: 'portal-list', method: 'session/list', payload: { args: { request: {} } } }) })
    const text = await response.text()
    assert.equal(response.status, 200, text)
    assert.doesNotMatch(text, /error/)
  }
  for (const headers of [{ ...portalHeaders, origin: 'https://other.localhost:18060' },
    { ...portalHeaders, 'x-forwarded-proto': 'http' }, { ...portalHeaders, host: 'other.localhost' }]) {
    assert.equal((await frontFetch(base + 'api/session/list', { method: 'POST', headers: { ...headers, 'content-type': 'application/json' }, body: JSON.stringify({ type: 'client-request', rpcId: 'anonymous-origin', method: 'session/list', payload: { args: { request: {} } } }) })).status, 403)
  }
  const ws = new WebSocket(target.replace('http:', 'ws:') + base + 'api/remote.mux', { headers: portalHeaders })
  t.after(() => ws.terminate())
  await once(ws, 'open')
  const message = once(ws, 'message')
  ws.send(JSON.stringify({ type: 'open', streamId: 'portal-workspace', endpoint: 'workspace/follow', payload: { args: {} } }))
  const frame = JSON.parse((await message)[0].toString())
  assert.equal(frame.streamId, 'portal-workspace')
  assert.equal(frame.type, 'item')
  assert.equal(frame.value.type, 'baseline')
})
test('业务共享资源工具仅开放已登记的分组来源', async t => {
  const { ctx, control, context, toolGuards } = await setup(t)
  const runtime = ctx.get('businessRuntime')
  const sessionId = 'resource-guard-session'
  control.bindSession(context('A'), sessionId)
  runtime.resourceServers.add('group-source')
  const guard = toolGuards.at(-1)
  assert.equal(guard({ name: 'read_mcp_resource', arguments: { server: 'group-source', uri: 'fixture:/read' },
    agent: { session: { id: sessionId } } }), undefined)
  assert.match(guard({ name: 'read_mcp_resource', arguments: { server: 'other-source', uri: 'fixture:/read' },
    agent: { session: { id: sessionId } } }), /只开放受管 MCP 工具与资源/)
  assert.match(guard({ name: 'read_mcp_resource', arguments: { server: 'group-source', uri: 'fixture:/read' },
    agent: { session: { id: 'unknown-session' } } }), /业务 Session 未登记/)
})
test('受控本地工具按来源声明和 Session 归属开放，保留原生定时与已声明的自动研判', async t => {
  const { control, context, toolGuards } = await setup(t, { localTools: ['skill', 'analyze_threat_incident', 'analyze_pending_threat_incidents', 'delegate_threat_analysis', 'delegate_fault_analysis'] })
  control.bindSession(context('A'), 'local-session')
  const guard = toolGuards.at(-1), exec = name => ({ name, agent: { session: { id: 'local-session' } } })
  for (const name of ['skill', 'analyze_threat_incident', 'delegate_threat_analysis', 'delegate_fault_analysis']) assert.equal(guard(exec(name)), undefined)
  for (const name of ['delegate_response_planning', 'bash', 'unknown_tool']) assert.match(guard(exec(name)), /只开放受管 MCP 工具与资源/)
  for (const name of ['schedule_create', 'schedule_list', 'schedule_update', 'schedule_delete']) assert.equal(guard(exec(name)), undefined)
  assert.equal(guard(exec('analyze_pending_threat_incidents')), undefined)
  assert.match(guard({ name: 'skill', agent: { session: { id: 'other-session' } } }), /业务 Session 未登记/)
})

test('原则：无需登录的会话保留 DSH 原生工具，只有切换为需要登录才进入 Guard', async t => {
  const { ctx, control, context, toolGuards } = await setup(t, { localTools: ['skill', 'analyze_threat_incident'] })
  const path = join(control.assetRoot, 'config/business-access.json')
  const config = JSON.parse(readFileSync(path, 'utf8'))
  config.gateway.instances[0].identityMode = 'development'
  config.gateway.instances[0].sourceDigest = binding.sourceDigest
  config.gateway.instances[0].accessMode = 'anonymous'
  config.agents = []
  writeFileSync(path, JSON.stringify(config))
  await ctx.get('connection').refresh()
  await ctx.get('connection').refresh()
  const session = control.bindSession(context('A'), 'development-native-session')
  assert.equal(control.assert(session, 'session:prompt').kind, 'allow')
  const guard = toolGuards.at(-1), request = (name, id = 'development-native-session') => ({ name, agent: { session: { id } } })
  assert.equal(guard(request('native_read')), undefined, '具体原生工具许可交由 DSH 判定')
  assert.equal(guard(request('skill')), undefined)
  assert.equal(guard(request('schedule_create')), undefined)
  assert.equal(guard(request('analyze_pending_threat_incidents')), undefined)
  assert.equal(guard(request('native_read', 'unknown-session')), undefined, '匿名工具 Guard 不叠加会话许可检查')
  const visitorId = 'visitor-' + 'v'.repeat(32), expiresAt = new Date(Date.now() + 60000).toISOString()
  control.bindSession(control.createContext({ subject: { id: visitorId, kind: 'human', identitySource: 'gateway-anonymous' },
    evidence: { issuer: 'gateway-anonymous', externalSubject: visitorId, method: 'anonymous', verifiedAt: new Date().toISOString(), expiresAt }, expiresAt }, binding), 'development-visitor-session')
  assert.equal(guard(request('analyze_threat_incident', 'development-visitor-session')), undefined)
  assert.equal(guard(request('native_read', 'development-visitor-session')), undefined)
  config.gateway.instances[0].identityMode = 'published'
  writeFileSync(path, JSON.stringify(config))
  assert.equal(guard(request('native_read')), undefined, '发布状态不改变无需登录的放行原则')
  config.gateway.instances[0].accessMode = 'authenticated'
  writeFileSync(path, JSON.stringify(config))
  assert.equal(ctx.get('businessRuntime').requiresAuthentication(), true)
  assert.match(guard(request('native_read')), /业务任务上下文或许可无效/, '切换为需要登录后才应用访问控制')
})
test('原生子 Session 继承已登记父归属，归档后仍按双重归属读取，伪造关系与跨主体拒绝', async t => {
  const { ctx, control, context, rpc, fixture, agents, toolGuards } = await setup(t, { localTools: ['skill', 'analyze_threat_incident', 'delegate_threat_analysis'] })
  const parentId = (await (await rpc('A', 'session/create', {})).json()).result.value.sessionId
  const parent = { session: { id: parentId, header: { id: parentId } } }
  agents.set(parentId, parent)
  const childId = 'native-child-session'
  const child = { session: { id: childId, header: { id: childId, origin: 'subagent', parentSession: parentId, delegationDepth: 1 } },
    inbox: { nextTurn: [], nextStep: [] } }
  await ctx.serial('agent/created', { agent: child, source: 'subagent' })
  agents.set(childId, child)
  fixture.rows.set(childId, { sessionId: childId })
  assert.equal(control.parentSessionId(context('A'), childId), parentId)
  assert.equal(ctx.get('businessRuntime').isTrustedChildSession(parentId, childId), true)
  assert.equal(toolGuards.at(-1)({ name: 'analyze_threat_incident', agent: { session: { id: childId } } }), undefined)
  const address = { kind: 'subagent', parentSessionId: parentId, childSessionId: childId, mode: 'one-shot' }
  const active = await (await rpc('A', 'session/page', { address })).json()
  assert.equal(active.result.value.sessionId, childId)
  agents.delete(childId)
  const archived = await (await rpc('A', 'session/page', { address })).json()
  assert.equal(archived.result.value.sessionId, childId)
  assert.equal((await rpc('B', 'session/page', { address })).status, 403)
  assert.equal((await rpc('A', 'session/page', { address: { ...address, parentSessionId: 'forged-parent' } })).status, 403)
})
test('普通 Session 的持久化零层深度可恢复，非零层深度必须有原生子归属', async t => {
  const { ctx, control, context } = await setup(t, { sharedDevelopment: true })
  const id = 'restored-ordinary-session', inbox = { nextTurn: [], nextStep: [] }
  control.bindSession(context('A'), id)
  await ctx.serial('agent/created', { agent: { session: { id, header: { id, delegationDepth: 0 } }, inbox }, source: 'resume' })
  assert.equal(control.contextForSession(id).scope.sessionId, id)
  for (const delegationDepth of [-1, 1, 2]) {
    await assert.rejects(ctx.serial('agent/created', { agent: { session: { id, header: { id, delegationDepth } }, inbox }, source: 'resume' }), /来源元数据无效/)
  }
})
test('异常子元数据拒绝绑定，原生 fork 的 parentSession 仍按当前业务上下文创建', async t => {
  const { ctx, control, context, agents, rpc } = await setup(t)
  const parentId = (await (await rpc('A', 'session/create', {})).json()).result.value.sessionId
  agents.set(parentId, { session: { id: parentId, header: { id: parentId } } })
  const inbox = { nextTurn: [], nextStep: [] }
  for (const header of [{ id: 'bad-child', origin: 'subagent', parentSession: parentId, delegationDepth: 2 },
    { id: 'bad-child', origin: 'subagent', parentSession: 'unknown-parent', delegationDepth: 1 },
    { id: 'bad-child', origin: 'subagent', delegationDepth: 1 }]) {
    await assert.rejects(ctx.serial('agent/created', { agent: { session: { id: 'bad-child', header }, inbox }, source: 'subagent' }))
    assert.equal(control.contextForSession('bad-child'), undefined)
  }
  const fork = { session: { id: 'native-fork', header: { id: 'native-fork', parentSession: parentId, isSeeded: true, delegationDepth: 0 } }, inbox }
  await withBusinessContext(control.sessionContext(context('A'), parentId), () => ctx.serial('agent/created', { agent: fork, source: 'fork' }))
  assert.equal(control.contextForSession('native-fork').subject.id, 'A')
  assert.equal(control.parentSessionId(context('A'), 'native-fork'), undefined)
})
test('原生 Connection/Remote/Gateway 非 owner 创建持久归属并隔离列表和历史', async t => {
  const { rpc, fixture, ctx, context } = await setup(t); const a = await (await rpc('A', 'session/create', { workspaceId: 'untrusted-workspace', cwd: '/etc', agentPreset: 'untrusted-preset' })).json(); const b = await (await rpc('B', 'session/create', {})).json()
  assert.equal(a.result.ok, true, JSON.stringify(a)); assert.equal(b.result.ok, true, JSON.stringify(b)); assert.deepEqual(fixture.seen, ['harness-business', 'harness-business'])
  assert.deepEqual(fixture.createdRequests[0], { workspaceId: 'native-fixed-workspace' }); assert.equal(ctx.get('remoteAccess').decide({ principal: { kind: 'harness-business', context: context('A') }, action: 'session/create', resources: [{ kind: 'workspace', id: 'native-hidden-workspace' }], args: { request: { workspaceId: 'native-hidden-workspace' } } }).kind, 'deny')
  const mine = await (await rpc('A', 'session/list', {})).json(); assert.equal(mine.result.ok, true, JSON.stringify(mine)); assert.deepEqual(mine.result.value.items.map(item => item.sessionId), [a.result.value.sessionId])
  assert.equal((await rpc('A', 'session/page', { sessionId: b.result.value.sessionId })).status, 403)
  const own = await (await rpc('A', 'session/page', { sessionId: a.result.value.sessionId })).json(); assert.equal(own.result.value.sessionId, a.result.value.sessionId)
  const ownAddress = await (await rpc('A', 'session/page', { address: { kind: 'session', sessionId: a.result.value.sessionId } })).json(); assert.equal(ownAddress.result.value.sessionId, a.result.value.sessionId)
  assert.equal((await rpc('A', 'session/page', { address: { kind: 'session', sessionId: b.result.value.sessionId } })).status, 403)
  assert.equal((await rpc('A', 'session/page', { address: { kind: 'subagent', sessionId: a.result.value.sessionId, subagentId: 'unopened' } })).status, 403)
})
for (const identityMode of ['development', 'published']) test(`原则：无需登录的 ${identityMode} 实例无签名密钥仍可共享原生会话`, async t => {
  const { ctx, control, context, rpc, fixture, trustCalls, riskCalls } = await setup(t, { sharedDevelopment: identityMode === 'development', sharedPublished: identityMode === 'published', noSecret: true, disabled: true })
  assert.equal(control.isSharedContext(context('A')), true)
  assert.equal(control.isDevelopmentContext(context('A')), identityMode === 'development')
  assert.equal(ctx.get('businessRuntime').requiresAuthentication(), false)
  control.assert(context('A'), 'agent:access')
  const created = await (await rpc('A', 'session/create', {})).json()
  assert.equal(created.result.ok, true, JSON.stringify(created))
  assert.deepEqual(fixture.seen, ['owner'])
  const connection = ctx.get('connection')
  assert.deepEqual(connection.admit({ method: 'GET', url: '/api', headers: {} }), { rejection: 403 }, '共享 owner 仍须实例上下文')
  const list = await (await rpc('B', 'session/list', {})).json()
  assert.deepEqual(list.result.value.items.map(item => item.sessionId), [created.result.value.sessionId])
  assert.equal((await rpc('B', 'session/page', { sessionId: created.result.value.sessionId })).status, 200)
  assert.equal(trustCalls.size, 0)
  assert.deepEqual(riskCalls, [])
})

test('业务网关关联会话改名请求，可区分网关未登记和 Runtime 会话不可用', async t => {
  const { gateway } = await setup(t, { sharedDevelopment: true, noSecret: true, proxyOrigin: 'https://portal.localhost' })
  const origin = `http://127.0.0.1:${gateway.server.address().port}`
  const requestHeader = 'x-harness-business-request-id'
  const clientRequestId = 'ca27861e-b9c9-40ce-ad61-1609036745b9'
  const rpc = (instanceId, action, request) => fetch(`${origin}/agents/soc/instances/${instanceId}/api/session/${action}`, {
    method: 'POST', headers: { 'content-type': 'application/json', [requestHeader]: clientRequestId },
    body: JSON.stringify({ type: 'client-request', rpcId: randomBytes(8).toString('hex'), method: `session/${action}`, payload: { args: { request } } }),
  })
  const warnings = t.mock.method(console, 'warn', () => {})
  const titles = await Promise.all(Array.from({ length: 12 }, async (_, index) => {
    const created = await rpc(binding.instanceId, 'create', {})
    assert.equal(created.status, 200)
    const { result } = await created.json()
    assert.equal(result.ok, true, JSON.stringify(result))
    const renamed = await rpc(binding.instanceId, 'rename', { sessionId: result.value.sessionId, title: `验收 ${index}` })
    assert.equal(renamed.status, 200)
    assert.equal(renamed.headers.get(requestHeader)?.length, 36)
    assert.notEqual(renamed.headers.get(requestHeader), clientRequestId)
    return (await renamed.json()).result.value.title
  }))
  assert.equal(new Set(titles).size, 12)

  const title = '仅用于检查日志不含提交标题'
  for (const [instanceId, stage, cause] of [[binding.instanceId, 'runtime-session-context', 'resource_unavailable'],
    ['unregistered', 'gateway-registration', 'unclassified']]) {
    const response = await rpc(instanceId, 'rename', { sessionId: 'unavailable-fixture-session', title })
    const id = response.headers.get(requestHeader)
    assert.equal(response.status, 403)
    assert.equal(id?.length, 36)
    assert.notEqual(id, clientRequestId)
    assert.equal(typeof (await response.json()).error, 'string')
    assert.ok(warnings.mock.calls.some(call => call.arguments.slice(1).join(' ') === `${id} rename ${stage} 403 ${cause}`))
  }
  assert.ok(!JSON.stringify(warnings.mock.calls).includes(title))
})

test('业务网关区分回环实例的连接错误与超时，改名请求最多发送一次', { timeout: 10000 }, async t => {
  const { gateway, centerRoot } = await setup(t, { sharedDevelopment: true, noSecret: true, proxyOrigin: 'https://portal.localhost' })
  const origin = `http://127.0.0.1:${gateway.server.address().port}`
  const base = `/agents/${binding.agentId}/instances/${binding.instanceId}`
  const rpc = (action, request) => fetch(`${origin}${base}/api/session/${action}`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ type: 'client-request', rpcId: randomBytes(8).toString('hex'), method: `session/${action}`, payload: { args: { request } } }),
  })
  const created = await rpc('create', {})
  assert.equal(created.status, 200)
  const { result } = await created.json()
  assert.equal(result.ok, true)
  const sessionId = result.value.sessionId
  const title = '仅测试请求正文没有进入错误日志'
  const warnings = t.mock.method(console, 'warn', () => {})
  const registration = workspaceLocalPath(centerRoot, 'instances', binding.instanceId, 'instance.json')
  const manifest = JSON.parse(readFileSync(registration, 'utf8'))
  const received = []
  const upstream = createServer((req) => {
    received.push([req.method, req.url])
    req.once('end', () => req.socket.destroy())
    req.resume()
  })
  upstream.listen(0, '127.0.0.1')
  await once(upstream, 'listening')
  t.after(() => { if (upstream.listening) upstream.close() })
  const port = upstream.address().port
  manifest.business_control.origin = `http://127.0.0.1:${port}`
  writeFileSync(registration, JSON.stringify(manifest))
  async function assertFailure(status, code, cause, message) {
    const failed = await rpc('rename', { sessionId, title })
    assert.equal(failed.status, status)
    assert.deepEqual(await failed.json(), { error: message, code })
    const id = failed.headers.get('x-harness-business-request-id')
    assert.match(id, /^[a-f0-9-]{36}$/)
    assert.ok(warnings.mock.calls.some(call => call.arguments.slice(1).join(' ') === `${id} rename gateway-proxy ${status} ${cause}`))
  }
  const unavailable = cause => assertFailure(502, 'business_upstream_unavailable', cause, '业务实例暂时无法连接')
  await unavailable('ECONNRESET')
  await new Promise((resolve, reject) => upstream.close(error => error ? reject(error) : resolve()))
  await unavailable('ECONNREFUSED')
  assert.deepEqual(received, [['POST', `${base}/api/session/rename`]])

  // 在实际代理请求层发出超时错误，避免依赖内核连接超时的随机时长。
  const originalRequest = http.request
  let injectedCode = 'ETIMEDOUT', injectedDispatches = 0
  t.mock.method(http, 'request', (...args) => {
    const outgoing = Reflect.apply(originalRequest, http, args)
    if (Number(args[0]?.port) === port) {
      injectedDispatches++
      const error = Object.assign(new Error('合成凭据不应进入日志'), { code: injectedCode })
      queueMicrotask(() => outgoing.destroy(error))
    }
    return outgoing
  })
  await assertFailure(504, 'business_upstream_timeout', 'ETIMEDOUT', '等待业务实例响应超时')
  injectedCode = 'UNTRUSTED_ERROR_CODE'
  await unavailable('upstream_failure')
  assert.equal(injectedDispatches, 2)
  const output = JSON.stringify(warnings.mock.calls)
  assert.ok(!output.includes(title))
  assert.doesNotMatch(output, /合成凭据|UNTRUSTED_ERROR_CODE/)
})

async function until(read, message) {
  const deadline = Date.now() + 2000
  while (!read() && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 10))
  assert.ok(read(), message)
  return read()
}
test('开发实例无需密钥或许可租约，记录同步失败不打断共享 Peer 与原生 Session', async t => {
  const { ctx, rpc, headers, control, coordinator } = await setup(t, { sharedDevelopment: true, noSecret: true })
  const connection = ctx.get('connection')
  const created = await (await rpc('A', 'session/create', {})).json(), sessionId = created.result.value.sessionId
  await connection.refresh()
  assert.equal(coordinator.contextForSession(sessionId).scope.sessionId, sessionId, '开发会话记录仍回传中心')
  const request = { method: 'GET', url: '/api/remote.mux', headers: headers('A', '/api/remote.mux', 'GET') }
  const admitted = connection.admit(request)
  assert.ok('peer' in admitted)
  connection.businessConfig.coordinatorOrigin = 'http://127.0.0.1:1'
  await assert.rejects(connection.refresh())
  const syncStatus = () => control.status().instances.find(value => value.instanceId === binding.instanceId).synchronization
  const failed = syncStatus()
  assert.match(failed.lastError, /控制同步失败/)
  await new Promise(resolve => setTimeout(resolve, 2200))
  assert.equal(syncStatus().lastAttemptAt, failed.lastAttemptAt, '开发同步不沿用 500ms 心跳')
  assert.equal(connection.admit({ ...request }).peer, admitted.peer, '旧两秒窗口过后仍可沿用上下文')
  assert.equal(admitted.peer.signal.aborted, false)
  const page = await (await rpc('B', 'session/page', { sessionId })).json()
  assert.equal(page.result.value.sessionId, sessionId)
})
test('已认证开发实例无签名仍隔离用户 Session，异实例上下文不得借用本实例绑定', async t => {
  const { rpc, ctx, headers } = await setup(t, { development: true, noSecret: true })
  const a = await (await rpc('A', 'session/create', {})).json(), b = await (await rpc('B', 'session/create', {})).json()
  const list = await (await rpc('A', 'session/list', {})).json()
  assert.deepEqual(list.result.value.items.map(item => item.sessionId), [a.result.value.sessionId])
  assert.equal((await rpc('A', 'session/page', { sessionId: b.result.value.sessionId })).status, 403)
  const valid = readBusinessAssertion(headers('A', '/api'), binding)
  valid.context.scope.instanceId = 'another-instance'
  assert.deepEqual(ctx.get('connection').admit({ method: 'GET', url: '/api', headers: businessAssertionHeaders(valid) }), { rejection: 403 })
})
async function nativeQuestions(t, fixture) {
  const { ctx, headers } = fixture, events = []
  let wake
  ctx.effect(() => ctx.get('typertGateway').registerRemoteEvents(async function* (signal) {
    const abort = () => wake?.()
    signal.addEventListener('abort', abort, { once: true })
    try {
      while (!signal.aborted) {
        while (events.length) yield events.shift()
        await new Promise(resolve => { wake = resolve; if (signal.aborted) resolve() })
      }
    } finally { signal.removeEventListener('abort', abort) }
  }, { home: '/native-fixture' }), 'native question regression source')
  return {
    async connect() {
      const path = '/api/remote.mux', frames = []
      const socket = new WebSocket(`ws://127.0.0.1:${ctx.webServer.port}${path}`, { headers: headers('shared', path, 'GET') })
      t.after(() => socket.terminate())
      socket.on('message', data => frames.push(JSON.parse(data.toString()).value))
      await once(socket, 'open')
      socket.send(JSON.stringify({ type: 'open', streamId: 'questions', endpoint: '$events', payload: { args: {} } }))
      const ready = await until(() => frames.find(frame => frame?.type === 'ready'), '原生问答流 ready')
      return { socket, frames, clientId: ready.clientId }
    },
    ask(signal) {
      const outcomes = [], agent = {}
      events.push({ event: 'probe-confirmation', context: { agentId: 'probe-agent', subject: agent, value: ctx },
        request: { agent, title: '隔离问答测试', ...(signal ? { signal } : {}) },
        resolve: outcome => outcomes.push(outcome), reject: error => outcomes.push({ error: error.message }) })
      wake?.()
      return outcomes
    },
    async answer(clientId, eventId) {
      const path = '/api/$events/result'
      const response = await fetch(`http://127.0.0.1:${ctx.webServer.port}${path}`, { method: 'POST',
        headers: { 'content-type': 'application/json', ...headers('shared', path) },
        body: JSON.stringify({ type: 'client-request', rpcId: randomBytes(8).toString('hex'), method: '$events/result',
          payload: { args: { clientId, eventId, outcome: { kind: 'result', value: 'test-only' } } } }) })
      assert.equal(response.status, 200)
      const receipt = await response.json()
      assert.equal(receipt.result.ok, true, JSON.stringify(receipt))
    },
  }
}
test('开发与匿名实例保留原生 Preset 选择，认证发布实例仍固定业务 Preset', async t => {
  for (const mode of [{ development: true }, { sharedPublished: true }, {}]) await t.test(JSON.stringify(mode), async t => {
    const { rpc, fixture } = await setup(t, { ...mode, presetId: 'soc' })
    assert.equal((await rpc('A', 'session/create', { agentPreset: 'evaluation-judge', cwd: '/etc' })).status, 200)
    assert.deepEqual(fixture.createdRequests[0], { workspaceId: 'native-fixed-workspace', agentPreset: Object.keys(mode).length ? 'evaluation-judge' : 'soc' })
    assert.equal((await rpc('A', 'session/create', {})).status, 200)
    assert.deepEqual(fixture.createdRequests[1], { workspaceId: 'native-fixed-workspace', agentPreset: 'soc' })
  })
})
test('原生问答跨 HTTP、页面完成和多标签保持同一 Peer，重复回答只完成一次', async t => {
  const fixture = await setup(t, { sharedDevelopment: true }), { ctx, headers, rpc } = fixture
  const questions = await nativeQuestions(t, fixture), first = await questions.connect(), second = await questions.connect()
  const outcomes = questions.ask()
  const event = await until(() => first.frames.find(frame => frame?.type === 'waterfall'), '第一标签收到确认')
  await until(() => second.frames.find(frame => frame?.eventId === event.eventId), '第二标签收到同一确认')
  ctx.webServer.registerFallback({ resource: () => new Response('fixture') })
  const response = await fetch(`http://127.0.0.1:${ctx.webServer.port}/`, { headers: headers('shared', '/', 'GET') })
  assert.equal(response.status, 200)
  assert.equal(response.headers.get(BUSINESS_TRANSPORT_HEADER), BUSINESS_TRANSPORT_VERSION)
  assert.equal((await rpc('shared', 'session/create', {})).status, 200)
  await questions.answer(first.clientId, event.eventId)
  await questions.answer(second.clientId, event.eventId)
  await questions.answer(first.clientId, event.eventId)
  assert.deepEqual(outcomes, [{ kind: 'result', value: 'test-only' }])
  const next = questions.ask()
  await until(() => first.frames.filter(frame => frame?.type === 'waterfall').length === 2, '回答后原连接仍可收到后续问题')
  assert.equal(first.socket.readyState, WebSocket.OPEN)
  first.socket.close(); await once(first.socket, 'close')
  second.socket.close(); await once(second.socket, 'close')
  const reconnected = await questions.connect()
  const pending = await until(() => reconnected.frames.find(frame => frame?.type === 'waterfall'), '重连恢复未完成问题')
  assert.notEqual(pending.eventId, event.eventId, '已回答问题不再重投')
  await questions.answer(reconnected.clientId, pending.eventId)
  assert.equal(next.length, 1)
  const cancelled = new AbortController(), cancelledOutcomes = questions.ask(cancelled.signal)
  const cancelledFrame = await until(() => reconnected.frames.find(frame => frame?.type === 'waterfall' && frame.eventId !== pending.eventId), '取消前收到问题')
  cancelled.abort(new Error('fixture cancelled'))
  await until(() => cancelledOutcomes.length, '原生取消完成')
  await questions.answer(reconnected.clientId, cancelledFrame.eventId)
  assert.deepEqual(cancelledOutcomes, [{ error: 'fixture cancelled' }])
})
test('共享 Peer 不共享请求上下文，连接释放保留 Peer，配置撤销及服务卸载释放 Peer', async t => {
  const { ctx, control, headers } = await setup(t, { sharedDevelopment: true }), connection = ctx.get('connection')
  const request = () => ({ method: 'GET', url: '/api/remote.mux', headers: headers('shared', '/api/remote.mux', 'GET') })
  const one = connection.admit(request()), two = connection.admit(request())
  assert.ok('peer' in one && 'peer' in two)
  assert.equal(one.peer, two.peer)
  assert.notEqual(one.context.requestId, two.context.requestId)
  assert.notEqual(one.context, two.context)
  await one.release()
  const socket = connection.admit(request()); await socket.release()
  assert.equal(one.peer.signal.aborted, false)
  const unsigned = request(); unsigned.headers = {}
  assert.deepEqual(connection.admit(unsigned), { rejection: 403 })
  const replay = request(); connection.admit(replay)
  assert.equal(connection.admit({ ...replay }).peer, one.peer, '开发通道不按签名 nonce 拒绝正常重试')
  const file = join(control.assetRoot, 'config/business-access.json'), original = readFileSync(file, 'utf8')
  for (const edit of [
    config => { config.gateway.instances[0].accessMode = 'authenticated' },
    config => { config.gateway.instances[0].sourceDigest = 'sha256:' + 'b'.repeat(64) },
    config => { config.gateway.instances = [] },
  ]) {
    writeFileSync(file, original)
    await connection.refresh(); await connection.refresh()
    const admitted = connection.admit(request()); assert.ok('peer' in admitted)
    const config = JSON.parse(original); edit(config); writeFileSync(file, JSON.stringify(config))
    await until(() => admitted.peer.signal.aborted, '配置撤销须结束旧共享 Peer')
    // Peer 监测早于控制 HTTP 完成；先结清本轮配置的同步，再恢复下一轮。
    if (connection.refreshing) {
      try { await connection.refreshing }
      catch (error) { assert.match(error.message, /控制服务未确认同步/) }
    }
  }
  writeFileSync(file, original)
  await connection.refresh(); await connection.refresh()
  const current = connection.admit(request()); assert.ok('peer' in current)
  assert.notEqual(current.peer, one.peer)
  await ctx.fiber.dispose()
  assert.equal(current.peer.signal.aborted, true)
  assert.deepEqual(connection.admit(request()), { rejection: 401 })
})
test('空 HOME 启动前预登记固定工作区，浏览器无需目录选择即可创建业务 Session', async t => {
  const { ctx, rpc, headers, fixture, workspacePath, workspaceRows, workspaceRegistry, registrationConnections } = await setup(t, { emptyWorkspace: true })
  assert.deepEqual(workspaceRows.map(row => row.path), [workspacePath])
  assert.deepEqual(registrationConnections, [false])
  const first = workspaceRows[0]
  assert.equal(await workspaceRegistry.create(workspacePath), first)
  assert.equal(workspaceRows.length, 1)
  const created = await (await rpc('A', 'session/create', {})).json()
  assert.equal(created.result.ok, true, JSON.stringify(created))
  assert.deepEqual(fixture.createdRequests[0], { workspaceId: first.id })
  assert.ok([403, 404].includes((await rpc('A', 'directoryPicker/list', { path: workspacePath })).status))
  const defaultAttempt = await (await rpc('A', 'workspace/initializeDefault', {})).json()
  assert.equal(defaultAttempt.result.ok, false, JSON.stringify(defaultAttempt))
  const admitted = ctx.get('connection').admit({ method: 'GET', url: '/', headers: headers('A', '/', 'GET') })
  assert.ok('peer' in admitted)
  const injections = ctx.webServer.collectIndexInjections(admitted.peer)
  assert.ok(injections.some(row => row.kind === 'style' && row.text.includes('[data-conversation-content]')
    && row.text.includes('aria-label="选择工作区"') && !row.text.includes('heroWorkspaceRow')))
})
test('固定工作区预登记失败时 Runtime 明确失败且不开放业务连接', async t => {
  const { ctx, workspaceRows, registrationConnections } = await setup(t, { emptyWorkspace: true, registrationFailure: true })
  assert.deepEqual(registrationConnections, [false])
  assert.deepEqual(workspaceRows, [])
  assert.equal(ctx.get('connection'), undefined)
})
test('原生 remote.mux WebSocket使用非 owner Peer，未归属 Session 没有流数据', async t => {
  const { ctx, headers, rpc } = await setup(t); const a = await (await rpc('A', 'session/create', {})).json(); const b = await (await rpc('B', 'session/create', {})).json(); const path = '/api/remote.mux'
  const events = []; let wake
  ctx.effect(() => ctx.get('typertGateway').registerRemoteEvents(async function* (signal) { while (!signal.aborted) { while (events.length) yield events.shift(); await new Promise(resolve => { wake = resolve; signal.addEventListener('abort', resolve, { once: true }) }) } }, { home: '/native-fixture' }), 'native event ready fixture')
  const socket = new WebSocket(`ws://127.0.0.1:${ctx.webServer.port}${path}`, { headers: headers('A', path, 'GET') }); await once(socket, 'open'); t.after(() => socket.terminate())
  const received = []; socket.on('message', data => received.push(JSON.parse(data.toString())))
  socket.send(JSON.stringify({ type: 'open', streamId: 'generation', endpoint: '$events', payload: { args: {} } }))
  for (const [streamId, sessionId] of [['own', a.result.value.sessionId], ['other', b.result.value.sessionId]]) socket.send(JSON.stringify({ type: 'open', streamId, endpoint: 'session/follow', payload: { args: { request: { address: { kind: 'session', sessionId } } } } }))
  const limit = Date.now() + 1000; while (received.length < 3 && Date.now() < limit) await new Promise(resolve => setTimeout(resolve, 10))
  assert.ok(received.some(frame => frame.type === 'item' && frame.streamId === 'generation' && frame.value.type === 'ready'), JSON.stringify(received)); assert.equal(ctx.get('typertGateway').hasLiveClient(), false)
  for (const [sessionId, message] of [[a.result.value.sessionId, 'A_VISIBLE_EVENT'], [b.result.value.sessionId, 'B_PRIVATE_EVENT']]) events.push({ event: 'api-session/error', args: [sessionId, message], resources: { session: id => id } }); wake?.()
  const eventLimit = Date.now() + 1000; while (!received.some(frame => frame.value?.type === 'emit') && Date.now() < eventLimit) await new Promise(resolve => setTimeout(resolve, 10))
  assert.ok(received.some(frame => frame.value?.type === 'emit' && frame.value.args[1] === 'A_VISIBLE_EVENT'), JSON.stringify(received)); assert.ok(!received.some(frame => frame.value?.type === 'emit' && frame.value.args[1] === 'B_PRIVATE_EVENT'))
  assert.ok(received.some(frame => frame.type === 'item' && frame.streamId === 'own' && frame.value.kind === 'harness-business'), JSON.stringify(received)); assert.ok(received.some(frame => frame.type === 'error' && frame.streamId === 'other'), JSON.stringify(received)); assert.ok(!received.some(frame => frame.type === 'item' && frame.streamId === 'other'))
  socket.close(); await once(socket, 'close')
})
test('原生工作区仅登记服务端固定目录，创建回执与follow均过滤本人Session', async t => {
  const { ctx, headers, rpc, workspacePath, workspaceRows, workspaceRegistry } = await setup(t)
  const a = await (await rpc('A', 'session/create', {})).json(), b = await (await rpc('B', 'session/create', {})).json(), ownId = a.result.value.sessionId, otherId = b.result.value.sessionId
  workspaceRows[0].sessionIds = [ownId, otherId]; workspaceRegistry.archivedSessionIds.push(ownId, otherId); workspaceRegistry.pinnedSessionIds.push(ownId, otherId)
  for (const [subject, sessionId] of [['A', ownId], ['B', otherId]]) { const registered = await (await rpc(subject, 'workspace/create', { path: workspacePath })).json(); assert.equal(registered.result.ok, true, JSON.stringify(registered)); assert.deepEqual(registered.result.value.workspace.sessionIds, [sessionId]); assert.equal(registered.result.value.created, false) }
  assert.equal((await rpc('A', 'workspace/create', { path: '/etc' })).status, 403); assert.equal((await rpc('A', 'workspace/create', { path: workspacePath, title: '不可更改' })).status, 403)
  const path = '/api/remote.mux', socket = new WebSocket(`ws://127.0.0.1:${ctx.webServer.port}${path}`, { headers: headers('A', path, 'GET') }); await once(socket, 'open'); t.after(() => socket.terminate())
  const received = []; socket.on('message', data => received.push(JSON.parse(data.toString()))); socket.send(JSON.stringify({ type: 'open', streamId: 'workspace', endpoint: 'workspace/follow', payload: { args: {} } }))
  const limit = Date.now() + 1000; while (!received.length && Date.now() < limit) await new Promise(resolve => setTimeout(resolve, 10))
  const baseline = received.find(frame => frame.type === 'item')?.value; assert.equal(baseline?.type, 'baseline', JSON.stringify(received)); assert.deepEqual(baseline.value.items.map(item => item.workspaceId), ['native-fixed-workspace']); assert.deepEqual(baseline.value.items[0].sessionIds, [ownId]); assert.deepEqual(baseline.value.archivedSessionIds, [ownId]); assert.deepEqual(baseline.value.pinnedSessionIds, [ownId]); assert.ok(!JSON.stringify(baseline).includes('OTHER_PRIVATE_WORKSPACE'))
  socket.close(); await once(socket, 'close')
})
test('慢用户信任复核按凭据去重，撤销只关闭本人Peer且不拖住Agent续租与其他用户', async t => {
  const { ctx, control, context, secret, coordinator, trustCalls, delayTrust, revoke } = await setup(t), connection = ctx.get('connection')
  const a = context('A'), b = context('B'), path = '/api/remote.mux'
  const admit = context => { const admitted = connection.admit({ method: 'GET', url: path, headers: signBusinessAssertion(secret, { binding, context, snapshot: coordinator.issueSnapshot(binding.instanceId), issuedAt: Date.now(), nonce: randomBytes(24).toString('base64url') }, 'GET', path) }); assert.ok(!('rejection' in admitted)); return admitted.peer }
  delayTrust('A', 850); revoke('A')
  const peersA = [admit(a), admit(a), admit(a)], peerB = admit(b), before = trustCalls.get('A') || 0
  await connection.refresh()
  // 覆盖一次2秒许可周期；旧串行实现会因三次慢A复核让B一起失去许可。
  await new Promise(resolve => setTimeout(resolve, 2200))
  assert.equal(trustCalls.get('A') - before, 1); assert.ok(peersA.every(peer => peer.signal.aborted)); assert.equal(peerB.signal.aborted, false)
  assert.equal(control.assert(b, 'agent:access', [{ kind: 'agent', id: binding.agentId }]).kind, 'allow'); assert.equal(control.agentStatus(binding.instanceId).authentication.status, 'verified')
})
test('受控 Runtime 的活 Peer 随身份提供方、实例行及网关配置撤销', async t => {
  const { ctx, control, context, secret, coordinator } = await setup(t)
  const connection = ctx.get('connection'), file = join(control.assetRoot, 'config/business-access.json')
  const admit = () => {
    const path = '/api/remote.mux'
    const admitted = connection.admit({ method: 'GET', url: path, headers: signBusinessAssertion(secret, {
      binding, context: context('A'), snapshot: coordinator.issueSnapshot(binding.instanceId),
      issuedAt: Date.now(), nonce: randomBytes(24).toString('base64url'),
    }, 'GET', path) })
    assert.ok(!('rejection' in admitted))
    return admitted.peer
  }
  const revoke = async edit => {
    const config = JSON.parse(readFileSync(file, 'utf8'))
    edit(config)
    writeFileSync(file, JSON.stringify(config))
    assert.throws(() => control.assert(context('A'), 'agent:access', [{ kind: 'agent', id: binding.agentId }]))
  }
  const restored = JSON.parse(readFileSync(file, 'utf8'))
  for (const edit of [
    config => { delete config.identityTrust },
    config => { config.gateway.instances = [] },
    config => { delete config.gateway },
  ]) {
    writeFileSync(file, JSON.stringify(restored))
    const peer = admit()
    await revoke(edit)
    const deadline = Date.now() + 1000
    while (!peer.signal.aborted && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 10))
    assert.equal(peer.signal.aborted, true)
  }
})
test('签名绑定方法、路径、实例代次与有效期，拒绝重放', () => {
  const secret = randomBytes(48), issuedAt = Date.now(), assertion = { binding, snapshot: {}, issuedAt, nonce: randomBytes(24).toString('base64url') }, headers = signBusinessAssertion(secret, assertion, 'POST', '/api/session/create')
  assert.equal(verifyBusinessAssertion(secret, headers, 'POST', '/api/session/create', binding, new Map()).nonce, assertion.nonce)
  for (const [method, path, receiver, now] of [['GET', '/api/session/create', binding, issuedAt], ['POST', '/api/session/page', binding, issuedAt], ['POST', '/api/session/create', { ...binding, runtimeGeneration: 'other' }, issuedAt], ['POST', '/api/session/create', binding, issuedAt + 2001]]) assert.throws(() => verifyBusinessAssertion(secret, headers, method, path, receiver, new Map(), now))
  const seen = new Map(); verifyBusinessAssertion(secret, headers, 'POST', '/api/session/create', binding, seen); assert.throws(() => verifyBusinessAssertion(secret, headers, 'POST', '/api/session/create', binding, seen))
})
test('业务 Profile 替换连接，保留来源对原生工具和自动化任务的控制', () => {
  const patch = Runtime.createBusinessRuntimePatch({ binding }, '/runtime.js')
  assert.ok(patch.some(item => item.id === 'connection' && item.disabled))
  assert.ok(!patch.some(item => item.id?.startsWith('tool-')), '平台不得覆盖业务来源的原生工具启停')
  for (const id of ['schedule', 'ui-schedule']) assert.ok(!patch.some(item => item.id === id && item.disabled))
  const client = patch.flatMap(item => item.insert ?? []).find(item => item.id === 'business-client-connection')
  assert.equal(client.name, '/opt/dsh/packages/client/connection/lib/client.node.js')
  assert.deepEqual(client.isolate, { connection: true })
})


for (const mode of ['operation', 'condition', 'external']) test({
  operation: '原生 ApprovalService 暂停同一次调用，B不能回答A的确认且确认后只派发一次',
  condition: '第三方低风险条件经原生 ApprovalService 确认，A可见可答、B隔离且仅派发一次',
  external: '第三方访问确认经原生 ApprovalService 保持归属，确认后二次决策且只派发一次',
}[mode], async t => {
  const { ctx, control, headers, rpc, context, coordinator } = await setup(t)
  const conditional = mode === 'condition', accessRequests = []
  if (mode !== 'operation') {
    const configPath = join(control.assetRoot, 'config/business-access.json'), config = JSON.parse(readFileSync(configPath, 'utf8'))
    config.operations.find(operation => operation.serverId === 'writes' && operation.operationId === 'update').confirmation = false
    config.agents[0].toolPolicies = [{ serverId: 'writes', defaultEffect: 'deny', rules: conditional ? [{ when: { riskLevels: ['low'] }, effect: 'confirm' }] : [] }]
    if (mode === 'external') {
      const provider = createServer(async (req, res) => {
        let text = ''; for await (const bytes of req) text += bytes
        const input = JSON.parse(text); accessRequests.push(input)
        res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({
          protocolVersion: 1, requestId: input.requestId, binding: input.binding, decision: 'confirm',
          policyVersion: 'fixture-access-1', reason: '第三方要求确认本次回写', expiresAt: new Date(Date.now() + 60000).toISOString(),
        }))
      })
      provider.listen(0, '127.0.0.1'); await once(provider, 'listening')
      t.after(() => new Promise(resolve => provider.close(resolve)))
      config.accessAuthorization = { endpoint: `http://127.0.0.1:${provider.address().port}/access` }
    }
    writeFileSync(configPath, JSON.stringify(config)); coordinator.configurationChanged()
    await ctx.get('connection').refresh(); await ctx.get('connection').refresh()
  }
  // 真实原生瀑布桥先注册；业务answerer须优先处理自己冻结的请求，不能等owner回答。
  await ctx.plugin(NativeRemotes)
  await ctx.plugin({ name: 'late-business-approval', inject: ['connection', 'webServer', 'approval'], apply(ctx) {
    const adapter = Runtime.createBusinessApprovalAdapter(ctx, control)
    ctx.effect(() => ctx.webServer.register({ kind: 'exact', path: '/api/business-control/confirmations', handler: async (req, res) => {
      const admitted = ctx.get('connection').admit(req)
      if ('rejection' in admitted) { res.writeHead(admitted.rejection); res.end(); return }
      try { await adapter.handle(req, res, admitted.context) } finally { await admitted.release() }
    } }), 'late business confirmation HTTP fixture')
  } })
  const injected = []
  const admitted = ctx.get('connection').admit({ headers: headers('A', '/hep/', 'GET'), method: 'GET', url: '/hep/' })
  assert.ok('peer' in admitted)
  await ctx.serial('webserver/index-inject', injected, admitted.peer)
  await admitted.release()
  assert.ok(injected.some(item => item.kind === 'script' && item.text.includes('const base="/agents/soc/instances/soc-business/"')))
  const created = await (await rpc('A', 'session/create', {})).json(); const sessionId = created.result.value.sessionId
  const session = await createLiveSession(ctx, { id: sessionId }); session.append('turn/start', { turn: 1 }); const agent = { id: sessionId, session, ctx }
  await ctx.waterfall('tools/pre-execute', { agent }, async () => undefined)
  const owner = control.sessionContext(context('A'), sessionId); const operation = { serverId: 'writes', operationId: 'update', kind: 'write', method: 'POST', target: 'https://business.test/item', args: { value: 'fixed' } }; let dispatched = 0
  const execution = withBusinessContext(owner, () => control.execute(operation, () => { dispatched++; return 'done' }))
  const path = '/api/business-control/confirmations'; const endpoint = `http://127.0.0.1:${ctx.webServer.port}${path}`
  const synchronized = Date.now() + 1000
  while (Date.now() < synchronized && (!coordinator.status().riskFacts.some(fact => fact.scope.sessionId === sessionId && fact.source.endsWith('/risk'))
    || control.status().restrictionVersion !== coordinator.status().restrictionVersion)) await new Promise(resolve => setTimeout(resolve, 10))
  assert.ok(coordinator.status().riskFacts.some(fact => fact.scope.sessionId === sessionId && fact.source.endsWith('/risk')), '确认前本次风险事实已同步到中心')
  assert.equal(control.status().restrictionVersion, coordinator.status().restrictionVersion, '确认前实例已装载最新许可快照')
  const list = async id => {
    const response = await fetch(endpoint, { headers: headers(id, path, 'GET') })
    const body = await response.text()
    assert.equal(response.status, 200, `业务确认列表 HTTP ${response.status}: ${body}`)
    return JSON.parse(body)
  }
  let pending; const until = Date.now() + 1000; while (!pending && Date.now() < until) { pending = (await list('A')).items[0]; if (!pending) await new Promise(resolve => setTimeout(resolve, 10)) }
  assert.ok(pending); assert.equal(dispatched, 0); assert.deepEqual((await list('B')).items, [])
  const expectedReason = mode === 'external' ? /第三方要求确认本次回写/ : conditional ? /第三方风险等级.*确认/ : /操作 update 的基础执行设置要求确认/
  assert.match(pending.reason, expectedReason)
  // 模拟本人阅读目标后作答，覆盖本地新事实观察及ACK的两个实际心跳周期。
  await new Promise(resolve => setTimeout(resolve, 1200)); assert.ok((await list('A')).items.some(item => item.id === pending.id)); assert.equal(dispatched, 0)
  const answer = (id, allow) => fetch(endpoint, { method: 'POST', headers: { ...headers(id, path), 'content-type': 'application/json' }, body: JSON.stringify({ id: pending.id, allow }) })
  assert.equal((await answer('B', true)).status, 403); assert.equal(dispatched, 0)
  assert.equal((await answer('A', true)).status, 200); assert.equal(await execution, 'done'); assert.equal(dispatched, 1)
  const audit = session.snapshotEvents().filter(event => event.type.startsWith('approval/')); assert.deepEqual(audit.map(event => event.type), ['approval/asked', 'approval/decided']); assert.equal(audit[1].data.outcome, 'allowed-once')
  assert.match(audit[0].data.reason, expectedReason, '核心确认原因经 Runtime 透传到真实原生审批事件')
  if (mode === 'external') {
    assert.equal(accessRequests.length, 2, '确认后以同一实际操作重新请求第三方决定')
    assert.equal(accessRequests[0].scope.sessionId, sessionId)
    assert.deepEqual(accessRequests[0].input, operation.args)
    assert.equal(accessRequests[0].operation.target, operation.target)
    assert.equal(accessRequests[1].scope.subjectId, 'A')
    assert.notEqual(accessRequests[0].requestId, accessRequests[1].requestId)
    assert.equal(control.status().events.at(-1).authorization.source, 'third-party')
  }
  assert.equal((await answer('A', true)).status, 403)
})


test('受控报告首次读取、重读和下载均检查归属与最新限制，拒绝内容不流给用户', async t => {
  const { ctx, control, headers, rpc, context, coordinator, riskCalls } = await setup(t); const created = await (await rpc('A', 'session/create', {})).json(); const sessionId = created.result.value.sessionId
  let requested = 0, content = '<html><body>正常报告</body></html>'
  const upstream = createServer((req, res) => { requested++; assert.equal(req.headers['x-test-run-id'], 'reports-fixture'); res.setHeader('content-type', 'text/html'); res.end(content) }); upstream.listen(0, '127.0.0.1'); await once(upstream, 'listening'); t.after(() => new Promise(resolve => upstream.close(resolve)))
  const origin = `http://127.0.0.1:${upstream.address().port}`, owner = control.sessionContext(context('A'), sessionId)
  const configPath = join(control.assetRoot, 'config/business-access.json'), config = JSON.parse(readFileSync(configPath, 'utf8')); config.operations.push({ serverId: 'reports', operationId: 'publish', kind: 'publish', method: 'POST', target: origin + '/publish' }, { serverId: 'reports', operationId: 'download-report', kind: 'publish', method: 'GET', target: origin + '/reports/{reportFile}' }); writeFileSync(configPath, JSON.stringify(config))
  t.after(setBusinessReportHeaderResolver(control.assetRoot, serverId => { assert.equal(serverId, 'reports'); return { headers: { 'X-Test-Run-Id': 'reports-fixture' }, assertCurrent() {} } }))
  // 报告引用只能在真实发布检测通过后登记，夹具同样经HTTP风险提供方取得有效事实。
  await control.inspect({ ...owner, scope: { ...owner.scope, serverId: 'reports' } }, 'report', content)
  const download = registerBusinessReport(control.assetRoot, owner, origin + '/reports/fixture.html', origin, { serverId: 'reports' }); const path = download.replace('/agents/soc/instances/soc-business', '')
  const get = id => fetch(`http://127.0.0.1:${ctx.webServer.port}${path}`, { headers: headers(id, path, 'GET') })
  assert.equal((await get('B')).status, 403); assert.equal(requested, 0)
  const first = await get('A'), firstBody = await first.text(); assert.equal(first.status, 200, firstBody); assert.match(firstBody, /正常报告/); assert.match(first.headers.get('content-disposition'), /attachment/); assert.equal(requested, 1)
  content = '<html>SYNTHETIC-BLOCK</html>'; const blocked = await get('A'); assert.equal(blocked.status, 403); assert.ok(!(await blocked.text()).includes('SYNTHETIC-BLOCK')); assert.equal(requested, 2)
  assert.ok(riskCalls.some(call => call.phase === 'report' && call.input === content), '报告正文实际交给第三方提供方判断')
  content = '<html>恢复正常报告</html>'; assert.equal((await get('A')).status, 200); assert.equal(requested, 3)
  coordinator.updateRestriction({ scope: { workspaceId: binding.workspaceId, agentId: binding.agentId, subjectId: 'A' }, deniedActions: ['publish'], active: true, reason: 'test' }); control.acceptSnapshot(coordinator.issueSnapshot(binding.instanceId))
  assert.equal((await get('A')).status, 403); assert.equal(requested, 3)
  assert.throws(() => registerBusinessReport(control.assetRoot, owner, 'https://elsewhere.test/reports/f.html', origin))
})

for (const mode of ['allow', 'queued', 'deny-after', 'reject', 'cancel', 'version']) test(`冷 Session 报告确认 ${mode}：不恢复 Agent 或待办，归属与二次决定真实生效`, async t => {
  const f = await setup(t, { nativeSessions: true }), { ctx, control, coordinator, context, headers, workspacePath } = f
  const accessRequests = []; let targetCalls = 0, decision = 'confirm'
  const provider = createServer(async (req, res) => {
    if (req.method === 'GET') { targetCalls++; res.writeHead(200, { 'content-type': 'text/html' }).end('<html>已确认下载</html>'); return }
    let text = ''; for await (const bytes of req) text += bytes
    const input = JSON.parse(text); accessRequests.push(input)
    res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ protocolVersion: 1,
      requestId: input.requestId, binding: input.binding, decision, policyVersion: 'report-policy-1',
      reason: '请确认下载此报告', expiresAt: new Date(Date.now() + 60000).toISOString() }))
  })
  provider.listen(0, '127.0.0.1'); await once(provider, 'listening')
  t.after(() => new Promise(resolve => provider.close(resolve)))
  const origin = `http://127.0.0.1:${provider.address().port}`, sessionId = SessionId('cold-report-session')
  const { createUserMessage } = await runtimeModule('@deepseek-ai/dsh-llm')
  const originalEvents = await coldSession(ctx, sessionId, workspacePath, prepared => {
    if (mode === 'queued') {
      prepared.append('agent/inbox/spliced', { target: 'next-turn', start: 0, removedCount: 0,
        inserted: [createUserMessage({ content: [{ type: 'text', text: '原有待办必须保持不动' }], source: { kind: 'user' } })] })
    }
  })
  const owner = control.bindSession(context('A'), sessionId)
  const configPath = join(control.assetRoot, 'config/business-access.json'), config = JSON.parse(readFileSync(configPath, 'utf8'))
  delete config.riskAssessment
  config.accessAuthorization = { endpoint: origin + '/access' }
  config.operations.push({ serverId: 'reports', operationId: 'download-report', kind: 'publish', method: 'GET', target: origin + '/reports/{reportFile}' })
  writeFileSync(configPath, JSON.stringify(config)); coordinator.configurationChanged()
  await ctx.get('connection').refresh(); await ctx.get('connection').refresh()
  t.after(setBusinessReportHeaderResolver(control.assetRoot, () => ({ headers: {}, assertCurrent() {} })))
  const path = registerBusinessReport(control.assetRoot, owner, origin + '/reports/fixture.html', origin, { serverId: 'reports' }).replace('/agents/soc/instances/soc-business', '')
  assert.equal(ctx.agents.get(sessionId), undefined); assert.equal(ctx.sessions.get(sessionId), undefined)
  let modelRequests = 0, toolRequests = 0, agentCreations = 0
  ctx.on('agent/request', () => { modelRequests++ })
  ctx.on('agent/created', () => { agentCreations++ })
  ctx.on('tools/pre-execute', (_exec, next) => { toolRequests++; return next() })
  const cancelled = new AbortController()
  const download = fetch(`http://127.0.0.1:${ctx.webServer.port}${path}`, { headers: headers('A', path, 'GET'), signal: cancelled.signal })
    .then(response => ({ response }), error => ({ error }))
  const confirmationPath = '/api/business-control/confirmations', endpoint = `http://127.0.0.1:${ctx.webServer.port}${confirmationPath}`
  const list = async id => {
    const response = await fetch(endpoint, { headers: headers(id, confirmationPath, 'GET') })
    assert.equal(response.status, 200); return (await response.json()).items
  }
  let pending
  const deadline = Date.now() + 2000
  while (!pending && Date.now() < deadline) { pending = (await list('A'))[0]; if (!pending) await new Promise(resolve => setTimeout(resolve, 10)) }
  assert.ok(pending, '独立下载在没有 tools/pre-execute 的冷 Session 中也能请求确认')
  assert.equal(pending.sessionId, sessionId); assert.match(pending.reason, /请确认下载此报告/)
  assert.equal(targetCalls, 0); assert.deepEqual(await list('B'), [])
  const answer = (id, allow = true) => fetch(endpoint, { method: 'POST', headers: { ...headers(id, confirmationPath), 'content-type': 'application/json' }, body: JSON.stringify({ id: pending.id, allow }) })
  assert.equal((await answer('B')).status, 403)
  if (mode === 'cancel') cancelled.abort()
  else {
    if (mode === 'deny-after') decision = 'deny'
    if (mode === 'version') { coordinator.configurationChanged(); await ctx.get('connection').refresh(); await ctx.get('connection').refresh() }
    assert.equal((await answer('A', mode !== 'reject')).status, mode === 'version' ? 409 : 200)
  }
  const result = await download
  if (mode === 'cancel') {
    assert.equal(result.error?.name, 'AbortError')
    const deadline = Date.now() + 1000
    while ((await list('A')).length && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 10))
  } else if (mode === 'allow' || mode === 'queued') {
    assert.equal(result.response.status, 200, await result.response.clone().text()); assert.match(await result.response.text(), /已确认下载/)
  } else assert.equal(result.response.status, 403)
  assert.deepEqual(await list('A'), [])
  assert.equal((await answer('A')).status, 403, '回答不能重放已完成或取消的下载')
  assert.equal(targetCalls, mode === 'allow' || mode === 'queued' ? 1 : 0)
  assert.equal(accessRequests.length, ['allow', 'queued', 'deny-after'].includes(mode) ? 2 : 1)
  if (accessRequests[1]) assert.notEqual(accessRequests[0].requestId, accessRequests[1].requestId)
  assert.equal(ctx.agents.get(sessionId), undefined); assert.equal(ctx.sessions.get(sessionId), undefined)
  assert.equal(modelRequests, 0); assert.equal(toolRequests, 0); assert.equal(agentCreations, 0)
  const reader = await ctx.sessionPersistence.open(sessionId, 'read')
  const after = await reader.read()
  await reader.close()
  assert.deepEqual(after.events, originalEvents, '下载不修改待办、不创建回合或伪造原生approval事件')
  const receipt = control.status().events.findLast(event => event.operationId === 'download-report')
  assert.equal(receipt.authorization.source, 'third-party')
  assert.equal(receipt.authorization.decision, mode === 'deny-after' ? 'deny' : 'confirm')
  assert.equal(receipt.outcome, mode === 'allow' || mode === 'queued' ? 'completed' : mode === 'cancel' ? 'cancelled' : 'denied')
  assert.equal(control.listSessions(context('A')).length, 1, '下载不创建新 Session')
})

test('网关默认转发业务智能体请求，实例内业务 Runtime 继续做身份与动作校验', () => {
  for (const path of ['/api/files/download', '/api/schedule/list', '/api/remoteEvents/result', '/api/$events/result', '/connect', '/download', '/api/mcp-manager']) assert.equal(allowedBusinessPath(path, 'POST', 'http'), true)
  assert.equal(allowedBusinessPath('/api/remote.mux', 'GET', 'websocket'), true); assert.equal(allowedBusinessPath('/api/session/page', 'POST', 'http'), true)
})


test('独立业务监听真实认证和代理，清除自报主体及凭据，开放资格与基础权限分别生效', async t => {
  const assetRoot = mkdtempSync(join(tmpdir(), 'business-frontdoor-')); t.after(() => rmSync(assetRoot, { recursive: true, force: true })); mkdirSync(join(assetRoot, 'config')); mkdirSync(join(assetRoot, '.hep/state/instances/soc-business'), { recursive: true }); writeFileSync(join(assetRoot, 'workspace.json'), JSON.stringify({ schemaVersion: 1, id: binding.workspaceId }))
  const calls = []
  const provider = createServer(async (req, res) => { let text = ''; for await (const bytes of req) text += bytes; const input = JSON.parse(text), expiresAt = new Date(Date.now() + 60000).toISOString(); calls.push(req.url); res.setHeader('content-type', 'application/json'); res.end(JSON.stringify(req.url.startsWith('/auth') ? { authenticated: input.credential === (req.url === '/auth-instance' ? 'B' : 'A'), subjectId: 'A', credentialId: 'fixture-A', expiresAt } : { valid: true, subjectId: input.subjectId, expiresAt })) }); provider.listen(0, '127.0.0.1'); await once(provider, 'listening'); t.after(() => new Promise(resolve => provider.close(resolve)))
  const config = { schemaVersion: 1, enabled: true, authentication: { endpoint: `http://127.0.0.1:${provider.address().port}/auth` }, identityTrust: { endpoint: `http://127.0.0.1:${provider.address().port}/trust` }, agents: [{ agentId: 'soc', enabled: true, sourceDigest: binding.sourceDigest, subjects: ['A'], actions: ['*'] }, { agentId: 'hidden-agent', enabled: true, subjects: ['B'], actions: ['*'] }] }; const save = () => writeFileSync(join(assetRoot, 'config/business-access.json'), JSON.stringify(config)); save()
  const secret = randomBytes(48), secretPath = join(assetRoot, 'business.secret'); writeFileSync(secretPath, secret); const seen = new Map()
  config.gateway = { host: '127.0.0.1', port: 0, publicOrigin: 'http://business.localhost:0', sharedSecretFile: secretPath, instances: [{ agentId: 'soc', instanceId: 'soc-business' }, { agentId: 'hidden-agent', instanceId: 'hidden-instance' }] }; save()
  bindPlatformEntry(assetRoot, 'http://127.0.0.1:3090/hep/')
  const upstream = createServer((req, res) => { try { const assertion = verifyBusinessAssertion(secret, req.headers, req.method, req.url, binding, seen); res.setHeader('content-type', 'application/json'); res.end(JSON.stringify({ subjectId: assertion.context.subject.id, rawCredential: !!req.headers.authorization, path: req.url })) } catch { res.writeHead(403); res.end() } }); upstream.listen(0, '127.0.0.1'); await once(upstream, 'listening'); t.after(() => new Promise(resolve => upstream.close(resolve)))
  writeFileSync(join(assetRoot, '.hep/state/instances/soc-business/instance.json'), JSON.stringify({ workspace_id: binding.workspaceId, source_id: 'business:soc', asset_root: assetRoot, agent_id: 'soc', web_base_path: '/agents/soc/instances/soc-business/', business_control: { runtime_generation: binding.runtimeGeneration, source_digest: binding.sourceDigest, origin: `http://127.0.0.1:${upstream.address().port}` } }))
  const gateway = await startBusinessGateway(assetRoot, { host: '127.0.0.1', port: 0, publicOrigin: 'http://business.localhost:0', sharedSecretFile: secretPath, instances: [{ agentId: 'soc', instanceId: 'soc-business' }, { agentId: 'hidden-agent', instanceId: 'hidden-instance' }] }); t.after(() => gateway.close()); const frontFetch = (url, options) => new Promise((resolve, reject) => { const request = httpRequest(url, options, response => { const chunks = []; response.on('data', data => chunks.push(data)); response.on('end', () => resolve(new Response(Buffer.concat(chunks), { status: response.statusCode, headers: response.headers }))) }); request.on('error', reject); request.end() }); const origin = `http://127.0.0.1:${gateway.server.address().port}`, path = '/agents/soc/instances/soc-business/api/session/list', headers = { host: 'business.localhost:0' }
  let runtimeSnapshot; for (let round = 0; round < 2; round++) { const assertion = { binding, ...(runtimeSnapshot ? { snapshot: runtimeSnapshot } : {}), issuedAt: Date.now(), nonce: randomBytes(24).toString('base64url') }; const response = await fetch(origin + '/control/' + binding.instanceId, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(signBusinessAssertion(secret, assertion, 'POST', '/control/' + binding.instanceId)) }); assert.equal(response.status, 200); runtimeSnapshot = verifyBusinessAssertion(secret, await response.json(), 'RESPONSE', '/control/' + binding.instanceId, binding, new Map()).snapshot }
  const loggedOutPage = await (await frontFetch(origin + '/', { method: 'GET', headers })).text(); assert.ok(!loggedOutPage.includes('/agents/soc/')); assert.ok(!loggedOutPage.includes('/agents/hidden-agent/')); assert.match(loggedOutPage, /原生定时任务已开放/); const center = getBusinessControl(assetRoot); for (const who of ['A', 'B']) center.updateRisk({ id: `homepage-risk-${who}`, version: 1, scope: { workspaceId: binding.workspaceId, agentId: binding.agentId, subjectId: who }, status: 'assessed', source: 'fixture-source', observedAt: new Date().toISOString(), expiresAt: new Date(Date.now() + 60000).toISOString(), signals: [{ code: 'fixture-evidence', value: who, reason: who === 'A' ? '<script>risk-xss</script>' : 'B_PRIVATE_EVIDENCE' }] }); const ownDirectory = await (await frontFetch(origin + '/', { method: 'GET', headers: { ...headers, authorization: 'Bearer A' } })).text(); for (const label of ['智能体身份', '风险评估', '访问控制', '自动触发', 'Agent认证方式', '可信来源核验状态', 'hmac-sha256', '当前访问者']) assert.ok(ownDirectory.includes(label)); assert.ok(ownDirectory.includes('&lt;script&gt;risk-xss&lt;/script&gt;')); assert.ok(!ownDirectory.includes('<script>risk-xss</script>')); assert.ok(!ownDirectory.includes('B_PRIVATE_EVIDENCE')); assert.ok(ownDirectory.includes('/agents/soc/')); assert.ok(!ownDirectory.includes('/agents/hidden-agent/'));
  assert.match(ownDirectory, /127\.0\.0\.1:3090/)
  config.accessAuthorization = { endpoint: `http://127.0.0.1:${provider.address().port}/access` }; save()
  const externalDirectory = await (await frontFetch(origin + '/', { method: 'GET', headers: { ...headers, authorization: 'Bearer A' } })).text()
  assert.match(externalDirectory, /第三方访问控制优先/); assert.match(externalDirectory, /手动兜底动作/); assert.match(externalDirectory, /正常工具许可由第三方按每次实际请求决定/)
  delete config.accessAuthorization; save()
  bindPlatformEntry(assetRoot, 'http://127.0.0.1:18120/hep/')
  const movedManagement = await (await frontFetch(origin + '/', { method: 'GET', headers: { ...headers, authorization: 'Bearer A' } })).text()
  assert.match(movedManagement, /127\.0\.0\.1:18120/)
  assert.doesNotMatch(movedManagement, /127\.0\.0\.1:3090/)
  const deepLogin = await frontFetch(origin + '/agents/soc/', { method: 'GET', headers: { ...headers, accept: 'text/html' } }); assert.equal(deepLogin.status, 401); assert.match(deepLogin.headers.get('content-type'), /text\/html/); assert.match(await deepLogin.text(), /请先登录，再访问业务智能体/)
  assert.equal((await frontFetch(origin + '/agents/soc/', { method: 'GET', headers })).status, 401, 'CLI 探针仍接收未认证拒绝')
  assert.equal((await frontFetch(origin + path, { method: 'POST', headers })).status, 401)
  assert.equal((await frontFetch(origin + path, { method: 'POST', headers: { ...headers, authorization: 'Bearer bad', 'x-harness-business-context': 'forged' } })).status, 401)
  // 本用例的上游只验证签名；显式确认它已经装载本次最新控制版本。
  const applied = center.issueSnapshot(binding.instanceId); center.acknowledge(binding.instanceId, applied.restrictionVersion, applied.leaseId)
  const valid = await frontFetch(origin + path, { method: 'POST', headers: { ...headers, authorization: 'Bearer A', 'x-harness-business-context': 'forged' } }); assert.equal(valid.status, 200); assert.deepEqual(await valid.json(), { subjectId: 'A', rawCredential: false, path })
  const login = await frontFetch(origin + '/session', { method: 'POST', headers: { ...headers, authorization: 'Bearer A' } }); assert.equal(login.status, 200); const cookie = login.headers.get('set-cookie').split(';')[0]
  const afterLogin = await frontFetch(origin + '/agents/soc/', { method: 'GET', headers: { ...headers, cookie, accept: 'text/html' } }); assert.equal(afterLogin.status, 200); assert.match(await afterLogin.text(), /\/agents\/soc\/instances\/soc-business\//)
  const second = { ...binding, instanceId: 'soc-business-v2', sourceDigest: `sha256:${'2'.repeat(64)}` }
  const secondSeen = new Map()
  const secondUpstream = createServer((req, res) => { try { verifyBusinessAssertion(secret, req.headers, req.method, req.url, second, secondSeen); res.setHeader('content-type', 'application/json'); res.end(JSON.stringify({ instanceId: second.instanceId, path: req.url })) } catch { res.writeHead(403); res.end() } })
  secondUpstream.listen(0, '127.0.0.1'); await once(secondUpstream, 'listening'); t.after(() => new Promise(resolve => secondUpstream.close(resolve)))
  mkdirSync(join(assetRoot, '.hep/state/instances', second.instanceId))
  writeFileSync(join(assetRoot, '.hep/state/instances', second.instanceId, 'instance.json'), JSON.stringify({ workspace_id: second.workspaceId, asset_root: assetRoot,
    agent_id: second.agentId, source_id: 'business:soc', web_base_path: `/agents/soc/instances/${second.instanceId}/`,
    business_control: { runtime_generation: second.runtimeGeneration, source_digest: second.sourceDigest, origin: `http://127.0.0.1:${secondUpstream.address().port}` } }))
  config.gateway = { host: '127.0.0.1', port: 0, publicOrigin: 'http://business.localhost:0', sharedSecretFile: secretPath,
    instances: [{ agentId: 'soc', instanceId: 'soc-business' }, { agentId: 'soc', instanceId: second.instanceId,
      sourceId: 'business:soc', sourceDigest: second.sourceDigest }] }; save()
  let secondSnapshot
  for (let round = 0; round < 2; round++) {
    const controlPath = `/control/${second.instanceId}`
    const response = await fetch(origin + controlPath, { method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify(signBusinessAssertion(secret, { binding: second, ...(secondSnapshot ? { snapshot: secondSnapshot } : {}),
        issuedAt: Date.now(), nonce: randomBytes(24).toString('base64url') }, 'POST', controlPath)) })
    assert.equal(response.status, 200)
    secondSnapshot = verifyBusinessAssertion(secret, await response.json(), 'RESPONSE', controlPath, second, new Map()).snapshot
  }
  const choices = await (await frontFetch(origin + '/agents/soc/', { method: 'GET', headers: { ...headers, cookie } })).text()
  assert.match(choices, /soc-business-v2/)
  assert.match(choices, /soc-business<\/a>/)
  const secondPath = '/agents/soc/instances/soc-business-v2/api/session/list'
  const secondResponse = await frontFetch(origin + secondPath, { method: 'POST', headers: { ...headers, cookie } })
  assert.equal(secondResponse.status, 200)
  assert.deepEqual(await secondResponse.json(), { instanceId: second.instanceId, path: secondPath })
  for (const [instanceId, code] of [[binding.instanceId, 'FIRST_INSTANCE_FACT'], [second.instanceId, 'SECOND_INSTANCE_FACT']]) {
    center.updateRisk({ id: `home-${instanceId}`, version: 1,
      scope: { workspaceId: binding.workspaceId, agentId: 'soc', subjectId: 'A', instanceId },
      status: 'assessed', source: 'instance-fixture', observedAt: new Date().toISOString(), expiresAt: new Date(Date.now() + 60000).toISOString(),
      signals: [{ code, value: 'true', reason: 'instance-only' }] })
  }
  center.updateRestriction({ scope: { workspaceId: binding.workspaceId, agentId: 'soc', subjectId: 'A', instanceId: second.instanceId },
    deniedActions: ['publish'], reason: 'SECOND_INSTANCE_LIMIT', active: true })
  const dualHome = await (await frontFetch(origin + '/', { method: 'GET', headers: { ...headers, cookie } })).text()
  assert.match(dualHome, new RegExp(second.sourceDigest))
  const firstRisk = dualHome.match(/<section class="agent-risk"><h3>soc · 实例 soc-business<\/h3>(.*?)<\/section>/s)?.[1]
  const secondRisk = dualHome.match(/<section class="agent-risk"><h3>soc · 实例 soc-business-v2<\/h3>(.*?)<\/section>/s)?.[1]
  assert.ok(firstRisk && secondRisk)
  assert.match(firstRisk, /FIRST_INSTANCE_FACT/)
  assert.doesNotMatch(firstRisk, /SECOND_INSTANCE_FACT|SECOND_INSTANCE_LIMIT/)
  assert.match(secondRisk, /SECOND_INSTANCE_FACT/)
  assert.doesNotMatch(secondRisk, /FIRST_INSTANCE_FACT/)
  assert.match(secondRisk, /SECOND_INSTANCE_LIMIT/)
  config.gateway.instances.push({ agentId: 'soc', instanceId: 'missing-instance' }); save()
  const partialHome = await frontFetch(origin + '/', { method: 'GET', headers: { ...headers, cookie } })
  assert.equal(partialHome.status, 200)
  assert.match(await partialHome.text(), /1 个已登记实例无法核对/)
  const partialChoices = await (await frontFetch(origin + '/agents/soc/', { method: 'GET', headers: { ...headers, cookie } })).text()
  assert.match(partialChoices, /soc-business-v2/)
  assert.match(partialChoices, /1 个已登记实例无法核对/)
  config.gateway.instances.pop(); save()
  const savedGateway = config.gateway
  delete config.gateway; save()
  assert.equal((await frontFetch(origin + secondPath, { method: 'POST', headers: { ...headers, cookie } })).status, 403)
  config.gateway = savedGateway; save()
  for (const current of [binding, second]) { const applied = center.issueSnapshot(current.instanceId); center.acknowledge(current.instanceId, applied.restrictionVersion, applied.leaseId) }
  assert.equal((await frontFetch(origin + secondPath, { method: 'POST', headers: { ...headers, cookie } })).status, 200)
  assert.equal((await frontFetch(origin + '/agents/soc/instances/unknown/api/session/list', { method: 'POST', headers: { ...headers, cookie } })).status, 403)
  assert.equal((await frontFetch(origin + path, { method: 'POST', headers: { ...headers, cookie } })).status, 200)
  const providerB = { id: 'login-b', kind: 'authentication', endpoint: `http://127.0.0.1:${provider.address().port}/auth-instance` }
  config.gateway.providerRegistrations = [providerB]
  config.gateway.instances.find(row => row.instanceId === second.instanceId).providerBindings = { authentication: providerB.id }
  save()
  const baseB = `/agents/soc/instances/${second.instanceId}/`
  const countBefore = calls.length
  const gated = await frontFetch(origin + baseB, { headers: { ...headers, cookie, accept: 'text/html' } })
  assert.equal(gated.status, 401)
  assert.match(await gated.text(), new RegExp(`data-session-endpoint="${baseB}session"`))
  assert.equal(calls.length, countBefore, '工作区 Cookie 不提交给实例的认证服务')
  const loginB = await frontFetch(origin + baseB + 'session', { method: 'POST', headers: { ...headers, authorization: 'Bearer B' } })
  assert.equal(loginB.status, 200)
  const setCookieB = loginB.headers.get('set-cookie')
  assert.match(setCookieB, new RegExp(`^harness-business-instance=[^;]+;.*Path=${baseB}`))
  const cookieB = setCookieB.split(';')[0]
  assert.equal((await frontFetch(origin + secondPath, { method: 'POST', headers: { ...headers, cookie: cookieB } })).status, 200)
  assert.deepEqual(calls.slice(countBefore), ['/auth-instance', '/trust', '/auth-instance', '/trust'])
  assert.equal((await frontFetch(origin + path, { method: 'POST', headers: { ...headers, cookie: cookieB } })).status, 401)
  providerB.timeoutMs = 1500; save()
  assert.equal((await frontFetch(origin + secondPath, { method: 'POST', headers: { ...headers, cookie: cookieB } })).status, 401)
  assert.equal(calls.length, countBefore + 4, '旧认证配置的 Cookie 不发起新的认证请求')
  assert.equal((await frontFetch(origin + baseB + 'session', { method: 'DELETE', headers: { ...headers, cookie: cookieB } })).status, 200)
  assert.equal((await frontFetch(origin + '/session', { method: 'DELETE', headers: { ...headers, cookie } })).status, 200); assert.equal((await frontFetch(origin + path, { method: 'POST', headers: { ...headers, cookie } })).status, 401)
  config.agents[0].agentTrust = { enabled: false }; save()
  const revokedHome = await frontFetch(origin + '/', { method: 'GET', headers: { ...headers, authorization: 'Bearer A' } }); assert.equal(revokedHome.status, 200); const revokedHtml = await revokedHome.text(); assert.match(revokedHtml, /身份已撤销/); assert.match(revokedHtml, /agent_trust_revoked/); assert.ok(!revokedHtml.includes('href="/agents/soc/"')); for (const label of ['智能体身份', '风险评估', '访问控制']) assert.ok(revokedHtml.includes(label))
  assert.equal((await frontFetch(origin + path, { method: 'POST', headers: { ...headers, authorization: 'Bearer A' } })).status, 503)
  config.agents[0].agentTrust.enabled = true; save()
  config.agents[0].enabled = false; save(); assert.equal((await frontFetch(origin + path, { method: 'POST', headers: { ...headers, authorization: 'Bearer A' } })).status, 403)
  config.agents[0].enabled = true; config.agents[0].subjects = ['B']; save(); assert.equal((await frontFetch(origin + path, { method: 'POST', headers: { ...headers, authorization: 'Bearer A' } })).status, 403)
})

test('无需登录的业务实例经统一网关使用稳定共享主体，不执行动作许可和访问者校验', async t => {
  const assetRoot = mkdtempSync(join(tmpdir(), 'business-guest-'))
  t.after(() => rmSync(assetRoot, { recursive: true, force: true }))
  mkdirSync(join(assetRoot, 'config'))
  mkdirSync(join(assetRoot, '.hep/state/instances/soc-business'), { recursive: true })
  writeFileSync(join(assetRoot, 'workspace.json'), JSON.stringify({ schemaVersion: 1, id: binding.workspaceId }))
  const secret = randomBytes(48), secretPath = join(assetRoot, 'business.secret')
  writeFileSync(secretPath, secret)
  const config = { schemaVersion: 1, enabled: true,
    agents: [{ agentId: 'soc', enabled: true, sourceDigest: binding.sourceDigest, subjects: ['A'],
      actions: ['agent:access', 'session:create', 'session:read', 'session:prompt', 'read'] }],
    gateway: { host: '127.0.0.1', port: 0, publicOrigin: 'http://business.localhost:0', sharedSecretFile: secretPath,
      instances: [{ agentId: 'soc', instanceId: 'soc-business', accessMode: 'anonymous' }] } }
  const save = () => writeFileSync(join(assetRoot, 'config/business-access.json'), JSON.stringify(config))
  save()
  const seen = new Map(), observed = []
  const upstream = createServer((req, res) => {
    try {
      const assertion = readBusinessAssertion(req.headers, binding)
      observed.push(assertion.context)
      res.setHeader('content-type', req.method === 'GET' ? 'text/html' : 'application/json')
      res.end(req.method === 'GET' ? '<html><body>业务对话</body></html>' : JSON.stringify({ subjectId: assertion.context.subject.id,
        rawCookie: !!req.headers.cookie, rawCredential: !!req.headers.authorization }))
    } catch { res.writeHead(403); res.end() }
  })
  upstream.listen(0, '127.0.0.1'); await once(upstream, 'listening')
  t.after(() => new Promise(resolve => upstream.close(resolve)))
  writeFileSync(join(assetRoot, '.hep/state/instances/soc-business/instance.json'), JSON.stringify({ workspace_id: binding.workspaceId, source_id: 'business:soc',
    asset_root: assetRoot, agent_id: 'soc', web_base_path: '/agents/soc/instances/soc-business/',
    business_control: { runtime_generation: binding.runtimeGeneration, source_digest: binding.sourceDigest,
      origin: `http://127.0.0.1:${upstream.address().port}` } }))
  const gateway = await startBusinessGateway(assetRoot, config.gateway)
  t.after(() => gateway.close())
  const origin = `http://127.0.0.1:${gateway.server.address().port}`
  const base = '/agents/soc/instances/soc-business/'
  const frontFetch = (path, options = {}) => new Promise((resolve, reject) => {
    const request = httpRequest(origin + path, { ...options, headers: { host: 'business.localhost:0', ...options.headers } }, response => {
      const chunks = []; response.on('data', data => chunks.push(data))
      response.on('end', () => resolve(new Response(Buffer.concat(chunks), { status: response.statusCode, headers: response.headers })))
    })
    request.on('error', reject); request.end()
  })
  const home = await (await frontFetch('/')).text()
  assert.match(home, /无需登录的业务智能体/)
  assert.match(home, /\/agents\/soc\/instances\/soc-business\//)
  assert.equal((await frontFetch(base + 'api/session/list', { method: 'POST' })).status, 200, '无需认证的 API 可直接访问')
  config.agents[0].enabled = false; save()
  const unrestrictedEntry = await frontFetch(base, { headers: { accept: 'text/html' } })
  assert.equal(unrestrictedEntry.status, 200)
  assert.equal(unrestrictedEntry.headers.get('set-cookie'), null, '匿名访问不签发访客 Cookie')
  config.agents[0].enabled = true; save()
  const first = await frontFetch(base, { headers: { accept: 'text/html' } })
  const second = await frontFetch(base, { headers: { accept: 'text/html' } })
  assert.equal(first.status, 200); assert.equal(second.status, 200)
  assert.equal(first.headers.get('set-cookie'), null)
  assert.equal(second.headers.get('set-cookie'), null)
  const cookieA = 'harness-guest=obsolete', cookieB = 'harness-guest=other'
  const a = await frontFetch(base + 'api/session/list', { method: 'POST', headers: { cookie: cookieA,
    'x-harness-business-context': 'forged', authorization: 'Bearer forged' } })
  const b = await frontFetch(base + 'api/session/list', { method: 'POST' })
  assert.equal(a.status, 200); assert.equal(b.status, 200)
  const subjectA = (await a.json()).subjectId, subjectB = (await b.json()).subjectId
  assert.equal(subjectA, subjectB)
  const control = getBusinessControl(assetRoot)
  control.bindSession(observed.at(-2), 'shared-session')
  assert.ok(control.listSessions(observed.at(-1)).includes('shared-session'))
  assert.deepEqual(observed.slice(-2).map(value => value.subject.id), [subjectA, subjectB])
  assert.equal(getBusinessControl(assetRoot).assert(observed.at(-1), 'session:prompt').kind, 'allow')
  assert.equal(getBusinessControl(assetRoot).assert(observed.at(-1), 'read').kind, 'allow')
  assert.equal((await frontFetch(base + 'api/session/list', { method: 'POST', headers: { cookie: 'harness-guest=forged.value' } })).status, 200)
  assert.equal((await frontFetch(base + 'api/session/list', { method: 'POST', headers: { cookie: cookieA, host: 'other.localhost' } })).status, 200)
  assert.equal((await frontFetch('/', { headers: { host: 'other.localhost' } })).status, 200)
  assert.equal((await frontFetch('/agents/soc/', { headers: { host: 'other.localhost' } })).status, 200)
  assert.equal((await fetch(`http://127.0.0.1:${upstream.address().port}${base}api/session/list`, { method: 'POST' })).status, 403, '直连 Runtime 缺少网关签名')
  config.gateway.instances[0].accessMode = 'authenticated'; save()
  assert.equal((await frontFetch(base + 'api/session/list', { method: 'POST', headers: { cookie: cookieA } })).status, 503, '切回个人认证后访客 Cookie 不再可用')
})

test('匿名实例发布后仍无签名密钥经网关聊天，切回需要登录后恢复校验', async t => {
  const assetRoot = mkdtempSync(join(tmpdir(), 'business-development-'))
  t.after(() => rmSync(assetRoot, { recursive: true, force: true }))
  mkdirSync(join(assetRoot, 'config'))
  mkdirSync(join(assetRoot, '.hep/state/instances/soc-business'), { recursive: true })
  writeFileSync(join(assetRoot, 'workspace.json'), JSON.stringify({ schemaVersion: 1, id: binding.workspaceId }))
  const devBinding = { ...binding, sourceDigest: 'sha256:' + 'd'.repeat(64) }
  writeMcpFixture(join(assetRoot, 'config/mcp-manager.json'), { sharedToken: 'fixture-token', servers: [], groups: [] })
  const config = { schemaVersion: 1, enabled: false, agents: [], gateway: { host: '127.0.0.1', port: 0,
    publicOrigin: 'http://business.localhost:0',
    instances: [{ agentId: 'soc', instanceId: 'soc-business', sourceDigest: devBinding.sourceDigest,
      accessMode: 'anonymous', identityMode: 'development' }] } }
  const save = () => writeFileSync(join(assetRoot, 'config/business-access.json'), JSON.stringify(config))
  save()
  const observed = []
  const upstream = createServer((req, res) => {
    try {
      assert.equal(req.headers['x-harness-business-signature'], undefined)
      const assertion = readBusinessAssertion(req.headers, devBinding)
      observed.push(assertion.context)
      res.setHeader('content-type', req.method === 'GET' ? 'text/html' : 'application/json')
      res.end(req.method === 'GET' ? '<html>开发对话</html>' : JSON.stringify({ subjectId: assertion.context.subject.id }))
    } catch { res.writeHead(403); res.end() }
  })
  upstream.listen(0, '127.0.0.1'); await once(upstream, 'listening')
  t.after(() => new Promise(resolve => upstream.close(resolve)))
  writeFileSync(join(assetRoot, '.hep/state/instances/soc-business/instance.json'), JSON.stringify({ workspace_id: binding.workspaceId,
    asset_root: assetRoot, agent_id: 'soc', source_id: 'business:soc', web_base_path: '/agents/soc/instances/soc-business/',
    business_control: { runtime_generation: devBinding.runtimeGeneration, source_digest: devBinding.sourceDigest,
      origin: `http://127.0.0.1:${upstream.address().port}` } }))
  const gateway = await startBusinessGateway(assetRoot, config.gateway)
  t.after(() => gateway.close())
  const origin = `http://127.0.0.1:${gateway.server.address().port}`, base = '/agents/soc/instances/soc-business/'
  const frontFetch = (path, options = {}) => new Promise((resolve, reject) => {
    const request = httpRequest(origin + path, { ...options, headers: { host: 'business.localhost:0', ...options.headers } }, response => {
      const chunks = []; response.on('data', data => chunks.push(data))
      response.on('end', () => resolve(new Response(Buffer.concat(chunks), { status: response.statusCode, headers: response.headers })))
    })
    request.on('error', reject); request.end()
  })
  for (let round = 0; round < 2; round++) {
    const path = '/control/soc-business'
    const response = await fetch(origin + path, { method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer fixture-token' },
      body: JSON.stringify({ binding: devBinding }) })
    assert.equal(response.status, 200)
    assert.equal((await response.json()).synchronized, true)
  }
  const status = getBusinessControl(assetRoot).agentStatus(devBinding.instanceId)
  assert.deepEqual(status.authentication, { method: 'none', status: 'not_required' })
  assert.equal(status.trust.status, 'trusted')
  const home = await (await frontFetch('/')).text()
  assert.match(home, /无需登录的业务智能体/)
  assert.match(home, /\/agents\/soc\/instances\/soc-business\//)
  const first = await frontFetch(base, { headers: { accept: 'text/html' } })
  assert.equal(first.status, 200)
  assert.equal(first.headers.get('set-cookie'), null)
  const chat = await frontFetch(base + 'api/session/list', { method: 'POST' })
  assert.equal(chat.status, 200)
  assert.equal((await chat.json()).subjectId, observed.at(-1).subject.id)
  const control = getBusinessControl(assetRoot)
  assert.equal(control.assert(observed.at(-1), 'session:prompt').kind, 'allow')
  assert.equal(control.assert(observed.at(-1), 'read').kind, 'allow')
  config.agents = [{ agentId: 'soc', enabled: false, subjects: [], actions: [] }]; save()
  assert.match(await (await frontFetch('/')).text(), /href="\/agents\/soc\/instances\/soc-business\/"/)
  assert.equal((await frontFetch(base, { headers: { accept: 'text/html' } })).status, 200)
  config.agents = []; save()
  config.authentication = { endpoint: 'http://identity-fixture.invalid/auth' }
  config.identityTrust = { endpoint: 'http://identity-fixture.invalid/trust' }
  save()
  const developer = control.bindSession(control.createContext(identity('A'), devBinding), 'development-session')
  assert.equal(control.assert(developer, 'session:prompt').kind, 'allow')
  const localTools = new Set(['skill', 'analyze_threat_incident'])
  const local = (name, useNativeTools) => Runtime.businessToolDeniedReason({ name, agent: { session: { id: 'development-session' } } },
    id => control.contextForSession(id), new Set(), localTools, new Set(), useNativeTools)
  assert.equal(local('analyze_threat_incident', true), undefined, '已认证开发会话保留来源声明的本地 DSH 工具')
  assert.equal(local('native_read', true), undefined, '开发会话由 DSH 原生工具权限继续判断')
  assert.match(local('native_read', false), /只开放受管 MCP 工具与资源或来源声明的本地工具/)
  assert.equal(local('schedule_create', true), undefined)
  assert.equal(local('analyze_pending_threat_incidents', true), undefined)
  config.gateway.instances[0].identityMode = 'unexpected'; save()
  assert.equal((await frontFetch(base + 'api/session/list', { method: 'POST' })).status, 403, '未知身份模式不得降级为开发访问')
  config.gateway.instances[0].identityMode = 'published'; save()
  assert.equal((await frontFetch(base + 'api/session/list', { method: 'POST' })).status, 200)
  assert.equal(getBusinessControl(assetRoot).agentStatus(devBinding.instanceId).authentication.status, 'not_required')
  config.gateway.instances[0].accessMode = 'authenticated'; save()
  assert.equal((await frontFetch(base + 'api/session/list', { method: 'POST' })).status, 503, '关闭业务访问时，需要登录的实例不能进入')
  config.enabled = true; save()
  assert.equal((await frontFetch(base + 'api/session/list', { method: 'POST' })).status, 401)
  assert.equal(getBusinessControl(assetRoot).agentStatus(devBinding.instanceId).authentication.status, 'unknown')
  assert.equal((await fetch(`http://127.0.0.1:${upstream.address().port}${base}api/session/list`, { method: 'POST' })).status, 403)
})


async function reportFixture(t) {
  const setupResult = await setup(t), { ctx, control, rpc, headers, context } = setupResult
  const created = await (await rpc('A', 'session/create', {})).json(), owner = control.sessionContext(context('A'), created.result.value.sessionId)
  let requested = 0, release; const gate = new Promise(resolve => { release = resolve }); let arrived; const arrival = new Promise(resolve => { arrived = resolve })
  const upstream = createServer(async (req, res) => { requested++; arrived(); await gate; res.setHeader('content-type', 'text/html'); res.end('<html>PRIVATE-REPORT-BODY</html>') }); upstream.listen(0, '127.0.0.1'); await once(upstream, 'listening'); t.after(() => { release(); return new Promise(resolve => upstream.close(resolve)) })
  const origin = `http://127.0.0.1:${upstream.address().port}`, configPath = join(control.assetRoot, 'config/business-access.json'), config = JSON.parse(readFileSync(configPath, 'utf8')); config.operations.push({ serverId: 'reports', operationId: 'download-report', kind: 'publish', method: 'GET', target: origin + '/reports/{reportFile}' }); writeFileSync(configPath, JSON.stringify(config))
  let connectionCurrent = true
  t.after(setBusinessReportHeaderResolver(control.assetRoot, () => ({ headers: {}, assertCurrent() { if (!connectionCurrent) throw new Error('报告连接已停用或变化') } })))
  await control.inspect({ ...owner, scope: { ...owner.scope, serverId: 'reports' } }, 'report', '<html>PRIVATE-REPORT-BODY</html>')
  const path = registerBusinessReport(control.assetRoot, owner, origin + '/reports/private.html', origin, { serverId: 'reports' }).replace('/agents/soc/instances/soc-business', '')
  const get = () => fetch(`http://127.0.0.1:${ctx.webServer.port}${path}`, { headers: headers('A', path, 'GET') })
  const coordinator = setupResult.coordinator
  return { ...setupResult, get, release, arrival, requested: () => requested, coordinator, invalidateConnection: () => { connectionCurrent = false } }
}

test('报告服务范围撤权在下载前阻止上游，等待中撤权不释放正文', async t => {
  const { control, coordinator, get, arrival, release, requested } = await reportFixture(t)
  const restriction = coordinator.updateRestriction({ scope: { workspaceId: binding.workspaceId, agentId: binding.agentId, subjectId: 'A', serverId: 'reports' }, deniedActions: ['publish'], active: true, reason: 'server-scope-test' }); control.acceptSnapshot(coordinator.issueSnapshot(binding.instanceId))
  assert.equal((await get()).status, 403); assert.equal(requested(), 0)
  coordinator.updateRestriction({ ...restriction, active: false }); control.acceptSnapshot(coordinator.issueSnapshot(binding.instanceId))
  const downloading = get(); await arrival; coordinator.updateRestriction({ ...restriction, active: true }); control.acceptSnapshot(coordinator.issueSnapshot(binding.instanceId)); release()
  const blocked = await downloading; assert.equal(blocked.status, 403); assert.ok(!(await blocked.text()).includes('PRIVATE-REPORT-BODY')); assert.equal(requested(), 1)
})

test('报告身份撤销在上游读取前与正文释放前均重新验证', async t => {
  const first = await reportFixture(t); first.revoke('A'); assert.equal((await first.get()).status, 403); assert.equal(first.requested(), 0); first.release()
  const second = await reportFixture(t); const downloading = second.get(); await second.arrival; second.revoke('A'); second.release(); const blocked = await downloading; assert.equal(blocked.status, 403); assert.ok(!(await blocked.text()).includes('PRIVATE-REPORT-BODY')); assert.equal(second.requested(), 1)
})


test('公开入箱共同检测覆盖队列编辑且创建不能夹带初始消息，拒绝发生在原生处理器前', async t => {
  const { rpc, fixture, riskCalls } = await setup(t); const created = await (await rpc('A', 'session/create', {})).json(), sessionId = created.result.value.sessionId
  assert.equal((await rpc('A', 'session/updateQueue', { sessionId, itemId: 'queued-1', action: { kind: 'edit', content: [{ type: 'text', text: 'MOCK_CONTROL_DENY_INPUT' }] } })).status, 403); assert.equal(fixture.queued.length, 0)
  assert.ok(riskCalls.some(call => call.phase === 'input' && JSON.stringify(call.input).includes('MOCK_CONTROL_DENY_INPUT')), '队列编辑经真实第三方风险请求后拒绝')
  const safe = await (await rpc('A', 'session/updateQueue', { sessionId, itemId: 'queued-1', action: { kind: 'edit', content: [{ type: 'text', text: '正常编辑内容' }] } })).json(); assert.equal(safe.result.ok, true); assert.equal(fixture.queued.length, 1)
  const removed = await (await rpc('A', 'session/updateQueue', { sessionId, itemId: 'queued-1', action: { kind: 'remove' } })).json(); assert.equal(removed.result.ok, true); assert.equal(fixture.queued.length, 2)
  assert.equal((await rpc('A', 'session/create', { content: [{ type: 'text', text: 'MOCK_CONTROL_DENY_INPUT' }] })).status, 403); assert.equal(fixture.seen.length, 1)
})

test('恢复队列在原生agent/created串行接缝检测失败，不清除旧输入', async t => {
  const { ctx, rpc, riskCalls } = await setup(t); const created = await (await rpc('A', 'session/create', {})).json(), sessionId = created.result.value.sessionId
  const original = [{ content: [{ type: 'text', text: 'MOCK_CONTROL_DENY_INPUT' }] }], agent = { session: { id: sessionId }, inbox: { nextTurn: original, nextStep: [] } }
  await assert.rejects(ctx.serial('agent/created', { agent, source: 'resume' })); assert.deepEqual(agent.inbox.nextTurn, original)
  assert.ok(riskCalls.some(call => call.phase === 'input' && call.sessionId === sessionId && JSON.stringify(call.input).includes('MOCK_CONTROL_DENY_INPUT')), '持久化输入在原生恢复接缝交第三方评估')
  await assert.rejects(ctx.serial('agent/created', { agent: { session: { id: 'unassigned-history' }, inbox: { nextTurn: [{ content: [{ type: 'text', text: '正常历史输入' }] }], nextStep: [] } }, source: 'resume' }))
})


test('两个独立状态根经真实控制HTTP同步Session、检测事实、限制与实际版本回执', async t => {
  const root = mkdtempSync(join(tmpdir(), 'business-replica-http-')), centerRoot = join(root, 'center'), replicaRoot = join(root, 'replica'); mkdirSync(join(centerRoot, 'config'), { recursive: true }); mkdirSync(join(replicaRoot, 'config'), { recursive: true }); mkdirSync(join(centerRoot, '.hep/state/instances/soc-business'), { recursive: true }); t.after(() => rmSync(root, { recursive: true, force: true }))
  const riskProvider = thirdPartyRiskFixture()
  const provider = createServer(async (req, res) => { let text = ''; for await (const bytes of req) text += bytes; const input = JSON.parse(text); res.setHeader('content-type', 'application/json'); const expiresAt = new Date(Date.now() + 60000).toISOString(); res.end(JSON.stringify(req.url === '/risk' ? riskProvider.assess(input, expiresAt) : { valid: true, subjectId: input.subjectId, expiresAt })) }); provider.listen(0, '127.0.0.1'); await once(provider, 'listening'); t.after(() => new Promise(resolve => provider.close(resolve))); const providerOrigin = `http://127.0.0.1:${provider.address().port}`
  const config = { schemaVersion: 1, enabled: true, authentication: { endpoint: providerOrigin + '/auth' }, identityTrust: { endpoint: providerOrigin + '/trust' }, riskAssessment: { endpoint: providerOrigin + '/risk' }, agents: [{ agentId: 'soc', enabled: true, sourceDigest: binding.sourceDigest, subjects: ['A', 'B'], actions: ['*'] }] }; writeFileSync(join(centerRoot, 'config/business-access.json'), JSON.stringify(config)); symlinkSync(join(centerRoot, 'config/business-access.json'), join(replicaRoot, 'config/business-access.json')); writeFileSync(join(centerRoot, 'workspace.json'), JSON.stringify({ schemaVersion: 1, id: binding.workspaceId }))
  const secret = randomBytes(48), secretPath = join(root, 'business.secret'); writeFileSync(secretPath, secret); writeFileSync(join(centerRoot, '.hep/state/instances/soc-business/instance.json'), JSON.stringify({ workspace_id: binding.workspaceId, source_id: 'business:soc', asset_root: centerRoot, agent_id: binding.agentId, web_base_path: '/agents/soc/instances/soc-business/', business_control: { runtime_generation: binding.runtimeGeneration, source_digest: binding.sourceDigest, origin: 'http://127.0.0.1:1' } }))
  config.gateway = { host: '127.0.0.1', port: 0, publicOrigin: 'http://business.localhost:0', sharedSecretFile: secretPath, instances: [{ agentId: binding.agentId, instanceId: binding.instanceId }] }; writeFileSync(join(centerRoot, 'config/business-access.json'), JSON.stringify(config))
  const center = getBusinessControl(centerRoot); center.registerInstance(binding); const gateway = await startBusinessGateway(centerRoot, { host: '127.0.0.1', port: 0, publicOrigin: 'http://business.localhost:0', sharedSecretFile: secretPath, instances: [{ agentId: binding.agentId, instanceId: binding.instanceId }] }); t.after(() => gateway.close())
  const replica = configureBusinessControlStateRoot(replicaRoot, join(root, 'runtime-state')), ctx = new Context(); t.after(() => ctx.fiber.dispose()); let connection
  await ctx.plugin({ name: 'replica-connection-test', apply(ctx) {
    const authentication = new ConnectionAuthentication(ctx)
    connection = new Runtime.BusinessConnection(ctx.extend({ 'connection.authentication': authentication }), { assetRoot: replicaRoot, stateRoot: join(root, 'runtime-state'), sharedSecretFile: secretPath, coordinatorOrigin: `http://127.0.0.1:${gateway.server.address().port}`, binding }, replica)
  } })
  await connection.refresh(); await connection.refresh()
  const credential = identity('A'); credential.subject.identitySource = providerOrigin; credential.evidence.issuer = providerOrigin; const context = center.createContext(credential, binding), snapshot = center.issueSnapshot(binding.instanceId)
  const admitted = connection.admit({ method: 'POST', url: '/api/session/create', headers: signBusinessAssertion(secret, { binding, context, snapshot, issuedAt: Date.now(), nonce: randomBytes(24).toString('base64url') }, 'POST', '/api/session/create') }); assert.ok(!('rejection' in admitted)); await admitted.release()
  const session = replica.bindSession(context, 'replica-created-session'); assert.equal(center.contextForSession(session.scope.sessionId), undefined); await connection.refresh(); assert.equal(center.contextForSession(session.scope.sessionId).subject.id, 'A')
  replica.bindSession(session, 'replica-child-session', session.scope.sessionId); await connection.refresh()
  assert.equal(center.parentSessionId(center.contextForSession(session.scope.sessionId), 'replica-child-session'), session.scope.sessionId)
  await replica.inspect(session, 'input', 'MOCK_CONTROL_DENY_INPUT'); assert.throws(() => replica.assert(session, 'session:prompt'), { code: 'risk_restricted' })
  const startedAt = Date.now(); await connection.refresh(); assert.ok(center.status().riskFacts.some(fact => fact.scope.sessionId === session.scope.sessionId && fact.source === providerOrigin + '/risk' && fact.signals.some(signal => signal.value === '*'))); assert.equal(center.status().instances[0].applied, false); await connection.refresh(); assert.equal(center.status().instances[0].applied, true); assert.ok(Date.now() - startedAt < 2000)
  await replica.inspect(session, 'input', '正常恢复输入'); assert.equal(replica.assert(session, 'session:prompt').kind, 'allow'); await connection.refresh(); await connection.refresh()
  const restriction = center.updateRestriction({ scope: { workspaceId: binding.workspaceId, agentId: binding.agentId, subjectId: 'A', sessionId: session.scope.sessionId }, deniedActions: ['write'], active: true, reason: 'session-write-test' }); await connection.refresh(); assert.throws(() => replica.assert(session, 'write')); assert.equal(replica.assert(session, 'read').kind, 'allow')
  const other = identity('B'); other.subject.identitySource = providerOrigin; other.evidence.issuer = providerOrigin; const otherContext = replica.bindSession(replica.createContext(other, binding), 'replica-other-session'); await replica.reassess(otherContext, undefined, 'write'); assert.equal(replica.assert(otherContext, 'write').kind, 'allow')
  const fresh = await center.reassess(center.contextForSession(session.scope.sessionId), undefined, 'write'); assert.equal(fresh.status, 'assessed'); center.updateRestriction({ ...restriction, active: false }); await connection.refresh(); assert.equal(replica.assert(session, 'write').kind, 'allow'); await connection.refresh(); assert.equal(center.status().instances[0].applied, true)
})


test('开发实例新建会话返回前，平台已能关联该会话的 MCP 调用', async t => {
  const { coordinator, rpc } = await setup(t, { sharedDevelopment: true })
  const response = await rpc('shared', 'session/create', {})
  assert.equal(response.status, 200)
  const { result: { value: { sessionId } } } = await response.json()
  assert.equal(coordinator.contextForSession(sessionId)?.scope.sessionId, sessionId)
})

test('报告连接在解析后停用或下载等待中变化，分别阻止上游和正文释放', async t => {
  const before = await reportFixture(t); before.invalidateConnection(); assert.equal((await before.get()).status, 403); assert.equal(before.requested(), 0); before.release()
  const during = await reportFixture(t); const downloading = during.get(); await during.arrival; during.invalidateConnection(); during.release(); const blocked = await downloading; assert.equal(blocked.status, 403); assert.ok(!(await blocked.text()).includes('PRIVATE-REPORT-BODY')); assert.equal(during.requested(), 1)
})

test('真实签名控制 HTTP 仅在本批审计收据有效时清除运行端待传事件', async t => {
  const { ctx, control, coordinator, context } = await setup(t)
  const connection = ctx.get('connection')
  const operation = { serverId: 'weather', operationId: 'latest', kind: 'read', method: 'GET', target: 'https://fixtures.invalid/weather' }
  const configPath = join(control.assetRoot, 'config/business-access.json')
  const config = JSON.parse(readFileSync(configPath))
  config.operations.push(operation)
  writeFileSync(configPath, JSON.stringify(config))
  const session = control.bindSession(context('A'), 'weather-audit-session')
  assert.equal(await withBusinessContext(session, () => control.execute(operation, () => 'fixture-weather-result')), 'fixture-weather-result')
  const eventId = control.status().events.at(-1).id
  const pending = () => JSON.parse(readFileSync(join(control.stateDirectory(), 'state.json'))).pendingPermissionAudit
  await connection.refresh()
  assert.deepEqual(pending(), [eventId], '旧网关的普通同步完成回执不清理待传事件')

  // 此处模拟持久层提供的收据，签名、网络和 Runtime 处理仍走真实入口。
  const importBatch = coordinator.importReplicaBatch.bind(coordinator)
  let auditEventIds = ['unrelated-fixture-event']
  coordinator.importReplicaBatch = async (bound, batch, signed) => {
    assert.equal(signed, true)
    const result = await importBatch(bound, batch, signed)
    return result.complete ? { ...result, auditEventIds } : result
  }
  await assert.rejects(connection.refresh(), { code: 'replica_audit_receipt_invalid' })
  assert.deepEqual(pending(), [eventId])
  auditEventIds = [eventId]
  await connection.refresh()
  assert.deepEqual(pending(), [])
})

test('开发控制观察分批同步：中途失败保留已确认状态，重试和重复批次不重复导入', { timeout: 15000 }, async t => {
  const { ctx, control, coordinator, context, rpc } = await setup(t, { sharedDevelopment: true })
  const base = context('A')
  control.bindSession(base, 'large-session-0')
  const observation = control.exportReplicaState(binding)
  observation.sessions = Array.from({ length: 700 }, (_, index) => ({ ...structuredClone(observation.sessions[0]), sessionId: `large-session-${index}` }))
  // 本用例核对传输协议，直接提供大观察，避免逐个持久化夹具阻塞控制通道。
  control.exportReplicaState = () => structuredClone(observation)
  assert.ok(Buffer.byteLength(JSON.stringify(observation)) > 512 * 1024, '场景跨越旧正文限制')
  const importBatch = coordinator.importReplicaBatch.bind(coordinator)
  let requests = 0
  coordinator.importReplicaBatch = (bound, batch) => {
    requests++
    if (batch.index === 1) throw new Error('模拟传输中断')
    return importBatch(bound, batch)
  }
  const traceId = randomUUID(), diagnostics = []
  const originalWarn = console.warn
  const warn = t.mock.method(console, 'warn', (...args) => {
    const line = format(...args)
    if (line.includes(`request=${traceId} `)) diagnostics.push(line)
    else originalWarn(...args)
  })
  try {
    await assert.rejects(ctx.get('connection').synchronizeSchedule({ id: traceId, kind: 'check' }), /控制服务未确认同步/)
  } finally { warn.mock.restore() }
  assert.ok(diagnostics.some(line => /phase=runtime kind=check stage=session-sync outcome=failed cause=http_rejected elapsed_ms=\d+ status=403/.test(line)), diagnostics.join('\n'))
  assert.ok(diagnostics.some(line => /phase=gateway kind=check stage=session-sync outcome=failed cause=unexpected_error elapsed_ms=\d+/.test(line)), diagnostics.join('\n'))
  assert.ok(requests >= 2)
  assert.equal(coordinator.sessionTrustFacts().length, 0, '完整确认前不发布部分观察')
  assert.equal((await rpc('A', 'session/list', {})).status, 200, '开发原生交互不受同步失败限制')
  coordinator.importReplicaBatch = importBatch
  let completedBatch
  coordinator.importReplicaBatch = (bound, batch) => {
    const complete = importBatch(bound, batch)
    if (complete.complete) completedBatch = structuredClone(batch)
    return complete
  }
  await ctx.get('connection').refresh()
  assert.equal(coordinator.sessionTrustFacts().length, 700)
  assert.equal(importBatch(binding, completedBatch).complete, true, '最终回执丢失后，重发同一末批仍返回完整确认')
  const conflicting = structuredClone(completedBatch)
  conflicting.observation.sessions.push(observation.sessions[0])
  await assert.rejects(async () => importBatch(binding, conflicting), /当前请求未获业务许可/, '复用批次身份修改内容仍拒绝')
  await ctx.get('connection').refresh()
  assert.equal(coordinator.sessionTrustFacts().length, 700, '重复同步保持记录身份')
})

test('已发布网关的有界请求头和版本恢复：累计风险后普通 HTTP 与新 WebSocket 仍可用', { timeout: 10000 }, async t => {
  const { ctx, control, coordinator, gateway } = await setup(t, { proxyOrigin: 'http://portal.localhost:18060' })
  const configPath = join(control.assetRoot, 'config/business-access.json'), config = JSON.parse(readFileSync(configPath, 'utf8'))
  config.gateway.instances[0].accessMode = 'anonymous'
  writeFileSync(configPath, JSON.stringify(config))
  for (let index = 0; index < 80; index++) coordinator.updateRisk({ id: `unrelated-${index}`, version: 1,
    scope: { workspaceId: binding.workspaceId, agentId: binding.agentId, subjectId: 'another-subject' },
    status: 'assessed', source: 'fixture', observedAt: new Date().toISOString(), expiresAt: new Date(Date.now() + 60000).toISOString(),
    signals: [{ code: 'unrelated', value: 'low', reason: 'x'.repeat(1000) }] })
  const snapshotVersion = coordinator.currentRestrictionVersion()
  assert.equal(control.hasCurrentSnapshot(binding.instanceId, snapshotVersion), false)
  const seenHeaders = []
  ctx.webServer.server.on('request', request => { if (request.headers['x-harness-business-context']) seenHeaders.push(request.headers) })
  const origin = `http://127.0.0.1:${gateway.server.address().port}`, base = '/agents/soc/instances/soc-business/'
  const response = await new Promise((resolve, reject) => {
    const request = httpRequest(origin + base + 'api/session/list', { method: 'POST', headers: { host: 'business.localhost:0', 'content-type': 'application/json' } }, response => {
      const chunks = []; response.on('data', chunk => chunks.push(chunk))
      response.on('end', () => resolve({ status: response.statusCode, text: Buffer.concat(chunks).toString() }))
    })
    request.on('error', reject)
    request.end(JSON.stringify({ type: 'client-request', rpcId: 'large-state', method: 'session/list', payload: { args: { request: {} } } }))
  })
  assert.equal(response.status, 200, response.text)
  assert.equal(control.hasCurrentSnapshot(binding.instanceId, snapshotVersion), false, '匿名交互不等待许可快照同步')
  assert.ok(Buffer.byteLength(JSON.stringify(seenHeaders.at(-1))) < 4096)
  const assertion = JSON.parse(Buffer.from(seenHeaders.at(-1)['x-harness-business-context'], 'base64url').toString())
  assert.equal(assertion.snapshot, undefined)
  assert.equal(assertion.snapshotVersion, undefined)
  const socket = new WebSocket(origin.replace('http:', 'ws:') + base + 'api/remote.mux', { headers: { host: 'business.localhost:0' } })
  await once(socket, 'open'); socket.close(); await once(socket, 'close')
})
