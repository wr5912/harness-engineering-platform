import assert from 'node:assert/strict'
import childProcess from 'node:child_process'
import { EventEmitter } from 'node:events'
import { copyFileSync, mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { registerHooks, syncBuiltinESMExports } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { request as httpRequest } from 'node:http'
import { PassThrough } from 'node:stream'
import test from 'node:test'
import { registerWebSourceAssets } from '../../../packages/host/hep-web/tests/web-test-source.mjs'
import { authenticatedUser } from '../../../packages/host/hep-context/contracts/authenticated-peer.ts'
import { newPlatformAccountFile } from '../../../packages/host/hep-context/contracts/platform-account-store.ts'
import { isolateBusinessEnvironment } from '../../support/business-workspace.mjs'
import { registerProgramPluginSources } from '../../support/program-plugin-sources.mjs'

isolateBusinessEnvironment(test)

const programRoot = new URL('../../../', import.meta.url)
const platformDependencies = new URL('packages/tooling/hep-deploy/platform-support/plugin/package.json', programRoot).href
const nativeDependencies = registerHooks({ resolve(name, context, next) {
  if (context.parentURL === import.meta.url && name.startsWith('@deepseek-ai/')) {
    return next(name, { ...context, parentURL: platformDependencies })
  }
  return next(name, context)
} })
const sources = registerProgramPluginSources(programRoot)
const webAssets = registerWebSourceAssets()
test.after(() => {
  webAssets.deregister()
  sources.deregister()
  nativeDependencies.deregister()
})

// 固定 Runtime 的 CJS 和 ESM 包共享依赖，顺序装载避免同一依赖并行初始化。
const { Context, Service } = await import('@deepseek-ai/cordis')
const Connection = await import('@deepseek-ai/dsh-client-connection')
const { runtimeModule } = await import('@harness-engineering-platform/hep-context/dsh-runtime')
const WebApp = await runtimeModule('@deepseek-ai/dsh-web-app')
const { SessionProjectionRegistry } = await import('@deepseek-ai/dsh-session-projection')
const { SystemPrompt } = await import('@deepseek-ai/dsh-system-prompt')
const { LocalFileSystem } = await import('@deepseek-ai/dsh-fs-local')
const plugin = await import('@harness-engineering-platform/hep-web')
const platformContext = await import('@harness-engineering-platform/hep-context')
const platformPersistence = await import('@harness-engineering-platform/hep-persistence-postgres')
const domainPlugins = []
for (const id of ['assets', 'feedback', 'instances', 'delivery', 'sdk']) {
  domainPlugins.push(await import(`@harness-engineering-platform/hep-${id}`))
}
const evaluation = await import('@harness-engineering-platform/hep-evaluation')
const business = await import('@harness-engineering-platform/hep-business-control')
const { registerMcpRoutes } = await import('@harness-engineering-platform/hep-mcp')
const { WorkingDirectoryService } = await runtimeModule('@deepseek-ai/dsh-working-directory')
const TokenAuthentication = await runtimeModule('@deepseek-ai/dsh-host-authentication-token')
const { default: WebServer } = await import('../../../apps/web/dsh-adapter/lib/platform-webserver.mjs')

test('平台登录保护原生 API、三个写入域与 MCP，旧 Token/Cookie 被拒绝且退出可撤销会话', async t => {
  const root = new Context()
  const assetRoot = mkdtempSync(join(tmpdir(), 'harness-native-auth-'))
  const previousHome = process.env.DSH_HOME
  process.env.DSH_HOME = join(assetRoot, '.dsh')
  process.env.HARNESS_ASSET_ROOT = assetRoot
  process.env.HARNESS_BUSINESS_AGENTS_ROOT = join(assetRoot, 'business-agents')
  process.env.HARNESS_PROGRAM_ROOT = assetRoot
  const observers = []
  const spawn = childProcess.spawn
  const mockSpawn = t.mock.method(childProcess, 'spawn', (command, ...args) => {
    if (command !== 'docker') return spawn(command, ...args)
    assert.equal(args[0][0], 'events')
    const observer = new EventEmitter()
    observer.stdout = new PassThrough()
    observer.kill = () => observer.stdout.destroy()
    observers.push(observer)
    return observer
  })
  syncBuiltinESMExports()
  t.after(async () => {
    try { await root.fiber.dispose() }
    finally {
      if (previousHome === undefined) delete process.env.DSH_HOME
      else process.env.DSH_HOME = previousHome
      mockSpawn.mock.restore()
      syncBuiltinESMExports()
      for (const observer of observers) observer.stdout.destroy()
      rmSync(assetRoot, { recursive: true, force: true })
    }
  })
  mkdirSync(join(assetRoot, 'business-agents/agents/auth-agent'), { recursive: true })
  mkdirSync(join(assetRoot, '.hep/state/credentials'), { recursive: true })
  mkdirSync(join(assetRoot, 'config'), { recursive: true })
  writeFileSync(join(assetRoot, 'workspace.json'), JSON.stringify({ schemaVersion: 1, id: 'workspace-auth-test' }))
  mkdirSync(join(assetRoot, 'mcp'), { recursive: true })
  copyFileSync(new URL('../../support/fixtures/mcp-compositions.json', import.meta.url), join(assetRoot, 'mcp/compositions.json'))
  const accounts = newPlatformAccountFile()
  accounts.legacyHistory = true
  accounts.accounts = [
    { username: 'admin', legacyPassword: 'admin123', role: 'admin' },
    { username: 'reviewer', legacyPassword: 'fixture-reviewer-password', role: 'superadmin' },
    { username: 'member-test', legacyPassword: 'fixture-member-password', role: 'member' },
  ]
  writeFileSync(join(assetRoot, '.hep/state/credentials/admin.json'), JSON.stringify(accounts))
  const index = join(assetRoot, 'index.html')
  writeFileSync(index, '<html><head></head><body>index</body></html>')
  const originalDist = WebApp.internals.resolveDistIndex
  WebApp.internals.resolveDistIndex = () => index
  t.after(() => { WebApp.internals.resolveDistIndex = originalDist })
  // 仅替换凭据持久化、静态页面及未调用的外部 DSH 服务；认证、Cordis、HTTP/RPC/Fetch 均运行真实实现。
  class Credentials extends Service {
    records = new Map()
    constructor(ctx) { super(ctx, 'credentials') }
    async modifyRecord(key, update) {
      const next = await update(this.records.get(key))
      if (next) this.records.set(key, next)
      return this.records.get(key)
    }
  }
  await root.plugin({ name: 'test-credentials', apply(ctx) { new Credentials(ctx) } })
  await root.plugin(WebServer, { host: '127.0.0.1', port: 0 })
  await root.plugin(Connection)
  await root.plugin({ name: 'test-branding', apply(ctx) { ctx.provide('platformBranding', () => ({ name: 'Harness 工程平台', subtitle: '' })) } })
  await root.plugin({ name: 'test-platform-mcp', apply(ctx) { ctx.provide('platformMcp', { servers: { get: () => [] }, groups: { get: () => [] } }) } })
  // 不执行 Session/模型；支撑新依赖，认证与原生投影注册仍运行真实实现。
  await root.plugin({ name: 'test-assistant-services', apply(ctx) {
    new SessionProjectionRegistry(ctx)
    new SystemPrompt(ctx, SystemPrompt.Config({}))
    const workspace = { id: 'auth-workspace', sessionIds: [] }
    ctx.provide('workspaceRegistry', { async create(path) { assert.equal(path, assetRoot); return workspace }, list: () => [workspace],
      async delete() { assert.fail('认证测试不删除工作区') } })
    ctx.provide('workspaceController', { async delete() { assert.fail('认证测试不删除工作区') } })
    ctx.provide('sessionController', { async create() { assert.fail('认证测试不创建会话') } })
    ctx.provide('sessionQuery', { async readSession() { assert.fail('认证测试不读取 Session 历史') } })
    ctx.provide('sessionPersistence', {})
    ctx.provide('sessionProjectionCache', {})
    ctx.provide('sessions', {})
    ctx.provide('settingsController', {})
    ctx.provide('agentDefaultModel', {})
    ctx.provide('modelController', {})
    ctx.provide('llm', { listConfigurableProviders: () => [] })
    ctx.provide('agents', { get: () => undefined })
    ctx.provide('tools', { register() {} })
    ctx.provide('goals', { get: () => undefined })
    // 空数据工作区仍可验证认证与原生注册；本项不发起管理会话。
    ctx.provide('skills', { async get() { return undefined } })
    ctx.provide('attachments', { fileHostPath: () => undefined, async *readFileStream() { assert.fail('认证测试不读取附件') } })
    new LocalFileSystem(ctx, { cwd: assetRoot, diffBasisMaxBytes: 1024 * 1024 })
    new WorkingDirectoryService(ctx, { defaultDirectory: assetRoot })
  } })
  const origin = `http://127.0.0.1:${root.webServer.port}`
  const base = origin + '/hep'
  const runId = 'run-11111111-1111-4111-8111-111111111111'
  const run = join(assetRoot, 'evolution/runs', runId)
  mkdirSync(run, { recursive: true })
  writeFileSync(join(run, 'run.yaml'), `run_id: ${runId}\nagent_id: auth-agent\nsource_id: business:auth-agent\nexperiment_id: business:auth-agent\nstatus: completed\n`)
  writeFileSync(join(run, 'report.md'), '# 认证报告\n\n前缀路径下载验证。\n')
  const downloadPath = `/api/harness-platform/runs/download?run_id=${runId}&kind=report`
  // 用原生 Token 插件签发有效凭据，再核对管理模式关闭该插件后的认证边界。
  const token = root.plugin(TokenAuthentication)
  await token
  const entries = []
  root.emit(root.webServer, 'webserver/entry-url', origin + '/', entries)
  const oldUrl = entries.find(entry => entry.label === 'dsh web')?.url
  assert.ok(oldUrl)
  const oldLogin = await fetch(oldUrl, { redirect: 'manual' })
  assert.equal(oldLogin.status, 303)
  const oldCookie = oldLogin.headers.getSetCookie().map(cookie => cookie.split(';', 1)[0]).join('; ')
  assert.ok(oldCookie)
  await token.dispose()
  const loaded = root.plugin(plugin, { openBrowser: false, printUrl: false, surfaceContext: false })
  await loaded
  assert.equal(loaded.state, 2)
  await root.plugin({ inject: ['platformWeb', 'webServer'], apply(ctx) {
    return WebApp.apply(ctx, { openBrowser: false, printUrl: false, surfaceContext: false, publicUrl: base + '/' })
  } })
  for (const module of [platformContext, platformPersistence, evaluation, ...domainPlugins, business, { inject: ['platformWeb', 'platformMcp', 'connection', 'webServer'], apply: registerMcpRoutes }]) {
    const mounted = root.plugin(module)
    await mounted
    assert.equal(mounted.state, 2)
  }
  const request = (path, body, cookie) => fetch(base + path, {
    method: 'POST', headers: { 'content-type': 'application/json', ...(cookie ? { cookie } : {}) },
    body: JSON.stringify(body),
  })
  const envelope = method => ({ type: 'client-request', rpcId: 'test-request', method, payload: {} })
  for (const method of ['agents/create', 'instances/run', 'mcp/registerOpenApi', 'mcp/saveCompositionDraft', 'mcp/publishComposition', 'business-repository/apply']) {
    assert.equal((await request(`/harness-platform/${method}`, envelope(method))).status, 401)
  }
  assert.equal((await fetch(base + '/api/harness-platform/events')).status, 401)
  const gateway = '/api/harness-platform/mcp'
  const initialize = { jsonrpc: '2.0', id: 1, method: 'initialize', params: {
    protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'native-test', version: '1' },
  } }
  assert.equal((await request(gateway, initialize)).status, 401)
  assert.equal((await fetch(base + downloadPath)).status, 401)
  const anonymous = await fetch(base + '/' + new URL(oldUrl).search, { redirect: 'manual' })
  assert.equal(anonymous.status, 303, await anonymous.text())
  assert.equal(anonymous.headers.get('location'), '/hep/login')
  assert.equal(anonymous.headers.get('set-cookie'), null)
  assert.equal((await request('/harness-platform/inventory', envelope('inventory'), oldCookie)).status, 401)
  const oldConnect = await fetch(base + '/connect' + new URL(oldUrl).search, { redirect: 'manual' })
  assert.equal(oldConnect.status, 401)
  assert.equal(oldConnect.headers.get('set-cookie'), null)
  assert.deepEqual(root.connection.admit({ headers: { host: new URL(base).host, cookie: oldCookie } }), { rejection: 401 })
  const managementEntries = []
  root.emit(root.webServer, 'webserver/entry-url', base + '/', managementEntries)
  assert.deepEqual(managementEntries.map(entry => entry.url), [base + '/'])
  const login = body => fetch(base + '/login', { method: 'POST', redirect: 'manual',
    headers: { 'content-type': 'application/x-www-form-urlencoded', origin }, body })
  const loginPage = await fetch(base + '/login')
  assert.equal(loginPage.headers.get('referrer-policy'), 'same-origin')
  assert.match(await loginPage.text(), /action="\/hep\/login"/)
  for (const path of ['/', '/hep']) {
    const redirect = await fetch(origin + path + '?from=entry', { redirect: 'manual' })
    assert.equal(redirect.status, 302)
    assert.equal(redirect.headers.get('location'), '/hep/?from=entry')
  }
  for (const path of ['/login', '/api', gateway, '/harness-platform/inventory', downloadPath]) {
    assert.equal((await fetch(origin + path, { redirect: 'manual' })).status, 404)
  }
  const wrong = await login('username=admin&password=wrong')
  assert.equal(wrong.status, 401)
  assert.match(await wrong.text(), /用户名或密码错误/)
  assert.equal(wrong.headers.get('set-cookie'), null)
  const signedIn = await login('username=admin&password=admin123')
  assert.equal(signedIn.status, 303)
  assert.equal(signedIn.headers.get('location'), '/hep/')
  assert.equal(signedIn.headers.get('referrer-policy'), 'same-origin')
  const setCookie = signedIn.headers.get('set-cookie')
  assert.match(setCookie, /Path=\/; HttpOnly; SameSite=Strict; Max-Age=2592000/)
  const cookie = setCookie.split(';')[0]
  const admission = root.connection.admit({ headers: { host: new URL(base).host, cookie } })
  assert.notEqual(admission.peer, root.connection.browserPeer)
  assert.equal(authenticatedUser(admission.peer), 'platform-account:admin')
  const storedSession = root.credentials.records.get('harness-platform/browser-sessions')
  assert.ok(storedSession.payload.sessions.every(item => /^[a-f0-9]{64}$/.test(item.digest)))
  assert.ok(!JSON.stringify(storedSession).includes(cookie.split('=')[1]))
  assert.ok(!JSON.stringify(storedSession).includes('admin123'))
  assert.equal((await fetch(base + '/', { headers: { cookie } })).status, 200)
  const report = await fetch(base + downloadPath, { headers: { cookie } })
  assert.equal(report.status, 200)
  assert.equal(report.headers.get('content-type'), 'text/markdown; charset=utf-8')
  assert.match(report.headers.get('content-disposition'), /attachment/)
  assert.equal(report.headers.get('cache-control'), 'no-store')
  assert.match(await report.text(), /前缀路径下载验证/)
  const archive = await fetch(base + downloadPath.replace('kind=report', 'kind=archive'), { headers: { cookie } })
  assert.equal(archive.status, 200)
  assert.equal(archive.headers.get('content-type'), 'application/zip')
  assert.equal(Buffer.from(await archive.arrayBuffer()).subarray(0, 2).toString(), 'PK')
  assert.equal((await login('username=admin&username=admin&password=admin123')).status, 401)
  assert.equal((await login('x'.repeat(4097))).status, 413)
  assert.equal((await fetch(base + '/login', { method: 'POST', headers: {
    'content-type': 'application/x-www-form-urlencoded', origin: 'http://untrusted.invalid',
  }, body: 'username=admin&password=admin123' })).status, 403)
  assert.equal((await fetch(base + '/login', { method: 'POST', headers: {
    'content-type': 'application/x-www-form-urlencoded', origin: 'null',
  }, body: 'username=admin&password=admin123' })).status, 403)
  const untrustedHost = await new Promise((resolve, reject) => {
    const request = httpRequest(base + '/login', { headers: { host: 'untrusted.invalid' } }, response => {
      response.resume()
      resolve(response.statusCode)
    })
    request.on('error', reject)
    request.end()
  })
  assert.equal(untrustedHost, 403)
  assert.equal((await fetch(base + '/harness-platform/inventory', { method: 'POST', headers: {
    cookie, origin: 'http://untrusted.invalid', 'content-type': 'application/json',
  }, body: JSON.stringify(envelope('inventory')) })).status, 403)
  assert.equal((await fetch(base + '/api', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })).status, 401)
  const inventory = await request('/harness-platform/inventory', envelope('inventory'), cookie)
  assert.equal((await inventory.json()).result.value.root, assetRoot)
  const reviewerLogin = await login('username=reviewer&password=fixture-reviewer-password')
  assert.equal(reviewerLogin.status, 303)
  const reviewerCookie = reviewerLogin.headers.get('set-cookie').split(';')[0]
  for (const [session, username, role] of [[cookie, 'admin', 'admin'], [reviewerCookie, 'reviewer', 'superadmin']]) {
    const account = await request('/harness-platform/auth/current', envelope('auth/current'), session)
    assert.deepEqual((await account.json()).result.value, { username, role })
  }
  const memberPassword = 'fixture-member-password'
  const memberLogin = await login(new URLSearchParams({ username: 'member-test', password: memberPassword }))
  assert.equal(memberLogin.status, 303)
  const memberCookie = memberLogin.headers.get('set-cookie').split(';')[0]
  const eventsPath = '/api/harness-platform/events'
  for (const path of [eventsPath, downloadPath, '/api/harness-platform/agent-deployments/download']) {
    const reply = await fetch(base + path, { headers: { cookie: memberCookie } })
    assert.equal(reply.status, 403, path)
    await reply.body?.cancel()
  }
  const reviewerReport = await fetch(base + downloadPath, { headers: { cookie: reviewerCookie } })
  assert.equal(reviewerReport.status, 200)
  await reviewerReport.body.cancel()
  const init = await request(gateway, initialize, cookie)
  assert.equal(init.status, 200, await init.clone().text())
  assert.equal((await init.json()).result.protocolVersion, '2025-06-18')
  assert.equal((await request(gateway, { jsonrpc: '2.0', method: 'notifications/initialized' }, cookie)).status, 202)
  assert.equal((await fetch(base + gateway, { headers: { cookie } })).status, 405)
  assert.equal((await request(gateway, [initialize], cookie)).status, 400)
  const tools = await request(gateway, { jsonrpc: '2.0', id: 2, method: 'tools/list' }, cookie)
  const publishedTool = 'query_asset_related_alerts'
  assert.deepEqual((await tools.json()).result.tools.map(tool => tool.name), [publishedTool])
  const call = await request(gateway, { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: publishedTool, arguments: {} } }, cookie)
  const failed = await call.json()
  assert.ok(failed.error || failed.result?.isError)
  const streamLifetime = new AbortController()
  t.after(() => streamLifetime.abort())
  const events = await fetch(base + eventsPath, { headers: { cookie }, signal: streamLifetime.signal })
  assert.equal(events.status, 200)
  assert.match(events.headers.get('content-type'), /^text\/event-stream/)
  const reader = events.body.getReader()
  const initial = new TextDecoder().decode((await reader.read()).value)
  assert.deepEqual(JSON.parse(initial.match(/^data: (.*)$/m)[1]).domains, ['catalog', 'agents', 'instances', 'mcp', 'assistant'])
  const logout = await fetch(base + '/logout', { method: 'POST', headers: { cookie, origin }, redirect: 'manual' })
  assert.equal(logout.status, 303)
  assert.equal(logout.headers.get('location'), '/hep/login')
  assert.match(logout.headers.get('set-cookie'), /Max-Age=0/)
  assert.equal((await request('/harness-platform/inventory', envelope('inventory'), cookie)).status, 401)
  assert.equal(authenticatedUser(admission.peer), undefined)
  assert.deepEqual(root.connection.admit({ headers: { host: new URL(base).host, cookie } }), { rejection: 401 })
  assert.equal((await fetch(base + downloadPath, { headers: { cookie } })).status, 401)
  const streamDeadline = setTimeout(() => streamLifetime.abort(new Error('退出后已打开的平台事件流须结束')), 2000)
  try { while (!(await reader.read()).done) { /* 等待退出前已发送的事件读完。 */ } }
  finally { clearTimeout(streamDeadline); reader.releaseLock() }
  const second = await login('username=admin&password=admin123')
  const secondCookie = second.headers.get('set-cookie').split(';')[0]
  await loaded.dispose()
  assert.equal((await request('/harness-platform/inventory', envelope('inventory'), cookie)).status, 404)
  assert.equal((await request(gateway, initialize, cookie)).status, 401)
  assert.equal((await fetch(base + '/api', { method: 'POST', headers: { cookie: secondCookie }, body: '{}' })).status, 401)
  const reloaded = root.plugin(plugin, { openBrowser: false, printUrl: false, surfaceContext: false })
  await reloaded
  assert.equal(reloaded.state, 2)
  assert.equal((await request('/harness-platform/inventory', envelope('inventory'), secondCookie)).status, 200)
  await reloaded.dispose()
  writeFileSync(join(assetRoot, '.hep/state/credentials/admin.json'), JSON.stringify({ username: 'admin', password: 'changed' }))
  const changed = root.plugin(plugin, { openBrowser: false, printUrl: false, surfaceContext: false })
  await changed
  assert.equal(changed.state, 2)
  assert.equal((await request('/harness-platform/inventory', envelope('inventory'), secondCookie)).status, 401)
  assert.equal((await login('username=admin&password=admin123')).status, 401)
  assert.equal((await login('username=admin&password=changed')).status, 303)
  await changed.dispose()
  const records = root.credentials.records
  const key = 'harness-platform/browser-sessions'
  const sessionRecord = records.get(key)
  sessionRecord.payload.sessions.forEach(item => { item.expires = Date.now() - 1 })
  const expired = root.plugin(plugin, { openBrowser: false, printUrl: false, surfaceContext: false })
  await expired
  assert.equal(expired.state, 2)
  assert.equal(records.get(key).payload.sessions.length, 0)
  await expired.dispose()
  records.set(key, { kind: 'grant', payload: { version: 'invalid' } })
  const corrupt = root.plugin(plugin, { openBrowser: false, printUrl: false, surfaceContext: false })
  await assert.rejects(async () => { await corrupt }, /平台会话记录无效/)
  assert.equal(corrupt.state, 3)
  assert.equal((await fetch(base + '/api', { method: 'POST', headers: { cookie: oldCookie }, body: '{}' })).status, 401)
  await corrupt.dispose()
  writeFileSync(join(assetRoot, '.hep/state/credentials/admin.json'), '{invalid')
  const invalid = root.plugin(plugin, { openBrowser: false, printUrl: false, surfaceContext: false })
  await assert.rejects(async () => { await invalid }, /无法读取平台账号配置/)
  assert.equal(invalid.state, 3)
  assert.equal((await fetch(base + '/api', { method: 'POST', headers: { cookie: oldCookie }, body: '{}' })).status, 401)
})
