import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createRequire } from 'node:module'
import { pathToFileURL } from 'node:url'
import test from 'node:test'
import { Context } from '@deepseek-ai/cordis'
import { Loader } from '@deepseek-ai/cordis-plugin-loader'
import { HostConnectionService } from '@deepseek-ai/dsh-client-connection'
import WebServer from '@deepseek-ai/dsh-host-webserver'
import { background, registerShell } from '../lib/index.js'
import { platformModuleEntries } from '../src/modules/state.ts'

const require = createRequire(import.meta.url)
const webAppRequire = createRequire(require.resolve('@deepseek-ai/dsh-web-app'))
const { auditStartupEntries } = await import(pathToFileURL(webAppRequire.resolve('@deepseek-ai/dsh-app-boot')).href)

async function createShell(t) {
  const root = new Context()
  const assetRoot = mkdtempSync(join(tmpdir(), 'hep-module-isolation-'))
  t.after(async () => {
    await root.fiber.dispose()
    rmSync(assetRoot, { recursive: true, force: true })
  })
  await root.plugin(Loader)
  await root.plugin(WebServer, { host: '127.0.0.1', port: 0 })
  await root.plugin({ apply(ctx) {
    new HostConnectionService(ctx, [], {
      isAuthenticated: request => request.headers.authorization === 'Bearer fixture',
      authenticateApi: () => undefined,
    })
  } })
  root.loader.builtins.shell = {
    inject: ['connection', 'webServer'], apply(ctx) { registerShell(ctx, assetRoot, { fallback: root.webServer.getOrigin() }) },
  }
  await root.loader.create({ id: 'web-runtime', name: 'cordis:shell' })
  return { root, url: root.webServer.getOrigin(), assetRoot }
}

for (const [id, entryId] of Object.entries(platformModuleEntries)) {
  test(`可选条目 ${entryId} 抛错时外壳、其他模块及管理连接仍可用`, async t => {
    const { root, url, assetRoot } = await createShell(t)
    root.loader.builtins.ok = { apply() {} }
    root.loader.builtins.fail = { apply() { throw new Error('fixture: optional apply rejected') } }
    for (const entry of Object.values(platformModuleEntries)) {
      await root.loader.create({ id: entry, name: entry === entryId ? 'cordis:fail' : 'cordis:ok' })
    }
    await root.loader.await()
    const warnings = []
    await auditStartupEntries(root, 'hep module fixture', line => warnings.push(line))
    assert.match(warnings.join(''), new RegExp(entryId))
    assert.equal((await fetch(url + '/healthz')).status, 200)
    const readiness = await fetch(url + '/readyz')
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
    const home = await root.hepModules.dispatch('home', {}, new AbortController().signal, root.connection.browserPeer)
    assert.equal(home.ok, true)
    assert.equal(home.value.instances.ok, false)
  })
}

test('异步事件 reject 后进程仍响应，只有任务所属模块的状态降级', async t => {
  const { root, url } = await createShell(t)
  let work
  root.loader.builtins.assistant = {
    inject: ['hepModules'], apply(ctx) {
      ctx.on('fixture/async', () => { work = background(ctx, 'assistant', '异步事件夹具', async () => { throw new Error('fixture') }) })
    },
  }
  await root.loader.create({ id: platformModuleEntries.assistant, name: 'cordis:assistant' })
  await root.loader.await()
  assert.equal((await fetch(url + '/readyz')).status, 200)
  root.emit('fixture/async')
  assert.ok(work)
  await work
  assert.equal((await fetch(url + '/healthz')).status, 200)
  const readiness = await fetch(url + '/readyz')
  assert.equal(readiness.status, 503)
  const { modules } = await readiness.json()
  assert.deepEqual(modules.filter(row => row.state === 'degraded').map(row => row.id), ['assistant'])
  assert.match(modules.find(row => row.id === 'assistant').reason, /异步事件夹具/)
})
