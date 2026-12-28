import assert from 'node:assert/strict'
import test from 'node:test'
import { Context } from '@deepseek-ai/cordis'
import Loader from '@deepseek-ai/cordis-plugin-loader'
import { apply, Config, name } from '../src/index.ts'
import { DEFAULT_BRANDING } from '../contracts/defaults.ts'

test('品牌设置保留默认值和名称校验', async t => {
  const ctx = new Context()
  t.after(() => ctx.fiber.dispose())
  const plugin = ctx.plugin({ name, Config, apply })
  await plugin.await()
  assert.equal(name, 'hep-branding')
  assert.deepEqual(ctx.get('platformBranding')(), DEFAULT_BRANDING)
  assert.throws(() => Config({ branding: { name: ' \t' } }))
})

test('宿主获得已规范化的品牌设置，卸载时恢复设置状态', async t => {
  const ctx = new Context()
  t.after(() => ctx.fiber.dispose())
  const changes = []
  ctx.provide('settings', { configure(patch) {
    changes.push(patch)
    return () => changes.push('disposed')
  } })
  const plugin = ctx.plugin({ name, Config, apply }, { branding: { name: ' 研发平台 ', subtitle: ' ' } })
  await plugin.await()
  assert.deepEqual(ctx.get('platformBranding')(), { name: '研发平台', subtitle: '' })
  assert.deepEqual(changes, [{ auto: false }])
  await plugin.dispose()
  assert.equal(ctx.get('platformBranding'), undefined)
  assert.deepEqual(changes, [{ auto: false }, 'disposed'])
})

test('原生 Loader 更新品牌后沿用当前登记，卸载可移除读取服务', async t => {
  const ctx = new Context()
  t.after(() => ctx.fiber.dispose())
  await ctx.plugin(Loader)
  const id = await ctx.loader.create({ name: new URL('../src/index.ts', import.meta.url).href })
  await ctx.loader.await()
  const entry = ctx.loader.resolve(id)
  const { fiber } = entry
  const read = ctx.get('platformBranding')
  assert.ok(fiber)
  assert.deepEqual(read(), DEFAULT_BRANDING)

  await ctx.loader.update(id, { config: { branding: { name: ' 研发平台 ', subtitle: ' 测试环境 ' } } })
  assert.equal(entry.fiber, fiber)
  assert.equal(ctx.get('platformBranding'), read)
  assert.deepEqual(read(), { name: '研发平台', subtitle: '测试环境' })

  ctx.loader.remove(id)
  await ctx.loader.await()
  assert.equal(ctx.get('platformBranding'), undefined)
})
