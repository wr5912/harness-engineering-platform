import { defaultProgramRoot, workspaceLocalPath } from '../paths.mts'
import { readDshSourceLock } from '../../runtime/adapters/dsh-container/source-lock.mts'
import { existsSync, linkSync, mkdirSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { expectedImage, inspectImage, loadImageArchive, verifyImageInfo, type ImageInfo } from './image.mts'
import { run } from './fsutil.mts'
import { createHash, randomUUID } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import type { Arch } from './manifest.mts'
import { instanceStateRoot } from '../plugin/src/workspace.ts'
import { listInstanceRegistrations, postgresInstanceRegistry, readInstanceRegistration } from '../store/registration.mts'
import { runtimeRoleLabel } from '../../runtime/adapters/dsh-container/runtime-role.mts'
import type { RuntimeRole } from '../../runtime/adapters/dsh-container/runtime-role.mts'
import { redactText } from '../plugin/src/redact.ts'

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
  selectedAt?: string
  compatibility?: { checkedAt: string }
  warnings?: string[]
}

export interface RuntimeImageReadiness {
  state: 'ready' | 'warning' | 'missing' | 'unavailable'
  reference?: string
  target_platform?: string
  image_id?: string
  warnings?: string[]
  message?: string
}

interface RuntimeImageState {
  schemaVersion: 1
  environment: string
  selected?: RuntimeImageRecord
  previousByInstance: Record<string, RuntimeImageRecord>
  verifiedById?: Record<string, RuntimeImageRecord>
  updatedAt?: string
}

