import assert from 'node:assert/strict'
import { existsSync, lstatSync, readdirSync, renameSync, symlinkSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import { packAgent } from '../agent/pack.mts'
import { zipExtract } from '../fsutil.mts'
import { sha256File } from '../manifest.mts'
import { fixture, write } from './agent-fixture.mjs'

const imageEntry = 'images/dsh-runtime.tar'

test('独立 ZIP 直接写入镜像归档，解包仍得到同样的普通文件', async t => {
  const f = fixture(t)
  const imagePath = join(f.resources, imageEntry)
  const expectedHash = sha256File(imagePath)
  const retained = join(f.root, 'retained-runtime.tar')
  renameSync(imagePath, retained)
  symlinkSync(retained, imagePath)
  const result = await packAgent(f.input, { onProgress(progress) {
    if (progress.stage !== 'archive') return
    const staging = join(f.out, '.staging')
    const [active] = readdirSync(staging)
    assert.ok(active)
    assert.equal(existsSync(join(staging, active, imageEntry)), false)
  } })
  const extracted = join(f.root, 'streamed')
  zipExtract(result.archive, extracted)
  const image = join(extracted, result.manifest.image.archive)
  assert.ok(lstatSync(image).isFile())
  assert.equal(sha256File(image), expectedHash)
  assert.equal(result.sha256, sha256File(result.archive))
})

test('独立出包拒绝校验后被替换的归档，并清除本次半包', async t => {
  const f = fixture(t)
  const imagePath = join(f.resources, imageEntry)
  const original = sha256File(imagePath)
  await assert.rejects(packAgent(f.input, { onProgress(progress) {
    if (progress.stage !== 'archive') return
    renameSync(imagePath, imagePath + '.original')
    write(imagePath, '另一个资源')
  } }), /镜像归档在出包期间发生变化/)
  assert.equal(sha256File(imagePath + '.original'), original)
  assert.deepEqual(readdirSync(join(f.out, '.staging')), [])
  assert.deepEqual(readdirSync(f.out), ['.staging'])
})
