import assert from 'node:assert/strict'
import test from 'node:test'
import { registerWebSourceAssets } from '../../../packages/host/hep-web/tests/web-test-source.mjs'
import { registerProgramPluginSources } from '../../support/program-plugin-sources.mjs'

const programSources = registerProgramPluginSources(new URL('../../../', import.meta.url))
const webAssets = registerWebSourceAssets()
test.after(() => {
  webAssets.deregister()
  programSources.deregister()
})

const { apply, Config, inject, name, registerShell } = await import('@harness-engineering-platform/hep-web')
const { registerShell: currentShell } = await import('../../../packages/host/hep-web/src/register-shell.ts')

test('管理站点通过 DSH 原生 Web 配置装载并要求已绑定的数据根', async () => {
  assert.equal(name, 'hep-web')
  assert.equal(typeof Config, 'function')
  assert.equal(registerShell, currentShell)
  assert.ok(inject.includes('webServer'))
  assert.ok(inject.includes('platformBranding'))
  const previous = process.env.HARNESS_ASSET_ROOT
  delete process.env.HARNESS_ASSET_ROOT
  try { await assert.rejects(apply({}, {}), /未设置 HARNESS_ASSET_ROOT/) }
  finally { if (previous !== undefined) process.env.HARNESS_ASSET_ROOT = previous }
})
