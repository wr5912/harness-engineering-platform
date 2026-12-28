import { createHash } from 'node:crypto'
import { lstatSync, readdirSync, realpathSync, rmdirSync, rmSync, unlinkSync } from 'node:fs'
import { basename, join, relative } from 'node:path'
import { contract, withPhysicalDirectory } from '../../host/hep-context/contracts/directory-layout.ts'
import { processBirth } from '../../host/hep-context/contracts/platform-entry.ts'
import { acquireInstallationLease, installationLockRoot } from './installation-lock.mts'
import { releaseCommandScratchReference } from './layout/temporary-gc.mts'
import { acquireUpdateLock } from './platform-update-lock.mts'
import { persistUpdateReceipt, readUpdateReceipt, readUpdateRecord, type updateLocation } from './platform-update-receipt.mts'
import { assertPlatformSwitch, type PlatformSwitch } from './platform-update-switch.mts'

type Location = ReturnType<typeof updateLocation>
const scratchName = new RegExp(`^operation-command-${contract.segments.UUID}$`, 'u')
const digestPattern = /^[a-f0-9]{64}$/u
export const updateDigest = (content: string) => createHash('sha256').update(content).digest('hex')
export const updateReference = (location: Location) => `platform-update:${location.id}`

export function stagedDirectory(location: Location, name: string) {
  if (typeof name !== 'string' || !scratchName.test(name)) throw new Error('平台升级暂存位置无效')
  return join(location.binding.programRoot, '.tmp/work', name)
}

export function loadPlatformActivation(location: Location, receipt: NonNullable<ReturnType<typeof readUpdateReceipt>>) {
  const activation = receipt.activation
  const plan = readUpdateRecord(location, 'activation.json')
  const worker = readUpdateRecord(location, 'worker.mjs')
  if (!activation || !digestPattern.test(activation.planSha256) || !digestPattern.test(activation.workerSha256)
    || !Number.isSafeInteger(receipt.activationAttempt) || receipt.activationAttempt < 1
    || !plan || updateDigest(plan) !== activation.planSha256 || !worker || updateDigest(worker) !== activation.workerSha256) {
    throw new Error('平台升级执行器或恢复记录缺失或摘要不符')
  }
  const transaction = JSON.parse(plan) as PlatformSwitch
  assertPlatformSwitch(transaction, receipt.activationAttempt)
  if (transaction.before !== receipt.release.compatibility.programCommit || transaction.after !== receipt.release.components.program.commit) {
    throw new Error('平台升级恢复记录与签名制品不符')
  }
  return { transaction, candidate: stagedDirectory(location, activation.staging) }
}

export function recordActivationPhase(location: Location, previous: NonNullable<ReturnType<typeof readUpdateReceipt>>,
  status: string, details: object = {}) {
  const at = new Date().toISOString()
  const events = Array.isArray(previous.events) ? previous.events.slice(-95) : []
  const receipt = { ...previous, ...details, status, checkedAt: at,
    events: [...events, { attempt: previous.activationAttempt, status, at }] }
  persistUpdateReceipt(location, receipt)
  return receipt
}

export async function withPlatformActivationLock<T>(location: Location, action: (fd: number) => Promise<T> | T) {
  const { programRoot, dataRoot } = location.binding
  const lease = acquireInstallationLease(installationLockRoot(programRoot, dataRoot), 'platform-update', true)
  try {
    const lock = acquireUpdateLock(programRoot, location.id) ?? acquireUpdateLock(programRoot, location.id)
    if (!lock) throw new Error('平台更新锁已变化，请重试原事务')
    try { return await action(lease.fd) }
    finally { rmSync(lock, { recursive: true, force: true }) }
  } finally { lease.release() }
}

export function activationWorkerIdentity() {
  const birth = processBirth(process.pid)
  if (!birth) throw new Error('无法识别平台升级执行器进程')
  return { pid: process.pid, birth }
}

/** 完成后使用 GC 合同回收制品和回退用的备份。 */
export function finishPlatformActivation(location: Location, candidate: string, attempt: number) {
  if (!Number.isSafeInteger(attempt) || attempt < 1 || candidate !== stagedDirectory(location, basename(candidate))) {
    throw new Error('平台升级暂存或备份编号与事务不符')
  }
  const entry = lstatSync(candidate, { throwIfNoEntry: false })
  if (entry) {
    if (!entry.isDirectory() || realpathSync(candidate) !== candidate) throw new Error('平台升级暂存身份已变化')
    releaseCommandScratchReference(location.root, relative(location.root, candidate), updateReference(location))
  }
  const backup = join(location.directory, `backup-${attempt}`)
  const snapshot = lstatSync(backup, { throwIfNoEntry: false })
  if (!snapshot) return
  if (!snapshot.isDirectory() || realpathSync(backup) !== backup) throw new Error('平台升级备份身份已变化')
  withPhysicalDirectory(backup, anchor => {
    for (const name of readdirSync(anchor)) {
      if (!/^\d+$/u.test(name)) throw new Error('平台升级备份含有意外条目')
      unlinkSync(join(anchor, name))
    }
    if (realpathSync(anchor) !== backup) throw new Error('平台升级备份目录已变化')
  })
  rmdirSync(backup)
}
