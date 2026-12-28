import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { Context } from '@deepseek-ai/cordis'
import * as plugin from '@harness-engineering-platform/hep-instances'
import { effectiveGatewayInstances } from '@harness-engineering-platform/hep-instances/business-instance'
import { registerAuthenticatedUser } from '@harness-engineering-platform/hep-context/authenticated-peer'

test('instances 装载、权限边界及卸载', { timeout: 8000 }, async t => {
  const root = await mkdtemp(join(tmpdir(), 'hep-plugin-instances-'))
  const ctx = new Context()
  t.after(async () => {
    await ctx.fiber.dispose()
    await rm(root, { recursive: true, force: true })
  })
  const signal = AbortSignal.timeout(5000)
  const routes = new Map()
  const modelRoute = Promise.withResolvers()
  ctx.provide('platformWeb', { assetRoot: root, notify() {}, register(owner, name, request) {
    routes.set(name, request)
    owner.effect(() => () => routes.delete(name))
    if (name === 'models') modelRoute.resolve(request)
  } })
  ctx.provide('platformContext', { dataRoot: root, describe: () => ({ dataRoot: root, programRoot: root }) })
  ctx.provide('platformPersistence', { instances: {} })
  const fiber = ctx.plugin(plugin)
  await fiber.await()
  const service = ctx.get('platformInstances')
  assert.ok(service)
  assert.equal(ctx.get('platformInstanceDirectory').recover, effectiveGatewayInstances)
  assert.equal(routes.get('instances'), service.request)
  const response = await service.request('list', {}, signal, undefined)
  assert.equal(response.ok, false)
  assert.equal(response.error.code, 'forbidden')
  const owner = { principal: { kind: 'owner' }, signal }
  assert.equal((await service.request('preview', { name: 'fixture', operation: 'reload' }, signal, owner)).error.code, 'forbidden')
  registerAuthenticatedUser(owner, () => 'fixture-owner')
  const registered = await routes.get('instances')('unregistered-endpoint', {}, signal, owner)
  assert.equal(registered.ok, false)
  assert.equal(registered.error.code, 'not_found')
  for (const endpoint of ['external/unknown', 'agentAccess/unknown']) {
    assert.equal((await service.request(endpoint, {}, signal, undefined)).error.code, 'forbidden')
    assert.equal((await service.request(endpoint, {}, signal, owner)).error.code, 'not_found')
  }
  assert.deepEqual(await import('@harness-engineering-platform/hep-instances/management').then(m => Object.keys(m).sort()),
    ['createInstancesHandler', 'parseJsonObjects'])
  ctx.provide('sessionController', {})
  ctx.provide('modelController', {})
  ctx.provide('settingsController', {})
  ctx.provide('llm', {})
  ctx.provide('credentials', {})
  assert.equal(routes.has('models'), false)
  const defaultModel = ctx.plugin({ name: 'fixture-agent-default-model', apply(child) {
    child.provide('agentDefaultModel', {})
  } })
  await defaultModel.await()
  const requestModel = await modelRoute.promise
  assert.equal((await requestModel('unregistered-endpoint', {}, signal, owner)).error.code, 'method_not_found')
  await defaultModel.dispose()
  assert.equal(routes.has('models'), false)
  await fiber.dispose()
  assert.equal(ctx.get('platformInstances'), undefined)
  assert.equal(ctx.get('platformInstanceDirectory'), undefined)
  assert.equal(routes.has('instances'), false)
  const disposed = await service.request('list', {}, signal, owner)
  assert.equal(disposed.ok, false)
  assert.equal(disposed.error.code, 'unavailable')
})