const statePath = (dataRoot: string) => workspaceLocalPath(resolve(dataRoot), 'runtime-images/registry.json')
const proofDirectory = (dataRoot: string) => workspaceLocalPath(resolve(dataRoot), 'runtime-images/proofs')
const internalTag = (tag: string) => /^hep-runtime-(reference|cache|prune):/.test(tag)
const visibleTags = (info: ImageInfo) => (info.repoTags ?? []).filter(tag => !internalTag(tag))
function atomicFile(target: string, bytes: string | Buffer, replace: boolean): void {
  mkdirSync(dirname(target), { recursive: true, mode: 0o700 })
  const temporary = `${target}.${randomUUID()}.tmp`
  try {
    writeFileSync(temporary, bytes, { mode: 0o600 })
    if (replace) renameSync(temporary, target)
    else try { linkSync(temporary, target) } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error }
  } finally { rmSync(temporary, { force: true }) }
}
function saveProof(dataRoot: string, proof: RuntimeImageRecord, replace = true, requireSavedProof = false): void {
  try {
    if (!/^sha256:[a-f0-9]{64}$/.test(proof.id)) throw new Error('镜像 ID 无效')
    atomicFile(join(proofDirectory(dataRoot), `${proof.id.slice(7)}.json`), JSON.stringify(proof, null, 2) + '\n', replace)
  } catch (error) {
    const message = `Runtime 来源记录未保存：${error instanceof Error ? error.message : error}`
    if (requireSavedProof) throw new Error(message)
    console.warn(message)
  }
}
function readProofs(dataRoot: string, legacy: Record<string, RuntimeImageRecord> = {}): Record<string, RuntimeImageRecord> {
  const directory = proofDirectory(dataRoot), migrated = join(directory, '.registry-migrated')
  if (!existsSync(migrated) && Object.keys(legacy).length) {
    for (const [id, proof] of Object.entries(legacy)) if (proof?.id === id) saveProof(dataRoot, proof, false)
    try { mkdirSync(directory, { recursive: true }); writeFileSync(migrated, '1\n', { flag: 'wx', mode: 0o600 }) } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') console.warn(`Runtime 来源记录迁移未保存：${error instanceof Error ? error.message : error}`) }
  }
  const proofs: Record<string, RuntimeImageRecord> = {}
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
function readState(dataRoot: string, environment: string): RuntimeImageState {
  const path = statePath(dataRoot)
  if (!existsSync(path)) return { schemaVersion: 1, environment, previousByInstance: {}, verifiedById: readProofs(dataRoot) }
  let value: Partial<RuntimeImageState>
  try { value = JSON.parse(readFileSync(path, 'utf8')) as Partial<RuntimeImageState> }
  catch (error) { console.warn(`Runtime 镜像登记无法读取：${path}；${error instanceof Error ? error.message : error}`); return { schemaVersion: 1, environment, previousByInstance: {}, verifiedById: readProofs(dataRoot) } }
  if (!value || typeof value !== 'object') { console.warn(`Runtime 镜像登记内容不同：${path}；继续读取实际 Docker 镜像`); value = {} }
  if (value.schemaVersion !== 1 || !value.previousByInstance || typeof value.previousByInstance !== 'object') {
    console.warn(`Runtime 镜像登记格式不同：${path}；继续读取已有选择`)
  }
  return { schemaVersion: 1, environment: typeof value.environment === 'string' ? value.environment : environment, selected: value.selected, previousByInstance: value.previousByInstance && typeof value.previousByInstance === 'object' ? value.previousByInstance : {}, verifiedById: readProofs(dataRoot, value.verifiedById && typeof value.verifiedById === 'object' ? value.verifiedById : {}), updatedAt: value.updatedAt }
}
function runtimePython(): string {
  const python = process.env.HEP_PYTHON || process.env.HARNESS_PYTHON
  if (!python) throw new Error('请通过统一环境入口选择 Python 后执行 Runtime 操作')
  return python
}
function runtimeAdapter(dataRoot: string, command: string, args: string[], programRoot = fileURLToPath(new URL('../../', import.meta.url))): any {
  const python = runtimePython()
  const output = run(python, [join(resolve(programRoot), 'runtime/adapters/dsh-container/dsh-dev'), '--repo', resolve(dataRoot), command, ...args],
    { timeout: 0, env: { ...process.env, HEP_NODE: process.env.HEP_NODE || process.execPath, HEP_PYTHON: python } })
  return JSON.parse(output)
}

const execute = promisify(execFile)
const imageIdPattern = /^sha256:[a-f0-9]{64}$/
const imageFingerprintLabel = 'org.harness-engineering-platform.dsh.image-build-fingerprint'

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
  const identity = join(resolve(programRoot), 'runtime/adapters/dsh-container/image-identity.mts')
  const { stdout } = await execute(process.execPath, [identity, '--image-identity-for', targetPlatform], { signal, maxBuffer: 128 * 1024 })
  const { tag, fingerprint } = JSON.parse(stdout) as { tag: string; fingerprint: string }
  if (typeof tag !== 'string' || !tag || typeof fingerprint !== 'string') throw new Error('标准 Runtime 镜像来源缺少标签或构建指纹')
  return { reference: tag, target_platform: targetPlatform, fingerprint }
}

async function readRuntimeImage(reference: string, signal: AbortSignal): Promise<ImageInfo> {
  if (!reference || reference.startsWith('-')) throw new Error('没有可执行的 Runtime 镜像引用；请选择或导入镜像')
  const { stdout } = await execute('docker', ['image', 'inspect', reference, '--format', '{{json .}}'], { signal, maxBuffer: 128 * 1024 })
  const value = JSON.parse(stdout) as { Id: string; Os?: string; Architecture?: string; Config?: { Labels?: Record<string, string> } }
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Docker 返回的镜像元数据格式无效')
  return { id: value.Id, arch: value.Architecture, os: value.Os, labels: value.Config?.Labels }
}

