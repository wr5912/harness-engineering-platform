import { defaultProgramRoot, instanceStateRoot, platformServiceRoot, resolveWorkspaceLocation, workspaceLocalPath } from '../../host/hep-context/contracts/paths.ts'
import { ensurePublicationParent, writeMigrationFile } from '../../host/hep-context/contracts/migration-file.ts'
import { dshSourceLockPath, readDshSourceLock } from '../../host/hep-context/contracts/source-lock.ts'
import { readStrictJson } from '../../host/hep-context/contracts/strict-json.ts'
import { verifyRuntimeDshVersion } from '../../runtime/hep-business-runtime/adapter/instance-execution.mts'
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { platformRuntimeArchive, retainImportedPlatformArchive, withStagedRuntimeArchive } from './runtime-image-archive.mts'
import { expectedImage, inspectImage, installImageArchive, verifyImageInfo, verifySharedRuntimeImage, type ImageInfo } from './image.mts'
import { run } from './fsutil.mts'
import { createHash, randomUUID } from 'node:crypto'
import type { Arch } from './manifest.mts'
import { listInstanceRegistrationEntries, listInstanceRegistrations, postgresInstanceRegistry } from '@harness-engineering-platform/hep-persistence-postgres/instance-registration'
import { acquireManagedInstanceLock, confirmInheritedManagedInstanceLock } from '../../runtime/hep-business-runtime/adapter/managed-instance-host-lock.mts'
import { runtimeRoleLabel } from '../../runtime/hep-business-runtime/adapter/runtime-role.mts'
import type { RuntimeRole } from '../../runtime/hep-business-runtime/adapter/runtime-role.mts'
import { redactText } from '../../../packages/host/hep-context/contracts/redaction.ts'
import { composeProcessEnvironment } from '../../host/hep-context/contracts/docker-process-environment.ts'
import { readRuntimeImage } from '../../runtime/hep-business-runtime/adapter/runtime-image-inspection.mts'
import { IMAGE_LABEL_KEY } from '../../runtime/hep-business-runtime/adapter/source-contract.mts'
import { loadSwitchTarget, readSwitchReceipt, switchLockedRuntimeInstance,
  type SwitchOperations, type SwitchPrevious, type SwitchRequest } from '../../runtime/hep-business-runtime/adapter/managed-instance-switch.mts'

export interface RuntimeImageRecord {
  id: string
  tag?: string
  arch?: string
  size?: number
  created?: string
  source?: { kind: string; commit: string; tree: string; repository?: string; version?: string; scope?: string; evidence_sha256?: string }
  os?: string
  fingerprint?: string
  role?: RuntimeRole
  selectedAt?: string | null
  compatibility?: { checkedAt: string }
  warnings?: string[]
}

import { type RuntimeImageReadiness } from '../../host/hep-instances/contracts/runtime-image-readiness.ts'
export { type RuntimeImageReadiness } from '../../host/hep-instances/contracts/runtime-image-readiness.ts'

interface RuntimeImageState {
  schemaVersion: 1
  environment: string
  selected?: RuntimeImageRecord
  previousByInstance: Record<string, RuntimeImageRecord>
  verifiedById?: Record<string, RuntimeImageRecord>
  updatedAt?: string
}

const statePath = (dataRoot: string) => workspaceLocalPath(resolve(dataRoot), 'artifacts/runtime-images/registry.json')
const proofDirectory = (dataRoot: string) => workspaceLocalPath(resolve(dataRoot), 'artifacts/runtime-images/proofs')
const internalTag = (tag: string) => /^hep-runtime-(reference|cache|prune):/.test(tag)
const visibleTags = (info: ImageInfo) => (info.repoTags ?? []).filter(tag => !internalTag(tag))
function atomicFile(dataRoot: string, target: string, bytes: string | Buffer, replace: boolean): void {
  ensurePublicationParent(target, dataRoot, 0o700)
  try { writeMigrationFile(dataRoot, target, bytes, 0o600, !replace) }
  catch (error) { if (replace || (error as NodeJS.ErrnoException).code !== 'EEXIST') throw error }
}
function saveProof(dataRoot: string, proof: RuntimeImageRecord, replace = true, requireSavedProof = false): void {
  try {
    if (!/^sha256:[a-f0-9]{64}$/.test(proof.id)) throw new Error('镜像 ID 无效')
    atomicFile(dataRoot, join(proofDirectory(dataRoot), `${proof.id.slice(7)}.json`), JSON.stringify(proof, null, 2) + '\n', replace)
  } catch (error) {
    const message = `Runtime 来源记录未保存：${error instanceof Error ? error.message : error}`
    if (requireSavedProof) throw new Error(message)
    console.warn(message)
  }
}
function migrateRuntimeProofs(dataRoot: string, migrated: string, legacy: Record<string, RuntimeImageRecord>) {
  for (const [id, proof] of Object.entries(legacy)) if (proof?.id === id) saveProof(dataRoot, proof, false)
  try {
    mkdirSync(dirname(migrated), { recursive: true })
    writeFileSync(migrated, '1\n', { flag: 'wx', mode: 0o600 })
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') console.warn(`Runtime 来源记录迁移未保存：${(error as Error).message}`)
  }
}
function readProofs(dataRoot: string, legacy: Record<string, RuntimeImageRecord> = {}, migrate = true): Record<string, RuntimeImageRecord> {
  const directory = proofDirectory(dataRoot), migrated = join(directory, '.registry-migrated'), needsMigration = !existsSync(migrated)
  if (migrate && needsMigration && Object.keys(legacy).length) migrateRuntimeProofs(dataRoot, migrated, legacy)
  const proofs: Record<string, RuntimeImageRecord> = !migrate && needsMigration ? { ...legacy } : {}
  let names: string[] = []
  try { if (existsSync(directory)) names = readdirSync(directory) } catch (error) { console.warn(`Runtime 来源记录无法读取：${error instanceof Error ? error.message : error}`) }
  for (const name of names.filter(name => /^[a-f0-9]{64}\.json$/.test(name))) {
    try {
      const proof = JSON.parse(readFileSync(join(directory, name), 'utf8')) as RuntimeImageRecord
      if (proof.id === `sha256:${name.slice(0, -5)}` && (proof.source || proof.compatibility)) proofs[proof.id] = proof
    } catch { /* 单条损坏 proof 不阻断其他镜像；该镜像按实际元数据返回未验证状态。 */ }
  }
  return proofs
}
function readRegistrySource(path: string): Partial<RuntimeImageState> | undefined {
  try {
    const value = JSON.parse(readFileSync(path, 'utf8')) as Partial<RuntimeImageState> | null
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('登记内容必须是对象')
    return value
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw error
  }
}

