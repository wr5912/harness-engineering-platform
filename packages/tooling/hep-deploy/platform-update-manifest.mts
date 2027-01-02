import { createHash, createPrivateKey, createPublicKey, sign, verify } from 'node:crypto'
import { lstatSync, readFileSync, readdirSync, realpathSync, writeFileSync } from 'node:fs'
import { isAbsolute, join, relative, resolve, sep } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { requireLayout, requirePlatformLayout, workspaceDirectoryLayout } from '../../host/hep-context/contracts/directory-layout.ts'
import { installedWorkspaceGit, platformInstallationGeneration, requireInstalledPlatformGeneration,
  runtimeImageIdentity, type RuntimeImageIdentity } from '../../host/hep-context/contracts/installed-workspace-identity.ts'
import { managerHome } from '../../host/hep-context/contracts/manager-home.ts'
import { dshSourceLockPath, readDshSourceLock } from '../../host/hep-context/contracts/source-lock.ts'
import { run } from './fsutil.mts'
import { sha256File, type Arch } from './manifest.mts'

export const manifestName = 'platform-update.json'
export const signatureName = 'platform-update.sig'
export const manifestByteLimit = 64 * 1024
export const signatureBytes = 64
export const platformLayoutResource = 'packages/host/hep-context/resources/directory-layout.json'
const migrationRoots = ['packages/host/hep-persistence-postgres/resources/migrations', 'platform/store/migrations']
export const programMigrationPath = (path: string) => migrationRoots.some(prefix => path === prefix || path.startsWith(prefix + '/'))
export const componentArchives = {
  program: 'program.tar',
  managerHome: 'manager-home.tar',
  platformPlugins: 'platform-plugins.tar',
} as const
const components = Object.keys(componentArchives) as (keyof typeof componentArchives)[]
const mediaEntries = [manifestName, signatureName, ...Object.values(componentArchives)].sort()
const commitPattern = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/
const digestPattern = /^[0-9a-f]{64}$/

type Target = { installationGeneration: typeof platformInstallationGeneration; arch: Arch; layoutVersion: number; dataLayoutSha256: string; programCommit: string;
  dshCommit: string; dshVersion: string; dshLockSha256: string; runtime: RuntimeImageIdentity }
type Payload = { commit: string; sha256: string; bytes: number }
type Component = keyof typeof componentArchives

function dictionary(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value))
}

function isPayload(value: unknown): value is Payload {
  return dictionary(value) && typeof value.commit === 'string' && commitPattern.test(value.commit)
    && typeof value.sha256 === 'string' && digestPattern.test(value.sha256)
    && typeof value.bytes === 'number' && Number.isSafeInteger(value.bytes) && value.bytes > 0
}

function checkedManifest(bytes: Buffer, target: Target) {
  const value: unknown = JSON.parse(bytes.toString('utf8'))
  if (!dictionary(value) || value.kind !== 'platform-update' || value.schemaVersion !== 1) {
    throw new Error('平台独立升级清单类型或版本无效')
  }
  if (value.arch !== target.arch) throw new Error('平台独立升级制品架构与此主机不一致')
  const required = value.compatibility
  if (!dictionary(required) || required.installationGeneration !== platformInstallationGeneration
    || required.installationGeneration !== target.installationGeneration
    || required.layoutVersion !== target.layoutVersion || required.dataLayoutSha256 !== target.dataLayoutSha256
    || required.dshCommit !== target.dshCommit || required.dshVersion !== target.dshVersion
    || required.dshLockSha256 !== target.dshLockSha256 || required.programCommit !== target.programCommit) {
    throw new Error('平台独立升级与已安装的程序、DSH 或数据目录合同不兼容')
  }
  const runtime = required.runtime
  if (!dictionary(runtime) || !runtimeImageIdentity(runtime) || !isDeepStrictEqual(runtime, target.runtime)) {
    throw new Error('平台独立升级与已安装的标准 Runtime 不兼容')
  }
  const payloads = value.components
  if (!dictionary(payloads) || Object.keys(payloads).length !== components.length
    || !components.every(name => Object.hasOwn(payloads, name) && isPayload(payloads[name]))) {
    throw new Error('平台独立升级清单须指定程序、管理 HOME 和平台插件三份制品')
  }
  return { payloads: payloads as Record<Component, Payload> }
}

function ordinaryFile(path: string) {
  const info = lstatSync(path)
  if (!info.isFile()) throw new Error(`平台独立升级制品须为普通文件：${path}`)
  return info
}

