import { createHash, randomUUID } from 'node:crypto'
import { existsSync, lstatSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import { verifyExtensionOnDisk, verifyExtensionRollback, type ExtensionPlan } from './security-operations-extension.mts'
import { businessRuntimeSha, type planBusinessRuntimeProjection } from './business-runtime-projection.mts'

export type UpdateBackup = { target: string; path: string; mode: number; existed: boolean }
type ProfileEntry = { source: string; target: string }
type RetiredBackup = { target: string; backup: string }

export function writeUpdateArtifact(path: string, value: string | Uint8Array, mode = 0o644) {
  mkdirSync(dirname(path), { recursive: true })
  const temporary = `${path}.update-${process.pid}-${randomUUID()}`
  try {
    writeFileSync(temporary, value, { mode })
    renameSync(temporary, path)
  } finally {
    rmSync(temporary, { force: true })
  }
}

const digest = (value: Uint8Array) => createHash('sha256').update(value).digest('hex')
const fileDigest = (path: string) => existsSync(path) ? digest(readFileSync(path)) : null

export function restoreBusinessRuntimeBackups(projection: ReturnType<typeof planBusinessRuntimeProjection>, backups: UpdateBackup[]) {
  const { before, after } = projection
  const assertDigest = (path: string, acceptable: Array<string | null>) => {
    if (!acceptable.includes(businessRuntimeSha(path))) throw new Error('业务 Runtime 制品或依赖投影已被并行替换')
  }
  for (const [path, expected] of Object.entries(before)) assertDigest(path, [expected, after[path]])
  const changes = backups.filter(backup => businessRuntimeSha(backup.target) !== before[backup.target])
  for (const { target, path, mode } of changes) {
    const bytes = readFileSync(path)
    if (digest(bytes) !== before[target]) throw new Error('业务 Runtime 备份摘要不符')
    assertDigest(target, [after[target]])
    writeUpdateArtifact(target, bytes, mode)
  }
}

function verifyProfileRollback(entries: ProfileEntry[], backups: UpdateBackup[]) {
  for (const { source, target } of entries) {
    const backup = backups.find(item => item.target === target)
    if (backup && ![backup.existed ? fileDigest(backup.path) : null, fileDigest(source)].includes(fileDigest(target))) {
      throw new Error('Profile 装载记录已被并行替换，未覆盖')
    }
  }
}

export async function restoreUpdateArtifacts({
  profileEntries, backups, retiredBackups, extensionPlan, stop,
}: {
  profileEntries: ProfileEntry[]; backups: UpdateBackup[]; retiredBackups: RetiredBackup[]
  extensionPlan?: ExtensionPlan; stop?: () => Promise<void>
}) {
  if (extensionPlan) verifyExtensionRollback(extensionPlan)
  verifyProfileRollback(profileEntries, backups)
  if (stop) await stop()
  verifyProfileRollback(profileEntries, backups)
  if (extensionPlan) {
    verifyExtensionRollback(extensionPlan)
    const changed = extensionPlan.updates.some(item => fileDigest(backups.find(backup => backup.target === item.path)!.path) !== digest(item.before))
    if (changed) throw new Error('扩展装载记录备份摘要不符，未恢复')
  }
  for (const { target, backup } of retiredBackups) {
    if (lstatSync(target, { throwIfNoEntry: false })) throw new Error(`退役制品路径已被并行写入：${target}`)
    if (!lstatSync(backup, { throwIfNoEntry: false })) throw new Error(`退役制品备份缺失：${backup}`)
  }
  for (const backup of backups) {
    if (backup.existed) writeUpdateArtifact(backup.target, readFileSync(backup.path), backup.mode)
    else rmSync(backup.target, { force: true })
  }
  for (const { target, backup } of retiredBackups) renameSync(backup, target)
  if (extensionPlan) verifyExtensionOnDisk(extensionPlan, 'before')
}