function readState(dataRoot: string, environment: string, strictRegistry = false, migrateProofs = true): RuntimeImageState {
  const path = statePath(dataRoot)
  let value: Partial<RuntimeImageState> | undefined
  try { value = readRegistrySource(path) }
  catch (error) {
    if (strictRegistry) throw new Error(`Runtime 镜像登记不可读：${path}`)
    console.warn(`Runtime 镜像登记无法读取：${path}；${error instanceof Error ? error.message : error}`)
  }
  if (!value) return { schemaVersion: 1, environment, previousByInstance: {}, verifiedById: readProofs(dataRoot) }
  const previous = value.previousByInstance && typeof value.previousByInstance === 'object' ? value.previousByInstance : undefined
  if (value.schemaVersion !== 1 || !previous) {
    console.warn(`Runtime 镜像登记格式不同：${path}；继续读取已有选择`)
  }
  const proofs = value.verifiedById && typeof value.verifiedById === 'object' ? value.verifiedById : {}
  return { schemaVersion: 1, environment: typeof value.environment === 'string' ? value.environment : environment,
    selected: value.selected, previousByInstance: previous ?? {}, verifiedById: readProofs(dataRoot, proofs, migrateProofs), updatedAt: value.updatedAt }
}
const execute = promisify(execFile)
const imageIdPattern = /^sha256:[a-f0-9]{64}$/
const imageFingerprintLabel = 'org.harness-engineering-platform.dsh.image-build-fingerprint'
const missingDockerImage = /^(?:Error response from daemon:[ \t]*|Error:[ \t]*)?No such (?:image|object)(?::[^\r\n]*)?$/i

type ReadinessSelection = { reference: string; target_platform: string; fingerprint?: string; workspaceDefault?: boolean; imageId?: string }

function workspaceReadinessSelection(dataRoot: string): ReadinessSelection | undefined {
  try {
    // 只读探针不触发 readState 中的历史来源记录迁移。
    const registry = JSON.parse(readFileSync(statePath(dataRoot), 'utf8')) as Partial<RuntimeImageState> | null
    const selected = registry?.selected
    if (!selected) return undefined
    const imageId = typeof selected.id === 'string' && selected.id || undefined
    const tag = typeof selected.tag === 'string' && selected.tag || undefined
    const reference = imageId ?? tag
    if (!reference) return undefined
    return { reference, target_platform: `linux/${selected.arch ?? 'None'}`, fingerprint: selected.fingerprint, workspaceDefault: true, imageId }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') console.warn(redactText(`Runtime 镜像默认登记不可用，沿用来源默认镜像：${(error as Error).message}`))
  }
}

async function defaultReadinessSelection(programRoot: string, targetPlatform: string, signal: AbortSignal): Promise<ReadinessSelection> {
  const identity = join(resolve(programRoot), 'packages/runtime/hep-business-runtime/adapter/image-identity.mts')
  const { stdout } = await execute(process.execPath, [identity, '--image-identity-for', targetPlatform], { signal, maxBuffer: 128 * 1024 })
  const { tag, fingerprint } = JSON.parse(stdout) as { tag: string; fingerprint: string }
  if (typeof tag !== 'string' || !tag || typeof fingerprint !== 'string') throw new Error('标准 Runtime 镜像来源缺少标签或构建指纹')
  return { reference: tag, target_platform: targetPlatform, fingerprint }
}

function readinessFailure(error: unknown, expired: boolean): RuntimeImageReadiness {
  if (expired) return { state: 'unavailable', message: '读取默认镜像信息超时，请重试。' }
  const failure = error as NodeJS.ErrnoException & { stderr?: string; path?: string }
  const detail = redactText(failure.stderr?.trim() || failure.message || 'Docker 未返回具体原因')
  if (missingDockerImage.test(detail)) {
    return { state: 'missing', message: '本机找不到新建实例所用的镜像。请导入该镜像，或选择本机已有的镜像。' }
  }
  if (failure.code === 'ENOENT' && failure.path === 'docker') return { state: 'unavailable', message: '未找到 Docker 命令，请检查平台服务器上的 Docker 安装。' }
  if (failure.code === 'EACCES' || /permission denied|access denied|unauthorized|forbidden/i.test(detail)) {
    return { state: 'unavailable', message: '没有访问 Docker 的权限，请检查平台服务账号的 Docker 权限。' }
  }
  if (/cannot connect|failed to connect|connection refused|error during connect|is the docker daemon running/i.test(detail)) {
    return { state: 'unavailable', message: '无法连接 Docker 服务，请检查服务状态后重试。' }
  }
  return { state: 'unavailable', message: `无法读取默认镜像信息：${detail.slice(-400)}` }
}

function observeReadiness(image: ImageInfo, selection: ReadinessSelection, hostPlatform: string): RuntimeImageReadiness {
  const platform = `${image.os ?? 'None'}/${image.arch ?? 'None'}`
  const validId = imageIdPattern.test(image.id)
  if (selection.workspaceDefault && (!validId || image.id !== selection.imageId)) {
    return { state: 'unavailable', message: '平台默认 Runtime 镜像 ID 不符，请重新登记。' }
  }
  if (selection.workspaceDefault && platform !== hostPlatform) {
    return { state: 'unavailable', message: `平台默认 Runtime 镜像架构不符：要求 ${hostPlatform}，实际 ${platform}。` }
  }
  const actualFingerprint = image.labels?.[imageFingerprintLabel]
  const warnings: string[] = []
  if (!validId) warnings.push(`镜像 ${selection.reference} 的 ID 格式未识别：${image.id ?? '缺失'}；继续使用实际引用。`)
  if (selection.fingerprint && actualFingerprint !== selection.fingerprint) {
    warnings.push(`镜像 ${selection.reference} 的构建指纹不匹配（标签 ${imageFingerprintLabel}，期望 ${selection.fingerprint}，实际 ${actualFingerprint || '缺失'}）；继续使用当前所选镜像。`)
  }
  if (platform !== selection.target_platform) warnings.push(`镜像 ${selection.reference} 平台记录不同（期望 ${selection.target_platform}，实际 ${platform}），继续执行。`)
  const result: RuntimeImageReadiness = { state: 'ready', image_id: validId ? image.id : undefined }
  if (!warnings.length) return result
  return { ...result, state: 'warning', message: '已找到镜像，但与预期信息有差异。创建预览时会再次检查。',
    warnings: warnings.map(warning => redactText(warning).slice(-800)) }
}

