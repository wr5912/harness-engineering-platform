import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { gzipSync, zstdCompressSync } from 'node:zlib'
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { inspectImageArchive, loadImageArchive } from '../image.mts'
import { imageArchiveInspection } from '../image-archive.mts'

const hash = bytes => createHash('sha256').update(bytes).digest('hex')
function fixture(t, format, change) {
  const root = mkdtempSync(join(tmpdir(), 'hep-image-check-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const files = new Map()
  function blob(bytes) {
    const digest = hash(bytes), key = 'blobs/sha256/' + digest
    files.set(key, bytes)
    return { digest: 'sha256:' + digest, size: bytes.length }
  }
  const bytes = Buffer.alloc(2048)
  const data = format === 'gzip' ? gzipSync(bytes) : format === 'zstd' ? zstdCompressSync(bytes) : bytes
  const layer = blob(data), path = 'blobs/sha256/' + layer.digest.slice(7)
  const config = blob(Buffer.from(JSON.stringify({ os: 'linux', architecture: 'amd64', config: {},
    rootfs: { type: 'layers', diff_ids: [change === 'diff' ? 'sha256:' + hash('other') : 'sha256:' + hash(bytes)] } })))
  if (change === 'size') layer.size++
  if (change === 'missing') files.delete(path)
  if (change === 'replace') files.set(path, Buffer.alloc(data.length, 1))
  if (change === 'digest') layer.digest = 'sha256:' + hash('other')
  if (change === 'config') config.size++
  layer.mediaType = 'application/vnd.oci.image.layer.v1.tar' + (format === 'raw' ? '' : '+' + format)
  const manifest = blob(Buffer.from(JSON.stringify({ schemaVersion: 2, config, layers: [layer] })))
  if (change === 'manifest') manifest.size++
  if (format !== 'docker') files.set('index.json', JSON.stringify({ schemaVersion: 2, manifests: [manifest] }))
  files.set('manifest.json', JSON.stringify([{ Config: 'blobs/sha256/' + config.digest.slice(7), RepoTags: [],
    Layers: change === 'order' ? [] : [path] }]))
  mkdirSync(join(root, 'blobs/sha256'), { recursive: true })
  for (const [name, value] of files) writeFileSync(join(root, name), value)
  const archive = join(root, 'image.tar')
  execFileSync('tar', ['-C', root, '-cf', archive, ...files.keys()])
  return { archive, id: format === 'docker' ? config.digest : manifest.digest }
}

for (const format of ['raw', 'gzip', 'zstd', 'docker']) {
  test('按层校验原始归档及解压内容 ' + format, t => {
    const { archive, id } = fixture(t, format)
    assert.equal(inspectImageArchive(archive, '', 'amd64').id, id)
  })
}
for (const change of ['missing', 'replace', 'size', 'digest', 'diff', 'config', 'manifest', 'order']) {
  test('复用和首次装载均在访问 Docker 前拒绝不完整归档 ' + change, t => {
    const { archive, id } = fixture(t, 'gzip', change)
    assert.throws(() => inspectImageArchive(archive, '', 'amd64'), /镜像归档/)
    assert.throws(() => loadImageArchive(archive, { id, arch: 'amd64' }), /镜像归档/)
  })
}

test('同一阶段复用镜像层核验，缓存对象修改和同路径归档替换仍须验证', t => {
  const original = fixture(t, 'gzip')
  const damaged = fixture(t, 'gzip', 'replace')
  const inspect = imageArchiveInspection()
  const result = inspect(original.archive, '', 'amd64')
  result.id = damaged.id
  assert.equal(inspect(original.archive, '', 'amd64').id, original.id)
  copyFileSync(damaged.archive, original.archive)
  assert.throws(() => inspect(original.archive, '', 'amd64'), /镜像归档/)
})
