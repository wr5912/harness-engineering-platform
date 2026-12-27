import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { validateEnvSetting } from '@harness-engineering-platform/hep-context/environment-schema'
import { apply } from '../src/index.ts'
import { REMOTE_ACCESS_URL } from '../src/remote-access.ts'

const setting = 'HEP_PLATFORM_REMOTE_ACCESS_URL'
const shareUrl = 'https://192.0.2.11:18120/workbench/hep/'

function browserEntry(t, value) {
  const assetRoot = mkdtempSync(join(tmpdir(), 'hep-remote-access-'))
  t.after(() => rmSync(assetRoot, { recursive: true, force: true }))
  mkdirSync(join(assetRoot, 'config'))
  writeFileSync(join(assetRoot, 'config/sites.json'), JSON.stringify({ platform: '/workbench/hep/' }))
  const entries = []
  const warnings = []
  const saved = { HARNESS_ASSET_ROOT: process.env.HARNESS_ASSET_ROOT, [setting]: process.env[setting] }
  process.env.HARNESS_ASSET_ROOT = assetRoot
  if (value === undefined) delete process.env[setting]
  else process.env[setting] = value
  try {
    apply({
      logger: { warn: message => warnings.push(message) },
      inject(deps, apply) {
        assert.deepEqual(deps, ['webServer'])
        apply({ on(event, inject) {
          assert.equal(event, 'webserver/index-inject')
          inject(entries)
        } })
      },
    })
    return { entries, warnings }
  } finally {
    for (const [key, oldValue] of Object.entries(saved)) {
      if (oldValue === undefined) delete process.env[key]
      else process.env[key] = oldValue
    }
  }
}

test('分享地址使用独立的平台配置，浏览器只收到与平台基址匹配的地址', t => {
  assert.deepEqual(validateEnvSetting(setting, shareUrl, 'platform'), { value: shareUrl })
  assert.equal(validateEnvSetting(setting, shareUrl, 'instance').id, 'C-CFG-01')
  assert.deepEqual(browserEntry(t, shareUrl), {
    entries: [{ kind: 'global', name: REMOTE_ACCESS_URL, value: shareUrl }],
    warnings: [],
  })
  assert.deepEqual(browserEntry(t, undefined), { entries: [], warnings: [] })
})

test('分享地址拒绝登录参数、凭据、片段及不匹配的基址', t => {
  for (const bad of [
    shareUrl.replace('https:', 'http:'),
    shareUrl.replace('://', '://user:password@'),
    shareUrl + '?login=qr',
    shareUrl + '?',
    shareUrl + '#',
    shareUrl + '#ticket',
  ]) {
    assert.equal(validateEnvSetting(setting, bad, 'platform').id, 'C-CFG-01')
    const result = browserEntry(t, bad)
    assert.deepEqual(result.entries, [])
    assert.equal(result.warnings.length, 1)
    assert(!result.warnings[0].includes(bad))
  }
  const wrongBase = browserEntry(t, new URL('https://192.0.2.11:18120/hep/').href)
  assert.deepEqual(wrongBase.entries, [])
  assert.equal(wrongBase.warnings.length, 1)
})