/** 用新实例的实际选择检查 Docker，只返回本次观察。 */
export async function runtimeImageReadiness(programRoot: string, dataRoot: string, signal?: AbortSignal): Promise<RuntimeImageReadiness> {
  const timeout = AbortSignal.timeout(5000)
  const probe = signal ? AbortSignal.any([signal, timeout]) : timeout
  let selection: ReadinessSelection | undefined
  let result: RuntimeImageReadiness
  try {
    const hostPlatform = `linux/${nativeRuntimeArch()}`
    selection = workspaceReadinessSelection(dataRoot) ?? await defaultReadinessSelection(programRoot, hostPlatform, probe)
    result = observeReadiness(await readRuntimeImage(selection.reference, probe), selection, hostPlatform)
  } catch (error) {
    signal?.throwIfAborted()
    result = readinessFailure(error, timeout.aborted)
  }
  return selection ? { ...result, reference: redactText(selection.reference).slice(-512),
    target_platform: redactText(selection.target_platform).slice(-512) } : result
}

const referenceTagPrefix = 'hep-runtime-reference:'
const referencePrefix = (dataRoot: string) => referenceTagPrefix + createHash('sha256').update(resolveWorkspaceLocation(dataRoot)).digest('hex').slice(0, 20) + '-'
const dockerReferenceOperation = (...args: string[]) => execute('docker', ['image', ...args], { timeout: 300_000, maxBuffer: 64 * 1024 * 1024 })
const holdRuntimeImageReference = (prefix: string, id: string) => dockerReferenceOperation('tag', id, prefix + id.slice(7))

function dockerReferenceError(error: unknown) {
  const failure = error as { stderr?: string; message?: string }
  return redactText(failure.stderr?.trim() || failure.message || 'Docker 未返回具体原因').slice(-400)
}

async function maintainStaleRuntimeReferences(prefix: string, references: Set<string>, warnings: string[]) {
  let stdout: string
  try { ({ stdout } = await dockerReferenceOperation('ls', '--all', '--no-trunc', '--format', '{{json .}}')) }
  catch (error) { warnings.push(`Docker 镜像引用目录不可读：${dockerReferenceError(error)}`); return }
  let stale: Array<{ id: string; tag: string }>
  try {
    stale = stdout.split(/\r?\n/).filter(Boolean).map(line => JSON.parse(line) as { Repository?: string; Tag?: string; ID?: string })
      .map(row => ({ id: row.ID, tag: `${row.Repository}:${row.Tag}` }))
      .filter(row => row.tag.startsWith(prefix) && !references.has(`sha256:${row.tag.slice(prefix.length)}`))
      .map(row => {
        const id = `sha256:${row.tag.slice(prefix.length)}`
        if (!imageIdPattern.test(id) || id !== row.id) throw new Error('Docker 工作区引用与镜像 ID 不一致，保留现有引用。')
        return { id, tag: row.tag }
      })
  } catch { warnings.push('Docker 镜像引用目录包含无效记录，保留现有引用。'); return }
  for (const { id, tag } of stale) {
    try {
      await dockerReferenceOperation('tag', id, `hep-runtime-cache:${id.slice(7)}`)
      await dockerReferenceOperation('rm', tag)
    } catch { warnings.push(`工作区旧引用尚未解除：${tag}`) }
  }
}

async function withRuntimeImageLock<T>(action: () => Promise<T>, signal = new AbortController().signal): Promise<T> {
  const release = await acquireManagedInstanceLock(120_000, signal)
  try { return await action() }
  finally { release() }
}

async function synchronizeLockedRuntimeImageReferences(programRoot: string, dataRoot: string, environment: string) {
  try {
    const state = readState(dataRoot, environment, true)
    const warnings: string[] = []
    const references = await protectedRegistrationImages(platformServiceRoot(programRoot), dataRoot, state, warnings)
    const prefix = referencePrefix(dataRoot)
    const protectedImageIds = [...references].sort()
    for (const id of protectedImageIds) {
      try { await holdRuntimeImageReference(prefix, id) }
      catch (error) { warnings.push(`Runtime 镜像引用未更新：${id}；${dockerReferenceError(error)}`) }
    }
    if (!warnings.length) await maintainStaleRuntimeReferences(prefix, references, warnings)
    return { protected_image_ids: protectedImageIds, warnings }
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error)
    return { protected_image_ids: [], warnings: [redactText(detail)] }
  }
}

/** prepare 和实例变更共享宿主锁，按当前数据根维护跨工作区可见的原生 Docker 引用。 */
export function synchronizeRuntimeImageReferences(programRoot: string, dataRoot: string, environment = 'lab') {
  return withRuntimeImageLock(() => synchronizeLockedRuntimeImageReferences(programRoot, dataRoot, environment))
}

export function synchronizeInheritedRuntimeImageReferences(programRoot: string, dataRoot: string, descriptor: number) {
  confirmInheritedManagedInstanceLock(descriptor)
  return synchronizeLockedRuntimeImageReferences(programRoot, dataRoot, 'lab')
}
function archOf(value?: string): Arch {
  if (value !== 'amd64' && value !== 'arm64') throw new Error('架构必须是 amd64 或 arm64')
  return value
}
function instanceNameOf(value: string): string {
  if (typeof value !== 'string' || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(value)) throw new Error(`实例名无效：${value}`)
  return value
}
function record(info: ImageInfo, arch: Arch, fingerprint?: string, tag = visibleTags(info)[0]): RuntimeImageRecord {
  const role = info.labels?.[runtimeRoleLabel]
  return { id: info.id, tag, arch: info.arch ?? 'unknown', os: info.os, fingerprint, size: info.size, created: info.created,
    ...(role === 'managed' || role === 'standalone' ? { role } : {}) }
}
function expected(programRoot: string, arch: Arch) {
  try {
    const lock = readDshSourceLock(programRoot)
    return { ...expectedImage(resolve(programRoot), arch), source: { kind: 'current-build', commit: lock.commit, tree: lock.tree, repository: lock.repository, version: lock.cli_version }, warnings: [] as string[] }
  } catch (error) {
    return { tag: '', fingerprint: '', source: undefined, warnings: [`Runtime 来源信息无法读取：${error instanceof Error ? error.message : error}`] }
  }
}
function runtimeImageWarnings(info: ImageInfo, identity: { tag: string; fingerprint: string; warnings?: string[] }, arch: Arch): string[] {
  return [
    ...(identity.warnings ?? []),
    ...verifyImageInfo(info, { arch, fingerprint: identity.fingerprint }),
    ...(!identity.tag || info.repoTags?.includes(identity.tag) ? [] : [`镜像标签不符：期望 ${identity.tag}，实际 ${info.repoTags?.join('、') || '缺失'}`]),
  ]
}
export function nativeRuntimeArch(): Arch {
  if (process.platform !== 'linux' || !['x64', 'arm64'].includes(process.arch)) throw new Error('Runtime 平台须使用 Linux amd64 或 arm64')
  return process.arch === 'arm64' ? 'arm64' : 'amd64'
}
function registrationWarnings(info: ImageInfo, arch: Arch, state: RuntimeImageState, dataRoot: string, imageId?: string): string[] {
  const warnings = verifyImageInfo(info, { id: imageId, arch })
  const role = info.labels?.[runtimeRoleLabel]
  if (role && role !== 'managed' && role !== 'standalone') warnings.push(`镜像 Runtime 角色无效：${role}`)
  if (role !== 'managed' && role !== 'standalone' && !visibleTags(info).some(tag => /(?:^|\/)hep_standard_image:/.test(tag))
    && state.selected?.id !== info.id && !state.verifiedById?.[info.id]) {
    const fingerprint = info.labels?.['org.harness-engineering-platform.dsh.image-build-fingerprint']
    try {
      if (!fingerprint) throw Error('缺少构建指纹')
      platformRuntimeArchive(dataRoot, { id: info.id, arch, fingerprint })
    } catch { warnings.push('镜像缺少标准 Runtime 仓库、用途标签或登记记录') }
  }
  return warnings
}
export function selectedRuntimeImage(dataRoot: string, environment = 'lab'): RuntimeImageRecord | null {
  return readState(dataRoot, environment).selected ?? null
}
function exportAvailable(dataRoot: string, info: ImageInfo, arch: Arch, fingerprint: string | undefined,
  compatibility: RuntimeImageRecord['compatibility'], warnings: string[]) {
  let exportable = false
  if (compatibility && fingerprint) {
    try {
      platformRuntimeArchive(dataRoot, { id: info.id, arch, fingerprint })
      exportable = true
    } catch (error) { warnings.push(redactText((error as Error).message)) }
  }
  return exportable
}

