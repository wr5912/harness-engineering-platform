import assert from 'node:assert/strict'
import childProcess from 'node:child_process'
import { EventEmitter } from 'node:events'
import { mkdtempSync, readdirSync, rmSync, statfsSync, writeFileSync } from 'node:fs'
import { createRequire, syncBuiltinESMExports } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { registerProgramPluginSources } from '../../support/program-plugin-sources.mjs'

const programRoot = new URL('../../../', import.meta.url)
const platformRequire = createRequire(new URL('packages/tooling/hep-deploy/platform-support/plugin/package.json', programRoot))
const webAppRequire = createRequire(platformRequire.resolve('@deepseek-ai/dsh-web-app'))
const loadNative = specifier => import(pathToFileURL(platformRequire.resolve(specifier)).href)
const programSources = registerProgramPluginSources(programRoot)
test.after(() => programSources.deregister())

const { Context } = await loadNative('@deepseek-ai/cordis')
const { Loader } = await loadNative('@deepseek-ai/cordis-plugin-loader')
const Connection = await loadNative('@deepseek-ai/dsh-client-connection')
const { default: WebServer } = await import('../../../apps/web/dsh-adapter/lib/platform-webserver.mjs')
const { auditStartupEntries } = await import(pathToFileURL(webAppRequire.resolve('@deepseek-ai/dsh-app-boot')).href)
const { registerShell } = await import('../../../packages/host/hep-web/src/register-shell.ts')
const { registerAuthenticatedUser } = await import('@harness-engineering-platform/hep-context/authenticated-peer')
const { background: webBackground } = await import('@harness-engineering-platform/hep-web/host-services')
const { platformModuleEntries } = await import('@harness-engineering-platform/hep-context/module-state')
const { background: workflowBackground } = await import('@harness-engineering-platform/hep-context/background')
const { workflowRuns } = await import('@harness-engineering-platform/hep-mcp/workflow-runs')
const databaseBrowser = await import('@harness-engineering-platform/hep-database-browser')

async function createShell(t, extensions, requiredModules = []) {
  const root = new Context()
  const assetRoot = mkdtempSync(join(tmpdir(), 'hep-module-isolation-'))
  const fixturePaths = {
    HARNESS_BUSINESS_AGENTS_ROOT: join(assetRoot, 'business-agents'),
    HARNESS_INSTANCE_STATE_ROOT: join(assetRoot, 'instances'),
  }
  const priorPaths = Object.keys(fixturePaths).map(name => [name, process.env[name]])
  Object.assign(process.env, fixturePaths)
  const spawn = childProcess.spawn
  const observer = t.mock.method(childProcess, 'spawn', (command, args, ...options) => {
    if (command !== 'docker') return spawn(command, args, ...options)
    assert.equal(args[0], 'events')
    return Object.assign(new EventEmitter(), { kill: () => true })
  })
  syncBuiltinESMExports()
  t.after(async () => {
    try { await root.fiber.dispose() }
    finally {
      observer.mock.restore()
      syncBuiltinESMExports()
      for (const [name, value] of priorPaths) {
        if (value === undefined) delete process.env[name]
        else process.env[name] = value
      }
      rmSync(assetRoot, { recursive: true, force: true })
    }
  })
  if (extensions) writeFileSync(join(assetRoot, 'workspace.json'), JSON.stringify({
    schemaVersion: 1, id: 'workspace-modules-fixture', legacyRoots: [], extensions,
  }))
  await root.plugin(Loader)
  await root.plugin(WebServer, { host: '127.0.0.1', port: 0 })
  await root.plugin(Connection)
  await root.plugin({ name: 'module-test-authentication', inject: ['connection', 'connection:authentication'], apply(ctx) {
    const peer = ctx.connection.createPeer({ principal: ctx.connection.browserPeer.principal })
    registerAuthenticatedUser(peer, () => 'platform-account:module-fixture', { platformRole: 'admin' })
    ctx.effect(() => () => peer.dispose())
    ctx['connection:authentication'].register({
      authenticate: request => request.headers.authorization === 'Bearer fixture' ? peer : undefined,
    })
  } })
  root.loader.builtins.shell = {
    inject: ['connection', 'webServer'],
    apply(ctx) { registerShell(ctx, assetRoot, { fallback: new URL('/hep/', root.webServer.getOrigin()).href }, requiredModules) },
  }
  await root.loader.create({ id: 'web-runtime', name: 'cordis:shell' })
  root.provide('platformContext', { describe: () => ({ programRoot: fileURLToPath(programRoot) }) })
  await root.plugin(databaseBrowser, { databaseBrowserEnabled: false })
  const url = new URL(root.webServer.publicPath('/'), root.webServer.getOrigin()).href.replace(/\/$/, '')
  return { root, url, assetRoot }
}

