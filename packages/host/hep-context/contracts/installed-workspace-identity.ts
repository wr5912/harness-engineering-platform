import { lstatSync, readFileSync, realpathSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { dirname, join } from 'node:path'
import layout from '../resources/directory-layout.json' with { type: 'json' }
import { retiredAgentRegistryPath, workspaceLocalPath } from './paths.ts'

export type RuntimeImageIdentity = { id: string; fingerprint: string }
export type InstalledWorkspaceIdentity = { directoryLayoutVersion?: number; validSources: boolean; runtime?: RuntimeImageIdentity }
type InstallationManifest = {
  schemaVersion?: number
  package?: { commit?: string }
  image?: Partial<RuntimeImageIdentity>
  data?: unknown
  source?: { programOrigin?: string; dataOrigin?: string }
  workspace?: { directoryLayoutVersion?: number; repositories?: Array<{ name: string; path: string; commit: string; origin: string }> }
}
const identities = new Map<string, { revision: string; identity: InstalledWorkspaceIdentity }>()
const commit = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u
const imageDigest = /^sha256:[a-f0-9]{64}$/u
const repositories = [
  ['control', '.'], ['manager-home', layout.repositories.managerHome], ['business', layout.repositories.business],
] as const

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
  const identity = { directoryLayoutVersion: manifest?.workspace?.directoryLayoutVersion, validSources: hasWorkspaceSources(manifest),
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

/** 历史安装或单仓回退的原文件可保留，当前来源选择从不读取它。 */
export function installedHistoricalAgentRegistry(program: string, data: string): boolean {
  const legacy = join(data, retiredAgentRegistryPath)
  if (!lstatSync(legacy, { throwIfNoEntry: false })?.isDirectory() || realpathSync(legacy) !== legacy) return false
  const installationPath = workspaceLocalPath(program, 'installation.json')
  if (!lstatSync(installationPath, { throwIfNoEntry: false })?.isFile()) return false
  if (!readInstallationIdentity(installationPath).validSources) return false
  const installed = JSON.parse(readFileSync(installationPath, 'utf8'))
  const components = workspaceLocalPath(program, 'applied-components.json')
  const applied = lstatSync(components, { throwIfNoEntry: false })?.isFile() && JSON.parse(readFileSync(components, 'utf8'))
  const expected = applied?.components?.['harness-engineering-platform-data']?.commit ?? installed.data?.commit
  if (!commit.test(expected ?? '')) return false
  const git = (...args: string[]) => spawnSync('git', ['--no-replace-objects', '-C', data, ...args], { encoding: 'utf8', timeout: 8000 })
  const head = git('rev-parse', 'HEAD'), paths = git('ls-tree', '-r', 'HEAD', '--', dirname(retiredAgentRegistryPath))
  if (head.status !== 0 || head.stdout.trim() !== expected || paths.status !== 0 || !paths.stdout.trim()) return false
  if (!paths.stdout.trim().split('\n').every(line => /^100(?:644|755) blob /.test(line)
    && line.split('\t')[1]?.startsWith(retiredAgentRegistryPath + '/'))) return false
  const status = git('status', '--porcelain', '--untracked-files=all', '--ignored=matching', '--', dirname(retiredAgentRegistryPath))
  return status.status === 0 && status.stdout.trim() === ''
}