function runtimeImageCandidate(info: ImageInfo, arch: Arch, state: RuntimeImageState, dataRoot: string,
  identity: ReturnType<typeof expected>) {
  const fingerprint = info.labels?.['org.harness-engineering-platform.dsh.image-build-fingerprint']
  const { warnings, source } = verification(info, identity, arch, state)
  const displayTag = info.repoTags?.includes(identity.tag) ? identity.tag : visibleTags(info)[0]
  const compatibility = state.verifiedById?.[info.id]?.compatibility ?? (state.selected?.id === info.id ? state.selected.compatibility : undefined)
  const shared = !Object.hasOwn(info.labels ?? {}, runtimeRoleLabel)
  const standard = shared && warnings.length === 0
  const exportable = shared && exportAvailable(dataRoot, info, arch, fingerprint, compatibility, warnings)
  return { ...record(info, arch, fingerprint, displayTag), source, compatibility, tags: visibleTags(info), standard, registrable: true, warnings, local: true as const, exportable }
}

export function listRuntimeImages(programRoot: string, dataRoot: string, environment = 'lab', arch: Arch = nativeRuntimeArch()) {
  if (arch !== nativeRuntimeArch()) throw new Error(`Runtime 候选架构须与平台一致：${nativeRuntimeArch()}`)
  const state = readState(dataRoot, environment)
  const output = run('docker', ['image', 'ls', '--format', '{{json .}}'])
  const identity = expected(programRoot, arch)
  const seen = new Set<string>(), items: Array<RuntimeImageRecord & { tags: string[], standard: boolean, registrable: boolean, warnings: string[], local: true, exportable: boolean }> = []
  for (const line of output.split('\n').filter(Boolean)) {
    const row = JSON.parse(line) as { Repository?: string, Tag?: string, ID?: string }
    const tag = row.Repository && row.Tag && row.Tag !== '<none>' ? `${row.Repository}:${row.Tag}` : undefined
    const target = tag ?? row.ID
    if (!target) continue
    let info: ImageInfo
    try { info = inspectImage(target) } catch { continue }
    if (seen.has(info.id)) continue
    seen.add(info.id)
    if (registrationWarnings(info, arch, state, dataRoot).length) continue
    items.push(runtimeImageCandidate(info, arch, state, dataRoot, identity))
  }
  const current = items.find(item => item.id === state.selected?.id)
  const selected = state.selected ? { ...state.selected, local: !!current, exportable: current?.exportable ?? false } : null
  return { schemaVersion: 1, environment, registry_environment: state.environment, expected: identity, selected, items }
}
export function inspectRuntimeImage(programRoot: string, dataRoot: string, target: string, environment = 'lab', arch: Arch = process.arch === 'arm64' ? 'arm64' : 'amd64', evidenceFile?: string) {
  const info = inspectImage(target)
  const retained = evidenceFile ? retainProof(programRoot, dataRoot, info, arch, environment, evidenceFile) : undefined
  const expectedIdentity = expected(programRoot, arch)
  const state = readState(dataRoot, environment)
  const checked = verification(info, expectedIdentity, arch, state)
  const warnings = [...checked.warnings, ...(retained?.warnings ?? [])]
  const displayTag = info.repoTags?.includes(expectedIdentity.tag) ? expectedIdentity.tag : visibleTags(info)[0]
  return { schemaVersion: 1, environment, image: { ...record(info, arch, info.labels?.['org.harness-engineering-platform.dsh.image-build-fingerprint'], displayTag),
    source: checked.source, warnings, standard: !warnings.length,
    compatibility: state.verifiedById?.[info.id]?.compatibility ?? (state.selected?.id === info.id ? state.selected.compatibility : undefined) } }
}
/** 来源证据绑定实际 Image ID，而非当前源码或可移动标签；旧标准版本可独立保留。 */
function verification(info: ImageInfo, identity: { tag: string; fingerprint: string; source?: RuntimeImageRecord['source']; warnings?: string[] }, arch: Arch, state: RuntimeImageState) {
  const fingerprint = info.labels?.['org.harness-engineering-platform.dsh.image-build-fingerprint']
  const proof = state.verifiedById?.[info.id]
  if (proof?.source && proof.fingerprint === fingerprint && proof.arch === info.arch) {
    return { warnings: verifyImageInfo(info, { arch, fingerprint: proof.fingerprint }), source: proof.source }
  }
  const warnings = runtimeImageWarnings(info, identity, arch)
  return { warnings, source: warnings.length ? undefined : identity.source }
}
function readBuildEvidence(evidenceFile: string, dataRoot: string, info: ImageInfo, fingerprint?: string): RuntimeImageRecord['source'] {
  const bytes = readFileSync(resolve(evidenceFile)), evidence = JSON.parse(bytes.toString('utf8'))
  if (evidence.build_status !== 'pass' || evidence.local_image_id !== info.id || evidence.image_build_fingerprint !== fingerprint
    || evidence.runtime_role && evidence.runtime_role !== info.labels?.[runtimeRoleLabel]
    || evidence.platform !== `linux/${info.arch}` || !/^[a-f0-9]{40}$/.test(evidence.source_commit ?? '')
    || !/^[a-f0-9]{40}$/.test(evidence.source_tree ?? '') || !Object.keys(evidence.image_input_digests ?? {}).length
    || Object.values(evidence.image_input_digests ?? {}).some(value => typeof value !== 'string' || !/^sha256:[a-f0-9]{64}$/.test(value))) {
    throw new Error('构建证据与镜像 ID、架构、指纹或来源不匹配')
  }
  const digest = createHash('sha256').update(bytes).digest('hex')
  atomicFile(dataRoot, workspaceLocalPath(resolve(dataRoot), 'artifacts/runtime-images/evidence', `${digest}.json`), bytes, false)
  return { kind: 'build-evidence', commit: evidence.source_commit, tree: evidence.source_tree, repository: evidence.source_repository, version: evidence.dsh_cli_version, scope: evidence.scope, evidence_sha256: digest }
}

