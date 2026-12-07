import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { checkPluginCatalog } from './plugin-catalog.mts'

const root = new URL('../../', import.meta.url)
const read = (path: string) => readFileSync(new URL(path, root))

test('管理 Profile、候选节点和包 exports 的漂移均阻断目录校验', () => {
  assert.deepEqual(checkPluginCatalog(read), [])
  const profile = 'platform/profile/cordis.patch.yml'
  const original = read(profile).toString()
  for (const changed of [
    original.replace('    - id: hep-assets', '    - id: hep-wrong'),
    original + "\n- insert:\n    - id: hep-composition-runtime\n      name: candidate\n",
    original.replace('harness-platform/assets', 'harness-platform/context'),
  ]) assert.ok(checkPluginCatalog(path => path === profile ? Buffer.from(changed) : read(path)).length)
  const manifest = 'packages/business-feedback/package.json', pkg = JSON.parse(read(manifest).toString())
  delete pkg.exports['./client']
  assert.ok(checkPluginCatalog(path => path === manifest ? Buffer.from(JSON.stringify(pkg)) : read(path))
    .some(issue => issue.path === manifest && issue.message.includes('C02')))
})
