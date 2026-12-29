import { createHash } from 'node:crypto'
import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync, renameSync, rmdirSync, rmSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { sameDirectoryMount, workspaceLocalPath, workspaceScratchDirectory } from '../../host/hep-context/contracts/paths.ts'
import { ensurePublicationParent, writeMigrationFile } from '../../host/hep-context/contracts/migration-file.ts'
import { verifyExtensionOnDisk, verifyExtensionRollback, type ExtensionPlan } from './workspace-extension-artifact.mts'
import { businessRuntimeSha, type planBusinessRuntimeProjection } from './business-runtime-projection.mts'
import { verifyManagerWorkspaceMount } from './manager-workspace-mount.mts'
import type { UpdateReport } from './update.mts'

export { acquireUpdateLock } from './platform-update-lock.mts'

export type UpdateBackup = { target: string; path: string; mode: number; existed: boolean; workspaceRoot: string; candidateDigest: string }
type RetiredBackup = { target: string; backup: string }

export function prepareManagedUpdateRestart(activation: UpdateReport['activation'], environment: NodeJS.ProcessEnv) {
  if (activation !== 'managed-restart') return false
  const workspace = environment.HARNESS_MANAGER_WORKSPACE_ROOT
  if (workspace) verifyManagerWorkspaceMount(workspace, environment)
  return true
}

export function verifyUpdateScratch(workspaceRoot: string, target: string) {
  let parent = dirname(target)
  let directory = lstatSync(parent, { throwIfNoEntry: false })
  while (!directory) {
    parent = dirname(parent)
    directory = lstatSync(parent, { throwIfNoEntry: false })
  }
  if (!directory.isDirectory() || realpathSync(parent) !== parent) throw new Error(`更新目标的父路径须为实体目录：${parent}`)
  const scratch = workspaceScratchDirectory(workspaceRoot, 'work')
  if (!sameDirectoryMount(parent, scratch)) throw new Error(`更新目标与所属工作区 .tmp 必须位于同一文件系统：${target}`)
}

export function writeUpdateArtifact({ workspaceRoot, target, mode }: UpdateBackup, value: string | Uint8Array) {
  ensurePublicationParent(target, workspaceRoot)
  writeMigrationFile(workspaceRoot, target, value, mode)
}

function removeStageEntry(path: string): string | undefined {
  try {
    const entry = lstatSync(path, { throwIfNoEntry: false })
    if (!entry) return
    if (entry.isDirectory() || entry.isFile()) rmSync(path, { recursive: entry.isDirectory(), force: true })
    else return '路径已不是普通目录或文件，原样保留'
  } catch (error) {
    return (error as NodeJS.ErrnoException).code ?? '清理暂存内容失败'
  }
}

function cleanupUpdateStage(stage: string): NonNullable<UpdateReport['cleanupWarnings']> {
  try {
    if (!lstatSync(stage).isDirectory() || realpathSync(stage) !== stage) {
      return [{ directory: stage, reason: '暂存路径已变更，原样保留' }]
    }
    const warnings = readdirSync(stage).flatMap(directory => {
      const reason = removeStageEntry(join(stage, directory))
      return reason ? [{ directory, reason }] : []
    })
    if (!warnings.length) rmdirSync(stage)
    return warnings
  } catch (error) {
    const reason = (error as NodeJS.ErrnoException).code
    return reason === 'ENOENT' ? [] : [{ directory: stage, reason: reason ?? '清理暂存目录失败' }]
  }
}

export function finishUpdate(programRoot: string, stage: string | undefined, lock: { release(): void }, report: UpdateReport) {
  try {
    if (!report.stage) return
    if (stage) report.scratch = stage
    if (stage && (report.status === 'applied' || report.status === 'unchanged' || report.recovery === 'verified')) {
      const warnings = cleanupUpdateStage(stage)
      if (warnings.length) report.cleanupWarnings = warnings
      else delete report.scratch
    }
    report.receipt = join(report.stage, 'receipt.json')
    writeMigrationFile(programRoot, report.receipt, JSON.stringify(report, null, 2) + '\n', 0o600, true)
  } finally { lock.release() }
}

const digest = (value: Uint8Array | string) => createHash('sha256').update(value).digest('hex')
const fileDigest = (path: string) => existsSync(path) ? digest(readFileSync(path)) : null

export function restoreBusinessRuntimeBackups(projection: ReturnType<typeof planBusinessRuntimeProjection>, backups: UpdateBackup[]) {
  const { before, after } = projection
  const assertDigest = (path: string, acceptable: Array<string | null>) => {
    if (!acceptable.includes(businessRuntimeSha(path))) throw new Error('业务 Runtime 制品或依赖投影已被并行替换')
  }
  for (const [path, expected] of Object.entries(before)) assertDigest(path, [expected, after[path]])
  const changes = backups.filter(backup => businessRuntimeSha(backup.target) !== before[backup.target])
  for (const backup of changes) {
    const bytes = readFileSync(backup.path)
    if (digest(bytes) !== before[backup.target]) throw new Error('业务 Runtime 备份摘要不符')
    assertDigest(backup.target, [after[backup.target]])
    writeUpdateArtifact(backup, bytes)
  }
}

function verifyArtifactRollback(backup: UpdateBackup) {
  const { target, path, existed, candidateDigest } = backup
  const entry = lstatSync(target, { throwIfNoEntry: false })
  const previous = existed ? fileDigest(path) : null
  if ((existed && !previous) || (entry && !entry.isFile()) || ![previous, candidateDigest].includes(fileDigest(target))) {
    throw new Error(`制品或备份在更新期间发生变化，保留当前文件：${target}`)
  }
}

function verifyRetiredRollback(retiredBackups: RetiredBackup[]) {
  for (const { target, backup } of retiredBackups) {
    if (lstatSync(target, { throwIfNoEntry: false })) throw new Error(`退役制品路径已被并行写入：${target}`)
    if (!lstatSync(backup, { throwIfNoEntry: false })) throw new Error(`退役制品备份缺失：${backup}`)
  }
}

export async function restoreUpdateArtifacts({
  backups, retiredBackups, extensionPlan, stop,
}: {
  backups: UpdateBackup[]; retiredBackups: RetiredBackup[]
  extensionPlan?: ExtensionPlan; stop?: () => Promise<void>
}) {
  if (extensionPlan) verifyExtensionRollback(extensionPlan)
  backups.forEach(verifyArtifactRollback)
  verifyRetiredRollback(retiredBackups)
  if (stop) await stop()
  backups.forEach(verifyArtifactRollback)
  if (extensionPlan) {
    verifyExtensionRollback(extensionPlan)
    const changed = extensionPlan.updates.some(item => fileDigest(backups.find(backup => backup.target === item.path)!.path) !== digest(item.before))
    if (changed) throw new Error('扩展装载记录备份摘要不符，未恢复')
  }
  verifyRetiredRollback(retiredBackups)
  for (const backup of backups) {
    if (backup.existed) writeUpdateArtifact(backup, readFileSync(backup.path))
    else rmSync(backup.target, { force: true })
  }
  for (const { target, backup } of retiredBackups) renameSync(backup, target)
  if (extensionPlan) verifyExtensionOnDisk(extensionPlan, 'before')
}