function retainProof(programRoot: string, dataRoot: string, info: ImageInfo, arch: Arch, environment: string, evidenceFile?: string, compatibility?: RuntimeImageRecord['compatibility'], archive?: string): RuntimeImageRecord {
  const state = readState(dataRoot, environment)
  const identity = expected(programRoot, arch)
  let source: RuntimeImageRecord['source']
  const warnings: string[] = []
  const fingerprint = info.labels?.['org.harness-engineering-platform.dsh.image-build-fingerprint']
  if (evidenceFile) {
    try {
      source = readBuildEvidence(evidenceFile, dataRoot, info, fingerprint)
    } catch (error) {
      warnings.push(`构建证据处理失败：${error instanceof Error ? error.message : error}`)
    }
    warnings.push(...verifyImageInfo(info, { arch, fingerprint }))
    if (!/^sha256:[a-f0-9]{64}$/.test(fingerprint ?? '')) warnings.push('标准 Runtime 构建指纹缺失或无效')
  } else {
    const checked = verification(info, identity, arch, state)
    warnings.push(...checked.warnings)
    source = checked.source
  }
  if (archive) {
    if (!source || warnings.length) throw Error('导入镜像缺少有效来源凭据：' + warnings.join('；'))
    compatibility = runtimeImageCompatibility(programRoot, info)
    retainImportedPlatformArchive(dataRoot, info, arch, archive)
  }
  const previous = state.verifiedById?.[info.id]
  const result = { ...record(info, arch, fingerprint), source, warnings, compatibility: compatibility ?? previous?.compatibility }
  if (compatibility || source && !warnings.length) saveProof(dataRoot, { ...result, source: source ?? previous?.source }, true, Boolean(compatibility))
  return result
}

function runtimeImageCompatibility(programRoot: string, image: ImageInfo) {
  const role = image.labels?.[runtimeRoleLabel]
  if (role != null && role !== 'managed' && role !== 'standalone') throw new Error(redactText(`Runtime 镜像用途无效：${role}`))
  const lock = dshSourceLockPath(programRoot)
  let version: unknown
  try { version = readStrictJson(lock).cli_version }
  catch { throw new Error(`无法读取锁定的 DSH 版本：${lock}`) }
  if (typeof version !== 'string') throw new Error(`无法读取锁定的 DSH 版本：${lock}`)
  try { verifyRuntimeDshVersion(image.id, version, undefined, role === 'managed' ? 'managed' : role === 'standalone' ? 'standalone' : 'standard') }
  catch (error) { throw new Error(redactText(error instanceof Error ? error.message : String(error))) }
  return { checkedAt: new Date().toISOString() }
}

/** 只登记 Docker 中已有的镜像。默认选择和实例引用由各自入口维护。 */
export function registerRuntimeImage(programRoot: string, dataRoot: string, imageId: string, environment: string, arch: Arch, evidenceFile?: string) {
  if (!/^sha256:[a-f0-9]{64}$/.test(imageId)) throw new Error('登记需要完整 Image ID（sha256: 加 64 位十六进制）')
  if (evidenceFile && !isAbsolute(evidenceFile)) throw new Error('请填写服务器上的构建证据绝对路径')
  let info: ImageInfo
  try { info = inspectImage(imageId) }
  catch (error) { throw new Error(redactText(`无法读取所选镜像，请重新读取镜像列表。${error instanceof Error ? error.message : error}`)) }

  const fingerprint = info.labels?.['org.harness-engineering-platform.dsh.image-build-fingerprint']
  const warnings = registrationWarnings(info, nativeRuntimeArch(), readState(dataRoot, environment), dataRoot, imageId)
  if (arch !== nativeRuntimeArch()) warnings.push(`登记架构须与平台一致：${nativeRuntimeArch()}`)
  if (warnings.length) {
    return { schemaVersion: 1, environment, image: { ...record(info, arch, fingerprint), warnings, standard: false } }
  }

  const compatibility = runtimeImageCompatibility(programRoot, info)
  const retained = retainProof(programRoot, dataRoot, info, arch, environment, evidenceFile, compatibility)
  const standard = Boolean(retained.source && !retained.warnings?.length)
  return { schemaVersion: 1, environment, image: { ...retained, standard } }
}
export function importRuntimeImage(programRoot: string, dataRoot: string, archive: string, environment = 'lab', arch: Arch = process.arch === 'arm64' ? 'arm64' : 'amd64', evidenceFile?: string) {
  return withStagedRuntimeArchive(dataRoot, archive, staged => {
    const { info } = installImageArchive(staged, { arch })
    const imported = retainProof(programRoot, dataRoot, info, arch, environment, evidenceFile, undefined, staged)
    return { schemaVersion: 1, environment, imported }
  })
}
function writeRuntimeImageSelection(dataRoot: string, environment: string, selection: RuntimeImageRecord): RuntimeImageRecord {
  const path = statePath(dataRoot)
  const before: Partial<RuntimeImageState> = readRegistrySource(path) ?? { schemaVersion: 1, previousByInstance: {} }
  const now = new Date().toISOString()
  const selected = { ...selection, selectedAt: before.selected?.id === selection.id ? before.selected.selectedAt ?? null : now }
  const state = { ...before, selected, environment, updatedAt: now }
  if (existsSync(join(proofDirectory(dataRoot), '.registry-migrated'))) delete state.verifiedById
  atomicFile(dataRoot, path, JSON.stringify(state, null, 2) + '\n', true)
  return selected
}

async function applyRuntimeImageSelection(programRoot: string, dataRoot: string, target: string, environment: string, arch: Arch) {
  const info = inspectImage(target)
  const state = readState(dataRoot, environment, true)
  const warnings = registrationWarnings(info, arch, state, dataRoot)
  if (arch !== nativeRuntimeArch()) warnings.push(`默认架构须与平台一致：${nativeRuntimeArch()}`)
  if (warnings.length) throw new Error(redactText(warnings.join('；')))
  const sharedProblems = verifySharedRuntimeImage(info, { arch })
  if (sharedProblems.length) throw new Error(redactText(sharedProblems.join('；')))
  const identity = expected(programRoot, arch)
  const checked = verification(info, identity, arch, state)
  const compatibility = runtimeImageCompatibility(programRoot, info)
  try { await holdRuntimeImageReference(referencePrefix(dataRoot), info.id) }
  catch (error) {
    const detail = '无法保留 Runtime 工作区引用：' + dockerReferenceError(error)
    if (typeof (error as { code?: unknown }).code !== 'number') throw new Error(detail)
    console.warn(detail)
  }
  const selected = writeRuntimeImageSelection(dataRoot, environment, {
    ...record(info, arch, info.labels?.[imageFingerprintLabel] || '', visibleTags(info)[0] || info.id), ...checked, compatibility,
  })
  const references = await synchronizeLockedRuntimeImageReferences(programRoot, dataRoot, environment)
  return { info, selected, reportedWarnings: checked.warnings, referenceWarnings: references.warnings }
}