function readinessFailure(error: unknown, expired: boolean): RuntimeImageReadiness {
  if (expired) return { state: 'unavailable', message: '读取默认镜像信息超时，请重试。' }
  const failure = error as NodeJS.ErrnoException & { stderr?: string; path?: string }
  const detail = redactText(failure.stderr?.trim() || failure.message || 'Docker 未返回具体原因')
  if (/^(?:Error response from daemon:\s*|Error:\s*)?No such (?:image|object)(?::[^\r\n]*)?$/i.test(detail)) {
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

/** prepare/安装恢复时登记当前数据根已有引用；Docker 原生 tag 是跨工作区保护的事实源。 */
export function synchronizeRuntimeImageReferences(programRoot: string, dataRoot: string, environment = 'lab') {
  readState(dataRoot, environment)
  return runtimeAdapter(dataRoot, 'runtime-image-sync', [], programRoot)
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
function expected(programRoot: string, arch: Arch, role?: RuntimeRole) {
  try {
    const lock = readDshSourceLock(programRoot)
    return { ...expectedImage(resolve(programRoot), arch, process.env, role), source: { kind: 'current-build', commit: lock.commit, tree: lock.tree, repository: lock.repository, version: lock.cli_version }, warnings: [] as string[] }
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
function registrationWarnings(info: ImageInfo, arch: Arch, state: RuntimeImageState, imageId?: string): string[] {
  const warnings = verifyImageInfo(info, { id: imageId, arch })
  const role = info.labels?.[runtimeRoleLabel]
  if (role && role !== 'managed' && role !== 'standalone') warnings.push(`镜像 Runtime 角色无效：${role}`)
  if (role !== 'managed' && role !== 'standalone' && !visibleTags(info).some(tag => /(?:^|\/)hep_standard_image:/.test(tag))
    && state.selected?.id !== info.id && !state.verifiedById?.[info.id]) warnings.push('镜像缺少标准 Runtime 仓库、用途标签或登记记录')
  return warnings
}
export function selectedRuntimeImage(dataRoot: string, environment = 'lab'): RuntimeImageRecord | null {
  return readState(dataRoot, environment).selected ?? null
}
export function listRuntimeImages(programRoot: string, dataRoot: string, environment = 'lab', arch: Arch = nativeRuntimeArch()) {
  if (arch !== nativeRuntimeArch()) throw new Error(`Runtime 候选架构须与平台一致：${nativeRuntimeArch()}`)
  const state = readState(dataRoot, environment)
  const output = run('docker', ['image', 'ls', '--format', '{{json .}}'])
  const identity = expected(programRoot, arch)
  let managedIdentity: ReturnType<typeof expected> | undefined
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
    const fingerprint = info.labels?.['org.harness-engineering-platform.dsh.image-build-fingerprint']
    if (registrationWarnings(info, arch, state).length) continue
    const managed = info.labels?.[runtimeRoleLabel] === 'managed'
    const selectedIdentity = managed ? (managedIdentity ??= expected(programRoot, arch, 'managed')) : identity
    const { warnings, source } = verification(info, selectedIdentity, arch, state)
    const displayTag = info.repoTags?.includes(selectedIdentity.tag) ? selectedIdentity.tag : visibleTags(info)[0]
    const compatibility = state.verifiedById?.[info.id]?.compatibility ?? (state.selected?.id === info.id ? state.selected.compatibility : undefined)
    items.push({ ...record(info, arch, fingerprint, displayTag), source, compatibility, tags: visibleTags(info), standard: warnings.length === 0, registrable: true, warnings, local: true, exportable: !managed && Boolean(compatibility) })
  }
  const current = items.find(item => item.id === state.selected?.id)
  const selected = state.selected ? { ...state.selected, local: !!current, exportable: current?.exportable ?? false } : null
  return { schemaVersion: 1, environment, registry_environment: state.environment, expected: identity, selected, items }
}
export function inspectRuntimeImage(programRoot: string, dataRoot: string, target: string, environment = 'lab', arch: Arch = process.arch === 'arm64' ? 'arm64' : 'amd64', evidenceFile?: string) {
  const info = inspectImage(target)
  const retained = evidenceFile ? retainProof(programRoot, dataRoot, info, arch, environment, evidenceFile) : undefined
  const expectedIdentity = expected(programRoot, arch, info.labels?.[runtimeRoleLabel] === 'managed' ? 'managed' : undefined)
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
function retainProof(programRoot: string, dataRoot: string, info: ImageInfo, arch: Arch, environment: string, evidenceFile?: string, compatibility?: RuntimeImageRecord['compatibility']): RuntimeImageRecord {
  const state = readState(dataRoot, environment)
  const identity = expected(programRoot, arch, info.labels?.[runtimeRoleLabel] === 'managed' ? 'managed' : undefined)
  let source: RuntimeImageRecord['source']
  const warnings: string[] = []
  const fingerprint = info.labels?.['org.harness-engineering-platform.dsh.image-build-fingerprint']
  if (evidenceFile) {
    try {
      const bytes = readFileSync(resolve(evidenceFile)), evidence = JSON.parse(bytes.toString('utf8'))
      if (evidence.build_status !== 'pass' || evidence.local_image_id !== info.id || evidence.image_build_fingerprint !== fingerprint
        || evidence.runtime_role && evidence.runtime_role !== info.labels?.[runtimeRoleLabel]
        || evidence.platform !== `linux/${info.arch}` || !/^[a-f0-9]{40}$/.test(evidence.source_commit ?? '')
        || !/^[a-f0-9]{40}$/.test(evidence.source_tree ?? '') || !Object.keys(evidence.image_input_digests ?? {}).length
        || Object.values(evidence.image_input_digests ?? {}).some(value => typeof value !== 'string' || !/^sha256:[a-f0-9]{64}$/.test(value))) {
        throw new Error('构建证据与镜像 ID、架构、指纹或来源不匹配')
      }
      const digest = createHash('sha256').update(bytes).digest('hex')
      atomicFile(workspaceLocalPath(resolve(dataRoot), 'runtime-images/evidence', `${digest}.json`), bytes, false)
      source = { kind: 'build-evidence', commit: evidence.source_commit, tree: evidence.source_tree, repository: evidence.source_repository, version: evidence.dsh_cli_version, scope: evidence.scope, evidence_sha256: digest }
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
  const previous = state.verifiedById?.[info.id]
  const result = { ...record(info, arch, fingerprint), source, warnings, compatibility: compatibility ?? previous?.compatibility }
  if (compatibility || source && !warnings.length) saveProof(dataRoot, { ...result, source: source ?? previous?.source }, true, Boolean(compatibility))
  return result
}

/** 只登记 Docker 中已有的镜像。默认选择和实例引用由各自入口维护。 */
export function registerRuntimeImage(programRoot: string, dataRoot: string, imageId: string, environment: string, arch: Arch, evidenceFile?: string) {
  if (!/^sha256:[a-f0-9]{64}$/.test(imageId)) throw new Error('登记需要完整 Image ID（sha256: 加 64 位十六进制）')
  if (evidenceFile && !isAbsolute(evidenceFile)) throw new Error('请填写服务器上的构建证据绝对路径')
  let info: ImageInfo
  try { info = inspectImage(imageId) }
  catch (error) { throw new Error(`无法读取所选镜像，请重新读取镜像列表。${error instanceof Error ? error.message : error}`) }

  const fingerprint = info.labels?.['org.harness-engineering-platform.dsh.image-build-fingerprint']
  const warnings = registrationWarnings(info, nativeRuntimeArch(), readState(dataRoot, environment), imageId)
  if (arch !== nativeRuntimeArch()) warnings.push(`登记架构须与平台一致：${nativeRuntimeArch()}`)
  if (warnings.length) {
    return { schemaVersion: 1, environment, image: { ...record(info, arch, fingerprint), warnings, standard: false } }
  }

  const checked = runtimeAdapter(dataRoot, 'runtime-image-check', ['--selection-json', JSON.stringify(record(info, arch, fingerprint))], programRoot) as RuntimeImageRecord
  const retained = retainProof(programRoot, dataRoot, info, arch, environment, evidenceFile, checked.compatibility)
  const standard = Boolean(retained.source && !retained.warnings?.length)
  return { schemaVersion: 1, environment, image: { ...retained, standard } }
}
export function importRuntimeImage(programRoot: string, dataRoot: string, archive: string, environment = 'lab', arch: Arch = process.arch === 'arm64' ? 'arm64' : 'amd64', evidenceFile?: string) {
  // 先按归档自己的 immutable 身份导入，随后按当前合同或显式来源证据验证，不改源码锁。
  const info = loadImageArchive(resolve(archive), { arch })
  const imported = retainProof(programRoot, dataRoot, info, arch, environment, evidenceFile)
  return { schemaVersion: 1, environment, imported }
}
export function selectRuntimeImage(programRoot: string, dataRoot: string, target: string, environment = 'lab', arch: Arch = process.arch === 'arm64' ? 'arm64' : 'amd64', evidenceFile?: string) {
  const info = inspectImage(target)
  const warnings = registrationWarnings(info, arch, readState(dataRoot, environment))
  if (arch !== nativeRuntimeArch()) warnings.push(`默认架构须与平台一致：${nativeRuntimeArch()}`)
  if (warnings.length) throw new Error(warnings.join('；'))
  const identity = expected(programRoot, arch)
  const selected = { ...record(info, arch, info.labels?.['org.harness-engineering-platform.dsh.image-build-fingerprint']), ...verification(info, identity, arch, readState(dataRoot, environment)) }
  const result = runtimeAdapter(dataRoot, 'runtime-image-select', ['--selection-json', JSON.stringify(selected), '--environment', environment], programRoot)
  let reportedWarnings = selected.warnings
  if (evidenceFile) {
    try { reportedWarnings = retainProof(programRoot, dataRoot, info, arch, environment, evidenceFile, result.selected.compatibility).warnings ?? [] }
    catch (error) { reportedWarnings = [...reportedWarnings, (error as Error).message] }
  } else saveProof(dataRoot, result.selected)
  return { schemaVersion: 1, environment, selected: result.selected, warnings: [...reportedWarnings, ...(result.warnings ?? [])] }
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
  try { workspaceReferences = (inspectImage(imageId).repoTags ?? []).filter(tag => tag.startsWith('hep-runtime-reference:')) } catch { /* 未导入的镜像仍可查询本地登记。 */ }
  const ownPrefix = `hep-runtime-reference:${createHash('sha256').update(realpathSync(dataRoot)).digest('hex').slice(0, 20)}-`
  return { schemaVersion: 1, image_id: imageId, registry: postgres ? 'postgres' : 'file', instances: matches, workspace_references: workspaceReferences,
    current_workspace_reference: workspaceReferences.some(tag => tag.startsWith(ownPrefix)),
    other_workspace_reference_count: workspaceReferences.filter(tag => !tag.startsWith(ownPrefix)).length }
}
async function protectedRegistrationImages(programRoot: string, dataRoot: string, state: ReturnType<typeof readState>, warnings: string[]) {
  const ids = new Set<string>()
  if (state.selected?.id) ids.add(state.selected.id)
  let registrations
  try { registrations = await listInstanceRegistrations(programRoot, dataRoot) }
  catch (error) { warnings.push(`实例镜像引用无法读取：${error instanceof Error ? error.message : error}`); return ids }
  const instances = instanceStateRoot(resolve(dataRoot))
  for (const value of registrations) {
    const name = instanceNameOf(value.name)
    const references = [value.image_id, state.previousByInstance[name]?.id]
    const path = join(instances, name, 'runtime-image-switch.json')
    if (existsSync(path)) {
      try {
        const receipt = JSON.parse(readFileSync(path, 'utf8'))
        references.push(receipt.previous?.image_id)
        if (['switching', 'recovering', 'recovery_required'].includes(receipt.status)) references.push(receipt.image?.image_id, receipt.previous_manifest?.image_id)
      } catch { warnings.push(`实例镜像引用无法读取：${path}`) }
    }
    for (const id of references) if (typeof id === 'string') ids.add(id)
  }
  return ids
}

export async function pruneRuntimeImages(dataRoot: string, environment = 'lab', dryRun = true, imageIds?: string[], programRoot = defaultProgramRoot()) {
  if (imageIds !== undefined && (!Array.isArray(imageIds) || imageIds.some(id => typeof id !== 'string' || !/^sha256:[a-f0-9]{64}$/.test(id)))) throw new Error('image_ids 必须是完整 immutable image ID 数组')
  const requested = imageIds === undefined ? undefined : new Set(imageIds)
  const state = readState(dataRoot, environment)
  const warnings: string[] = []
  const protectedIds = await protectedRegistrationImages(programRoot, dataRoot, state, warnings)
  // Docker 是运行/已停止容器的引用事实源；不能只看当前数据工作区。
  const containers = run('docker', ['ps', '--all', '--quiet']).trim().split(/\s+/).filter(Boolean)
  if (containers.length) for (const container of JSON.parse(run('docker', ['inspect', ...containers]))) {
    if (typeof container.Image === 'string') protectedIds.add(container.Image)
  }
  const candidates: RuntimeImageRecord[] = [], seen = new Set<string>()
  const ownReference = `hep-runtime-reference:${createHash('sha256').update(realpathSync(dataRoot)).digest('hex').slice(0, 20)}-`
  const workspaceReferences: Array<{ image_id: string; reference: string }> = []
  for (const line of run('docker', ['image', 'ls', '--all', '--no-trunc', '--format', '{{json .}}']).split('\n').filter(Boolean)) {
    const row = JSON.parse(line), target = row.ID || (row.Repository && row.Tag ? `${row.Repository}:${row.Tag}` : '')
    if (!target) continue
    const info = inspectImage(target)
    if (seen.has(info.id)) continue
    seen.add(info.id)
    for (const tag of info.repoTags ?? []) if (tag.startsWith('hep-runtime-reference:') && !tag.startsWith(ownReference)) {
      protectedIds.add(info.id); workspaceReferences.push({ image_id: info.id, reference: tag })
    }
    if (!state.verifiedById?.[info.id]?.source || protectedIds.has(info.id)) continue
    if (requested && !requested.has(info.id)) continue
    candidates.push(record(info, archOf(info.arch), info.labels?.['org.harness-engineering-platform.dsh.image-build-fingerprint']))
  }
  let deleted: string[] = [], failed: Array<{ id: string; error: string }> = []
  if (!dryRun && !warnings.length) {
    const result = runtimeAdapter(dataRoot, 'runtime-image-prune', ['--candidates-json', JSON.stringify(candidates.map(item => item.id))], programRoot)
    deleted = result.deleted; failed = result.failed
    for (const id of result.protected_image_ids ?? []) protectedIds.add(id)
    warnings.push(...(result.warnings ?? []))
  }
  return { schemaVersion: 1, environment, protected_image_ids: [...protectedIds], candidates, dry_run: dryRun,
    deleted, failed, skipped_image_ids: imageIds?.filter(id => !candidates.some(item => item.id === id) || !dryRun && protectedIds.has(id) && !deleted.includes(id)) ?? [], workspace_references: workspaceReferences, warnings, ...(warnings.length ? { message: '引用登记读取不完整，本次仅展示候选，未删除镜像' } : {}) }
}

async function instanceManifest(programRoot: string, dataRoot: string, name: string) {
  const value = await readInstanceRegistration(programRoot, dataRoot, name)
  if (!value) throw new Error(`实例登记不存在：${name}`)
  if (value.name !== name || typeof value.source_id !== 'string' || !Number.isInteger(value.port)) throw new Error(`实例登记格式无效：${name}`)
  return value
}
function applyInstanceImage(dataRoot: string, name: string, target: RuntimeImageRecord, programRoot: string, dryRun = false): any {
  const python = runtimePython()
  const adapter = join(resolve(programRoot), 'runtime/adapters/dsh-container/dsh-dev')
  const args = [adapter, '--repo', resolve(dataRoot), 'image-switch', name, '--image-tag', target.tag || target.id, '--image-id', target.id,
    '--image-fingerprint', target.fingerprint || '', '--image-platform', `${target.os || 'linux'}/${target.arch}`]
  if (dryRun) args.push('--dry-run')
  const output = run(python, args, { timeout: 0, env: { ...process.env, HEP_NODE: process.env.HEP_NODE || process.execPath, HEP_PYTHON: python } })
  try { return JSON.parse(output) } catch { return { raw: output } }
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
export async function updateRuntimeInstance(programRoot: string, dataRoot: string, name: string, target: RuntimeImageRecord, environment = 'lab', dryRun = false) {
  name = instanceNameOf(name)
  await instanceManifest(programRoot, dataRoot, name)
  const targetInfo = inspectImage(target.id)
  const arch = nativeRuntimeArch()
  const problems = verifyImageInfo(targetInfo, { id: target.id, arch })
  if (problems.length) throw new Error(problems.join('；'))
  const role = targetInfo.labels?.[runtimeRoleLabel] === 'managed' ? 'managed' : undefined
  const checked = verification(targetInfo, expected(programRoot, arch, role), arch, readState(dataRoot, environment))
  const warnings = [...verifyImageInfo(targetInfo, { fingerprint: target.fingerprint }), ...checked.warnings]
  target = { ...record(targetInfo, arch, targetInfo.labels?.['org.harness-engineering-platform.dsh.image-build-fingerprint']),
    ...(!dryRun ? retainProof(programRoot, dataRoot, targetInfo, arch, environment) : {}),
    tag: target.tag && targetInfo.repoTags?.includes(target.tag) ? target.tag : visibleTags(targetInfo)[0] }
  const result = applyInstanceImage(dataRoot, name, target, programRoot, dryRun)
  const previous = recordedPrevious(result.previous, warnings)
  if (!previous) warnings.push('切换回执没有前一镜像信息；保留实际执行结果，未补写回退目标')
  if (dryRun) return { schemaVersion: 1, environment, instance: name, previous, target, dry_run: true, result, warnings }
  // Python 在已有实例启动锁内保存 previous，Node 不再无锁回写旧快照。
  return { schemaVersion: 1, environment, instance: name, previous, target, result, warnings, warning: 'Runtime 镜像切换使用当前实例工作树；若来源 dirty 或登记漂移，仅记录 warning' }
}
export async function rollbackRuntimeInstance(programRoot: string, dataRoot: string, name: string, environment = 'lab') {
  name = instanceNameOf(name)
  const state = readState(dataRoot, environment)
  let previous: RuntimeImageRecord | undefined = state.previousByInstance[name]
  const path = join(instanceStateRoot(resolve(dataRoot)), name, 'runtime-image-switch.json')
  if (existsSync(path)) {
    const saved = JSON.parse(readFileSync(path, 'utf8'))
    if (saved.previous?.image_id && (['switching', 'recovering', 'recovery_required', 'updated'].includes(saved.status) || !previous?.id)) {
      previous = recordedPrevious(saved.previous)
    }
  }
  if (!previous?.id) throw new Error(`实例 ${name} 没有可回退的 Runtime 镜像记录`)
  return updateRuntimeInstance(programRoot, dataRoot, name, previous, environment)
}
