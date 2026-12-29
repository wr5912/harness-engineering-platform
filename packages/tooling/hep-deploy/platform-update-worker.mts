// 本文件打包成工作区事务执行器。切换及恢复期间不从正在更新的程序目录加载实现。
import { spawnSync } from 'node:child_process'
import { lstatSync, realpathSync } from 'node:fs'
import { join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { readAppliedPlatform } from '../../host/hep-context/contracts/applied-platform.ts'
import { requireLayout } from '../../host/hep-context/contracts/directory-layout.ts'
import { platformAddressArgs } from '../../host/hep-context/contracts/platform-entry.ts'
import { inspectPersonalWorktrees } from './installation-repositories.mts'
import { allocateCommandScratch } from './layout/temporary-gc.mts'
import { managedState, ownsPort, waitForPlatformModuleReadiness, type PlatformServiceState } from './platform-service-state.mts'
import { activationWorkerIdentity, finishPlatformActivation, loadPlatformActivation, recordActivationPhase,
  withPlatformActivationLock } from './platform-update-activation.mts'
import { platformUpdateTarget } from './platform-update-manifest.mts'
import { readUpdateReceipt, switchInProgress, updateLocation } from './platform-update-receipt.mts'
import { switchPlatformFiles, verifyPlatformSwitch, type PlatformSwitch } from './platform-update-switch.mts'
import { connectUpdateRpc, readUpdateActivity, type BusyItem } from './update-activity.mts'

type Location = ReturnType<typeof updateLocation>
type Service = PlatformServiceState | undefined
type Original = {
  service: PlatformServiceState | null
  sessions: string[]
  binding: ReturnType<typeof readAppliedPlatform> | null
  personal?: ReturnType<typeof developmentBinding>
}

const readyTimeoutMs = 90_000
const stateOf = (location: Location) => managedState(location.binding.dataRoot, location.binding.programRoot)
const reportError = (error: unknown) => (error instanceof Error ? error.message : String(error)).slice(0, 600)
const sameProcess = (a: Service, b: Service) => a?.pid === b?.pid && a?.birth === b?.birth && a?.url === b?.url

function developmentBinding(dataRoot: string) {
  const personal = inspectPersonalWorktrees(dataRoot)
  return personal && { account: personal.developer, repositories: personal.repositories.map(repository => repository.path) }
}

function launcher(location: Location) {
  const executable = join(location.binding.programRoot, 'packages/tooling/hep-deploy/platform-support/dsh-platform')
  if (!lstatSync(executable).isFile() || realpathSync(executable) !== executable) throw new Error('启动入口须为程序仓实体文件')
  return executable
}

function invokeLifecycle(location: Location, args: string[], guard: number) {
  const result = spawnSync(launcher(location), args, { cwd: location.binding.programRoot,
    stdio: ['ignore', 'ignore', 'ignore', guard], timeout: readyTimeoutMs + 30_000 })
  if (result.status !== 0 || result.error) {
    throw new Error(`平台 ${args[0]} 未完成（${(result.error as NodeJS.ErrnoException)?.code ?? result.signal ?? result.status}）`)
  }
}

function stop(location: Location, guard: number) {
  invokeLifecycle(location, ['stop'], guard)
  if (stateOf(location)) throw new Error('平台仍在运行，暂停文件切换')
}

function start(location: Location, service: Service, guard: number) {
  const address = service ? platformAddressArgs(service) : []
  const heap = service?.nodeHeapMb ? ['--max-old-space-size', String(service.nodeHeapMb)] : []
  invokeLifecycle(location, ['start', ...address, ...heap, '--ready-timeout-ms', String(readyTimeoutMs)], guard)
  const running = stateOf(location)
  if (!running || service && (running.host !== service.host || running.port !== service.port
    || (running.publicUrl ?? running.url) !== (service.publicUrl ?? service.url))) throw new Error('平台重启后的进程或入口地址不符')
  return running
}

async function readSessions(rpc: Awaited<ReturnType<typeof connectUpdateRpc>>) {
  const data = await rpc('session/list', { args: { _request: {} } }, true)
  if (!Array.isArray(data?.items) || data.items.some((item: { sessionId?: string }) => typeof item?.sessionId !== 'string')) {
    throw new Error('平台会话回读响应不完整')
  }
  return data.items.map((item: { sessionId: string }) => item.sessionId)
}

async function verifyOnline(location: Location, running: PlatformServiceState, original: Original) {
  await waitForPlatformModuleReadiness(running, readyTimeoutMs)
  const rpc = await connectUpdateRpc(location.binding, running)
  const [inventory, sessions] = await Promise.all([rpc('inventory', {}), readSessions(rpc),
    rpc('mcp/list', {}), rpc('pluginManager/listPlugins', { args: {} }, true)])
  const { dataRoot, workspaceId, programRoot } = location.binding
  if (inventory?.root !== dataRoot || inventory.workspace?.root !== dataRoot || inventory.workspace?.id !== workspaceId
    || original.sessions.some(id => !sessions.includes(id)) || !sameProcess(running, stateOf(location))
    || !isDeepStrictEqual(readAppliedPlatform(programRoot, dataRoot) ?? null, original.binding)) {
    throw new Error('平台重启后工作区绑定、原会话或进程不符')
  }
  if (!isDeepStrictEqual(developmentBinding(dataRoot), original.personal)) {
    throw new Error('平台重启后开发者绑定或个人仓位置不符')
  }
  requireLayout(location.root)
  return { pid: running.pid, birth: running.birth, url: running.url, workspaceId, preservedSessions: original.sessions.length }
}

type Phase = (status: string, details?: object) => void
type Inspection = { original: Original; busy?: undefined } | { busy: BusyItem[]; original?: undefined }
type Receipt = NonNullable<ReturnType<typeof readUpdateReceipt>>

async function inspectActivation(location: Location, release: Receipt['release'], transaction: PlatformSwitch): Promise<Inspection> {
  const { programRoot, dataRoot, workspaceId } = location.binding
  const { target } = platformUpdateTarget(programRoot, dataRoot)
  if (!isDeepStrictEqual(target, { arch: release.arch, ...release.compatibility })) throw new Error('切换前安装兼容边界已变化')
  const service = stateOf(location)
  if (service && (!ownsPort(service.pid, service.host, service.port) || service.phase !== 'running')) {
    return { busy: [{ kind: 'service', id: String(service.pid), state: service.phase }] }
  }
  const rpc = service ? await connectUpdateRpc(location.binding, service) : undefined
  const sessions = rpc ? await readSessions(rpc) : []
  const busy = service ? await readUpdateActivity(location.binding, service, workspaceId, rpc) : []
  if (busy.length) return { busy }

  const binding = readAppliedPlatform(programRoot, dataRoot) ?? null
  launcher(location)
  verifyPlatformSwitch(location, transaction)
  if (!sameProcess(service, stateOf(location))) throw new Error('切换前受管平台进程已变化')
  return { original: { service: service ?? null, sessions, binding, personal: developmentBinding(dataRoot) } }
}

function publishSwitch(location: Location, candidate: string, transaction: PlatformSwitch, direction: 'before' | 'after') {
  const scratch = allocateCommandScratch(location.root, location.binding.programRoot)
  try { switchPlatformFiles(location, scratch.path, candidate, transaction, direction) }
  finally { scratch.close() }
}

async function activateFiles(location: Location, candidate: string, transaction: PlatformSwitch, original: Original, guard: number, phase: Phase) {
  const service = original.service ?? undefined
  phase('stopping', { original, busy: [] })
  if (service) stop(location, guard)
  phase('switching')
  if (!lstatSync(candidate).isDirectory() || realpathSync(candidate) !== candidate) throw new Error('签名制品暂存位置已变化')
  publishSwitch(location, candidate, transaction, 'after')
  phase('starting')
  const running = start(location, service, guard)
  phase('verifying')
  const checked = await verifyOnline(location, running, original)
  if (!service) stop(location, guard)
  return { checked, commit: transaction.after, wasStopped: !service }
}

async function restoreFiles(location: Location, candidate: string, transaction: PlatformSwitch, original: Original, guard: number) {
  if (stateOf(location)) stop(location, guard)
  publishSwitch(location, candidate, transaction, 'before')
  requireLayout(location.root)
  const before = original.service
  return before ? verifyOnline(location, start(location, before, guard), original) : { stopped: true }
}

type Outcome = 'applied' | 'rolled-back' | 'deferred' | 'activation-failed'

function finalizeSwitch(location: Location, candidate: string, attempt: number, phase: Phase, status: Outcome, details: object) {
  if (!['applied', 'rolled-back', 'deferred', 'activation-failed'].includes(status)) throw new Error('平台升级结束状态无效')
  phase('finalizing', { ...details, outcome: status, cleanupError: null })
  try {
    finishPlatformActivation(location, candidate, attempt)
    return () => phase(status)
  } catch (error) { phase('finalizing', { cleanupError: reportError(error) }) }
}

async function runWorker(location: Location, mode: 'apply' | 'recover', guard: number) {
  let receipt = readUpdateReceipt(location)
  if (!receipt || !switchInProgress(receipt.status) || mode === 'apply' && receipt.status !== 'queued') return
  const { transaction, candidate } = loadPlatformActivation(location, receipt)
  const worker = activationWorkerIdentity()
  const phase: Phase = (status, details = {}) => {
    receipt = recordActivationPhase(location, receipt, status, { worker, ...details })
  }
  const finalize = (status: Outcome, details: object = {}) => finalizeSwitch(location, candidate, transaction.backupAttempt, phase, status, details)
  let original: Original | undefined = receipt.original
  const rollback = async () => {
    if (!original) return finalize('activation-failed', { failure: { phase: receipt.status, message: '切换尚未开始，已关闭原请求' } })
    phase('recovering')
    try {
      const restored = await restoreFiles(location, candidate, transaction, original, guard)
      return finalize('rolled-back', { restored })
    } catch (error) { phase('recovery-required', { recoveryError: reportError(error) }) }
  }
  if (mode === 'recover') {
    if (receipt.status === 'finalizing') return finalize(receipt.outcome)
    return rollback()
  }
  try {
    phase('checking-activation')
    const inspected = await inspectActivation(location, receipt.release, transaction)
    if (inspected.busy) return finalize('deferred', { busy: inspected.busy })
    original = inspected.original
    const result = await activateFiles(location, candidate, transaction, original, guard, phase)
    return finalize('applied', result)
  } catch (error) {
    const failure = { phase: receipt.status, message: reportError(error) }
    if (!original) return finalize('activation-failed', { failure })
    phase(receipt.status, { failure })
    return rollback()
  }
}

const [mode, programRoot, dataRoot, id] = process.argv.slice(2)
if (mode !== 'apply' && mode !== 'recover') throw new Error('平台升级执行器模式无效')
const location = updateLocation({ programRoot, dataRoot }, id)
await withPlatformActivationLock(location, guard => runWorker(location, mode, guard)).then(publishTerminal => {
  // 先释放维护锁。读到终态即可立即重试同一事务。
  publishTerminal?.()
}).catch(error => {
  console.error(reportError(error))
  process.exitCode = 1
})
