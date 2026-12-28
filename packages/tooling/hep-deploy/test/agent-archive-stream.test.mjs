import assert from 'node:assert/strict'
import { existsSync, linkSync, lstatSync, readdirSync, renameSync, symlinkSync, unlinkSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import { packAgent } from '../agent/pack.mts'
import { zipExtract } from '../fsutil.mts'
import { sha256File } from '../manifest.mts'
import { fixture, write } from './agent-fixture.mjs'

const imageEntry = 'images/dsh-runtime.tar'

function activeBundles(f) {
  const root = join(f.input.assetRoot, '.tmp/work')
  return readdirSync(root).filter(name => name.startsWith('operation-agent-pack-'))
    .map(name => join(root, name, 'bundle'))
}

test('独立 ZIP 直接写入镜像归档，解包仍得到同样的普通文件', async t => {
  const f = fixture(t)
  const imagePath = f.platformArchive.path
  const expectedHash = sha256File(imagePath)
  const result = await packAgent(f.input, { onProgress(progress) {
    if (progress.stage !== 'archive') return
    const bundles = activeBundles(f)
    assert.equal(bundles.length, 1)
    assert.ok(existsSync(join(bundles[0], 'manifest.json')))
    assert.equal(existsSync(join(bundles[0], imageEntry)), false)
  } })
  assert.deepEqual(activeBundles(f), [])
  const extracted = join(f.root, 'streamed')
  zipExtract(result.archive, extracted)
  const image = join(extracted, result.manifest.image.archive)
  assert.ok(lstatSync(image).isFile())
  assert.equal(sha256File(image), expectedHash)
  assert.equal(result.sha256, sha256File(result.archive))
})

test('独立包拒绝由链接指向的镜像归档，即使文件摘要相同', async t => {
  const f = fixture(t)
  const path = f.platformArchive.path
  const retained = join(f.root, 'retained-runtime.tar')
  renameSync(path, retained)
  symlinkSync(retained, path)
  await assert.rejects(packAgent(f.input), /镜像归档须为平台保留的原始文件/)
})

test('平台出包共享原始镜像归档时，独立出包核对实际字节', async t => {
  const f = fixture(t)
  const imagePath = f.platformArchive.path
  const expected = sha256File(imagePath)
  const result = await packAgent(f.input, { onProgress(progress) {
    if (progress.stage !== 'archive') return
    const ctime = lstatSync(imagePath, { bigint: true }).ctimeNs
    const shared = join(f.root, 'platform-runtime.tar')
    linkSync(imagePath, shared)
    unlinkSync(shared)
    assert.notEqual(lstatSync(imagePath, { bigint: true }).ctimeNs, ctime)
  } })
  const extracted = join(f.root, 'parallel-pack')
  zipExtract(result.archive, extracted)
  assert.equal(sha256File(join(extracted, imageEntry)), expected)
})

test('独立出包拒绝校验后被替换的归档，并清除本次半包', async t => {
  const f = fixture(t)
  const imagePath = f.platformArchive.path
  const original = sha256File(imagePath)
  await assert.rejects(packAgent(f.input, { onProgress(progress) {
    if (progress.stage !== 'archive') return
    renameSync(imagePath, imagePath + '.original')
    write(imagePath, '另一个资源')
  } }), /镜像归档在出包期间发生变化/)
  assert.equal(sha256File(imagePath + '.original'), original)
  assert.deepEqual(activeBundles(f), [])
  assert.deepEqual(readdirSync(f.out), [])
})

test('独立包从链接的资源缓存收录实际 Docker 文件', async t => {
  const f = fixture(t)
  const resources = join(f.program, '.hep/state/docker-resources', f.input.arch)
  const retained = join(f.root, 'retained-docker-resources')
  renameSync(resources, retained)
  symlinkSync(retained, resources, 'dir')
  const result = await packAgent(f.input)
  const extracted = join(f.root, 'portable')
  zipExtract(result.archive, extracted)
  assert.ok(lstatSync(join(extracted, 'host-resources')).isDirectory())
  assert.equal(sha256File(join(extracted, 'host-resources/docker-compose')), sha256File(join(retained, 'docker-compose')))
})
