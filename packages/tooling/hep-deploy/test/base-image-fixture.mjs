import { createHash } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { mkdirSync, readdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

export function baseArchiveFixture(root, options = {}) {
  const directory = join(root, 'contents'), blobs = join(directory, 'blobs/sha256')
  mkdirSync(blobs, { recursive: true })
  const hash = text => createHash('sha256').update(text).digest('hex')
  const available = options.available ?? ['amd64', 'arm64'], manifests = [], entries = []
  for (const arch of ['amd64', 'arm64']) {
    const config = JSON.stringify({ architecture: arch, os: 'linux', config: {}, rootfs: { type: 'layers', diff_ids: [] } }), configHash = hash(config)
    const manifest = JSON.stringify({ schemaVersion: 2, mediaType: 'application/vnd.oci.image.manifest.v1+json',
      config: { mediaType: 'application/vnd.oci.image.config.v1+json', digest: `sha256:${configHash}`, size: Buffer.byteLength(config) }, layers: [] })
    manifests.push({ mediaType: 'application/vnd.oci.image.manifest.v1+json', digest: `sha256:${hash(manifest)}`, size: Buffer.byteLength(manifest), platform: { os: 'linux', architecture: arch } })
    if (!available.includes(arch)) continue
    writeFileSync(join(blobs, configHash), config + (options.corruptConfig === arch ? ' ' : ''))
    writeFileSync(join(blobs, hash(manifest)), manifest)
    entries.push({ Config: `blobs/sha256/${configHash}`, RepoTags: options.legacy ? ['node:fixture'] : null, Layers: [] })
  }
  // 根索引还列有未下载的其他平台，不能为了选择 ARM64 去读取它的不存在 blob。
  manifests.push({ digest: 'sha256:' + 'f'.repeat(64), platform: { os: 'linux', architecture: 'ppc64le' } })
  const index = JSON.stringify({ schemaVersion: 2, mediaType: 'application/vnd.oci.image.index.v1+json', manifests })
  const digest = `sha256:${hash(index)}`, reference = `node:fixture@${digest}`
  writeFileSync(join(directory, 'manifest.json'), JSON.stringify(options.pureOci ? [] : entries))
  if (!options.legacy) {
    writeFileSync(join(blobs, digest.slice(7)), index)
    writeFileSync(join(directory, 'oci-layout'), '{"imageLayoutVersion":"1.0.0"}')
    writeFileSync(join(directory, 'index.json'), JSON.stringify({ schemaVersion: 2, manifests: [{ mediaType: 'application/vnd.oci.image.index.v1+json', digest,
      size: Buffer.byteLength(index), annotations: { 'io.containerd.image.name': reference } }] }))
  }
  const archive = join(root, 'node-base.tar')
  execFileSync('tar', ['-cf', archive, '-C', directory, ...readdirSync(directory)])
  return { archive, directory, reference, digest }
}
