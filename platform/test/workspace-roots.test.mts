import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import test, { type TestContext } from 'node:test'
import { bundlePaths } from '../deploy/bundle-layout.mts'
import { verifyPlatformWorkspace } from '../workspace-roots.mts'

function fixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'hep-five-roots-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const { program, data, managerHome, business } = bundlePaths
  for (const path of [program, data, managerHome, business]) mkdirSync(join(root, path), { recursive: true })
  writeFileSync(join(root, 'manager-workspace/.manager-workspace'), '管理工作区\n')
  return { root, programRoot: join(root, program), dataRoot: join(root, data), home: join(root, managerHome), business: join(root, business) }
}

test('启动要求五个真实且互相独立的 Git 工作树', t => {
  const { root, programRoot, dataRoot, home, business } = fixture(t)
  for (const path of [root, programRoot, dataRoot, home, business]) {
    execFileSync('git', ['init', '--quiet', '-b', 'main', path])
  }
  assert.deepEqual(verifyPlatformWorkspace(programRoot, dataRoot, () => home), { root, source: 'git', repositories: 5 })
  assert.throws(() => verifyPlatformWorkspace(programRoot, dataRoot, () => dataRoot), /管理助手 HOME/)

  rmSync(business, { recursive: true })
  assert.throws(() => verifyPlatformWorkspace(programRoot, dataRoot, () => home), /五仓目录缺失/)
  symlinkSync(dataRoot, business)
  assert.throws(() => verifyPlatformWorkspace(programRoot, dataRoot, () => home), /不是实体目录/)
  rmSync(business)
  mkdirSync(business)
  writeFileSync(join(business, '.git'), `gitdir: ${join(dataRoot, '.git')}\n`)
  assert.throws(() => verifyPlatformWorkspace(programRoot, dataRoot, () => home), /互相独立/)
})

test('完整安装以介质清单校验五仓来源', t => {
  const { root, programRoot, dataRoot, home } = fixture(t)
  const path = join(programRoot, '.hep/state/installation.json')
  mkdirSync(dirname(path), { recursive: true })
  assert.throws(() => verifyPlatformWorkspace(programRoot, dataRoot, () => home), /安装介质清单/)
  const commit = '1'.repeat(40)
  const repositories = [
    { name: 'control', path: '.', origin: 'fixture/control', commit },
    { name: 'manager-home', path: bundlePaths.managerHome, origin: 'fixture/manager', commit },
    { name: 'business', path: bundlePaths.business, origin: 'fixture/business', commit },
  ]
  const receipt = { schemaVersion: 1, data: {}, package: { commit }, source: { programOrigin: 'fixture/program', dataOrigin: 'fixture/data' },
    workspace: { repositories } }
  writeFileSync(path, JSON.stringify(receipt))
  assert.deepEqual(verifyPlatformWorkspace(programRoot, dataRoot, () => home), { root, source: 'installation', repositories: 5 })
  repositories.pop()
  writeFileSync(path, JSON.stringify(receipt))
  assert.throws(() => verifyPlatformWorkspace(programRoot, dataRoot, () => home), /缺少五仓来源/)
})
