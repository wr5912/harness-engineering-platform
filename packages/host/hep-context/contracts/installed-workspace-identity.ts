import { lstatSync, readFileSync, realpathSync } from 'node:fs'
import layout from '../resources/directory-layout.json' with { type: 'json' }

export type InstalledWorkspaceIdentity = { directoryLayoutVersion?: number; validSources: boolean }
type InstallationManifest = {
  schemaVersion?: number
  package?: { commit?: string }
  data?: unknown
  source?: { programOrigin?: string; dataOrigin?: string }
  workspace?: { directoryLayoutVersion?: number; repositories?: Array<{ name: string; path: string; commit: string; origin: string }> }
}
const identities = new Map<string, { revision: string; identity: InstalledWorkspaceIdentity }>()
const commit = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u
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

/** 安装清单包含完整文件索引，目录检查只保留来源校验结果及布局版本。 */
export function readInstallationIdentity(path: string): InstalledWorkspaceIdentity {
  const revision = revisionOf(path)
  const cached = identities.get(path)
  if (cached?.revision === revision) return cached.identity
  const manifest: InstallationManifest | null = JSON.parse(readFileSync(path, 'utf8'))
  const identity = { directoryLayoutVersion: manifest?.workspace?.directoryLayoutVersion, validSources: hasWorkspaceSources(manifest) }
  if (revision !== revisionOf(path)) throw new Error('安装清单在核对期间变化，请重试')
  if (!cached && identities.size >= 16) identities.delete(identities.keys().next().value!)
  identities.set(path, { revision, identity })
  return identity
}
