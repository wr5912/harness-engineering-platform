import { existsSync, linkSync, mkdirSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { expectedImage, inspectImage, loadVerifiedImage, verifyImageInfo, type ImageInfo } from './image.mts'
import { run } from './fsutil.mts'
import { createHash, randomUUID } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import type { Arch } from './manifest.mts'
import { instanceStateRoot } from '../plugin/src/workspace.ts'

export interface RuntimeImageRecord {
  id: string
  tag?: string
  arch: string
  size?: number
  created?: string
  source?: { kind: string; commit: string; tree: string; repository?: string; version?: string; scope?: string; evidence_sha256?: string }
  os?: string
  fingerprint?: string
  selectedAt?: string
}

interface RuntimeImageState {
  schemaVersion: 1
  environment: string
  selected?: RuntimeImageRecord
  previousByInstance: Record<string, RuntimeImageRecord>
  verifiedById?: Record<string, RuntimeImageRecord>
  updatedAt?: string
}

const statePath = (dataRoot: string) => join(resolve(dataRoot), '.local/runtime-images/registry.json')
const proofDirectory = (dataRoot: string) => join(resolve(dataRoot), '.local/runtime-images/proofs')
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
function saveProof(dataRoot: string, proof: RuntimeImageRecord, replace = true): void {
  if (!/^sha256:[a-f0-9]{64}$/.test(proof.id)) throw new Error('Runtime proof 镜像 ID 无效')
  atomicFile(join(proofDirectory(dataRoot), `${proof.id.slice(7)}.json`), JSON.stringify(proof, null, 2) + '\n', replace)
}
function readProofs(dataRoot: string, legacy: Record<string, RuntimeImageRecord> = {}): Record<string, RuntimeImageRecord> {
  const directory = proofDirectory(dataRoot), migrated = join(directory, '.registry-migrated')
  if (!existsSync(migrated) && Object.keys(legacy).length) {
    for (const [id, proof] of Object.entries(legacy)) if (proof?.id === id) saveProof(dataRoot, proof, false)
    try { writeFileSync(migrated, '1\n', { flag: 'wx', mode: 0o600 }) } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error }
  }
  const proofs: Record<string, RuntimeImageRecord> = {}
  if (existsSync(directory)) for (const name of readdirSync(directory).filter(name => /^[a-f0-9]{64}\.json$/.test(name))) {
    try {
      const proof = JSON.parse(readFileSync(join(directory, name), 'utf8')) as RuntimeImageRecord
      if (proof.id === `sha256:${name.slice(0, -5)}` && proof.source) proofs[proof.id] = proof
    } catch { /* 单条损坏 proof 不阻断其他镜像；该镜像按实际元数据返回未验证状态。 */ }
  }
  return proofs
}
function readState(dataRoot: string, environment: string): RuntimeImageState {
  const path = statePath(dataRoot)
  if (!existsSync(path)) return { schemaVersion: 1, environment, previousByInstance: {}, verifiedById: readProofs(dataRoot) }
  const value = JSON.parse(readFileSync(path, 'utf8')) as Partial<RuntimeImageState>
  if (value.schemaVersion !== 1 || !value.previousByInstance || typeof value.previousByInstance !== 'object') {
    throw new Error(`Runtime 镜像登记格式无效：${path}`)
  }
  return { schemaVersion: 1, environment: typeof value.environment === 'string' ? value.environment : environment, selected: value.selected, previousByInstance: value.previousByInstance, verifiedById: readProofs(dataRoot, value.verifiedById), updatedAt: value.updatedAt }
}
function runtimeAdapter(dataRoot: string, command: string, args: string[], programRoot = fileURLToPath(new URL('../../', import.meta.url))): any {
  const python = process.env.HEP_PYTHON || process.env.HARNESS_PYTHON || '/usr/bin/python3.10'
  const output = run(python, [join(resolve(programRoot), 'runtime/adapters/dsh-container/dsh-dev'), '--repo', resolve(dataRoot), command, ...args],
    { timeout: 0, env: { ...process.env, HEP_NODE: process.env.HEP_NODE || process.execPath, HEP_PYTHON: python } })
  return JSON.parse(output)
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
  if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(value)) throw new Error(`实例名无效：${value}`)
  return value
}
function record(info: ImageInfo, arch: Arch, fingerprint?: string, tag = visibleTags(info)[0]): RuntimeImageRecord {
  return { id: info.id, tag, arch: info.arch ?? 'unknown', os: info.os, fingerprint, size: info.size, created: info.created }
}
function expected(programRoot: string, arch: Arch) {
  const lock = JSON.parse(readFileSync(join(resolve(programRoot), 'runtime/adapters/dsh-container/source.lock.json'), 'utf8'))
  return { ...expectedImage(resolve(programRoot), arch), source: { kind: 'current-build', commit: lock.commit, tree: lock.tree, repository: lock.repository, version: lock.cli_version } }
}
function runtimeImageWarnings(info: ImageInfo, identity: { tag: string; fingerprint: string }, arch: Arch): string[] {
  return [
    ...verifyImageInfo(info, { arch, fingerprint: identity.fingerprint }),
    ...(info.repoTags?.includes(identity.tag) ? [] : [`镜像标签不符：期望 ${identity.tag}，实际 ${info.repoTags?.join('、') || '缺失'}`]),
  ]
}
function selectedRuntimeImage(state: RuntimeImageState, identity: { tag: string; fingerprint: string }, arch: Arch): RuntimeImageRecord | null {
  const selected = state.selected
  if (!selected || selected.arch !== arch || !/^sha256:[a-f0-9]{64}$/.test(selected.id) || !/^sha256:[a-f0-9]{64}$/.test(selected.fingerprint ?? '')) return null
  if (selected.fingerprint !== identity.fingerprint && !state.verifiedById?.[selected.id]?.source) return null
  return selected
}
export function listRuntimeImages(programRoot: string, dataRoot: string, environment = 'lab', arch: Arch = process.arch === 'arm64' ? 'arm64' : 'amd64') {
  const state = readState(dataRoot, environment)
  const output = run('docker', ['image', 'ls', '--format', '{{json .}}'])
  const identity = expected(programRoot, arch)
  const seen = new Set<string>(), items: Array<RuntimeImageRecord & { tags: string[], standard: boolean, warnings: string[] }> = []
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
    const warnings = verification(info, identity, arch, state).warnings
    const displayTag = info.repoTags?.includes(identity.tag) ? identity.tag : visibleTags(info)[0]
    const source = verification(info, identity, arch, state).source
    items.push({ ...record(info, arch, fingerprint, displayTag), source, tags: visibleTags(info), standard: warnings.length === 0, warnings })
  }
  return { schemaVersion: 1, environment, registry_environment: state.environment, expected: identity, selected: selectedRuntimeImage(state, identity, arch), items }
}
export function inspectRuntimeImage(programRoot: string, dataRoot: string, target: string, environment = 'lab', arch: Arch = process.arch === 'arm64' ? 'arm64' : 'amd64', evidenceFile?: string) {
  const info = inspectImage(target)
  if (evidenceFile) retainProof(programRoot, dataRoot, info, arch, environment, evidenceFile)
  const expectedIdentity = expected(programRoot, arch)
  const state = readState(dataRoot, environment)
  const checked = verification(info, expectedIdentity, arch, state)
  const warnings = checked.warnings
  const displayTag = info.repoTags?.includes(expectedIdentity.tag) ? expectedIdentity.tag : visibleTags(info)[0]
  return { schemaVersion: 1, environment, image: { ...record(info, arch, info.labels?.['org.harness-engineering-platform.dsh.image-build-fingerprint'], displayTag), source: checked.source, warnings, standard: !warnings.length } }
}
/** 来源证据绑定实际 Image ID，而非当前源码或可移动标签；旧标准版本可独立保留。 */
function verification(info: ImageInfo, identity: { tag: string; fingerprint: string; source?: RuntimeImageRecord['source'] }, arch: Arch, state: RuntimeImageState) {
  const fingerprint = info.labels?.['org.harness-engineering-platform.dsh.image-build-fingerprint']
  const proof = state.verifiedById?.[info.id]
  if (proof?.source && proof.fingerprint === fingerprint && proof.arch === info.arch) {
    return { warnings: verifyImageInfo(info, { arch, fingerprint: proof.fingerprint }), source: proof.source }
  }
  const warnings = runtimeImageWarnings(info, identity, arch)
  return { warnings, source: warnings.length ? undefined : identity.source }
}
function retainProof(programRoot: string, dataRoot: string, info: ImageInfo, arch: Arch, environment: string, evidenceFile?: string): RuntimeImageRecord {
  const state = readState(dataRoot, environment), identity = expected(programRoot, arch)
  let source: RuntimeImageRecord['source']
  const fingerprint = info.labels?.['org.harness-engineering-platform.dsh.image-build-fingerprint']
  if (evidenceFile) {
    const bytes = readFileSync(resolve(evidenceFile)), evidence = JSON.parse(bytes.toString('utf8'))
    if (evidence.build_status !== 'pass' || evidence.local_image_id !== info.id || evidence.image_build_fingerprint !== fingerprint
      || evidence.platform !== `linux/${info.arch}` || !/^[a-f0-9]{40}$/.test(evidence.source_commit ?? '')
      || !/^[a-f0-9]{40}$/.test(evidence.source_tree ?? '') || !Object.keys(evidence.image_input_digests ?? {}).length
      || Object.values(evidence.image_input_digests ?? {}).some(value => typeof value !== 'string' || !/^sha256:[a-f0-9]{64}$/.test(value))) {
      throw new Error('构建证据与镜像 ID、架构、指纹或来源不匹配')
    }
    const problems = verifyImageInfo(info, { arch, fingerprint })
    if (!/^sha256:[a-f0-9]{64}$/.test(fingerprint ?? '')) problems.push('标准 Runtime 构建指纹缺失或无效')
    if (problems.length) throw new Error(problems.join('；'))
    source = { kind: 'build-evidence', commit: evidence.source_commit, tree: evidence.source_tree, repository: evidence.source_repository, version: evidence.dsh_cli_version, scope: evidence.scope, evidence_sha256: createHash('sha256').update(bytes).digest('hex') }
    atomicFile(join(resolve(dataRoot), '.local/runtime-images/evidence', `${source.evidence_sha256}.json`), bytes, false)
  } else {
    const checked = verification(info, identity, arch, state)
    if (checked.warnings.length) throw new Error(`标准 Runtime 尚未验证：${checked.warnings.join('；')}；其他标准版本可提供匹配的 --evidence 构建证据`)
    const lock = JSON.parse(readFileSync(join(resolve(programRoot), 'runtime/adapters/dsh-container/source.lock.json'), 'utf8'))
    source = checked.source ?? { kind: 'current-build', commit: lock.commit, tree: lock.tree }
  }
  const result = { ...record(info, arch, fingerprint), source }
  saveProof(dataRoot, result)
  return result
}
export function importRuntimeImage(programRoot: string, dataRoot: string, archive: string, environment = 'lab', arch: Arch = process.arch === 'arm64' ? 'arm64' : 'amd64', evidenceFile?: string) {
  // 先按归档自己的 immutable 身份导入，随后按当前合同或显式来源证据验证，不改源码锁。
  const info = loadVerifiedImage(resolve(archive), { arch })
  const imported = retainProof(programRoot, dataRoot, info, arch, environment, evidenceFile)
  return { schemaVersion: 1, environment, imported }
}
export function selectRuntimeImage(programRoot: string, dataRoot: string, target: string, environment = 'lab', arch: Arch = process.arch === 'arm64' ? 'arm64' : 'amd64', evidenceFile?: string) {
  const info = inspectImage(target)
  let selected: RuntimeImageRecord
  try { selected = retainProof(programRoot, dataRoot, info, arch, environment, evidenceFile) }
  catch (error) { return { schemaVersion: 1, environment, selected: readState(dataRoot, environment).selected ?? null,
    warning: '镜像未通过标准 Runtime 校验，未设为默认镜像', warnings: [error instanceof Error ? error.message : String(error)], candidate: record(info, arch, info.labels?.['org.harness-engineering-platform.dsh.image-build-fingerprint']) } }
  const result = runtimeAdapter(dataRoot, 'runtime-image-select', ['--selection-json', JSON.stringify(selected), '--environment', environment], programRoot)
  return { schemaVersion: 1, environment, selected: result.selected, warnings: result.warnings ?? [] }
}
export function runtimeImageUsage(dataRoot: string, imageId: string) {
  const instances = instanceStateRoot(resolve(dataRoot))
  const matches: Array<{ name: string, image_id?: string, image_tag?: string, state_path: string }> = []
  if (existsSync(instances)) for (const name of readdirSync(instances)) {
    const path = join(instances, name, 'instance.json')
    if (!existsSync(path)) continue
    try { const manifest = JSON.parse(readFileSync(path, 'utf8')); if (manifest.image_id === imageId) matches.push({ name, image_id: manifest.image_id, image_tag: manifest.image_tag, state_path: path }) } catch {}
  }
  let workspaceReferences: string[] = []
  try { workspaceReferences = (inspectImage(imageId).repoTags ?? []).filter(tag => tag.startsWith('hep-runtime-reference:')) } catch { /* 未导入的镜像仍可查询本地登记。 */ }
  const ownPrefix = `hep-runtime-reference:${createHash('sha256').update(realpathSync(dataRoot)).digest('hex').slice(0, 20)}-`
  return { schemaVersion: 1, image_id: imageId, instances: matches, workspace_references: workspaceReferences,
    current_workspace_reference: workspaceReferences.some(tag => tag.startsWith(ownPrefix)),
    other_workspace_reference_count: workspaceReferences.filter(tag => !tag.startsWith(ownPrefix)).length }
}
export function pruneRuntimeImages(dataRoot: string, environment = 'lab', dryRun = true, imageIds?: string[]) {
  if (imageIds !== undefined && (!Array.isArray(imageIds) || imageIds.some(id => typeof id !== 'string' || !/^sha256:[a-f0-9]{64}$/.test(id)))) throw new Error('image_ids 必须是完整 immutable image ID 数组')
  const requested = imageIds === undefined ? undefined : new Set(imageIds)
  const state = readState(dataRoot, environment)
  const instances = instanceStateRoot(resolve(dataRoot))
  const rollbackIds = Object.entries(state.previousByInstance).filter(([name]) => existsSync(join(instances, name, 'instance.json'))).map(([, image]) => image.id)
  const protectedIds = new Set<string>([state.selected?.id, ...rollbackIds].filter((id): id is string => Boolean(id)))
  const warnings: string[] = []
  if (existsSync(instances)) for (const name of readdirSync(instances)) {
    if (!existsSync(join(instances, name, 'instance.json'))) continue // 已删除实例保留的 HOME/历史回执不再绑定镜像。
    for (const file of ['instance.json', 'runtime-image-switch.json']) {
      const path = join(instances, name, file)
      if (!existsSync(path)) continue
      try {
        const value = JSON.parse(readFileSync(path, 'utf8'))
        const pending = ['switching', 'recovering', 'recovery_required'].includes(value.status)
        const references = file === 'instance.json' ? [value.image_id]
          : [value.previous?.image_id, ...(pending ? [value.image?.image_id, value.previous_manifest?.image_id] : [])]
        for (const id of references) if (typeof id === 'string') protectedIds.add(id)
      } catch { warnings.push(`实例镜像引用无法读取：${path}`) }
    }
  }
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
    const result = runtimeAdapter(dataRoot, 'runtime-image-prune', ['--candidates-json', JSON.stringify(candidates.map(item => item.id))])
    deleted = result.deleted; failed = result.failed
    for (const id of result.protected_image_ids ?? []) protectedIds.add(id)
    warnings.push(...(result.warnings ?? []))
  }
  return { schemaVersion: 1, environment, protected_image_ids: [...protectedIds], candidates, dry_run: dryRun,
    deleted, failed, skipped_image_ids: imageIds?.filter(id => !candidates.some(item => item.id === id) || !dryRun && protectedIds.has(id) && !deleted.includes(id)) ?? [], workspace_references: workspaceReferences, warnings, ...(warnings.length ? { message: '引用登记读取不完整，本次仅展示候选，未删除镜像' } : {}) }
}

