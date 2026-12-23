import assert from 'node:assert/strict'
import childProcess from 'node:child_process'
import { EventEmitter } from 'node:events'
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs'
import { registerHooks, syncBuiltinESMExports } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import test from 'node:test'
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
const Connection = await import('@deepseek-ai/dsh-client-connection')
const { default: WebServer } = await import('../../../apps/web/dsh-adapter/lib/platform-webserver.mjs')
const { SessionProjectionRegistry } = await import('@deepseek-ai/dsh-session-projection')
const { SystemPrompt } = await import('@deepseek-ai/dsh-system-prompt')
const { LocalFileSystem } = await import('@deepseek-ai/dsh-fs-local')
const { registerShell } = await import('../../../packages/host/hep-web/src/register-shell.ts')
const { registerAuthenticatedUser } = await import('@harness-engineering-platform/hep-context/authenticated-peer')
const assetsModule = await import('@harness-engineering-platform/hep-assets')
const contextModule = await import('@harness-engineering-platform/hep-context')
const engineeringModule = await import('@harness-engineering-platform/hep-engineering')
const variantsModule = await import('@harness-engineering-platform/hep-compute-variants')

test('真实 Cordis 提供方 Fiber 无 webServer 注入时，插件仍经原生 RPC 载体注册且可卸载', { timeout: 10_000 }, async t => {
  const root = new Context()
  const assetRoot = mkdtempSync(join(tmpdir(), 'harness-platform-rpc-'))
  const roots = ['HARNESS_ASSET_ROOT', 'HARNESS_BUSINESS_AGENTS_ROOT']
  const previous = roots.map(name => process.env[name])
  for (const name of roots) process.env[name] = assetRoot
  // 控制外部 Docker 观察者的退出时机，Cordis 分派与 SSE 仍使用实际实现。
  const watchers = []
  const spawn = childProcess.spawn
  const mockSpawn = t.mock.method(childProcess, 'spawn', (command, ...args) => {
    if (command !== 'docker') return spawn(command, ...args)
    assert.equal(args[0][0], 'events')
    const child = new EventEmitter()
    child.stdout = new PassThrough()
    child.kill = () => child.stdout.destroy()
    watchers.push(child)
    return child
  })
  syncBuiltinESMExports()
  t.after(async () => {
    try { await root.fiber.dispose() }
    finally {
      mockSpawn.mock.restore()
      syncBuiltinESMExports()
      for (const child of watchers) child.stdout.destroy()
      rmSync(assetRoot, { recursive: true, force: true })
      for (const [index, name] of roots.entries()) {
        if (previous[index] === undefined) delete process.env[name]
        else process.env[name] = previous[index]
      }
    }
  })
  mkdirSync(join(assetRoot, 'agents/rpc-agent'), { recursive: true })
  await root.plugin(WebServer, { host: '127.0.0.1', port: 0 })
  await root.plugin(Connection)
  const browser = root.connection.createPeer({ principal: root.connection.browserPeer.principal })
  const primary = root.connection.createPeer({ principal: root.connection.browserPeer.principal })
  registerAuthenticatedUser(browser, () => 'platform-account:rpc-fixture', { platformRole: 'admin' })
  registerAuthenticatedUser(primary, () => 'platform-account:primary-fixture', { platformRole: 'admin', primaryAdministrator: true })
  t.after(() => Promise.all([browser.dispose(), primary.dispose()]))
  // 只隔离认证持久化；Cordis、Connection 注册、认证判定和 HTTP 桥均执行真实实现。
  await root.plugin({
    name: 'test-connection-authentication',
    inject: ['connection', 'connection.authentication'],
    apply(ctx) {
      ctx['connection.authentication'].register({
        authenticate: request => ({ 'Bearer fixture': browser, 'Bearer primary-fixture': primary })[request.headers.authorization],
      })
    },
  })
  await root.plugin({ name: 'test-platform-mcp', apply(ctx) { ctx.provide('platformMcp', { servers: { get: () => [] }, groups: { get: () => [] } }) } })
  // 本项不发起 Session 或模型请求；提供平台新依赖，投影与提示词仍使用原生服务。
  await root.plugin({ name: 'test-assistant-services', apply(ctx) {
    new SessionProjectionRegistry(ctx)
    new SystemPrompt(ctx, SystemPrompt.Config({}))
    ctx.provide('workspaceRegistry', {})
    ctx.provide('workingDirectory', {})
    ctx.provide('platformBranding', () => ({ name: 'Harness 工程平台', subtitle: '' }))
    ctx.provide('workspaceController', {})
    ctx.provide('sessionController', {})
    ctx.provide('modelController', {})
    ctx.provide('sessionQuery', { async readSession() { assert.fail('注册测试不读取 Session 历史') } })
    ctx.provide('sessionPersistence', {})
    ctx.provide('sessionProjectionCache', {})
    ctx.provide('sessions', {})
    ctx.provide('settingsController', {})
    ctx.provide('agentDefaultModel', {})
    ctx.provide('platformPersistence', { instances: {
      check() { assert.fail('注册测试不读取 PostgreSQL') },
      list() { assert.fail('注册测试不读取 PostgreSQL') },
    } })
    ctx.provide('credentials', {})
    ctx.provide('llm', { listConfigurableProviders: () => [] })
    ctx.provide('agents', { get: () => undefined })
    ctx.provide('tools', { register() {} })
    ctx.provide('goals', { get: () => undefined })
    // 空数据工作区仍可验证认证与原生注册；本项不发起管理会话。
    ctx.provide('skills', { async get() { return undefined } })
    ctx.provide('attachments', { fileHostPath: () => undefined, async *readFileStream() { assert.fail('注册测试不读取附件') } })
    new LocalFileSystem(ctx, { cwd: assetRoot, diffBasisMaxBytes: 1024 * 1024 })
  } })
  // 此项只验证注册方 Fiber；完整登录入口由 native-auth 与真实全局 DSH 验证。
  const loaded = root.plugin({ name: 'platform-shell-fixture', inject: ['connection', 'webServer'], apply(inner) {
    registerShell(inner, assetRoot, { fallback: new URL('/hep/', inner.webServer.getOrigin()).href })
  } })
  await loaded
  assert.equal(loaded.state, 2)
  const dispatch = (endpoint, payload = {}) => root.platformWeb.dispatch(endpoint, payload, t.signal, browser)
  assert.equal((await dispatch('agents/identity')).error.code, 'unavailable')
  assert.equal((await dispatch('agents/engineering/unknown')).error.code, 'unavailable')
  assert.equal((await dispatch('agents/compute-variants/list')).error.code, 'unavailable')
  await root.plugin(contextModule)
  const mountedModule = root.plugin(assetsModule)
  await mountedModule
  assert.equal(mountedModule.state, 2)
  const ready = await dispatch('agents/identity')
  assert.equal(ready.ok, true, ready.error?.code)
  const engineering = root.plugin(engineeringModule)
  await engineering.await()
  assert.match((await dispatch('agents/engineering/unknown')).error.message, /未知工程操作/)
  const variants = root.plugin(variantsModule)
  await variants.await()
  assert.deepEqual((await dispatch('agents/compute-variants/list')).value.variants, [])
  assert.equal((await dispatch('agents/compute-variants/context')).error.code, 'retired')
  await variants.dispose()
  await engineering.dispose()
  assert.equal((await dispatch('agents/compute-variants/list')).error.code, 'unavailable')
  assert.equal((await dispatch('agents/engineering/unknown')).error.code, 'unavailable')
  const url = new URL(root.webServer.publicPath('/harness-platform/inventory'), root.webServer.getOrigin())
  const payload = JSON.stringify({ type: 'client-request', rpcId: 'fixture-request', method: 'inventory', payload: {} })
  const unauthenticated = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: payload })
  assert.equal(unauthenticated.status, 401)
  const response = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: 'Bearer fixture' },
    body: payload,
  })
  assert.equal(response.status, 200)
  const envelope = await response.json()
  assert.equal(envelope.result.ok, true)
  assert.equal(envelope.result.value.root, assetRoot)
  assert.equal(envelope.result.value.agents[0].id, 'rpc-agent')
  const updateOptions = authorization => fetch(new URL(root.webServer.publicPath('/harness-platform/platform-update/options'), url), {
    method: 'POST', headers: { 'content-type': 'application/json', authorization },
    body: JSON.stringify({ type: 'client-request', rpcId: 'update-options', method: 'platform-update/options', payload: {} }),
  }).then(response => response.json())
  assert.equal((await updateOptions('Bearer fixture')).result.error.code, 'forbidden')
  assert.deepEqual((await updateOptions('Bearer primary-fixture')).result.value,
    { offline: false, online: false, uploadPath: root.webServer.publicPath('/api/harness-platform/platform-updates/upload') })
  assert.equal((await dispatch('platform-update/options')).error.code, 'not_found', '管理助手的通用分派没有接入用户更新入口')
  // 读取失败也不得发布“数据已变化”，否则页面收到通知后会无限重读。
  const abort = new AbortController()
  const eventsUrl = new URL(root.webServer.publicPath('/api/harness-platform/events'), root.webServer.getOrigin())
  const readEvents = (peer, signal = t.signal) => root.webServer.readResource(new Request(eventsUrl, { signal }), peer)
  const member = root.connection.createPeer({ principal: { kind: 'hep-platform-member', subject: 'platform-account:member-fixture' } })
  registerAuthenticatedUser(member, () => 'platform-account:member-fixture', { platformRole: 'member' })
  t.after(() => member.dispose())
  assert.equal((await readEvents(member)).status, 403)
  const events = await readEvents(browser, AbortSignal.any([abort.signal, t.signal]))
  assert.equal(events.status, 200, await (events.status === 200 ? Promise.resolve('') : events.text()))
  assert.match(events.headers.get('content-type'), /^text\/event-stream/)
  const reader = events.body.getReader()
  const readFrame = async () => {
    const chunk = await reader.read()
    assert.equal(chunk.done, false, '订阅在预期失效帧到达前结束')
    const text = new TextDecoder().decode(chunk.value)
    assert.match(text, /^data: .+\n\n$/)
    return JSON.parse(text.slice(6))
  }
  try {
    const initial = await readFrame()
    assert.ok(initial.domains.includes('agents'))
    assert.equal(watchers.length, 1)
    root.platformWeb.notify(['catalog'], ['rpc-mount-barrier'])
    let ready
    do { ready = await readFrame() } while (!ready.ids.includes('rpc-mount-barrier'))
    watchers[0].stdout.end()
    watchers[0].emit('close', 1)
    assert.deepEqual(await readFrame(), { revision: ready.revision + 1, domains: ['instances', 'agents'], ids: [] })
    const rpc = endpoint => fetch(new URL(root.webServer.publicPath(`/harness-platform/agents/${endpoint}`), root.webServer.getOrigin()), {
      method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer fixture' },
      body: JSON.stringify({ type: 'client-request', rpcId: endpoint, method: `agents/${endpoint}`, payload: {} }),
    }).then(response => { assert.equal(response.status, 200); return response.json() })
    for (const endpoint of ['business/list', 'business/detail', 'business/read']) await rpc(endpoint)
    // 已完成的读取若排入失效通知，会先到达，或与此帧合并并携带额外领域。
    root.platformWeb.notify(['mcp'], ['rpc-read-barrier'])
    assert.deepEqual(await readFrame(), { revision: ready.revision + 2, domains: ['mcp'], ids: ['rpc-read-barrier'] },
      '业务资产读取不触发失效通知')
    await rpc('business/save')
    assert.deepEqual(await readFrame(), { revision: ready.revision + 3, domains: ['agents', 'catalog'], ids: [] },
      '非只读 RPC 仍通知页面重新读取')
    await mountedModule.dispose()
    const unloaded = await rpc('identity')
    assert.equal(unloaded.result.error.code, 'unavailable')
    await root.plugin(assetsModule)
    assert.equal((await rpc('identity')).result.ok, true)
  } finally { abort.abort(); reader.releaseLock() }
  await loaded.dispose()
  const removed = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: payload })
  assert.equal(removed.status, 404)
  assert.equal((await readEvents(browser)).status, 404)
})