export function writePlatformUpdateManifest(root: string, signingKey: string, target: Target, commits: Record<Component, string>) {
  const key = createPrivateKey(readFileSync(signingKey))
  if (key.asymmetricKeyType !== 'ed25519') throw new Error('平台独立升级签名密钥须使用 Ed25519')
  const { arch, ...compatibility } = target
  const payloads = Object.fromEntries(components.map(name => {
    const path = join(root, componentArchives[name])
    return [name, { commit: commits[name], bytes: ordinaryFile(path).size, sha256: sha256File(path) }]
  }))
  const bytes = Buffer.from(JSON.stringify({ kind: 'platform-update', schemaVersion: 1, arch, compatibility, components: payloads }) + '\n')
  const checked = checkedManifest(bytes, target)
  writeFileSync(join(root, manifestName), bytes, { flag: 'wx', mode: 0o600 })
  writeFileSync(join(root, signatureName), sign(null, bytes, key), { flag: 'wx', mode: 0o600 })
  return { manifestSha256: createHash('sha256').update(bytes).digest('hex'), compatibility, components: checked.payloads }
}

function verifyArchives(root: string, payloads: Record<Component, Payload>) {
  return Object.fromEntries(components.map(name => {
    const payload = payloads[name]
    const archive = componentArchives[name]
    const path = join(root, archive)
    const before = ordinaryFile(path)
    if (before.size !== payload.bytes || sha256File(path) !== payload.sha256) throw new Error(`平台独立升级制品长度或摘要不符：${archive}`)
    const after = ordinaryFile(path)
    if (before.dev !== after.dev || before.ino !== after.ino || before.ctimeMs !== after.ctimeMs || before.mtimeMs !== after.mtimeMs) {
      throw new Error(`平台独立升级制品在核验期间发生变化：${archive}`)
    }
    return [name, { archive, ...payload }]
  }))
}

/** 只核对离线或在线取得的同一份制品。切换前须在受管暂存再次核验。 */
export function verifyPlatformUpdate(bundleRoot: string, trustedKey: string, target: Target) {
  const root = resolve(bundleRoot)
  if (realpathSync(root) !== root || !lstatSync(root).isDirectory()) throw new Error('平台独立升级须使用真实制品目录')
  if (JSON.stringify(readdirSync(root).sort()) !== JSON.stringify(mediaEntries)) throw new Error('平台独立升级制品目录缺件或包含清单外的文件')
  const publicKeyPath = realpathSync(resolve(trustedKey))
  const fromBundle = relative(root, publicKeyPath)
  if (!isAbsolute(fromBundle) && fromBundle !== '..' && !fromBundle.startsWith(`..${sep}`)) {
    throw new Error('平台独立升级须使用制品目录之外的受信公钥')
  }
  ordinaryFile(publicKeyPath)
  const key = createPublicKey(readFileSync(publicKeyPath))
  if (key.asymmetricKeyType !== 'ed25519') throw new Error('平台独立升级受信公钥须使用 Ed25519')
  const manifest = join(root, manifestName), signature = join(root, signatureName)
  if (ordinaryFile(manifest).size > manifestByteLimit || ordinaryFile(signature).size !== signatureBytes) {
    throw new Error('平台独立升级清单或签名长度无效')
  }
  const bytes = readFileSync(manifest)
  if (!verify(null, bytes, key, readFileSync(signature))) throw new Error('平台独立升级清单签名不符')
  const checked = checkedManifest(bytes, target)
  const payloads = verifyArchives(root, checked.payloads)
  const { arch, ...compatibility } = target
  return { status: 'verified' as const, manifestSha256: createHash('sha256').update(bytes).digest('hex'),
    arch, programCommit: target.programCommit, compatibility,
    components: payloads }
}

export function platformUpdateTargetMatches(target: Target, release: Pick<ReturnType<typeof verifyPlatformUpdate>, 'arch' | 'compatibility'>) {
  return isDeepStrictEqual(target, { arch: release.arch, ...release.compatibility })
}

export function platformUpdateTarget(programRoot: string, dataRoot: string) {
  const { runtime } = requireInstalledPlatformGeneration(programRoot, dataRoot)
  if (!runtime) throw new Error('安装回执缺少标准 Runtime 身份，未执行平台独立升级')
  const workspace = requireLayout(requirePlatformLayout(programRoot, dataRoot, managerHome(dataRoot)))
  const source = readDshSourceLock(programRoot, { requireIdentity: true })
  const arch = process.arch === 'x64' ? 'amd64' : process.arch
  if (arch !== 'amd64' && arch !== 'arm64') throw new Error('平台独立升级未声明支持此主机架构')
  const programCommit = run(installedWorkspaceGit(programRoot), ['-C', programRoot, 'rev-parse', 'HEAD']).trim()
  const target: Target = {
    installationGeneration: platformInstallationGeneration,
    arch, layoutVersion: workspaceDirectoryLayout(workspace).version, programCommit, dshCommit: source.commit, dshVersion: source.cli_version,
    dataLayoutSha256: sha256File(join(programRoot, platformLayoutResource)), dshLockSha256: sha256File(dshSourceLockPath(programRoot)),
    runtime,
  }
  return { workspace, target }
}
