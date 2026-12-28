import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { Context } from '@deepseek-ai/cordis'
import { registerAuthenticatedUser } from '@harness-engineering-platform/hep-context/authenticated-peer'
import * as plugin from '@harness-engineering-platform/hep-delivery'

test('delivery 装载、权限边界及卸载', async t => {
  const root = await mkdtemp(join(tmpdir(), 'hep-plugin-delivery-'))
  const ctx = new Context()
  t.after(async () => {
    await ctx.fiber.dispose()
    await rm(root, { recursive: true, force: true })
  })
  const signal = AbortSignal.timeout(5000)
  const routes = new Map()
  ctx.provide('platformWeb', { notify() {}, register(owner, name, request) {
    routes.set(name, request)
    owner.effect(() => () => routes.delete(name))
  } })
  ctx.provide('platformContext', { dataRoot: root, describe: () => ({ dataRoot: root, programRoot: root }) })

  const fiber = ctx.plugin(plugin)
  await fiber.await()
  const service = ctx.get('platformDelivery')
  assert.ok(service)
  assert.equal(routes.get('delivery'), service.request)
  const response = await service.request('list', {}, signal, undefined)
  assert.equal(response.ok, false)
  assert.equal(response.error.code, 'forbidden')
  const owner = { principal: { kind: 'owner' }, signal }
  registerAuthenticatedUser(owner, () => 'platform-account:delivery-fixture', { platformRole: 'admin' })
  const listed = await routes.get('delivery')('list', {}, signal, owner)
  assert.equal(listed.ok, true)
  assert.match(listed.value.workspace_id, /^workspace-/)
  assert.deepEqual(listed.value.jobs, [])
  assert.deepEqual(listed.value.warnings, [])
  assert.throws(() => createRequire(import.meta.url).resolve('@harness-engineering-platform/hep-delivery/worker'),
    { code: 'ERR_PACKAGE_PATH_NOT_EXPORTED' })
  await fiber.dispose()
  assert.equal(ctx.get('platformDelivery'), undefined)
  assert.equal(routes.has('delivery'), false)
  assert.equal((await service.request('list', {}, signal, owner)).error.code, 'unavailable')
})
