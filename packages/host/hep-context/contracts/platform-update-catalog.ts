import { createPrivateKey, createPublicKey, sign, verify } from 'node:crypto'

export type PlatformUpdateRelease = {
  version: string; arch: 'amd64' | 'arm64'; from: string; to: string; media: string; manifestSha256: string
}

const digest = /^[a-f0-9]{64}$/u
const commit = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u
const version = /^[0-9]+\.[0-9]+\.[0-9]+(?:-[a-zA-Z0-9.-]+)?$/u
const zip = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,120}\.zip$/u
export const platformCatalogByteLimit = 256 * 1024

function checked(value: unknown): PlatformUpdateRelease[] {
  if (!Array.isArray(value) || !value.length || value.length > 200
    || !value.every(entry => entry && typeof entry === 'object' && Object.keys(entry).length === 6
      && (entry.arch === 'amd64' || entry.arch === 'arm64') && typeof entry.version === 'string' && version.test(entry.version)
      && typeof entry.from === 'string' && commit.test(entry.from) && typeof entry.to === 'string' && commit.test(entry.to)
      && entry.from !== entry.to && typeof entry.media === 'string' && zip.test(entry.media)
      && typeof entry.manifestSha256 === 'string' && digest.test(entry.manifestSha256))) {
    throw new Error('平台版本目录包含无效的版本、升级路径或制品')
  }
  const keys = value.map(({ arch, from, to }) => `${arch}:${from}:${to}`)
  if (new Set(keys).size !== keys.length) throw new Error('平台版本目录存在重复的升级路径')
  return value
}

export function signPlatformUpdateCatalog(releases: unknown, privateKey: Buffer) {
  const key = createPrivateKey(privateKey)
  if (key.asymmetricKeyType !== 'ed25519') throw new Error('平台版本目录使用 Ed25519 签名')
  const payload = JSON.stringify({ kind: 'platform-update-catalog', schemaVersion: 1, releases: checked(releases) })
  const result = Buffer.from(JSON.stringify({ payload, signature: sign(null, Buffer.from(payload), key).toString('base64') }) + '\n')
  if (result.length > platformCatalogByteLimit) throw new Error('平台版本目录超出大小限制')
  return result
}

export function verifyPlatformUpdateCatalog(encoded: Buffer, trustedKey: Buffer) {
  if (!encoded.length || encoded.length > platformCatalogByteLimit) throw new Error('平台版本目录超出大小限制')
  const { payload, signature } = JSON.parse(encoded.toString('utf8'))
  if (typeof payload !== 'string' || typeof signature !== 'string' || !/^[A-Za-z0-9+/]{86}==$/u.test(signature)) {
    throw new Error('平台版本目录签名格式无效')
  }
  const key = createPublicKey(trustedKey)
  if (key.asymmetricKeyType !== 'ed25519' || !verify(null, Buffer.from(payload), key, Buffer.from(signature, 'base64'))) {
    throw new Error('平台版本目录签名不符')
  }
  const { kind, schemaVersion, releases } = JSON.parse(payload)
  if (kind !== 'platform-update-catalog' || schemaVersion !== 1) throw new Error('平台版本目录类型或版本无效')
  return checked(releases)
}
