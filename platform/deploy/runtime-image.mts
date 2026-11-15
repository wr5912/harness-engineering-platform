import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { expectedImage, inspectImage, loadVerifiedImage, verifyImageInfo, type ImageInfo } from './image.mts'
import { run } from './fsutil.mts'
import type { Arch } from './manifest.mts'
import { instanceStateRoot } from '../plugin/src/workspace.ts'

export interface RuntimeImageRecord {
  id: string
  tag?: string
  arch: Arch
  os?: string
  fingerprint?: string
  selectedAt?: string
}

interface RuntimeImageState {
  schemaVersion: 1
  environment: string
  selected?: RuntimeImageRecord
  previousByInstance: Record<string, RuntimeImageRecord>
  updatedAt?: string
}

const statePath = (dataRoot: string) => join(resolve(dataRoot), '.local/runtime-images/registry.json')
function readState(dataRoot: string, environment: string): RuntimeImageState {
  const path = statePath(dataRoot)
  if (!existsSync(path)) return { schemaVersion: 1, environment, previousByInstance: {} }
  const value = JSON.parse(readFileSync(path, 'utf8')) as Partial<RuntimeImageState>
  if (value.schemaVersion !== 1 || value.environment !== environment || !value.previousByInstance || typeof value.previousByInstance !== 'object') {
    throw new Error(`Runtime 镜像登记格式无效：${path}`)
  }
  return { schemaVersion: 1, environment, selected: value.selected, previousByInstance: value.previousByInstance, updatedAt: value.updatedAt }
}
function writeState(dataRoot: string, state: RuntimeImageState): void {
  const path = statePath(dataRoot)
  mkdirSync(join(resolve(dataRoot), '.local/runtime-images'), { recursive: true, mode: 0o700 })
  state.updatedAt = new Date().toISOString()
  writeFileSync(path, JSON.stringify(state, null, 2) + '\n', { mode: 0o600 })
}
function archOf(value?: string): Arch {
  if (value !== 'amd64' && value !== 'arm64') throw new Error('架构必须是 amd64 或 arm64')
  return value
}
function instanceNameOf(value: string): string {
  if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(value)) throw new Error(`实例名无效：${value}`)
  return value
}
function record(info: ImageInfo, arch: Arch, fingerprint?: string, tag = info.repoTags?.[0]): RuntimeImageRecord {
  return { id: info.id, tag, arch, os: info.os, fingerprint }
}
function expected(programRoot: string, arch: Arch) {
  return expectedImage(resolve(programRoot), arch)
}
function runtimeImageWarnings(info: ImageInfo, identity: { tag: string; fingerprint: string }, arch: Arch): string[] {
  return [
    ...verifyImageInfo(info, { arch, fingerprint: identity.fingerprint }),
    ...(info.repoTags?.includes(identity.tag) ? [] : [`镜像标签不符：期望 ${identity.tag}，实际 ${info.repoTags?.join('、') || '缺失'}`]),
  ]
}
function selectedRuntimeImage(state: RuntimeImageState, identity: { tag: string; fingerprint: string }, arch: Arch): RuntimeImageRecord | null {
  const selected = state.selected
  if (!selected || selected.tag !== identity.tag || selected.fingerprint !== identity.fingerprint || selected.arch !== arch) return null
  return selected
}
export function listRuntimeImages(programRoot: string, dataRoot: string, environment = 'lab', arch: Arch = process.arch === 'arm64' ? 'arm64' : 'amd64') {
  const state = readState(dataRoot, environment)
  const output = run('docker', ['image', 'ls', '--format', '{{json .}}'])
  const identity = expected(programRoot, arch)
  const seen = new Set<string>(), items: Array<RuntimeImageRecord & { tags: string[], standard: boolean, warnings: string[] }> = []
  for (const line of output.split('\n').filter(Boolean)) {
    const row = JSON.parse(line) as { Repository?: string, Tag?: string }
    const tag = row.Repository && row.Tag && row.Tag !== '<none>' ? `${row.Repository}:${row.Tag}` : undefined
    if (!tag) continue
    let info: ImageInfo
    try { info = inspectImage(tag) } catch { continue }
    if (seen.has(info.id)) continue
    seen.add(info.id)
    const fingerprint = info.labels?.['org.harness-engineering-platform.dsh.image-build-fingerprint']
    const warnings = runtimeImageWarnings(info, identity, arch)
    const displayTag = info.repoTags?.includes(identity.tag) ? identity.tag : tag
    items.push({ ...record(info, arch, fingerprint, displayTag), tags: info.repoTags ?? [displayTag], standard: warnings.length === 0, warnings })
  }
  return { schemaVersion: 1, environment, expected: identity, selected: selectedRuntimeImage(state, identity, arch), items }
}
export function inspectRuntimeImage(programRoot: string, dataRoot: string, target: string, environment = 'lab', arch: Arch = process.arch === 'arm64' ? 'arm64' : 'amd64') {
  const info = inspectImage(target)
  const expectedIdentity = expected(programRoot, arch)
  const warnings = runtimeImageWarnings(info, expectedIdentity, arch)
  const displayTag = info.repoTags?.includes(expectedIdentity.tag) ? expectedIdentity.tag : info.repoTags?.[0]
  return { schemaVersion: 1, environment, image: { ...record(info, arch, info.labels?.['org.harness-engineering-platform.dsh.image-build-fingerprint'], displayTag), warnings, standard: !warnings.length } }
}
export function importRuntimeImage(programRoot: string, dataRoot: string, archive: string, environment = 'lab', arch: Arch = process.arch === 'arm64' ? 'arm64' : 'amd64') {
  const identity = expected(programRoot, arch)
  const info = loadVerifiedImage(resolve(archive), { tag: identity.tag, arch, fingerprint: identity.fingerprint })
  return { schemaVersion: 1, environment, imported: record(info, arch, identity.fingerprint) }
}
export function selectRuntimeImage(programRoot: string, dataRoot: string, target: string, environment = 'lab', arch: Arch = process.arch === 'arm64' ? 'arm64' : 'amd64') {
  const info = inspectImage(target), identity = expected(programRoot, arch)
  const warnings = runtimeImageWarnings(info, identity, arch)
  const state = readState(dataRoot, environment)
  const selected = record(info, arch, identity.fingerprint, info.repoTags?.includes(identity.tag) ? identity.tag : info.repoTags?.[0])
  if (warnings.length) return { schemaVersion: 1, environment, selected: state.selected ?? null, warning: '镜像未通过标准 Runtime 校验，未设为默认镜像', warnings, candidate: selected }
  state.selected = { ...selected, selectedAt: new Date().toISOString() }
  writeState(dataRoot, state)
  return { schemaVersion: 1, environment, selected: state.selected, warnings: [] }
}
export function runtimeImageUsage(dataRoot: string, imageId: string) {
  const instances = instanceStateRoot(resolve(dataRoot))
  const matches: Array<{ name: string, image_id?: string, image_tag?: string, state_path: string }> = []
  if (existsSync(instances)) for (const name of readdirSync(instances)) {
    const path = join(instances, name, 'instance.json')
    if (!existsSync(path)) continue
    try { const manifest = JSON.parse(readFileSync(path, 'utf8')); if (manifest.image_id === imageId) matches.push({ name, image_id: manifest.image_id, image_tag: manifest.image_tag, state_path: path }) } catch {}
  }
  return { schemaVersion: 1, image_id: imageId, instances: matches }
}
export function pruneRuntimeImages(dataRoot: string, environment = 'lab') {
  const state = readState(dataRoot, environment)
  const protectedIds = new Set([state.selected?.id, ...Object.values(state.previousByInstance).map(item => item.id)].filter(Boolean))
  return { schemaVersion: 1, environment, protected_image_ids: [...protectedIds], dry_run: true, message: '仅提供保护清单；实际删除交给 Docker 运维，不自动删除镜像' }
}

