import { randomUUID } from 'node:crypto'
import { closeSync, constants, fstatSync, openSync, rmSync } from 'node:fs'
import { createRequire } from 'node:module'
import { basename, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { processBirth } from '../../host/hep-context/contracts/platform-entry.ts'
import { assertPlatformInstallationGeneration, requireInstalledPlatformGeneration } from '../../host/hep-context/contracts/installed-workspace-identity.ts'
import { platformUpdateControllerKey } from '../../host/hep-context/contracts/runtime-environment.ts'
import { insidePlatformAutostartService, insideService } from './platform-lifecycle.mts'
import { activationService, activationWorkerIdentity, finalizePlatformActivation, finishPlatformActivation, loadPlatformActivation,
  recordActivationPhase, stagedDirectory, updateDigest, updateReference, verifyActivationService, withPlatformActivationLock,
  type ActivationPhase, type OriginalActivation } from './platform-update-activation.mts'
import { type PlatformUpdateSource, withVerifiedPlatformUpdate } from './platform-update-media.mts'
import { persistUpdateRecord, readUpdateReceipt, switchInProgress, updateLocation, type UpdateRoots } from './platform-update-receipt.mts'
import { stagePlatformUpdate } from './platform-update-stage.mts'
import { preparePlatformSwitch, verifyPlatformSwitch, type PlatformSwitch } from './platform-update-switch.mts'
import { startUpdateWorker } from './platform-update-worker-launch.mts'

type Location = ReturnType<typeof updateLocation>
type Mode = 'apply' | 'recover'

function compileWorker() {
  const require = createRequire(new URL('./platform-support/plugin/package.json', import.meta.url))
  const esbuild: typeof import('esbuild') = require('esbuild')
  const result = esbuild.buildSync({
    entryPoints: [fileURLToPath(new URL('./platform-update-worker.mts', import.meta.url))],
    bundle: true, platform: 'node', format: 'esm', target: 'node24', write: false, logLevel: 'silent',
    define: { 'import.meta.main': 'false' },
    external: ['pg-native', '*.node'],
    banner: { js: "import { createRequire as requireForUpdate } from 'node:module'; const require = requireForUpdate(import.meta.url);" },
    legalComments: 'inline',
  })
  return result.outputFiles[0].text
}

async function launchWorker(location: Location, mode: Mode) {
  const { programRoot, dataRoot } = location.binding
  const file = join(location.directory, 'worker.mjs')
  const log = openSync(join(location.directory, 'worker.log'), constants.O_WRONLY | constants.O_CREAT | constants.O_APPEND | constants.O_NOFOLLOW, 0o600)
  try {
    const entry = fstatSync(log)
    if (!entry.isFile() || entry.nlink !== 1 || entry.uid !== process.getuid?.()) throw new Error('平台升级日志归属无效')
    const controller = process.env[platformUpdateControllerKey]
    const scope = insidePlatformAutostartService(dataRoot, programRoot) || controller && insideService(controller)
      ? `hep-platform-update-${location.id}-${randomUUID().slice(0, 8)}.scope` : undefined
    await startUpdateWorker([file, mode, programRoot, dataRoot, location.id], {
      cwd: programRoot, log, scope,
      env: { ...process.env, HEP_ROOT: programRoot, HARNESS_PROGRAM_ROOT: programRoot, HEP_DATA_ROOT: dataRoot,
        HARNESS_ASSET_ROOT: dataRoot, HARNESS_MANAGER_DSH_HOME: location.home },
    })
  } finally { closeSync(log) }
}

export async function applyPlatformUpdate(source: PlatformUpdateSource, key: string, roots: UpdateRoots, id: string) {
  requireInstalledPlatformGeneration(roots.programRoot, roots.dataRoot)
  const location = updateLocation(roots, id)
  const { programRoot, dataRoot } = roots
  const receipt = await withPlatformActivationLock(location, async () => {
    const previous = readUpdateReceipt(location)
    if (!previous || !['preflight-passed', 'preparing-activation', 'deferred', 'rolled-back', 'activation-failed'].includes(previous.status)) {
      throw new Error('平台升级须先通过预检；已有切换事务请先查询或恢复')
    }
    assertPlatformInstallationGeneration(previous.release.compatibility.installationGeneration)
    if (previous.pendingStage) {
      finishPlatformActivation(location, stagedDirectory(location, previous.pendingStage), previous.activationAttempt)
    }
    const activationAttempt = (previous.activationAttempt ?? 0) + 1
    const { activation, original, failure, recoveryError, worker, pendingStage, restored, checked, outcome,
      cleanupError, ...prior } = previous
    const input = { ...prior, activationAttempt }
    let stage: { name: string; receipt: ReturnType<typeof recordActivationPhase> } | undefined
    try {
      return await withVerifiedPlatformUpdate(source, key, programRoot, dataRoot, (media, verified, scratch) => {
        if (verified.manifestSha256 !== previous.release.manifestSha256) throw new Error('同一平台升级事务须使用原签名制品')
        const staging = basename(scratch.path)
        stage = { name: staging, receipt: recordActivationPhase(location, { ...input, pendingStage: staging }, 'preparing-activation') }
        scratch.setReferences([updateReference(location)])
        const payload = stagePlatformUpdate(media, verified, scratch.path, programRoot, dataRoot, location.home)
        const executable = compileWorker()
        const transaction = preparePlatformSwitch(location, scratch.path, payload, verified.programCommit,
          verified.components.program.commit, activationAttempt)
        const plan = JSON.stringify(transaction)
        persistUpdateRecord(location, 'activation.json', plan)
        persistUpdateRecord(location, 'worker.mjs', executable)
        for (const name of ['download.zip', 'media', 'platform-plugins']) {
          rmSync(join(scratch.path, name), { recursive: true, force: true })
        }
        const activation = { planSha256: updateDigest(plan), workerSha256: updateDigest(executable), staging }
        return recordActivationPhase(location, stage.receipt, 'queued', { pendingStage: undefined, activation, preview: payload.preview })
      })
    } catch (error) {
      if (stage) {
        // 制品读取结束后命令租约已关闭。由升级事务回收已展开的原生包链接。
        const details: { failure: string; pendingStage?: string; cleanupError?: string } = { failure: 'stage', pendingStage: undefined }
        try { finishPlatformActivation(location, stagedDirectory(location, stage.name), activationAttempt) }
        catch (cleanupError) {
          details.pendingStage = stage.name
          details.cleanupError = cleanupError instanceof Error ? cleanupError.message : String(cleanupError)
        }
        recordActivationPhase(location, stage.receipt, 'activation-failed', details)
      }
      throw error
    }
  })
  await launchWorker(location, 'apply')
  return receipt
}

function recoverableReceipt(location: Location) {
  const receipt = readUpdateReceipt(location)
  if (!receipt || !switchInProgress(receipt.status)) throw new Error('没有需要恢复的平台切换事务')
  if (receipt.worker?.birth && processBirth(receipt.worker.pid) === receipt.worker.birth) throw new Error('平台升级执行器仍在运行，请查询原事务')
  return receipt
}

function filesAlreadyRestored(location: Location, transaction: PlatformSwitch) {
  try { verifyPlatformSwitch(location, transaction); return true }
  catch { return false }
}

export async function recoverPlatformUpdate(roots: UpdateRoots, id: string) {
  requireInstalledPlatformGeneration(roots.programRoot, roots.dataRoot)
  const location = updateLocation(roots, id)
  recoverableReceipt(location)
  assertPlatformInstallationGeneration(readUpdateReceipt(location)?.release.compatibility.installationGeneration)
  const recovery = await withPlatformActivationLock(location, async () => {
    let receipt = recoverableReceipt(location)
    const { transaction, candidate } = loadPlatformActivation(location, receipt)
    const original: OriginalActivation | undefined = receipt.original
    if (receipt.status !== 'recovery-required' || !original?.service) return { receipt }
    const running = activationService(location)
    if (running?.phase !== 'running' || !filesAlreadyRestored(location, transaction)) return { receipt }

    // 原版文件和服务已恢复时，用同一套在线核验结束事务，避免重复停掉已恢复的服务。
    const restored = await verifyActivationService(location, running, original)
    verifyPlatformSwitch(location, transaction)
    const worker = activationWorkerIdentity()
    const phase: ActivationPhase = (status, details = {}) => receipt = recordActivationPhase(location, receipt, status, { worker, ...details })
    phase('recovering')
    const publish = finalizePlatformActivation(location, candidate, transaction.backupAttempt, phase, 'rolled-back', { restored, recoveryError: undefined })
    return { receipt, publish }
  })
  if ('publish' in recovery) return recovery.publish?.() ?? recovery.receipt
  await launchWorker(location, 'recover')
  return recovery.receipt
}
