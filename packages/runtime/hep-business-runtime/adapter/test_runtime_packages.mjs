import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { installationClosure } from './runtime-packages.mjs'

test('HOME 回退投影不能反向增加不可变镜像的安装闭包', () => {
  const root = mkdtempSync(join(tmpdir(), 'hep-runtime-closure-'))
  try {
    const installation = join(root, 'installation')
    const manifest = (directory, value) => {
      mkdirSync(directory, { recursive: true })
      writeFileSync(join(directory, 'package.json'), JSON.stringify(value))
    }
    const cli = join(installation, 'apps/cli')
    manifest(cli, { name: 'dsh', dependencies: { alpha: '*', beta: '*' } })
    manifest(join(installation, 'node_modules/alpha'), { name: 'alpha' })
    const beta = join(installation, 'vendor/beta')
    manifest(beta, { name: 'beta' })
    const before = installationClosure(join(cli, 'package.json'), [installation])
    assert.deepEqual([...before.keys()], ['dsh', 'alpha'])
    // 模拟 /node_modules -> HOME/node_modules 中指回镜像的投影。
    mkdirSync(join(root, 'node_modules'), { recursive: true })
    symlinkSync(beta, join(root, 'node_modules/beta'), 'dir')
    assert.deepEqual(installationClosure(join(cli, 'package.json'), [installation]), before)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('镜像内部依赖链接逃逸仍然明确拒绝', () => {
  const root = mkdtempSync(join(tmpdir(), 'hep-runtime-escape-'))
  try {
    const installation = join(root, 'installation')
    const cli = join(installation, 'apps/cli')
    const outside = join(root, 'outside')
    mkdirSync(cli, { recursive: true })
    mkdirSync(outside)
    writeFileSync(join(cli, 'package.json'), JSON.stringify({ name: 'dsh', dependencies: { beta: '*' } }))
    writeFileSync(join(outside, 'package.json'), JSON.stringify({ name: 'beta' }))
    mkdirSync(join(installation, 'node_modules'))
    symlinkSync(outside, join(installation, 'node_modules/beta'), 'dir')
    assert.throws(() => installationClosure(join(cli, 'package.json'), [installation]), /outside immutable installation: beta/)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
