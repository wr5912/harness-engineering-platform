import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { managerHome } from '@harness-engineering-platform/hep-context/manager-home'

test('环境中的管理 HOME 只覆盖所属数据根，跨工作区安装与备份按目标解析', t => {
  const root = mkdtempSync(join(tmpdir(), 'hep-home-scope-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const original = join(root, 'original'), data = join(root, 'target/manager-workspace/data'), targetHome = join(root, 'target/platform-manager-dsh-home')
  for (const directory of [original, data, join(targetHome, 'profiles/harness-platform')]) mkdirSync(directory, { recursive: true })
  writeFileSync(join(targetHome, 'profiles/harness-platform/package.json'), '{}')
  const environment = { HOME: root, HARNESS_ASSET_ROOT: join(root, 'original-data'), HARNESS_MANAGER_DSH_HOME: original }
  assert.equal(managerHome(environment.HARNESS_ASSET_ROOT, environment), original)
  assert.equal(managerHome(data, environment), targetHome)
  assert.equal(managerHome(join(root, 'legacy-data'), environment), join(root, 'legacy-data/.hep/state/platform-home'))
})