test('公开 platformWeb 路由按作用域唯一，卸载后由下一提供方接管', async t => {
  const { root } = await createShell(t)
  const web = root.platformWeb
  const first = await root.plugin({ apply() {} })
  const second = await root.plugin({ apply() {} })
  const handler = async () => ({ ok: true, value: 'first' })
  web.register(first.ctx, 'evaluation', handler)
  assert.throws(() => web.register(second.ctx, 'evaluation', async () => ({ ok: true, value: 'second' })), /平台路由已登记/)
  const call = () => web.dispatch('agents/runs/list', {}, new AbortController().signal, root.connection.browserPeer)
  assert.equal((await call()).value, 'first')
  await first.dispose()
  web.register(second.ctx, 'evaluation', async () => ({ ok: true, value: 'second' }))
  assert.equal((await call()).value, 'second')
  await second.dispose()
})

test('数据库接口在关闭时拒绝已登录浏览器请求，并要求平台浏览器 Peer', async t => {
  const { root, url } = await createShell(t)
  for (const [endpoint, payload] of [
    ['database/catalog', {}],
    ['database/execute', { sql: 'CREATE TABLE hep.fixture (id integer)' }],
  ]) {
    const response = await fetch(url + '/harness-platform/' + endpoint, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer fixture' },
      body: JSON.stringify({ type: 'client-request', rpcId: 'database-disabled-' + endpoint, method: endpoint, payload }),
    })
    assert.equal(response.status, 200)
    assert.equal((await response.json()).result.error.code, 'database_disabled')
    const invocation = await root.platformWeb.dispatch(endpoint, payload, new AbortController().signal)
    assert.equal(invocation.error.code, 'forbidden')
  }
})

test('业务管理的就绪状态随智能体和实例路由的装卸变化', async t => {
  const { root, url } = await createShell(t)
  root.loader.builtins['business-control-fixture'] = { apply() {} }
  await root.loader.create({ id: platformModuleEntries.business, name: 'cordis:business-control-fixture' })
  await root.loader.await()

  const assertReadiness = async (status, state) => {
    const response = await fetch(url + '/readyz', { headers: { authorization: 'Bearer fixture' } })
    assert.equal(response.status, status)
    const { ready, modules } = await response.json()
    assert.equal(ready, status === 200)
    assert.equal(modules.find(row => row.id === 'business').state, state)
    const probe = await fetch(url + '/readyz')
    assert.equal(probe.status, status)
    assert.deepEqual(await probe.json(), { ready })
  }
  const call = endpoint => root.platformWeb.dispatch(endpoint, {}, new AbortController().signal, root.connection.browserPeer)
  const register = (route, value) => root.plugin({ apply(ctx) {
    root.platformWeb.register(ctx, route, async () => ({ ok: true, value }))
  } })

  assert.equal((await fetch(url + '/healthz')).status, 200)
  assert.equal((await call('agents/business/list')).error.code, 'unavailable')
  await assertReadiness(503, 'degraded')
  const agentRoute = await register('agents', { agents: [] })
  assert.equal((await call('agents/business/list')).ok, true)
  await assertReadiness(503, 'degraded')
  await register('instances', { instances: [] })
  await assertReadiness(200, 'ok')
  await agentRoute.dispose()
  assert.equal((await call('agents/business/list')).error.code, 'unavailable')
  await assertReadiness(503, 'degraded')
  assert.equal((await call('instances/list')).ok, true)
})

test('管理 Profile 缺失或禁用必需条目时拒绝就绪，可选关闭仍被允许', async t => {
  const { root, url } = await createShell(t, [], ['assistant'])
  const probe = async (ok, state) => {
    const response = await fetch(url + '/readyz', { headers: { authorization: 'Bearer fixture' } })
    const { modules } = await response.json()
    assert.equal(response.status, ok ? 200 : 503, JSON.stringify(modules))
    assert.equal(modules.find(row => row.id === 'assistant').state, state)
    assert.equal(modules.find(row => row.id === 'gateway').state, 'disabled')
    assert.equal((await fetch(url + '/healthz')).status, 200)
  }
  await root.loader.await()
  await probe(false, 'failed')
  root.loader.builtins.assistantReady = { inject: ['platformWeb'], apply(ctx) {
    ctx.platformWeb.register(ctx, 'assistant', async () => ({ ok: true }))
  } }
  const id = await root.loader.create({ id: platformModuleEntries.assistant, name: 'cordis:assistantReady', disabled: true })
  await root.loader.await()
  await probe(false, 'failed')
  root.loader.remove(id)
  const active = await root.loader.create({ id, name: 'cordis:assistantReady' })
  await root.loader.await()
  await probe(true, 'ok')
  root.loader.remove(active)
  await root.loader.await()
  await probe(false, 'failed')
})

