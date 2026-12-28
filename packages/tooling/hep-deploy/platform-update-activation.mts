import { createHash } from 'node:crypto'
import { lstatSync, readdirSync, realpathSync, rmdirSync, rmSync, unlinkSync } from 'node:fs'
import { basename, join, relative } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { readAppliedPlatform } from '../../host/hep-context/contracts/applied-platform.ts'
import { contract, requireLayout, withPhysicalDirectory } from '../../host/hep-context/contracts/directory-layout.ts'
import { processBirth } from '../../host/hep-context/contracts/platform-entry.ts'
import { redactText } from '../../host/hep-context/contracts/redaction.ts'
import { acquireInstallationLease, installationLockRoot } from './installation-lock.mts'
import { inspectPersonalWorktrees } from './installation-repositories.mts'
import { releaseCommandScratchReference } from './layout/temporary-gc.mts'
import { foregroundReadyTimeoutMs } from './platform-readiness.mts'
import { managedState, waitForPlatformModuleReadiness, type PlatformServiceState } from './platform-service-state.mts'
import { acquireUpdateLock } from './platform-update-lock.mts'
import { persistUpdateReceipt, readUpdateReceipt, readUpdateRecord, type updateLocation } from './platform-update-receipt.mts'
import { assertPlatformSwitch, type PlatformSwitch } from './platform-update-switch.mts'
import { connectUpdateRpc, nativeUpdateReadTimeoutMs } from './update-activity.mts'

type Location = ReturnType<typeof updateLocation>
type Receipt = NonNullable<ReturnType<typeof readUpdateReceipt>>
type Service = PlatformServiceState | undefined
export type ActivationOutcome = 'applied' | 'rolled-back' | 'deferred' | 'activation-failed'
export type ActivationPhase = (status: string, details?: object) => Receipt
export type OriginalActivation = {
  service: PlatformServiceState | null
  sessions: string[]
  binding: ReturnType<typeof readAppliedPlatform> | null
  personal?: ReturnType<typeof developmentBinding>
}
const scratchName = new RegExp(`^operation-command-${contract.segments.UUID}$`, 'u')
const digestPattern = /^[a-f0-9]{64}$/u
export const updateDigest = (content: string) => createHash('sha256').update(content).digest('hex')
export const updateReference = (location: Location) => `platform-update:${location.id}`
export const activationError = (error: unknown) => redactText(error instanceof Error ? error.message : String(error)).slice(0, 600)
export const activationService = (location: Location) => managedState(location.binding.dataRoot, location.binding.programRoot)
export const sameActivationProcess = (a: Service, b: Service) => a?.pid === b?.pid && a?.birth === b?.birth && a?.url === b?.url

export function developmentBinding(dataRoot: string) {
  const personal = inspectPersonalWorktrees(dataRoot)
  return personal && { account: personal.developer, repositories: personal.repositories.map(repository => repository.path) }
}

export async function readActivationSessions(rpc: Awaited<ReturnType<typeof connectUpdateRpc>>) {
  const data = await rpc('session/list', { args: { _request: {} } }, true)
  if (!Array.isArray(data?.items) || data.items.some((item: { sessionId?: string }) => typeof item?.sessionId !== 'string')) {
    throw new Error('平台会话回读响应不完整')
  }
  return data.items.map((item: { sessionId: string }) => item.sessionId)
}

export async function verifyActivationService(location: Location, running: PlatformServiceState, original: OriginalActivation) {
  const expected = original.service
  if (expected && (running.host !== expected.host || running.port !== expected.port || running.url !== expected.url
    || (running.publicUrl ?? running.url) !== (expected.publicUrl ?? expected.url))) throw new Error('平台恢复后的入口地址与原服务不符')
  await waitForPlatformModuleReadiness(running, foregroundReadyTimeoutMs)
  const rpc = await connectUpdateRpc({ dataRoot: location.binding.dataRoot, readTimeoutMs: nativeUpdateReadTimeoutMs }, running)
  const [inventory, sessions] = await Promise.all([rpc('inventory', {}), readActivationSessions(rpc),
    rpc('mcp/list', {}), rpc('pluginManager/listPlugins', { args: {} }, true)])
  const { dataRoot, workspaceId, programRoot } = location.binding
  if (inventory?.root !== dataRoot || inventory.workspace?.root !== dataRoot || inventory.workspace?.id !== workspaceId
    || original.sessions.some(id => !sessions.includes(id)) || !sameActivationProcess(running, activationService(location))
    || !isDeepStrictEqual(readAppliedPlatform(programRoot, dataRoot) ?? null, original.binding)) {
    throw new Error('平台重启后工作区绑定、原会话或进程不符')
  }
  if (!isDeepStrictEqual(developmentBinding(dataRoot), original.personal)) {
    throw new Error('平台重启后开发者绑定或个人仓位置不符')
  }
  requireLayout(location.root)
  return { pid: running.pid, birth: running.birth, url: running.url, workspaceId, preservedSessions: original.sessions.length }
}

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

export function finalizePlatformActivation(location: Location, candidate: string, attempt: number, phase: ActivationPhase,
  status: ActivationOutcome, details: object) {
  if (!['applied', 'rolled-back', 'deferred', 'activation-failed'].includes(status)) throw new Error('平台升级结束状态无效')
  phase('finalizing', { ...details, outcome: status, cleanupError: null })
  try {
    finishPlatformActivation(location, candidate, attempt)
    // 释放维护锁后，调用者再发布可重试事务的终态。
    return () => phase(status)
  } catch (error) { phase('finalizing', { cleanupError: activationError(error) }) }
}
