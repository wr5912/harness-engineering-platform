// 本文件打包成工作区事务执行器。切换及恢复期间不从正在更新的程序目录加载实现。
import { spawnSync } from 'node:child_process'
import { lstatSync, realpathSync } from 'node:fs'
import { join } from 'node:path'
import { readAppliedPlatform } from '../../host/hep-context/contracts/applied-platform.ts'
import { requireLayout } from '../../host/hep-context/contracts/directory-layout.ts'
import { platformAddressArgs } from '../../host/hep-context/contracts/platform-entry.ts'
import { allocateCommandScratch } from './layout/temporary-gc.mts'
import { assertNoRetiredAutostart, serviceOwner, systemctl, workspaceAutostartService } from './platform-autostart.mts'
import { lockPlatformServiceOperation } from './platform-lifecycle.mts'
import { foregroundReadyTimeoutMs } from './platform-readiness.mts'
import { ownsPort, stopPlatformProcess, type PlatformServiceState } from './platform-service-state.mts'
import { activationError, activationService, activationWorkerIdentity, developmentBinding, finalizePlatformActivation,
  loadPlatformActivation, readActivationSessions, recordActivationPhase, sameActivationProcess, verifyActivationService,
  withPlatformActivationLock, type ActivationOutcome, type ActivationPhase, type OriginalActivation } from './platform-update-activation.mts'
import { platformUpdateTarget, platformUpdateTargetMatches } from './platform-update-manifest.mts'
import { readUpdateReceipt, switchInProgress, updateLocation } from './platform-update-receipt.mts'
import { switchPlatformFiles, verifyPlatformSwitch, type PlatformSwitch } from './platform-update-switch.mts'
import { connectUpdateRpc, nativeUpdateReadTimeoutMs, readUpdateActivity, type BusyItem } from './update-activity.mts'

type Location = ReturnType<typeof updateLocation>
type Service = PlatformServiceState | undefined
type Mode = 'apply' | 'recover' | 'recover-at-boot'

const lifecycleMarginMs = 120_000
// HTTP 等待覆盖前台服务就绪窗口及 systemd 注册受管进程前的准备。
const readyTimeoutMs = foregroundReadyTimeoutMs + lifecycleMarginMs

function launcher(location: Location) {
  const executable = join(location.binding.programRoot, 'packages/tooling/hep-deploy/platform-support/dsh-platform')
  if (!lstatSync(executable).isFile() || realpathSync(executable) !== executable) throw new Error('启动入口须为程序仓实体文件')
  return executable
}

function invokeLifecycle(location: Location, args: string[], guard: number, timeout: number) {
  const result = spawnSync(launcher(location), args, { cwd: location.binding.programRoot,
    stdio: ['ignore', 'ignore', 'pipe', guard], encoding: 'utf8', timeout })
  if (result.status !== 0 || result.error) {
    const outcome = (result.error as NodeJS.ErrnoException)?.code ?? result.signal ?? result.status
    const detail = result.stderr?.trim()
    throw new Error(`平台 ${args[0]} 未完成（${outcome}）${detail ? `：${detail}` : ''}`)
  }
}

async function stop(location: Location) {
  const { programRoot, dataRoot } = location.binding
  assertNoRetiredAutostart(dataRoot, programRoot)
  // 恢复时程序树可能只写了一半。停止单元和受管进程由自包含执行器直接完成。
  if (serviceOwner(dataRoot, programRoot)) systemctl(['stop', workspaceAutostartService(dataRoot)], lifecycleMarginMs)
  const running = activationService(location)
  if (running) await stopPlatformProcess(running)
  if (activationService(location)) throw new Error('平台仍在运行，暂停文件切换')
}

function start(location: Location, service: Service, guard: number) {
  const address = service ? platformAddressArgs(service) : []
  const heap = service?.nodeHeapMb ? ['--max-old-space-size', String(service.nodeHeapMb)] : []
  invokeLifecycle(location, ['start', ...address, ...heap, '--ready-timeout-ms', String(readyTimeoutMs)], guard, readyTimeoutMs + lifecycleMarginMs)
  const running = activationService(location)
  if (!running) throw new Error('平台重启后未登记受管进程')
  return running
}

type Inspection = { original: OriginalActivation; busy?: undefined } | { busy: BusyItem[]; original?: undefined }
type Receipt = NonNullable<ReturnType<typeof readUpdateReceipt>>