for (const [id, entryId] of Object.entries(platformModuleEntries)) {
  test(`可选条目 ${entryId} 抛错时外壳、其他模块及管理连接仍可用`, async t => {
    const { root, url, assetRoot } = await createShell(t)
    root.loader.builtins.ok = { apply() {} }
    root.loader.builtins.fail = { apply() { throw new Error('fixture: optional apply rejected') } }
    for (const entry of Object.values(platformModuleEntries)) {
      await root.loader.create({ id: entry, name: entry === entryId ? 'cordis:fail' : 'cordis:ok' })
    }
    await root.plugin({ apply(ctx) {
      root.platformWeb.register(ctx, 'agents', async () => ({ ok: true, value: { agents: [] } }))
      root.platformWeb.register(ctx, 'instances', async () => ({ ok: true, value: { instances: [] } }))
    } })
    await root.loader.await()
    const warnings = []
    await auditStartupEntries(root, 'hep module fixture', line => warnings.push(line))
    assert.match(warnings.join(''), new RegExp(entryId))
    assert.equal((await fetch(url + '/healthz')).status, 200)
    const readiness = await fetch(url + '/readyz', { headers: { authorization: 'Bearer fixture' } })
    assert.equal(readiness.status, 503)
    const { ready, modules } = await readiness.json()
    assert.equal(ready, false)
    assert.deepEqual(modules.filter(row => row.state !== 'ok').map(row => [row.id, row.state]), [[id, 'failed']])
    assert.ok(modules.find(row => row.id === id).since)
    assert.equal(root.loader.resolve('web-runtime').fiber.state, 2)
    const inventory = await fetch(url + '/harness-platform/inventory', {
      method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer fixture' },
      body: JSON.stringify({ type: 'client-request', rpcId: 'module-fixture-inventory', method: 'inventory', payload: {} }),
    })
    assert.equal(inventory.status, 200)
    assert.equal((await inventory.json()).result.value.root, assetRoot)
    const home = await root.platformWeb.dispatch('home', {}, new AbortController().signal, root.connection.browserPeer)
    assert.equal(home.ok, true)
    assert.deepEqual(home.value.instances, { ok: true, value: { instances: [] } })
  })
}

test('工作区扩展状态使用声明名称和原生装载结果，独立于其他原生插件', async t => {
  const { root, url } = await createShell(t, [
    { id: 'business', path: 'extensions/business', displayName: '业务扩展夹具', statusId: 'securityOperations' },
    { id: 'fixture-disabled', path: 'mcp', statusId: 'business' },
    { id: 'fixture-pending', path: 'extensions/pending', statusId: 'extension:business' },
    { id: 'fixture-duplicate-a', path: 'mcp', statusId: 'sharedAlias' },
    { id: 'fixture-duplicate-b', path: 'mcp', statusId: 'sharedAlias' },
    { id: 'fixture-without-alias', path: 'mcp' },
  ])
  root.loader.builtins.ok = { apply() {} }
  root.loader.builtins.fail = { apply() { throw new Error('fixture: optional apply rejected') } }
  const active = await root.loader.create({ id: 'business', name: 'cordis:fail' })
  await root.loader.create({ id: 'fixture-disabled', name: 'cordis:fail', disabled: true })
  await root.loader.create({ id: 'unrelated-native-plugin', name: 'cordis:ok' })
  await root.loader.await()
  const rpc = () => root.platformWeb.dispatch('modules', {}, new AbortController().signal, root.connection.browserPeer)
  const result = await rpc()
  assert.equal(result.ok, true)
  const rows = result.value
  assert.equal(rows.find(row => row.id === 'business').label, '智能体与实例管理')
  assert.deepEqual(rows.slice(Object.keys(platformModuleEntries).length).map(row => [row.id, row.label, row.state]), [
    ['securityOperations', '业务扩展夹具', 'failed'],
    ['extension:fixture-disabled', 'fixture-disabled', 'disabled'],
    ['extension:fixture-pending', 'fixture-pending', 'disabled'],
    ['extension:fixture-duplicate-a', 'fixture-duplicate-a', 'disabled'],
    ['extension:fixture-duplicate-b', 'fixture-duplicate-b', 'disabled'],
    ['extension:fixture-without-alias', 'fixture-without-alias', 'disabled'],
  ])
  const failed = rows.find(row => row.id === 'securityOperations')
  assert.equal(failed.recover, 'hep platform status')
  assert.equal((await rpc()).value.find(row => row.id === failed.id).since, failed.since)
  assert.equal((await fetch(url + '/healthz')).status, 200)
  const readiness = await fetch(url + '/readyz', { headers: { authorization: 'Bearer fixture' } })
  assert.equal(readiness.status, 503)
  assert.deepEqual((await readiness.json()).modules, rows)

  root.loader.remove(active)
  await root.loader.create({ id: active, name: 'cordis:ok' })
  await root.loader.await()
  const recovered = await fetch(url + '/readyz', { headers: { authorization: 'Bearer fixture' } })
  assert.equal(recovered.status, 200)
  const row = (await recovered.json()).modules.find(row => row.id === failed.id)
  assert.equal(row.state, 'ok')
  assert.equal(row.recover, undefined)
})

