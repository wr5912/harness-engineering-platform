import { randomUUID } from 'node:crypto'
import { rmSync } from 'node:fs'
import { workspaceIdentity } from '../../host/hep-context/contracts/workspace.ts'
import { managedState } from './platform-service-state.mts'
import { platformUpdateTarget, platformUpdateTargetMatches } from './platform-update-manifest.mts'
import { verifyPlatformUpdateMedia, type PlatformUpdateSource } from './platform-update-media.mts'
import { persistUpdateReceipt, readUpdateReceipt, receiptKind, switchInProgress, updateLocation, type UpdateRoots } from './platform-update-receipt.mts'
import { nativeUpdateReadTimeoutMs, readUpdateActivity } from './update-activity.mts'
import { acquireUpdateLock } from './platform-update-lock.mts'

type Workspace = UpdateRoots & { workspaceId: string }

export function readPlatformUpdatePlan(id: string, roots: UpdateRoots) {
  const receipt = readUpdateReceipt(updateLocation(roots, id))
  if (!receipt) throw new Error(`平台升级事务不存在：${id}`)
  return receipt
}

function checkRequest(prior: ReturnType<typeof readUpdateReceipt>, archive: string) {
  if (prior && prior.release?.manifestSha256 !== archive) throw new Error('同一平台升级事务须使用原签名制品')
  if (prior && (prior.status === 'applied' || switchInProgress(prior.status) && prior.activation)) {
    throw new Error('平台升级事务已进入执行，须查询或恢复原事务')
  }
}

async function preflightActivity(binding: Workspace) {
  const { dataRoot, programRoot, workspaceId } = binding
  const service = managedState(dataRoot, programRoot)
  const busy = service ? await readUpdateActivity({ ...binding, readTimeoutMs: nativeUpdateReadTimeoutMs }, service, workspaceId) : []
  const current = managedState(dataRoot, programRoot)
  if (current?.pid !== service?.pid || current?.birth !== service?.birth) throw new Error('平台进程在升级预检中变化，请重试原事务')
  return { busy, service: service ? { pid: service.pid, birth: service.birth, phase: service.phase } : null }
}

/** 事务回执随同一签名介质重试更新。预检不停止服务，也不修改已安装组件。 */
export async function preparePlatformUpdate(source: PlatformUpdateSource, key: string, roots: UpdateRoots, id: string = randomUUID()) {
  const location = updateLocation(roots, id)
  const { binding } = location
  const verified = await verifyPlatformUpdateMedia(source, key, roots.programRoot, roots.dataRoot, true)
  if (!('preview' in verified)) throw new Error('平台独立升级缺少变更预览')
  const lock = acquireUpdateLock(roots.programRoot, id) ?? acquireUpdateLock(roots.programRoot, id)
  if (!lock) throw new Error('平台更新锁已变化，请重试原事务')
  try {
    const previous = readUpdateReceipt(location)
    checkRequest(previous, verified.manifestSha256)
    const release = { manifestSha256: verified.manifestSha256, arch: verified.arch,
      compatibility: verified.compatibility, components: verified.components }
    const base = { schemaVersion: 1, kind: receiptKind, id, binding, release, preview: verified.preview, attempts: (previous?.attempts ?? 0) + 1,
      ...(previous?.activationAttempt ? { activationAttempt: previous.activationAttempt, events: previous.events,
        pendingStage: previous.pendingStage } : {}) }
    const persist = (status: string, state: object = {}) => {
      const receipt = { ...base, ...state, status, checkedAt: new Date().toISOString() }
      persistUpdateReceipt(location, receipt)
      return receipt
    }
    persist('checking-activity')
    try {
      const { busy, service } = await preflightActivity(binding)
      const { target } = platformUpdateTarget(roots.programRoot, roots.dataRoot)
      if (!platformUpdateTargetMatches(target, release) || workspaceIdentity(roots.dataRoot).id !== binding.workspaceId) {
        throw new Error('工作区在升级预检中变化，请重试原事务')
      }
      const status = verified.preview.status === 'conflict' ? 'conflict' : busy.length ? 'deferred' : 'preflight-passed'
      return persist(status, { busy, service })
    } catch (error) {
      persist('preflight-failed')
      throw error
    }
  } finally { rmSync(lock, { recursive: true, force: true }) }
}