async function inspectActivation(location: Location, release: Receipt['release'], transaction: PlatformSwitch): Promise<Inspection> {
  const { programRoot, dataRoot, workspaceId } = location.binding
  assertNoRetiredAutostart(dataRoot, programRoot)
  const { target } = platformUpdateTarget(programRoot, dataRoot)
  if (!platformUpdateTargetMatches(target, release)) throw new Error('切换前安装兼容边界已变化')
  const service = activationService(location)
  if (service && (!ownsPort(service.pid, service.host, service.port) || service.phase !== 'running')) {
    return { busy: [{ kind: 'service', id: String(service.pid), state: service.phase }] }
  }
  const rpc = service ? await connectUpdateRpc({ dataRoot, readTimeoutMs: nativeUpdateReadTimeoutMs }, service) : undefined
  const sessions = rpc ? await readActivationSessions(rpc) : []
  const busy = service ? await readUpdateActivity(location.binding, service, workspaceId, rpc) : []
  if (busy.length) return { busy }

  const binding = readAppliedPlatform(programRoot, dataRoot) ?? null
  launcher(location)
  verifyPlatformSwitch(location, transaction)
  if (!sameActivationProcess(service, activationService(location))) throw new Error('切换前受管平台进程已变化')
  return { original: { service: service ?? null, sessions, binding, personal: developmentBinding(dataRoot) } }
}

function publishSwitch(location: Location, candidate: string, transaction: PlatformSwitch, direction: 'before' | 'after') {
  const scratch = allocateCommandScratch(location.root, location.binding.programRoot)
  try { switchPlatformFiles(location, scratch.path, candidate, transaction, direction) }
  finally { scratch.close() }
}

async function activateFiles(location: Location, candidate: string, transaction: PlatformSwitch, original: OriginalActivation, guard: number, phase: ActivationPhase) {
  const service = original.service ?? undefined
  if (service) await stop(location)
  phase('switching')
  if (!lstatSync(candidate).isDirectory() || realpathSync(candidate) !== candidate) throw new Error('签名制品暂存位置已变化')
  publishSwitch(location, candidate, transaction, 'after')
  phase('starting')
  const running = start(location, service, guard)
  phase('verifying')
  const checked = await verifyActivationService(location, running, original)
  if (!service) await stop(location)
  return { checked, commit: transaction.after, wasStopped: !service }
}

async function restoreFiles(location: Location, candidate: string, transaction: PlatformSwitch, original: OriginalActivation, guard: number, phase: ActivationPhase, waitingAtBoot: boolean) {
  // systemd 可能已派发进程而尚未登记，必须先停止使用候选文件的所属单元。
  // 从停服状态开始的事务在开机恢复时，所属单元正在等待回执即可继续原版启动。
  const { dataRoot, programRoot } = location.binding
  assertNoRetiredAutostart(dataRoot, programRoot)
  if (activationService(location) || (!waitingAtBoot || original.service) && serviceOwner(dataRoot, programRoot)) await stop(location)
  publishSwitch(location, candidate, transaction, 'before')
  requireLayout(location.root)
  const before = original.service
  phase('starting-restored')
  return before ? verifyActivationService(location, start(location, before, guard), original) : { stopped: true }
}

async function runWorker(location: Location, mode: Mode, guard: number) {
  let receipt = readUpdateReceipt(location)
  if (!receipt || !switchInProgress(receipt.status) || mode === 'apply' && receipt.status !== 'queued') return
  const { transaction, candidate } = loadPlatformActivation(location, receipt)
  const worker = activationWorkerIdentity()
  const phase: ActivationPhase = (status, details = {}) => receipt = recordActivationPhase(location, receipt, status, { worker, ...details })
  const finalize = (status: ActivationOutcome, details: object = {}) => finalizePlatformActivation(location, candidate, transaction.backupAttempt, phase, status, details)
  let original: OriginalActivation | undefined = receipt.original
  const rollback = async () => {
    if (!original) return finalize('activation-failed', { failure: { phase: receipt.status, message: '切换尚未开始，已关闭原请求' } })
    phase('recovering')
    try {
      const restored = await restoreFiles(location, candidate, transaction, original, guard, phase, mode === 'recover-at-boot')
      return finalize('rolled-back', { restored, recoveryError: undefined })
    } catch (error) { phase('recovery-required', { recoveryError: activationError(error) }) }
  }
  if (mode !== 'apply') {
    if (receipt.status === 'finalizing') return finalize(receipt.outcome)
    return rollback()
  }
  try {
    phase('checking-activation')
    const unlock = await lockPlatformServiceOperation(location.binding.dataRoot)
    let inspected: Inspection
    try {
      inspected = await inspectActivation(location, receipt.release, transaction)
      if (inspected.original) {
        original = inspected.original
        phase('stopping', { original, busy: [] })
      }
    } finally { unlock() }
    if (inspected.busy) return finalize('deferred', { busy: inspected.busy })
    const result = await activateFiles(location, candidate, transaction, inspected.original, guard, phase)
    return finalize('applied', result)
  } catch (error) {
    const failure = { phase: receipt.status, message: activationError(error) }
    if (!original) return finalize('activation-failed', { failure })
    phase(receipt.status, { failure })
    return rollback()
  }
}

const [mode, programRoot, dataRoot, id] = process.argv.slice(2)
if (mode !== 'apply' && mode !== 'recover' && mode !== 'recover-at-boot') throw new Error('平台升级执行器模式无效')
const location = updateLocation({ programRoot, dataRoot }, id)
await withPlatformActivationLock(location, guard => runWorker(location, mode, guard)).then(publishTerminal => {
  publishTerminal?.()
}).catch(error => {
  console.error(activationError(error))
  process.exitCode = 1
})