export async function selectRuntimeImage(programRoot: string, dataRoot: string, target: string, environment = 'lab', arch: Arch = process.arch === 'arm64' ? 'arm64' : 'amd64', evidenceFile?: string) {
  const { info, selected, reportedWarnings, referenceWarnings } = await withRuntimeImageLock(
    () => applyRuntimeImageSelection(programRoot, dataRoot, target, environment, arch),
  )
  let warnings = reportedWarnings
  if (evidenceFile) {
    try { warnings = retainProof(programRoot, dataRoot, info, arch, environment, evidenceFile, selected.compatibility).warnings ?? [] }
    catch (error) { warnings = [...reportedWarnings, (error as Error).message] }
  } else saveProof(dataRoot, selected)
  return { schemaVersion: 1, environment, selected, warnings: [...warnings, ...referenceWarnings] }
}
export async function runtimeImageUsage(dataRoot: string, imageId: string, programRoot = defaultProgramRoot()) {
  const instances = instanceStateRoot(resolve(dataRoot))
  const postgres = postgresInstanceRegistry(programRoot)
  const registrations = await listInstanceRegistrations(programRoot, dataRoot)
  const matches = registrations.filter(instance => instance.image_id === imageId).map(instance => {
    const name = instanceNameOf(instance.name)
    return { name, image_id: instance.image_id, image_tag: instance.image_tag,
      ...(postgres ? {} : { state_path: join(instances, name, 'instance.json') }) }
  })
  let workspaceReferences: string[] = []
  try { workspaceReferences = (inspectImage(imageId).repoTags ?? []).filter(tag => tag.startsWith(referenceTagPrefix)) } catch { /* 未导入的镜像仍可查询本地登记。 */ }
  const ownPrefix = referencePrefix(dataRoot)
  return { schemaVersion: 1, image_id: imageId, registry: postgres ? 'postgres' : 'file', instances: matches, workspace_references: workspaceReferences,
    current_workspace_reference: workspaceReferences.some(tag => tag.startsWith(ownPrefix)),
    other_workspace_reference_count: workspaceReferences.filter(tag => !tag.startsWith(ownPrefix)).length }
}
async function protectedRegistrationImages(programRoot: string, dataRoot: string, state: ReturnType<typeof readState>, warnings: string[]) {
  const ids = new Set<string>()
  const record = (id: unknown) => { if (typeof id === 'string' && imageIdPattern.test(id)) ids.add(id) }
  const unreadableFile = (path: string) => warnings.push(`实例镜像引用无法读取：${path}`)
  record(state.selected?.id)
  let registrations
  try { registrations = await listInstanceRegistrationEntries(programRoot, dataRoot, { unreadableFile }) }
  catch (error) { warnings.push(redactText(`实例镜像引用无法读取：${error instanceof Error ? error.message : error}`)); return ids }
  const instances = instanceStateRoot(resolve(dataRoot))
  for (const { name, payload } of registrations) {
    instanceNameOf(name)
    record(payload.image_id)
    record(state.previousByInstance[name]?.id)
    const path = join(instances, name, 'runtime-image-switch.json')
    try {
      const receipt = JSON.parse(readFileSync(path, 'utf8'))
      if (!receipt || typeof receipt !== 'object' || Array.isArray(receipt)) throw new Error('镜像切换回执不是对象')
      record(receipt.previous?.image_id)
      if (['switching', 'recovering', 'recovery_required'].includes(receipt.status)) {
        record(receipt.image?.image_id)
        record(receipt.previous_manifest?.image_id)
      }
    } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') unreadableFile(path) }
  }
  return ids
}

function containerImageReferences(): string[] {
  const containers = run('docker', ['ps', '--all', '--quiet']).trim().split(/\s+/).filter(Boolean)
  if (!containers.length) return []
  const rows: unknown = JSON.parse(run('docker', ['inspect', ...containers]))
  if (!Array.isArray(rows) || rows.length !== containers.length || rows.some(row => typeof row?.Image !== 'string' || !imageIdPattern.test(row.Image))) {
    throw new Error('Docker 容器镜像引用读取不完整')
  }
  return rows.map(row => row.Image)
}

type RuntimeImagePruneResult = { deleted: string[]; failed: Array<{ id: string; error: string }> }
const inspectPruneImage = (reference: string) => readRuntimeImage(reference, AbortSignal.timeout(300_000))

function removableImageTags(value: string[] | undefined): string[] {
  const tags = value ?? []
  if (!Array.isArray(tags) || tags.some(tag => typeof tag !== 'string' || !tag.includes(':') || tag.startsWith('-') || /[@\s\u0000]/.test(tag) || /^sha256:[0-9a-f]+$/i.test(tag))) {
    throw new Error('Docker 返回的镜像别名格式无效')
  }
  return tags
}

async function isPrunedImageAbsent(imageId: string): Promise<boolean> {
  let image: ImageInfo
  try { image = await inspectPruneImage(imageId) }
  catch (error) {
    const failure = error as { code?: unknown; stderr?: string }
    if (typeof failure.code === 'number' && missingDockerImage.test(failure.stderr?.trim() ?? '')) return true
    throw new Error('清理后镜像查询失败，结果未知：' + dockerReferenceError(error))
  }
  if (image.id !== imageId) throw new Error('清理后返回的镜像 ID 不符，结果未知')
  return false
}

async function releasePrunedImageTags(imageId: string) {
  const image = await inspectPruneImage(imageId)
  if (image.id !== imageId) throw new Error('清理候选镜像 ID 已变化')
  const tags = removableImageTags(image.repoTags)
  if (tags.some(tag => tag.startsWith(referenceTagPrefix))) return false
  const temporary = 'hep-runtime-prune:' + randomUUID().replaceAll('-', '')
  await dockerReferenceOperation('tag', imageId, temporary)
  for (const tag of [...tags, temporary]) {
    const actual = await inspectPruneImage(tag)
    if (actual.id !== imageId) throw new Error('镜像标签归属已变化，保留现有引用：' + tag)
    await dockerReferenceOperation('rm', tag)
  }
  return isPrunedImageAbsent(imageId)
}