function instanceManifest(dataRoot: string, name: string): { path: string, value: any } {
  name = instanceNameOf(name)
  const path = join(instanceStateRoot(resolve(dataRoot)), name, 'instance.json')
  if (!existsSync(path)) throw new Error(`实例登记不存在：${name}`)
  const value = JSON.parse(readFileSync(path, 'utf8'))
  if (!value || value.name !== name || typeof value.source_id !== 'string' || !Number.isInteger(value.port)) throw new Error(`实例登记格式无效：${path}`)
  return { path, value }
}
function applyInstanceImage(dataRoot: string, name: string, target: RuntimeImageRecord, programRoot: string, dryRun = false): any {
  const python = process.env.HEP_PYTHON || process.env.HARNESS_PYTHON || '/usr/bin/python3.10'
  const adapter = join(resolve(programRoot), 'runtime/adapters/dsh-container/dsh-dev')
  const args = [adapter, '--repo', resolve(dataRoot), 'image-switch', name, '--image-tag', target.tag || target.id, '--image-id', target.id,
    '--image-fingerprint', target.fingerprint || '', '--image-platform', `linux/${archOf(target.arch)}`]
  if (dryRun) args.push('--dry-run')
  const output = run(python, args, { timeout: 0, env: { ...process.env, HEP_NODE: process.env.HEP_NODE || process.execPath, HEP_PYTHON: python } })
  try { return JSON.parse(output) } catch { return { raw: output } }
}
function recordedPrevious(value: any): RuntimeImageRecord {
  if (!/^sha256:[a-f0-9]{64}$/.test(value?.image_id ?? '') || !/^sha256:[a-f0-9]{64}$/.test(value?.image_build_fingerprint ?? '')
    || !/^linux\/(amd64|arm64)$/.test(value?.image_platform ?? '')) throw new Error('实例镜像切换回执缺少真实前一镜像身份，请查询原操作')
  return { id: value.image_id, tag: value.image_tag || value.image_id, arch: value.image_platform.slice(6), os: 'linux', fingerprint: value.image_build_fingerprint }
}
export function updateRuntimeInstance(programRoot: string, dataRoot: string, name: string, target: RuntimeImageRecord, environment = 'lab', dryRun = false) {
  name = instanceNameOf(name)
  const before = instanceManifest(dataRoot, name).value
  const beforeInfo = inspectImage(before.image_id)
  const targetInfo = inspectImage(target.id)
  const problems = verifyImageInfo(targetInfo, { id: target.id, arch: archOf(beforeInfo.arch), fingerprint: target.fingerprint })
  if (problems.length) throw new Error(problems.join('；'))
  const checked = verification(targetInfo, expected(programRoot, archOf(beforeInfo.arch)), archOf(beforeInfo.arch), readState(dataRoot, environment))
  if (checked.warnings.length) throw new Error(checked.warnings.join('；'))
  if (!dryRun) target = { ...retainProof(programRoot, dataRoot, targetInfo, archOf(beforeInfo.arch), environment), tag: target.tag ?? visibleTags(targetInfo)[0] }
  const result = applyInstanceImage(dataRoot, name, target, programRoot, dryRun)
  const previous = recordedPrevious(result.previous)
  if (dryRun) return { schemaVersion: 1, environment, instance: name, previous, target, dry_run: true, result }
  // Python 在已有实例启动锁内保存 previous，Node 不再无锁回写旧快照。
  return { schemaVersion: 1, environment, instance: name, previous, target, result, warning: 'Runtime 镜像切换使用当前实例工作树；若来源 dirty 或登记漂移，仅记录 warning' }
}
export function rollbackRuntimeInstance(programRoot: string, dataRoot: string, name: string, environment = 'lab') {
  name = instanceNameOf(name)
  const state = readState(dataRoot, environment)
  let previous = state.previousByInstance[name]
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
