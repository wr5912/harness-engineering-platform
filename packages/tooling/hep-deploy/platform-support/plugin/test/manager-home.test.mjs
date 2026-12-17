import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { requireLayout, requirePlatformLayout } from '@harness-engineering-platform/hep-context/directory-layout'
import { managerHome } from '@harness-engineering-platform/hep-context/manager-home'
import { createGitWorkspaceFixture } from '../../../../../../tests/support/testkit.mts'

test('环境中的管理 HOME 只覆盖所属数据根，跨工作区安装与备份按目标解析', t => {
  const root = mkdtempSync(join(tmpdir(), 'hep-home-scope-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const original = join(root, 'original'), data = join(root, 'target/manager-workspace/data'), targetHome = join(root, 'target/platform-manager-dsh-home')
  for (const directory of [original, data, join(targetHome, 'profiles/harness-platform')]) mkdirSync(directory, { recursive: true })
  writeFileSync(join(targetHome, 'profiles/harness-platform/package.json'), '{}')
  const environment = { HOME: root, HARNESS_ASSET_ROOT: join(root, 'original-data'), HARNESS_MANAGER_DSH_HOME: original }
  assert.equal(managerHome(environment.HARNESS_ASSET_ROOT, environment), original)
  assert.equal(managerHome(data, environment), targetHome)
  assert.throws(() => managerHome(join(root, 'legacy-data'), environment), /缺少已登记的实体管理助手 HOME/)
})

test('五仓数据根要求自己的实体管理 HOME，拒绝回退、覆盖和目录链接', t => {
  const root = mkdtempSync(join(tmpdir(), 'hep-five-homes-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const data = join(root, 'manager-workspace/harness-engineering-platform-data')
  const program = join(root, 'harness-engineering-platform')
  const legacy = join(data, '.hep/state/platform-home')
  const home = join(root, 'platform-manager-dsh-home')
  mkdirSync(legacy, { recursive: true })
  const env = { HOME: root, HARNESS_ASSET_ROOT: data }
  assert.throws(() => managerHome(data, env), /缺少已登记的实体管理助手 HOME/)
  const override = managerHome(data, { ...env, HARNESS_MANAGER_DSH_HOME: legacy })
  assert.throws(() => requirePlatformLayout(program, data, override), /须归属于同一五仓工作区/)
  symlinkSync(legacy, home, 'dir')
  assert.throws(() => managerHome(data, env), /缺少已登记的实体管理助手 HOME/)
  rmSync(home)
  rmSync(legacy, { recursive: true })
  createGitWorkspaceFixture(root)
  assert.equal(managerHome(data, env), home)
  assert.equal(requireLayout(requirePlatformLayout(program, data, home)), root)
})
