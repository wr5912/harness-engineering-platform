import { lstatSync, readFileSync } from 'node:fs'
import { dirname } from 'node:path'
import { atomicWrite } from '../../host/hep-assets/contracts/asset-files.ts'
import { assertPlatformInstallationGeneration, platformInstallationGeneration } from '../../host/hep-context/contracts/installed-workspace-identity.ts'
import type { InstallReport } from './install.mts'
import { installationWorkspaceRoot, type DirectoryStamp, type InstallationLocation } from './installation-files.mts'
import { installationOperationPath } from './installation-lock.mts'
import type { ReplacementProgress, ReplacementSnapshot } from './installation-relocation.mts'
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
  const sourceRoot = installationWorkspaceRoot(value.source, value.sourceLayoutVersion)
  const targetRoot = installationWorkspaceRoot(value.target, value.targetLayoutVersion)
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