test('异步事件 reject 后进程仍响应，只有任务所属模块的状态降级', async t => {
  const { root, url } = await createShell(t)
  let work
  root.loader.builtins.assistant = {
    inject: ['platformWeb'], apply(ctx) {
      ctx.on('fixture/async', () => { work = webBackground(ctx, 'assistant', '异步事件夹具', async () => { throw new Error('fixture') }) })
    },
  }
  await root.loader.create({ id: platformModuleEntries.assistant, name: 'cordis:assistant' })
  await root.loader.await()
  assert.equal((await fetch(url + '/readyz', { headers: { authorization: 'Bearer fixture' } })).status, 200)
  root.emit('fixture/async')
  assert.ok(work)
  await work
  assert.equal((await fetch(url + '/healthz')).status, 200)
  const readiness = await fetch(url + '/readyz', { headers: { authorization: 'Bearer fixture' } })
  assert.equal(readiness.status, 503)
  const { modules } = await readiness.json()
  assert.deepEqual(modules.filter(row => row.state === 'degraded').map(row => row.id), ['assistant'])
  assert.match(modules.find(row => row.id === 'assistant').reason, /异步事件夹具/)
})

const evidenceRoot = process.env.HEP_RESILIENCE_EVIDENCE_ROOT
test('编排进度证据盘 ENOSPC 时平台继续响应并可恢复末次回执', { skip: !evidenceRoot, timeout: 10_000 }, async t => {
  const { root, url, assetRoot } = await createShell(t)
  const filesystem = statfsSync(evidenceRoot)
  assert.equal(filesystem.type, 0x01021994, '故障夹具必须是隔离 tmpfs')
  const capacity = filesystem.blocks * filesystem.bsize
  assert.ok(capacity >= 64 * 1024 && capacity <= 1024 * 1024, '故障夹具容量必须在 64 KiB 到 1 MiB')
  const store = workflowRuns(evidenceRoot, workflowBackground)
  const timerArmed = Promise.withResolvers(), writeFailed = Promise.withResolvers(), release = Promise.withResolvers()
  const occupancy = join(evidenceRoot, 'fill-test-disk.bin')
  t.after(() => { rmSync(occupancy, { force: true }); release.resolve() })
  const log = console.warn
  t.mock.method(console, 'warn', (message, name, ...args) => {
    if (name === '写入编排进度') writeFailed.resolve()
    else log(message, name, ...args)
  })
  const request = { config: {}, catalog: {}, version: {}, input: {}, executionId: 'tmpfs-progress', compositionId: 'fixture' }
  const accepted = await store.start(request, {}, async context => {
    context.progress({ status: 'running', processed: 1 })
    timerArmed.resolve()
    await release.promise
    return { result: { processed: 1 } }
  })
  await timerArmed.promise
  assert.throws(() => writeFileSync(occupancy, Buffer.alloc(capacity)), { code: 'ENOSPC' })
  assert.equal(statfsSync(evidenceRoot).bavail, 0)
  await writeFailed.promise
  assert.equal((await fetch(url + '/healthz')).status, 200)
  const inventory = await root.platformWeb.dispatch('inventory', {}, new AbortController().signal, root.connection.browserPeer)
  assert.equal(inventory.ok, true)
  assert.equal(inventory.value.root, assetRoot)
  assert.equal(store.inspect(accepted.run_id).status, 'running')
  assert.ok(readdirSync(join(evidenceRoot, '.hep/state/mcp/runs')).every(path => !path.endsWith('.tmp')))
  rmSync(occupancy)
  release.resolve()
  const deadline = AbortSignal.timeout(3000)
  while (store.active().length) await delay(10, undefined, { signal: deadline })
  assert.deepEqual(store.inspect(accepted.run_id).result, { processed: 1 })
  assert.equal(store.inspect(accepted.run_id).status, 'completed')
})