function instanceManifest(dataRoot: string, name: string): { path: string, value: any } {
  name = instanceNameOf(name)
  const path = join(instanceStateRoot(resolve(dataRoot)), name, 'instance.json')
  if (!existsSync(path)) throw new Error(`实例登记不存在：${name}`)
  const value = JSON.parse(readFileSync(path, 'utf8'))
  if (!value || value.name !== name || typeof value.source_id !== 'string' || !Number.isInteger(value.port)) throw new Error(`实例登记格式无效：${path}`)
  return { path, value }
}
function applyInstanceImage(dataRoot: string, name: string, target: RuntimeImageRecord, programRoot: string): any {
  const instance = instanceManifest(dataRoot, name)
  const python = process.env.HEP_PYTHON || process.env.HARNESS_PYTHON || '/usr/bin/python3.10'
  const adapter = join(resolve(programRoot), 'runtime/adapters/dsh-container/dsh-dev')
  if (!target.tag) throw new Error(`目标 Runtime 镜像 ${target.id} 缺少可复用 tag，不能切换已有实例`)
  const args = [adapter, '--repo', resolve(dataRoot), 'image-switch', name, '--image-tag', target.tag, '--image-id', target.id,
    '--image-fingerprint', target.fingerprint || '', '--image-platform', `linux/${target.arch}`]
  const output = run(python, args, { timeout: 0, env: { ...process.env, HEP_NODE: process.env.HEP_NODE || process.execPath, HEP_PYTHON: python } })
  try { return JSON.parse(output) } catch { return { raw: output } }
}
export function updateRuntimeInstance(programRoot: string, dataRoot: string, name: string, target: RuntimeImageRecord, environment = 'lab') {
  name = instanceNameOf(name)
  const state = readState(dataRoot, environment)
  const before = instanceManifest(dataRoot, name).value
  const previous: RuntimeImageRecord = { id: before.image_id, tag: before.image_tag, arch: target.arch, fingerprint: before.image_build_fingerprint }
  const result = applyInstanceImage(dataRoot, name, target, programRoot)
  state.previousByInstance[name] = previous
  writeState(dataRoot, state)
  return { schemaVersion: 1, environment, instance: name, previous, target, result, warning: 'Runtime 镜像切换使用当前实例工作树；若来源 dirty 或登记漂移，仅记录 warning' }
}
export function rollbackRuntimeInstance(programRoot: string, dataRoot: string, name: string, environment = 'lab') {
  name = instanceNameOf(name)
  const state = readState(dataRoot, environment)
  const previous = state.previousByInstance[name]
  if (!previous?.id) throw new Error(`实例 ${name} 没有可回退的 Runtime 镜像记录`)
  return updateRuntimeInstance(programRoot, dataRoot, name, previous, environment)
}