async function pruneLockedRuntimeImages(programRoot: string, dataRoot: string, environment: string, candidates: RuntimeImageRecord[]) {
  const synchronized = await synchronizeLockedRuntimeImageReferences(programRoot, dataRoot, environment)
  const result: RuntimeImagePruneResult = { deleted: [], failed: [] }
  if (synchronized.warnings.length) return { ...synchronized, ...result }
  const protectedIds = new Set([...synchronized.protected_image_ids, ...containerImageReferences()])
  for (const { id } of candidates) {
    if (protectedIds.has(id)) continue
    try {
      if (!imageIdPattern.test(id)) throw new Error('Runtime 清理候选必须是完整 Image ID')
      const proof = join(proofDirectory(dataRoot), id.slice(7) + '.json')
      const record = JSON.parse(readFileSync(proof, 'utf8'))
      if (record?.id !== id || !record.source) throw new Error('候选缺少本工作区 proof')
      if (await releasePrunedImageTags(id)) {
        result.deleted.push(id)
        rmSync(proof, { force: true })
      } else protectedIds.add(id)
    } catch (error) { result.failed.push({ id, error: dockerReferenceError(error) }) }
  }
  return { ...result, protected_image_ids: [...protectedIds].sort(), warnings: synchronized.warnings }
}

export async function pruneRuntimeImages(dataRoot: string, environment = 'lab', dryRun = true, imageIds?: string[], programRoot = defaultProgramRoot()) {
  if (imageIds !== undefined && (!Array.isArray(imageIds) || imageIds.some(id => typeof id !== 'string' || !imageIdPattern.test(id)))) throw new Error('image_ids 必须是完整 immutable image ID 数组')
  const requested = imageIds === undefined ? undefined : new Set(imageIds)
  const state = readState(dataRoot, environment)
  const warnings: string[] = []
  const protectedIds = await protectedRegistrationImages(programRoot, dataRoot, state, warnings)
  // Docker 是运行/已停止容器的引用事实源；不能只看当前数据工作区。
  for (const id of containerImageReferences()) protectedIds.add(id)
  const candidates: RuntimeImageRecord[] = [], seen = new Set<string>()
  const ownReference = referencePrefix(dataRoot)
  const workspaceReferences: Array<{ image_id: string; reference: string }> = []
  for (const line of run('docker', ['image', 'ls', '--all', '--no-trunc', '--format', '{{json .}}']).split('\n').filter(Boolean)) {
    const row = JSON.parse(line), target = row.ID || (row.Repository && row.Tag ? `${row.Repository}:${row.Tag}` : '')
    if (!target) continue
    const info = inspectImage(target)
    if (seen.has(info.id)) continue
    seen.add(info.id)
    for (const tag of info.repoTags ?? []) if (tag.startsWith(referenceTagPrefix) && !tag.startsWith(ownReference)) {
      protectedIds.add(info.id); workspaceReferences.push({ image_id: info.id, reference: tag })
    }
    if (!state.verifiedById?.[info.id]?.source || protectedIds.has(info.id)) continue
    if (requested && !requested.has(info.id)) continue
    candidates.push(record(info, archOf(info.arch), info.labels?.['org.harness-engineering-platform.dsh.image-build-fingerprint']))
  }
  let deleted: string[] = [], failed: Array<{ id: string; error: string }> = []
  if (!dryRun && !warnings.length) {
    const result = await withRuntimeImageLock(() => pruneLockedRuntimeImages(programRoot, dataRoot, environment, candidates))
    deleted = result.deleted; failed = result.failed
    for (const id of result.protected_image_ids ?? []) protectedIds.add(id)
    warnings.push(...(result.warnings ?? []))
  }
  return { schemaVersion: 1, environment, protected_image_ids: [...protectedIds], candidates, dry_run: dryRun,
    deleted, failed, skipped_image_ids: imageIds?.filter(id => !candidates.some(item => item.id === id) || !dryRun && protectedIds.has(id) && !deleted.includes(id)) ?? [], workspace_references: workspaceReferences, warnings, ...(warnings.length ? { message: '引用登记读取不完整，本次仅展示候选，未删除镜像' } : {}) }
}

