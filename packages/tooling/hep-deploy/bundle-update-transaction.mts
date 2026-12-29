import { lstatSync, readFileSync, realpathSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { atomicWrite } from '../../host/hep-assets/contracts/asset-files.ts'
import { assertPlatformInstallationGeneration, platformInstallationGeneration } from '../../host/hep-context/contracts/installed-workspace-identity.ts'
import { contract } from '../../host/hep-context/contracts/directory-layout.ts'
import { installationHome } from '../../runtime/hep-business-runtime/adapter/install-location.mts'
import { bundlePaths } from './bundle-layout.mts'
import type { InstallReport } from './install.mts'
import { containedBy, type InstallationLocation } from './installation-files.mts'
import { installationOperationPath } from './installation-lock.mts'
import type { ReplacementProgress, ReplacementSnapshot } from './installation-relocation.mts'
import { workspaceInstallDataPath } from './workspace.mts'

export type DirectoryStamp = { device: number; inode: number; mode: number }
const stages = ['quiescing', 'switching', 'installing', 'restoring', 'committed', 'rolled-back'] as const

export type BundleUpdateTransaction = {
  schemaVersion: 1
  installationGeneration: typeof platformInstallationGeneration
  kind: 'bundle-update'
  id: string
  phase: typeof stages[number]
  packageSha256: string
  suffix: string
  source: InstallationLocation
  target: InstallationLocation
  sourceLayoutVersion: number
  targetLayoutVersion: number
  original: DirectoryStamp
  previousDestination?: DirectoryStamp
  destination?: DirectoryStamp
  originalSessions: string[]
  taskSha256?: string
  restoreWithoutHealthEndpoints: boolean
  replacement: ReplacementSnapshot
  progress: ReplacementProgress
  sourceResourcesRestored?: boolean
  result?: InstallReport
}

export function stampDirectory(path: string) {
  const entry = lstatSync(path, { throwIfNoEntry: false })
  if (!entry) return
  if (!entry.isDirectory() || realpathSync(path) !== path || process.geteuid && entry.uid !== process.geteuid()) {
    throw new Error(`安装事务目录须为当前账户拥有的实体目录：${path}`)
  }
  return { device: entry.dev, inode: entry.ino, mode: entry.mode & 0o777 }
}

export function sameDirectory(left?: DirectoryStamp, right?: DirectoryStamp) {
  return Boolean(left && right && left.device === right.device && left.inode === right.inode)
}

function workspaceRoot(location: InstallationLocation, layoutVersion: number) {
  const [root] = location.roots
  if (location.roots.length !== 1 || root?.id !== 'workspace' || root.path !== resolve(root.path) || containedBy(root.path, installationHome())
    || location.prefix !== join(root.path, bundlePaths.program) || location.home !== join(root.path, bundlePaths.managerHome)
    || layoutVersion !== contract.splitWorkspace.version
    || location.dataRoot !== join(root.path, workspaceInstallDataPath(layoutVersion))) {
    throw new Error('待恢复操作的平台安装路径无效')
  }
  return root.path
}

export function readBundleTransaction(root: string) {
  const path = installationOperationPath(root)
  const file = lstatSync(path, { throwIfNoEntry: false })
  if (!file) throw new Error('没有匹配的全量更新事务')
  if (!file.isFile() || file.nlink !== 1 || (file.mode & 0o077) || process.geteuid && file.uid !== process.geteuid()) {
    throw new Error('安装事务须为当前账户的私有普通文件')
  }
  const value: BundleUpdateTransaction = JSON.parse(readFileSync(path, 'utf8'))
  assertPlatformInstallationGeneration(value.installationGeneration)
  if (value.schemaVersion !== 1 || value.kind !== 'bundle-update' || !stages.includes(value.phase)
    || !/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/u.test(value.id)
    || !/^\.backup-\d{4}-\d{2}-\d{2}T[\d-]+Z-[a-f0-9]{8}$/u.test(value.suffix)) throw new Error('全量更新事务记录无效')
  const sourceRoot = workspaceRoot(value.source, value.sourceLayoutVersion), targetRoot = workspaceRoot(value.target, value.targetLayoutVersion)
  if (targetRoot !== root || sourceRoot !== targetRoot || value.source.workspaceId !== value.target.workspaceId) {
    throw new Error('全量更新事务的工作区身份或目的地不符')
  }
  return value
}

export function describeBundleTransaction({ id, phase: stage, sourceLayoutVersion, targetLayoutVersion }: BundleUpdateTransaction) {
  return { id, stage, sourceLayoutVersion, targetLayoutVersion }
}

export function saveBundleTransaction(value: BundleUpdateTransaction) {
  const path = installationOperationPath(value.target.roots[0].path)
  atomicWrite(dirname(path), path, JSON.stringify(value, null, 2) + '\n', 0o600)
}
