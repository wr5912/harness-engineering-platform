import { lstatSync, readFileSync, realpathSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { atomicWrite } from '../../../host/hep-assets/contracts/asset-files.ts'
import { redactInstanceText } from '../../../host/hep-context/contracts/redaction.ts'
import { InstanceRegistry, instanceBelongsToWorkspace } from './evaluation-workspace.mts'
import { verifyFixedBusinessRuntimeImage } from './evaluation-execution-plugins.mts'
import { readManagedInstanceTarget, verifyManagedDockerRegistration } from './managed-instance-target.mts'
import { switchedEnvironment, switchedSource, verifySwitchedLegacyMcp } from './managed-instance-switch-input.mts'
import { migrateSwitchFallbackVolume, observeSwitchedContainer, startSwitchedInstance,
  switchHomeSnapshot, switchSessionActivity, type HomeSnapshot, type SwitchTarget } from './managed-instance-switch-runtime.mts'

type Json = Record<string, any>
export type SwitchImage = { image_tag: string; image_id: string; image_ref: string; image_build_fingerprint: string; platform: string; role: string | null }
export type SwitchPrevious = { image_tag: string | null; image_id: string | null; image_build_fingerprint: string | null; image_platform: string | null }
type SwitchReceipt = { name: string; image: SwitchImage; previous: SwitchPrevious; status: string; previous_manifest: Json;
  home_snapshot: HomeSnapshot; activity?: Json; started_at?: string; changed?: boolean; error?: string; recovery_of?: SwitchImage;
  rollback?: { verified: boolean; error?: string }; image_verified?: boolean; dsh_running?: boolean; asset_status?: Json; home?: Json }
export type SwitchOperations = {
  validate: (id: string, tag: string | undefined, fingerprint: string | undefined, platform: string | undefined, nativeMcp: boolean) => Promise<SwitchImage>;
  observePrevious: (identity: string) => Promise<{ id: string; platform: string; fingerprint?: string }>;
  hold: (imageId: string | null) => Promise<void>;
  synchronize: () => Promise<void>;
  savePrevious: (name: string, previous: SwitchPrevious) => void;
  storeTarget?: () => void;
}
export type SwitchRequest = { id: string; tag?: string; fingerprint?: string; platform?: string; dryRun?: boolean }

const pendingStatuses = new Set(['switching', 'recovering', 'recovery_required'])
const imageId = /^sha256:[a-f0-9]{64}$/
const fileInfo = (path: string) => lstatSync(path, { throwIfNoEntry: false })
const warning = (message: string) => console.error('dsh-dev warning: ' + redactInstanceText(message))

export function switchReceiptPath(directory: string) {
  return join(directory, 'runtime-image-switch.json')
}

function readSwitchFile(path: string) {
  const stat = fileInfo(path)
  if (!stat) return undefined
  if (!stat.isFile()) throw new Error(`实例事务回执必须为普通文件：${path}`)
  const value = JSON.parse(readFileSync(path, 'utf8'))
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error(`实例事务回执不是对象：${path}`)
  return value
}

export function readSwitchReceipt(directory: string): SwitchReceipt | undefined {
  return readSwitchFile(switchReceiptPath(directory))
}

export async function loadSwitchTarget(programRoot: string, dataRoot: string, name: string, signal: AbortSignal): Promise<SwitchTarget> {
  const target = readManagedInstanceTarget(programRoot, dataRoot, name, signal)
  const { directory, file, manifest } = target
  if (fileInfo(join(dirname(directory), `.deleting-${name}.json`))) throw new Error(`实例 ${name} 有未完成的删除，请重试删除`)
  const provider = readSwitchFile(join(directory, 'provider-rebind.json'))
  if (['switching', 'recovery_required'].includes(provider?.status)) {
    throw new Error(`实例 ${name} 有未完成的提供方绑定，请执行 provider-rebind --recover 恢复`)
  }
  if (realpathSync(directory) !== directory || !fileInfo(directory)?.isDirectory() || !fileInfo(file)?.isFile()) {
    throw new Error('实例目录或 Compose 不是登记的实体路径')
  }
  if (typeof manifest.source_id !== 'string' || !Number.isInteger(manifest.port)) throw new Error(`实例登记格式无效：${name}`)
  await verifyManagedDockerRegistration(target, signal)
  return { ...target, manifest: { ...manifest, name: manifest.name ?? name } }
}

function previousImage(manifest: Json): SwitchPrevious {
  return { image_tag: manifest.image_tag ?? null, image_id: manifest.image_id ?? null,
    image_build_fingerprint: manifest.image_build_fingerprint ?? null, image_platform: manifest.image_platform ?? null }
}

async function actualPrevious(manifest: Json, runningId: string | undefined, options: SwitchOperations) {
  const recorded = manifest.image_id || manifest.image_tag
  if (runningId && runningId !== manifest.image_id) warning('当前镜像登记与容器不同，前态使用容器实际 ID。')
  if (runningId && runningId !== manifest.image_id || !manifest.image_platform) {
    const identity = runningId || recorded
    try {
      const actual = await options.observePrevious(identity)
      return { ...manifest, image_id: actual.id, image_platform: actual.platform,
        ...(runningId && runningId !== manifest.image_id ? { image_build_fingerprint: actual.fingerprint ?? '' } : {}) }
    } catch {
      warning(`未取得前一镜像 ${identity} 的完整记录，继续切换所选镜像。`)
      if (runningId && runningId !== manifest.image_id) return { ...manifest, image_id: runningId, image_platform: null, image_build_fingerprint: null }
    }
  }
  return manifest
}

function pendingSwitch(target: SwitchTarget, next: SwitchImage) {
  const pending = readSwitchReceipt(target.directory)
  if (!pending || !pendingStatuses.has(pending.status)) return undefined
  const rollback = pending.previous?.image_id
  if (next.image_id !== rollback && !(pending.status === 'recovery_required' && next.image_id === pending.image?.image_id)) {
    throw new Error(JSON.stringify({ status: 'recovery_required', receipt: switchReceiptPath(target.directory),
      message: '前一次切换未完成；请显式回退到通过校验的 previous 镜像；若回滚失败，也可修复原因后重试回执中的目标标准 Runtime' }))
  }
  const original = pending.previous_manifest
  if (!original || original.name !== target.name || original.source_id !== target.manifest.source_id
    || original.port !== target.manifest.port || original.image_id !== rollback || !instanceBelongsToWorkspace(target.dataRoot, original)) {
    throw new Error('原实例恢复快照与当前登记不一致；未变更实例')
  }
  return pending
}

function resultReceipt({ previous_manifest: _manifest, home_snapshot: _home, ...receipt }: SwitchReceipt) {
  return receipt
}

function saveSwitchReceipt(target: SwitchTarget, receipt: SwitchReceipt) {
  atomicWrite(target.dataRoot, switchReceiptPath(target.directory), JSON.stringify(receipt, null, 2) + '\n', 0o600)
}

type BootContext = { program: string; target: SwitchTarget; home: HomeSnapshot; values: NodeJS.ProcessEnv; signal: AbortSignal; operations: SwitchOperations }

function switchError(error: unknown, values: NodeJS.ProcessEnv) {
  let detail = error instanceof Error ? error.message : String(error)
  for (const value of Object.values(values)) if (value) detail = detail.replaceAll(value, '[REDACTED]')
  return redactInstanceText(detail)
}

async function boot(context: BootContext, manifest: Json, preflight?: SwitchImage) {
  const { program, target, home, values, signal, operations } = context
  const contract = switchedSource(target.dataRoot, manifest)
  const proposed = previousImage(manifest)
  if (!proposed.image_id || !imageId.test(proposed.image_id)) throw new Error('Runtime 镜像缺少有效的不可变 Image ID')
  const requiresStandalone = Boolean(contract.native_mcp || target.manifest.native_mcp)
  if (!preflight) {
    await operations.validate(proposed.image_id, proposed.image_tag ?? undefined, proposed.image_build_fingerprint ?? undefined,
      proposed.image_platform ?? undefined, requiresStandalone)
  } else if (preflight.image_id !== proposed.image_id || requiresStandalone && !target.manifest.native_mcp && preflight.role === 'managed') {
    throw new Error('当前镜像启动计划与切换前的校验范围不一致')
  }
  contract.image = { ...contract.image, image_id: proposed.image_id, local_image_tag: proposed.image_tag || proposed.image_id,
    build_fingerprint: proposed.image_build_fingerprint ?? '', ...(proposed.image_platform ? { platform: proposed.image_platform } : {}) }
  if (!manifest.mounts?.analysis_workspace && !manifest.business_control) verifySwitchedLegacyMcp(contract, proposed.image_id)
  const registry = new InstanceRegistry(program, target.dataRoot)
  const { runtime_image_error: _error, ...value } = manifest
  return startSwitchedInstance(program, { ...target, manifest: value }, registry, contract, home, values, signal)
}

async function restoreSwitch(context: BootContext, receipt: SwitchReceipt, error: unknown): Promise<never> {
  const { target, signal, operations } = context
  receipt.status = 'recovering'
  receipt.error = switchError(error, context.values)
  saveSwitchReceipt(target, receipt)
  signal.throwIfAborted()
  try {
    receipt.rollback = { verified: true, ...await boot(context, receipt.previous_manifest) }
    receipt.status = 'rolled_back'
  } catch (recovery) {
    signal.throwIfAborted()
    receipt.status = 'recovery_required'
    receipt.rollback = { verified: false, error: switchError(recovery, context.values) }
  }
  saveSwitchReceipt(target, receipt)
  await operations.synchronize()
  throw new Error(JSON.stringify(resultReceipt(receipt)))
}

async function applySwitch(context: BootContext, receipt: SwitchReceipt, pending?: SwitchReceipt) {
  const { target, signal, operations } = context
  const { previous, image } = receipt
  signal.throwIfAborted()
  operations.storeTarget?.()
  await operations.hold(previous.image_id)
  await operations.hold(image.image_id)
  saveSwitchReceipt(target, receipt)
  await operations.synchronize()
  const changed = { ...receipt.previous_manifest, image_tag: image.image_tag, image_id: image.image_id,
    image_build_fingerprint: image.image_build_fingerprint, image_platform: image.platform }
  try {
    migrateSwitchFallbackVolume(target, previous.image_id)
    const verified = await boot(context, changed, image)
    Object.assign(receipt, verified, { status: 'updated', changed: true })
    if (pending) {
      receipt.recovery_of = pending.image
      if (previous.image_id === image.image_id) {
        receipt.status = 'rolled_back'
        receipt.rollback = { verified: true, ...verified }
      }
    }
    saveSwitchReceipt(target, receipt)
  } catch (error) {
    return restoreSwitch(context, receipt, error)
  }
  operations.savePrevious(target.name, previous)
  await operations.synchronize()
  return resultReceipt(receipt)
}

export async function switchLockedRuntimeInstance(program: string, target: SwitchTarget, request: SwitchRequest,
  operations: SwitchOperations, signal: AbortSignal) {
  const image = await operations.validate(request.id, request.tag, request.fingerprint, request.platform, Boolean(target.manifest.native_mcp))
  let running
  try { running = await observeSwitchedContainer(target, signal) }
  catch { signal.throwIfAborted(); warning('未取得当前实例的镜像记录，继续执行切换。') }
  const pending = !request.dryRun ? pendingSwitch(target, image) : undefined
  const manifest = pending?.previous_manifest ?? await actualPrevious(target.manifest, running?.image, operations)
  verifyFixedBusinessRuntimeImage(target.dataRoot, manifest.business_control?.runtime_bundle, image.image_id)
  const previous = previousImage(manifest)
  if (!request.dryRun && !pending && previous.image_id === image.image_id && running?.image === image.image_id && running.running) {
    await operations.synchronize()
    return { name: target.name, status: 'unchanged', changed: false, image, previous, image_verified: true, dsh_running: true }
  }
  const { values, sources } = switchedEnvironment(target.dataRoot, target.directory, manifest)
  if (request.dryRun) return { name: target.name, dry_run: true, image, previous_image_id: previous.image_id, previous,
    runtime_environment_sources: sources, retention: ['HOME', 'Session', 'Harness', 'model', 'Compose'],
    steps: ['snapshot', 'recreate', 'verify-image-and-load', 'verify-home', 'rollback-on-failure'] }
  const source = switchedSource(target.dataRoot, manifest)
  if (!manifest.mounts?.analysis_workspace && !manifest.business_control) verifySwitchedLegacyMcp(source, image.image_id)
  const originalTarget = { ...target, manifest }
  const activity = running?.running ? await switchSessionActivity(originalTarget, signal) : { running_sessions: 0 }
  const home = pending?.home_snapshot ?? switchHomeSnapshot(manifest, running ?? await observeSwitchedContainer(target, signal, true))
  const receipt = { name: target.name, status: 'switching', previous, image,
    previous_manifest: manifest, home_snapshot: home, activity, started_at: new Date().toISOString() }
  return applySwitch({ program, target: originalTarget, home, values, signal, operations }, receipt, pending)
}
