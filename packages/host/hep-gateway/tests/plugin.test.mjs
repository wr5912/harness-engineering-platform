import assert from 'node:assert/strict'
import test from 'node:test'
import { Context } from '@deepseek-ai/cordis'
import * as plugin from '../lib/index.js'

test('gateway 原生装载身份与必需依赖', async t => {
  const ctx = new Context()
  t.after(() => ctx.fiber.dispose())
  assert.equal(plugin.name, 'hep-gateway')
  assert.ok(plugin.inject.includes('platformWeb'))
  assert.ok(plugin.inject.includes('platformBusinessControl'))
  const pending = ctx.plugin(plugin)
  assert.equal(pending.state, 0)
  await pending.dispose()
})
