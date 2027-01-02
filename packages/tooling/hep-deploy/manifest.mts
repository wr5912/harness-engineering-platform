import { createHash } from 'node:crypto'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { collectEntries, type FileEntry } from '../../host/hep-context/contracts/file-entries.ts'
import { sha256File } from '../../host/hep-context/contracts/sha256-file.ts'
import type { RuntimeRole } from '../../runtime/hep-business-runtime/adapter/runtime-role.mts'
import type { FrozenCompositionAsset } from '../../host/hep-mcp/contracts/lfx-source-lock.ts'
import type { CliApplicationLayout } from './bundle-layout.mts'
import type { PluginReleaseMedia } from '../../host/hep-context/contracts/plugin-release-media.ts'
export type { FrozenCompositionAsset } from '../../host/hep-mcp/contracts/lfx-source-lock.ts'
export type { EntryType, FileEntry } from '../../host/hep-context/contracts/file-entries.ts'

export type Arch = 'amd64' | 'arm64'

export interface RuntimeEntry {
  version?: string
  source?: string
  sha256?: string
  path?: string
}

export interface ImageEntry {
  tag?: string
  id?: string
  fingerprint?: string
  arch?: Arch
  role?: RuntimeRole
  archive: string
  archiveSha256?: string
}

export interface DataEntry {
  commit?: string
  branch?: string | null
  /** 旧最小安装分别保留投影后的 commit、完整数据来源和管理资产来源。 */
  minimal?: boolean
  sourceCommit?: string
  sourceManagerHomeCommit?: string
  dirty?: boolean
  sensitive: boolean
  workspaceId?: string
  skills?: number
}

export interface Manifest {
  schemaVersion: 1
  installationGeneration?: typeof import('../../host/hep-context/contracts/installed-workspace-identity.ts').platformInstallationGeneration
  gitSnapshotPolicy?: 'shallow-v1'
  package: {
    name: string
    version: string
    commit: string
    branch?: string | null
    /** 打包时实际读取的 HEAD；commit 保留兼容，actual_commit 便于发布回执统一取值。 */
    actual_commit?: string
    dirty: boolean
    warnings?: string[]
    snapshot?: 'HEAD' | 'working-tree'
    cliLayout?: CliApplicationLayout
    deployLayout?: 'tooling-deploy-v1'
    arch: Arch
    createdAt: string
  }
  source: {
    home: string
    programRoot: string
    dataRoot?: string
    managerDshHome?: string
    programOrigin?: string
    dataOrigin?: string
  }
  files: FileEntry[]
  runtime: Record<string, RuntimeEntry>
  extensions?: Array<{ id: string; output: string }>
  pluginMedia?: PluginReleaseMedia
  frozenCompositions?: FrozenCompositionAsset[]
  managedRuntimeBundles?: string[]
  image?: ImageEntry
  browserTools?: ImageEntry
  postgres?: ImageEntry
  data?: DataEntry
  workspace?: {
    sourceRoot: string
    directoryLayoutVersion?: 3
    repositories: Array<{ name: 'control' | 'manager-home' | 'business'; source: string; path: string; commit: string; branch?: string | null; dirty: boolean; origin: string }>
  }
  sensitivePaths?: string[]
}

export { collectEntries, sha256File }

export const offlineManifestByteLimit = 64 * 1024 * 1024

export function sha256Text(value: string): string {
  return createHash('sha256').update(value).digest('hex')
}

export function readManifest(path: string): Manifest {
  const value = JSON.parse(readFileSync(path, 'utf8')) as Manifest
  if (!value?.package || !Array.isArray(value.files)) {
    throw new Error('manifest.json 格式无效')
  }
  if (value.schemaVersion !== 1) console.warn(`manifest warning: 清单版本为 ${value.schemaVersion}，采用当前可读取的字段`)
  if (!['amd64', 'arm64'].includes(value.package.arch)) console.warn(`manifest warning: 清单架构为 ${value.package.arch}，运行时使用实际文件`)
  return value
}

export function writeManifest(path: string, manifest: Manifest): void {
  const content = JSON.stringify(manifest) + '\n'
  if (Buffer.byteLength(content, 'utf8') >= offlineManifestByteLimit) {
    throw new Error(`离线包清单过大：${path}`)
  }
  writeFileSync(path, content, { mode: 0o644 })
}

export function writeChecksums(root: string, files: FileEntry[]): void {
  const entries = [...files.filter(file => file.type === 'file'), { path: 'manifest.json', sha256: sha256File(join(root, 'manifest.json')) }]
  const lines = entries.map(file => `${/[\\\n]/.test(file.path) ? '\\' : ''}${file.sha256}  ${file.path.replaceAll('\\', '\\\\').replaceAll('\n', '\\n')}`)
  writeFileSync(join(root, 'SHA256SUMS'), lines.join('\n') + '\n', { mode: 0o600 })
}

export function verifyEntries(root: string, expected: FileEntry[], ignoreExtra: string[] = []): string[] {
  const actual = collectEntries(root)
  const expectedMap = new Map(expected.map(entry => [entry.path, entry]))
  const actualMap = new Map(actual.map(entry => [entry.path, entry]))
  const problems: string[] = []
  for (const [path, entry] of expectedMap) {
    const found = actualMap.get(path)
    if (!found) { problems.push(`缺少文件：${path}`); continue }
    if (found.type !== entry.type) problems.push(`类型不符：${path}`)
    else if (entry.type === 'file' && found.sha256 !== entry.sha256) problems.push(`摘要不符：${path}`)
    else if (entry.type === 'file' && entry.mode !== undefined && found.mode !== entry.mode) problems.push(`权限不符：${path}`)
    else if (entry.type === 'symlink' && found.target !== entry.target) problems.push(`链接目标不符：${path}`)
  }
  const ignored = new Set(ignoreExtra)
  for (const path of actualMap.keys()) if (!expectedMap.has(path) && !ignored.has(path)) problems.push(`清单外文件：${path}`)
  return problems
}