function recordedPrevious(value: any, warnings: string[] = []): RuntimeImageRecord | undefined {
  if (!value?.image_id) return undefined
  let arch = typeof value.image_platform === 'string' ? value.image_platform.replace(/^linux\//, '') : undefined
  let os = arch ? 'linux' : undefined
  if (!arch) {
    try { const actual = inspectImage(value.image_id); arch = actual.arch; os = actual.os }
    catch (error) {
      const warning = `前一镜像架构未取得：${error instanceof Error ? error.message : error}；保留已知镜像 ID 和实际切换结果`
      warnings.push(warning); console.warn(warning)
    }
  }
  return { id: value.image_id, tag: value.image_tag || value.image_id, ...(arch ? { arch } : {}), ...(os ? { os } : {}), fingerprint: value.image_build_fingerprint }
}
type SwitchValidation = { program: string; signal: AbortSignal; warnings: string[] }
function validateSwitchImage({ program, signal, warnings }: SwitchValidation, metadata: ImageInfo, request: SwitchRequest, nativeMcp: boolean) {
  signal.throwIfAborted()
  const errors = verifyImageInfo(metadata, { id: request.id, arch: nativeRuntimeArch() })
  if (errors.length) throw new Error(redactText(errors.join('；')))
  const role = metadata.labels?.[runtimeRoleLabel] ?? null
  if (nativeMcp && role !== null && role !== 'standalone') throw new Error('原生 MCP 分组须使用支持本地服务的共享标准 Runtime。')
  const fingerprint = metadata.labels?.[IMAGE_LABEL_KEY] ?? ''
  const platform = `${metadata.os}/${metadata.arch}`
  warnings.push(...verifyImageInfo(metadata, { fingerprint: request.fingerprint }))
  if (request.platform && request.platform !== platform) warnings.push(`镜像平台记录不同（期望 ${request.platform}，实际 ${platform}），继续执行。`)
  verifyRuntimeDshVersion(metadata.id, String(readDshSourceLock(program).cli_version),
    composeProcessEnvironment(), nativeMcp && !role ? 'standard' : 'cli')
  const tag = request.tag || visibleTags(metadata)[0] || metadata.id
  return { image_tag: tag, image_id: metadata.id, image_ref: metadata.id, image_build_fingerprint: fingerprint, platform, role }
}

function saveSwitchPrevious(dataRoot: string, environment: string, name: string, snapshot: SwitchPrevious) {
  try {
    const path = statePath(dataRoot)
    const raw = readRegistrySource(path) ?? { schemaVersion: 1 as const, environment, previousByInstance: {} }
    if (!snapshot.image_id || !raw.previousByInstance || typeof raw.previousByInstance !== 'object' || Array.isArray(raw.previousByInstance)) {
      console.warn('dsh-dev warning: 前一镜像记录不完整，按实际切换回执保留信息。')
      return
    }
    const previous: RuntimeImageRecord = { id: snapshot.image_id, tag: snapshot.image_tag || snapshot.image_id,
      fingerprint: snapshot.image_build_fingerprint ?? '' }
    if (snapshot.image_platform?.startsWith('linux/')) Object.assign(previous, { os: 'linux', arch: snapshot.image_platform.slice(6) })
    const state = { ...raw, updatedAt: new Date().toISOString(), previousByInstance: { ...raw.previousByInstance, [name]: previous } }
    if (existsSync(join(proofDirectory(dataRoot), '.registry-migrated'))) delete state.verifiedById
    atomicFile(dataRoot, path, JSON.stringify(state, null, 2) + '\n', true)
  } catch (error) {
    console.warn(redactText(`dsh-dev warning: Runtime 镜像登记未更新，请以实例切换回执为准：${(error as Error).message}`))
  }
}

function runtimeSwitchOperations(program: string, dataRoot: string, environment: string, signal: AbortSignal,
  metadata: ImageInfo, warnings: string[], retain?: () => void): SwitchOperations {
  return {
    validate: async (id, tag, fingerprint, platform, nativeMcp) => {
      if (!imageIdPattern.test(id)) throw new Error('Runtime 镜像缺少有效的不可变 Image ID')
      const actual = metadata.id === id ? metadata : await readSwitchImage(id, signal)
      return validateSwitchImage({ program, signal, warnings }, actual, { id, tag, fingerprint, platform }, nativeMcp)
    },
    observePrevious: async id => {
      if (!id) throw new Error('实例缺少前一镜像记录')
      const actual = await readSwitchImage(id, signal)
      if (!imageIdPattern.test(actual.id) || !actual.arch || !actual.os) throw new Error('实例前一镜像记录不完整')
      return { id: actual.id, platform: `${actual.os}/${actual.arch}`, fingerprint: actual.labels?.[IMAGE_LABEL_KEY] }
    },
    hold: async id => {
      try {
        if (!id || !imageIdPattern.test(id)) throw new Error('镜像引用记录格式不可用')
        await holdRuntimeImageReference(referencePrefix(dataRoot), id)
      } catch (error) {
        console.warn('dsh-dev warning: 无法保留 Runtime 工作区引用：' + dockerReferenceError(error))
      }
    },
    synchronize: async () => {
      const checked = await synchronizeLockedRuntimeImageReferences(program, dataRoot, environment)
      for (const warning of checked.warnings) console.warn('dsh-dev warning: ' + redactText(warning))
    },
    savePrevious: (name, previous) => saveSwitchPrevious(dataRoot, environment, name, previous),
    storeTarget: retain,
  }
}

function readSwitchImage(id: string, signal: AbortSignal) {
  return readRuntimeImage(id, AbortSignal.any([signal, AbortSignal.timeout(300_000)]))
}

export function applyManagedRuntimeSwitch(program: string, dataRoot: string, name: string, request: SwitchRequest, signal: AbortSignal) {
  return withRuntimeImageLock(async () => {
    const target = await loadSwitchTarget(program, dataRoot, instanceNameOf(name), signal)
    if (!imageIdPattern.test(request.id)) throw new Error('Runtime 镜像缺少有效的不可变 Image ID')
    const metadata = await readSwitchImage(request.id, signal)
    const warnings: string[] = []
    const result = await switchLockedRuntimeInstance(program, target, request, runtimeSwitchOperations(program, dataRoot, 'lab', signal, metadata, warnings), signal)
    for (const warning of warnings) console.warn('dsh-dev warning: ' + redactText(warning))
    return result
  }, signal)
}

async function updateRuntimeInstanceLocked(program: string, dataRoot: string, name: string, target: RuntimeImageRecord,
  environment: string, dryRun: boolean, signal: AbortSignal) {
  const instance = await loadSwitchTarget(program, dataRoot, name, signal)
  if (!imageIdPattern.test(target.id)) throw new Error('Runtime 镜像缺少有效的不可变 Image ID')
  const targetInfo = await readSwitchImage(target.id, signal)
  const arch = nativeRuntimeArch()
  const problems = verifyImageInfo(targetInfo, { id: target.id, arch })
  if (problems.length) throw new Error(problems.join('；'))
  const checked = verification(targetInfo, expected(program, arch), arch, readState(dataRoot, environment, false, false))
  const warnings = [...checked.warnings]
  const choice = record(targetInfo, arch, targetInfo.labels?.[IMAGE_LABEL_KEY],
    target.tag && targetInfo.repoTags?.includes(target.tag) ? target.tag : visibleTags(targetInfo)[0])
  let retained: RuntimeImageRecord | undefined
  const retain = dryRun ? undefined : () => { retained = retainProof(program, dataRoot, targetInfo, arch, environment) }
  const result = await switchLockedRuntimeInstance(program, instance,
    { id: target.id, tag: choice.tag, fingerprint: target.fingerprint, dryRun },
    runtimeSwitchOperations(program, dataRoot, environment, signal, targetInfo, warnings, retain), signal)
  const previous = recordedPrevious(result.previous, warnings)
  if (!previous) warnings.push('切换回执没有前一镜像信息；保留实际执行结果，未补写回退目标')
  if (dryRun) return { schemaVersion: 1, environment, instance: name, previous, target: choice, dry_run: true, result, warnings }
  return { schemaVersion: 1, environment, instance: name, previous, target: { ...choice, ...retained, tag: choice.tag }, result, warnings,
    warning: 'Runtime 镜像切换使用当前实例工作树；若来源 dirty 或登记漂移，仅记录 warning' }
}
export function updateRuntimeInstance(program: string, dataRoot: string, name: string, target: RuntimeImageRecord, environment = 'lab', dryRun = false) {
  return withRuntimeImageLock(() => updateRuntimeInstanceLocked(program, dataRoot, instanceNameOf(name), target, environment, dryRun, new AbortController().signal))
}
export function rollbackRuntimeInstance(program: string, dataRoot: string, name: string, environment = 'lab') {
  return withRuntimeImageLock(async () => {
    name = instanceNameOf(name)
    let previous = readState(dataRoot, environment, false, false).previousByInstance[name]
    const saved = readSwitchReceipt(join(instanceStateRoot(resolve(dataRoot)), name))
    if (saved?.previous?.image_id && (['switching', 'recovering', 'recovery_required', 'updated'].includes(saved.status) || !previous?.id)) {
      previous = recordedPrevious(saved.previous) as RuntimeImageRecord
    }
    if (!previous?.id) throw new Error(`实例 ${name} 没有可回退的 Runtime 镜像记录`)
    return updateRuntimeInstanceLocked(program, dataRoot, name, previous, environment, false, new AbortController().signal)
  })
}
