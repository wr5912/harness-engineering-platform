import { createPrivateKey, createPublicKey, sign, verify } from 'node:crypto'
import { runtimeImageIdentity, type RuntimeImageIdentity } from './installed-workspace-identity.ts'

export type PlatformUpdateRelease = {
  version: string; arch: 'amd64' | 'arm64'; from: string; to: string; media: string; manifestSha256: string;
  requirements?: PlatformUpdateRequirements
}

type UpdateCompatibility = {
  dshCommit: string; dshVersion: string; dshLockSha256: string; layoutVersion: number; dataLayoutSha256: string;
  runtime?: RuntimeImageIdentity
}
type PlatformUpdateRequirements = Omit<UpdateCompatibility, 'runtime'> & {
  runtime: RuntimeImageIdentity; platformPluginsSha256: string; postgres: 'unchanged'
}

const digest = /^[a-f0-9]{64}$/u
const commit = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u
const version = /^[0-9]+\.[0-9]+\.[0-9]+(?:-[a-zA-Z0-9.-]+)?$/u
const zip = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,120}\.zip$/u
const matches = (pattern: RegExp, value: unknown) => typeof value === 'string' && pattern.test(value)
export const platformCatalogByteLimit = 256 * 1024

export function platformUpdateRequirements(compatibility: UpdateCompatibility, platformPluginsSha256: string): PlatformUpdateRequirements | undefined {
  const { dshCommit, dshVersion, dshLockSha256, layoutVersion, dataLayoutSha256, runtime } = compatibility
  if (runtime) return { dshCommit, dshVersion, dshLockSha256, layoutVersion, dataLayoutSha256,
    runtime, platformPluginsSha256, postgres: 'unchanged' }
}

function validRequirements(value: PlatformUpdateRequirements | undefined) {
  return value && Object.keys(value).length === 8 && matches(commit, value.dshCommit) && matches(version, value.dshVersion)
    && matches(digest, value.dshLockSha256) && Number.isSafeInteger(value.layoutVersion) && value.layoutVersion > 0
    && matches(digest, value.dataLayoutSha256) && Boolean(runtimeImageIdentity(value.runtime))
    && Object.keys(value.runtime).length === 2 && matches(digest, value.platformPluginsSha256) && value.postgres === 'unchanged'
}

function checked(value: unknown, schemaVersion: 1 | 2): PlatformUpdateRelease[] {
  if (!Array.isArray(value) || !value.length || value.length > 200
    || !value.every(entry => entry && typeof entry === 'object' && Object.keys(entry).length === (schemaVersion === 2 ? 7 : 6)
      && (entry.arch === 'amd64' || entry.arch === 'arm64') && matches(version, entry.version)
      && matches(commit, entry.from) && matches(commit, entry.to)
      && entry.from !== entry.to && matches(zip, entry.media) && matches(digest, entry.manifestSha256)
      && (schemaVersion === 2 ? validRequirements(entry.requirements) : entry.requirements === undefined))) {
    throw new Error('平台版本目录包含无效的版本、升级路径或制品')
  }
  const keys = value.map(({ arch, from, to }) => `${arch}:${from}:${to}`)
  if (new Set(keys).size !== keys.length) throw new Error('平台版本目录存在重复的升级路径')
  return value
}

export function signPlatformUpdateCatalog(releases: unknown, privateKey: Buffer) {
  const key = createPrivateKey(privateKey)
  if (key.asymmetricKeyType !== 'ed25519') throw new Error('平台版本目录使用 Ed25519 签名')
  const schemaVersion = Array.isArray(releases) && releases.some(entry => entry?.requirements !== undefined) ? 2 : 1
  const payload = JSON.stringify({ kind: 'platform-update-catalog', schemaVersion, releases: checked(releases, schemaVersion) })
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
  if (kind !== 'platform-update-catalog' || (schemaVersion !== 1 && schemaVersion !== 2)) throw new Error('平台版本目录类型或版本无效')
  return checked(releases, schemaVersion)
}
