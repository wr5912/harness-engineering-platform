import { existsSync } from 'node:fs'
import { sha256File } from '../../host/hep-context/contracts/sha256-file.ts'
import { businessRuntimeSha, runtimeProjectionMatches } from './business-runtime-projection.mts'
import { securityOperationsExtension } from './security-operations-extension.mts'
import { retiringOutputs } from './update-build-artifacts.mts'
import { verifyUpdateExtensionCandidates } from './update-profile.mts'
import { restoreBusinessRuntimeBackups, restoreUpdateArtifacts } from './update-recovery.mts'
import { verifyExtensionOnDisk } from './workspace-extension-artifact.mts'
import type { LocalUpdatePlan, LocalUpdateTransaction, StagedLocalUpdate, UpdateInspection, UpdateServices } from './update.mts'

function artifactDigest(path: string) { return existsSync(path) ? sha256File(path) : null }

export function checkLoadedExtension(inspection: UpdateInspection, expected: string, id = securityOperationsExtension) {
  if (inspection.loadedExtension?.id !== id || inspection.loadedExtension.sourceDigest !== expected) throw new Error('在线装载的工作区扩展与预期摘要不符')
}

async function verifyLocalApplication({ options, report, observed }: LocalUpdatePlan, services: UpdateServices) {
  const verified = await services.verify(options, report.activation)
  if (verified.workspaceId !== observed.workspaceId) throw new Error('更新后工作区身份不符')
  if (report.activation !== 'managed-restart' && (verified.state.pid !== observed.state.pid || verified.state.birth !== observed.state.birth)) throw new Error('无需启停的更新不应改变平台进程')
  if (verified.state.host !== observed.state.host || verified.state.port !== observed.state.port || verified.state.publicUrl !== observed.state.publicUrl
    || verified.environment.HOME !== observed.environment.HOME || verified.environment.DSH_HOME !== observed.environment.DSH_HOME) throw new Error('更新后监听地址或平台HOME发生变化')
  return verified
}

export async function verifyNewLocalUpdate(plan: LocalUpdatePlan, services: UpdateServices, update: StagedLocalUpdate) {
  const { options, observed, report, extensionPlan, artifactIdentity, runtimeProjection, target } = plan
  const { profile } = update
  const verified = await verifyLocalApplication(plan, services)
  const sameProcess = verified.state.pid === observed.state.pid && verified.state.birth === observed.state.birth
  if (report.activation === 'managed-restart' && sameProcess) {
    throw new Error('平台仍在原进程代次，未确认重启后的管理制品装载')
  }
  if (retiringOutputs(options).length) throw new Error('已退役插件制品在更新后仍存在')
  if (profile) {
    verifyUpdateExtensionCandidates(options.programRoot, options.dataRoot, profile.extensions, true)
    if (profile.entries.some(entry => artifactDigest(entry.target) !== artifactDigest(entry.source))) throw new Error('更新后 Profile 装载记录与本批制品不符')
  }
  verifyNewLocalExtensions(report, verified, sameProcess, extensionPlan)
  if (artifactIdentity && runtimeProjection) {
    const appliedSha256 = businessRuntimeSha(target!)
    if (appliedSha256 !== artifactIdentity.candidateSha256 || !runtimeProjectionMatches(runtimeProjection.after)) {
      throw new Error('业务 Runtime 制品或依赖投影回读摘要不符')
    }
    artifactIdentity.appliedSha256 = appliedSha256
  }
  report.pid = verified.state.pid; report.status = 'applied'
  return report
}

function verifyNewLocalExtensions(report: LocalUpdatePlan['report'], verified: UpdateInspection, sameProcess: boolean,
  extensionPlan: LocalUpdatePlan['extensionPlan']) {
  const workspace = report.workspaceExtension
  if (workspace?.candidateDigest) {
    if (workspace.candidateDigest !== workspace.previousDigest && sameProcess) throw new Error('平台仍在原进程代次，未确认装载新扩展')
    checkLoadedExtension(verified, workspace.candidateDigest)
    workspace.loadedDigest = verified.loadedExtension!.sourceDigest
  }
  if (extensionPlan) {
    if (sameProcess) throw new Error('平台仍在原进程代次，未确认装载新扩展')
    checkLoadedExtension(verified, extensionPlan.identity.candidateDigest, extensionPlan.identity.id)
    verifyExtensionOnDisk(extensionPlan, 'candidate')
    report.extensionArtifact!.loadedDigest = verified.loadedExtension!.sourceDigest
  }
}

async function verifyPreviousLocalExtension(plan: LocalUpdatePlan, services: UpdateServices, checkDisk = false) {
  const { extensionPlan, report } = plan
  const verified = await verifyLocalApplication(plan, services)
  if (extensionPlan) {
    checkLoadedExtension(verified, extensionPlan.identity.previousDigest, extensionPlan.identity.id)
    if (checkDisk) verifyExtensionOnDisk(extensionPlan, 'before')
  }
  if (report.workspaceExtension) checkLoadedExtension(verified, report.workspaceExtension.previousDigest)
}

async function restoreBeforeWrites(plan: LocalUpdatePlan, services: UpdateServices) {
  try { await verifyPreviousLocalExtension(plan, services, true) }
  catch {
    await services.lifecycle('restore', plan.options, plan.observed)
    await verifyPreviousLocalExtension(plan, services)
  }
}

export async function restoreLocalUpdate(plan: LocalUpdatePlan, services: UpdateServices, record: string, transaction: LocalUpdateTransaction): Promise<never> {
  const { options, extensionPlan, observed, report, runtimeProjection } = plan
  const { backups, retiredBackups } = transaction
  let restored = false
  try {
    if (!transaction.applied) {
      await restoreBeforeWrites(plan, services)
      restored = true
      transaction.stopped = false
    }
    if (runtimeProjection) {
      restoreBusinessRuntimeBackups(runtimeProjection, backups)
      await verifyLocalApplication(plan, services)
      restored = runtimeProjectionMatches(runtimeProjection.before)
    } else if (!restored) {
      const stop = report.activation === 'managed-restart' ? async () => {
        transaction.stopped = true
        await services.lifecycle('stop', options, observed)
      } : undefined
      await restoreUpdateArtifacts({ backups, retiredBackups, extensionPlan, stop })
      await transaction.reload?.()
      if (transaction.stopped) { await services.lifecycle('restore', options, observed); transaction.stopped = false }
      await verifyPreviousLocalExtension(plan, services)
      restored = true
    }
  } catch { /* 回执明确保留恢复未确认，不覆盖原始失败。 */ }
  report.recovery = restored ? 'verified' : 'unknown'
  throw new Error(`${report.error}；旧制品${restored ? '已恢复并核验' : '恢复未确认，请查看保留目录'}：${record}`)
}
