import assert from 'node:assert/strict'
import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { collectEntries } from '@harness-engineering-platform/hep-context/file-entries'
import { harnessDigest } from '../../../host/hep-assets/contracts/installed-harness-digest.ts'
import { harnessDigest as deploymentHarnessDigest } from '../agent/layout.mts'
import { collectEntries as deploymentCollectEntries } from '../manifest.mts'

test('独立启动与部署共用兼容现有清单的 Harness 摘要', t => {
  const root = mkdtempSync(join(tmpdir(), 'hep-installed-harness-digest-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const plain = join(root, 'a.txt')
  const binary = join(root, 'nested/b.bin')
  const link = join(root, 'link')
  mkdirSync(join(root, 'nested'))
  writeFileSync(binary, Buffer.from([0x48, 0x00, 0xff]))
  writeFileSync(plain, 'harness\n')
  chmodSync(binary, 0o700)
  chmodSync(plain, 0o640)
  symlinkSync('missing.txt', link)

  assert.equal(deploymentCollectEntries, collectEntries)
  assert.equal(deploymentHarnessDigest, harnessDigest)
  assert.deepEqual(collectEntries(root).map(entry => entry.path), ['a.txt', 'link', 'nested/b.bin'])
  assert.deepEqual(collectEntries(root, ['b.bin']).map(entry => entry.path), ['a.txt', 'link'])
  const installed = '680126d0386f1d6d291541810f5f38dd45521438ddf2d26d278ba67453340b1f'
  assert.equal(harnessDigest(root), installed)

  chmodSync(plain, 0o644)
  assert.notEqual(harnessDigest(root), installed)
  chmodSync(plain, 0o640)
  unlinkSync(link)
  symlinkSync('another-missing.txt', link)
  assert.notEqual(harnessDigest(root), installed)
  unlinkSync(link)
  symlinkSync('missing.txt', link)
  writeFileSync(binary, Buffer.from([0x48, 0x00, 0xfe]))
  assert.notEqual(harnessDigest(root), installed)
})
