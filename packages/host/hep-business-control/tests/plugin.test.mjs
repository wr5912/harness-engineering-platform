import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { Context } from '@deepseek-ai/cordis'
import * as plugin from '../lib/index.js'
import { managementService } from '@harness-engineering-platform/hep-business-control/managed-rpc'

test('business-control 装载、权限边界及卸载', async t => {
  const root = await mkdtemp(join(tmpdir(), 'hep-plugin-business-control-'))
  const ctx = new Context()
  t.after(async () => {
    await ctx.fiber.dispose()
    await rm(root, { recursive: true, force: true })
  })
  ctx.provide('platformContext', { dataRoot: root, describe: () => ({ dataRoot: root, programRoot: root }) })
  const instance = { agentId: 'fixture-agent', instanceId: 'fixture-instance' }
  ctx.provide('platformInstanceDirectory', {
    recover(assetRoot, configured) {
      assert.equal(assetRoot, root)
      return [...configured, instance]
    },
  })

  const fiber = ctx.plugin(plugin)
  await fiber.await()
  const service = ctx.get('platformBusinessControl')
  assert.ok(service)
  assert.equal(typeof service.providerFactories.localControlProvider, 'function')
  assert.equal(typeof service.providerFactories.httpControlProvider, 'function')
  assert.deepEqual(service.listProviders(), [])
  assert.deepEqual(service.authority.projectConfig({ gateway: { instances: [] } }).gateway.instances, [instance])
  await fiber.dispose()
  assert.equal(ctx.get('platformBusinessControl'), undefined)
  assert.deepEqual(service.authority.projectConfig({ gateway: { instances: [instance] } }).gateway.instances, [])
})

test('管理服务随可选 Web 装配注册，卸载时撤下入口并取消请求', { timeout: 5000 }, async t => {
  const root = await mkdtemp(join(tmpdir(), 'hep-management-service-'))
  const ctx = new Context()
  t.after(async () => {
    await ctx.fiber.dispose()
    await rm(root, { recursive: true, force: true })
  })
  ctx.provide('platformContext', { dataRoot: root })
  const owner = { principal: { kind: 'owner' } }
  const registered = new Map()
  const notifications = []
  let service
  const { promise: attached, resolve: attach } = Promise.withResolvers()
  const { promise: entered, resolve: markEntered } = Promise.withResolvers()
  const lifecycle = ctx.plugin({ name: 'fixture-management', apply(child) {
    service = managementService(child, 'delivery', async (endpoint, payload, signal) => {
      if (endpoint === 'pending') {
        markEntered()
        await new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }))
      }
      return { ok: true, value: { endpoint, payload, aborted: signal.aborted } }
    })
  } })
  await lifecycle.await()
  const signal = new AbortController().signal
  const denied = await service.request('preview', {}, signal, { principal: { kind: 'external' } })
  assert.equal(denied.error.code, 'forbidden')
  assert.equal((await service.request('preview', 'direct', signal, owner)).value.payload, 'direct')

  ctx.provide('platformWeb', {
    register(child, route, handler) {
      child.effect(() => {
        registered.set(route, handler)
        attach()
        return () => registered.delete(route)
      })
    },
    notify: domains => notifications.push(domains),
  })
  await attached
  const request = registered.get('delivery')
  assert.equal(request, service.request)
  await request('preview', {}, signal, owner)
  assert.equal((await request('start', {}, AbortSignal.abort(), owner)).error.code, 'aborted')
  assert.deepEqual(notifications, [])
  await request('start', {}, signal, owner)
  assert.deepEqual(notifications, [['agents', 'catalog']])

  const pending = request('pending', {}, signal, owner)
  await entered
  await lifecycle.dispose()
  assert.equal((await pending).value.aborted, true)
  assert.equal(registered.has('delivery'), false)
  assert.equal((await request('preview', {}, signal, owner)).error.code, 'unavailable')
})
