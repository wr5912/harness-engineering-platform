import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { Context } from '@deepseek-ai/cordis'
import { FeedbackCaptureError } from '@harness-engineering-platform/hep-business-feedback/evidence'
import * as plugin from '../lib/index.js'

test('feedback 装载、权限边界及卸载', async t => {
  const root = await mkdtemp(join(tmpdir(), 'hep-plugin-feedback-'))
  const ctx = new Context()
  t.after(async () => {
    await ctx.fiber.dispose()
    await rm(root, { recursive: true, force: true })
  })
  const signal = AbortSignal.timeout(5000)
  const workspace = { id: 'workspace-feedback-fixture' }
  ctx.provide('platformContext', { dataRoot: root, describe: () => ({ dataRoot: root, programRoot: root, workspace }) })

  const fiber = ctx.plugin(plugin)
  await fiber.await()
  const service = ctx.get('platformFeedback')
  assert.ok(service)
  const response = await service.management('feedback/list', {}, signal, undefined)
  assert.equal(response.ok, false)
  assert.equal(response.error.code, 'forbidden')
  const owner = { principal: { kind: 'owner' } }
  const noStore = await service.management('feedback/list', {}, signal, owner)
  assert.equal(noStore.error.code, 'feedback_store_unavailable')
  assert.throws(() => service.receive({ workspaceId: 'workspace-unrelated' }, '', {}, {}),
    error => error instanceof FeedbackCaptureError && error.status === 403)
  await assert.rejects(service.receive({ workspaceId: workspace.id }, '', {}, {}),
    error => error instanceof FeedbackCaptureError && error.status === 503)
  await fiber.dispose()
  assert.equal(ctx.get('platformFeedback'), undefined)
  assert.equal((await service.management('feedback/list', {}, signal, owner)).error.code, 'unavailable')
  assert.throws(() => service.receive({ workspaceId: workspace.id }, '', {}, {}),
    error => error instanceof FeedbackCaptureError && error.status === 503)
})
