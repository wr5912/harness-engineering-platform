import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import { defaultAssetRoot, paths, workspaceLocator } from '../paths.mts'

test('程序与数据根按 HEP 根变量独立派生，统一命令输出相同路径', () => {
  const environment = { HOME: '/fixture home', HEP_ROOT: '~/program', HEP_DATA_ROOT: '~/data',
    HARNESS_PROGRAM_ROOT: '/other-program', HARNESS_ASSET_ROOT: '/other-data' }
  const result = paths(environment)
  assert.equal(result.root, '/fixture home/program')
  assert.equal(result.dataRoot, '/fixture home/data')
  assert.equal(result.instances, '/fixture home/data/.hep/state/instances')
  assert.equal(result.artifacts, '/fixture home/data/.hep/state/artifacts')
  const entry = fileURLToPath(new URL('../hep.mts', import.meta.url))
  const command = spawnSync(process.execPath, [entry, 'paths', '--json'], {
    cwd: tmpdir(), env: { ...process.env, ...environment, HEP_NODE: process.execPath }, encoding: 'utf8',
  })
  assert.equal(command.status, 0, command.stderr)
  assert.equal(JSON.parse(command.stdout).dataRoot, result.dataRoot)
})

test('兼容旧工作区时通过同一 XDG 定位文件发现数据根，拒绝相对位置', t => {
  const root = mkdtempSync(join(tmpdir(), 'hep-paths-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const environment = { HOME: join(root, 'user'), XDG_CONFIG_HOME: join(root, 'xdg') }
  const locator = workspaceLocator(environment)
  mkdirSync(dirname(locator), { recursive: true })
  writeFileSync(locator, JSON.stringify({ assetRoot: '/site/data with spaces' }))
  assert.equal(defaultAssetRoot(environment), '/site/data with spaces')
  writeFileSync(locator, '{"assetRoot":"./data"}')
  assert.throws(() => defaultAssetRoot(environment), /绝对 assetRoot/)
})
