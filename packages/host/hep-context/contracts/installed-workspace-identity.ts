import { createHash } from 'node:crypto'
import { lstatSync, readFileSync, realpathSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import layout from '../resources/directory-layout.json' with { type: 'json' }
import { workspaceLocalPath } from './paths.ts'

export type RuntimeImageIdentity = { id: string; fingerprint: string }
export const platformInstallationGeneration = 'seven-repositories-v1'
export const installedGitDirectory = '.hep/toolchain/installed/git'
export const installationOperationPath = (root: string) => root + '.installation-operation.json'

export function workspaceReplacementPending(dataRoot: string) {
  const data = resolve(dataRoot)
  const parent = dirname(data)
  const split = data === join(parent, layout.splitWorkspace.data)
  const workspace = split ? parent : dirname(parent)
  if (!split && data !== join(workspace, layout.repositories.data)) return false
  return Boolean(lstatSync(installationOperationPath(workspace), { throwIfNoEntry: false }))
}

export function installationDomainDigest(workspace: { id: string; root: string }, host: string, domain: string) {
  return createHash('sha256').update(
    JSON.stringify([platformInstallationGeneration, workspace.id, workspace.root, host, domain])).digest('hex')
}
export type InstalledWorkspaceIdentity = {
  directoryLayoutVersion?: number
  generation?: string
  workspaceId?: string
  validSources: boolean
  businessSource?: { commit: string; origin: string }
  runtime?: RuntimeImageIdentity
}
type InstallationManifest = {
  schemaVersion?: number
  installationGeneration?: string
  package?: { commit?: string }
  image?: Partial<RuntimeImageIdentity>
  data?: { workspaceId?: string }
  source?: { programOrigin?: string; dataOrigin?: string }
  workspace?: { directoryLayoutVersion?: number; repositories?: Array<{ name: string; path: string; commit: string; origin: string }> }
}
const identities = new Map<string, { revision: string; identity: InstalledWorkspaceIdentity }>()
const commit = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u
const imageDigest = /^sha256:[a-f0-9]{64}$/u
const repositories = [
  ['control', '.'], ['manager-home', layout.repositories.managerHome], ['business', layout.repositories.business],
] as const

/** 同一冻结程序提交用于离线包和签名更新的版本号。 */
export function platformBuildVersion(value: unknown) {
  return `0.0.0-dev.${typeof value === 'string' && commit.test(value) ? 'g' + value.slice(0, 12) : 'unknown'}`
}

function hasWorkspaceSources(manifest: InstallationManifest | null) {
  const declared = manifest?.workspace?.repositories
  return manifest?.schemaVersion === 1 && commit.test(manifest.package?.commit ?? '') && Boolean(manifest.data)
    && Boolean(manifest.source?.programOrigin) && Boolean(manifest.source?.dataOrigin) && Array.isArray(declared)
    && declared.length === repositories.length && repositories.every(([name, directory]) => declared.some(entry =>
      entry?.name === name && entry.path === directory && commit.test(entry.commit ?? '') && entry.origin))
}

function revisionOf(path: string) {
  const file = lstatSync(path, { bigint: true })
  if (!file.isFile() || realpathSync(path) !== path) throw new Error('须为已就位的普通文件')
  return [file.dev, file.ino, file.size, file.mtimeNs, file.ctimeNs].join(':')
}

export function runtimeImageIdentity(value: unknown) {
  const image = value as { id?: unknown; fingerprint?: unknown } | undefined
  if (typeof image?.id !== 'string' || typeof image.fingerprint !== 'string'
    || !imageDigest.test(image.id) || !imageDigest.test(image.fingerprint)) return
  return { id: image.id, fingerprint: image.fingerprint }
}

/** 安装清单包含完整文件索引，重复检查只使用缓存中的安装身份。 */
export function readInstallationIdentity(path: string): InstalledWorkspaceIdentity {
  const revision = revisionOf(path)
  const cached = identities.get(path)
  if (cached?.revision === revision) return cached.identity
  const manifest: InstallationManifest | null = JSON.parse(readFileSync(path, 'utf8'))
  const runtime = runtimeImageIdentity(manifest?.image)
  const validSources = hasWorkspaceSources(manifest)
  const business = validSources ? manifest?.workspace?.repositories?.find(repository => repository.name === 'business') : undefined
  const identity = {
    directoryLayoutVersion: manifest?.workspace?.directoryLayoutVersion,
    generation: manifest?.installationGeneration,
    workspaceId: manifest?.data?.workspaceId,
    validSources,
    ...(business && { businessSource: { commit: business.commit, origin: business.origin } }),
    ...(runtime && { runtime }) }
  if (revision !== revisionOf(path)) throw new Error('安装清单在核对期间变化，请重试')
  if (!cached && identities.size >= 16) identities.delete(identities.keys().next().value!)
  identities.set(path, { revision, identity })
  return identity
}

export function installedRuntimeImage(program: string) {
  const path = workspaceLocalPath(program, 'installation.json')
  if (lstatSync(path, { throwIfNoEntry: false })) return readInstallationIdentity(path).runtime
}

export function assertPlatformInstallationGeneration(generation: unknown): asserts generation is typeof platformInstallationGeneration {
  if (generation !== platformInstallationGeneration) throw new Error('旧版或无法识别的安装代际。请保留原现场，并使用新架构介质全新安装。')
}

export function hasPlatformInstallation(programRoot: string) {
  return ['installation.json', 'installation-resources.json'].some(name =>
    lstatSync(workspaceLocalPath(programRoot, name), { throwIfNoEntry: false }))
    || Boolean(lstatSync(join(programRoot, '.hep/toolchain/installed/bin/hep-env.sh'), { throwIfNoEntry: false }))
}

export function installedWorkspaceGit(programRoot: string) {
  const git = join(programRoot, installedGitDirectory, 'git')
  if (hasPlatformInstallation(programRoot) && lstatSync(git, { throwIfNoEntry: false })?.isFile() && realpathSync(git) === git) return git
  return 'git'
}

export function requireInstalledPlatformGeneration(programRoot: string, dataRoot: string) {
  const record = workspaceLocalPath(programRoot, 'installation.json')
  if (!lstatSync(record, { throwIfNoEntry: false })) throw new Error('缺少安装回执。请核对目标安装目录。')
  const installed = readInstallationIdentity(record)
  assertPlatformInstallationGeneration(installed.generation)
  if (!installed.validSources) throw new Error('安装回执缺少可核对的冻结仓库来源')
  const root = dirname(programRoot)
  const workspace = join(dataRoot, 'workspace.json')
  if (installed.directoryLayoutVersion !== layout.splitWorkspace.version
    || programRoot !== join(root, layout.repositories.program) || dataRoot !== join(root, layout.splitWorkspace.data)
    || !lstatSync(workspace, { throwIfNoEntry: false })?.isFile() || realpathSync(workspace) !== workspace
    || !/^workspace-[a-zA-Z0-9-]+$/u.test(installed.workspaceId ?? '')
    || JSON.parse(readFileSync(workspace, 'utf8'))?.id !== installed.workspaceId) {
    throw new Error('安装回执与当前程序根或数据根身份不一致')
  }
  return installed
}
