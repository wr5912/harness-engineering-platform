import { workspaceLocalPath } from '../../paths.mts'
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { expectedImage, inspectImage, inspectImageArchive, verifyStandaloneImageInfo, type ImageInfo } from '../image.mts'
import { run, safeRelative } from '../fsutil.mts'
import { selectedRuntimeImage } from '../runtime-image.mts'
import { inspectAgentSnapshot } from './snapshot.mts'
import { assertStandardRuntimeImage } from '../standard-runtime.mts'
import { runtimeDependencies } from './dependencies.mts'
import { agentCommand } from './process.mts'
import type { AgentPackageHooks, AgentPackageInput, AgentResourceManifest } from './types.mts'
import { prepareSelectedBusinessBuilds } from '../business-build.mts'

export function defaultAgentResourcesDir(input: Pick<AgentPackageInput, 'programRoot' | 'arch'>): string {
  return workspaceLocalPath(resolve(input.programRoot), 'deploy-assets', input.arch)
}
export function inspectAgentResources(input: AgentPackageInput, identity?: ReturnType<typeof expectedImage>): { directory: string; manifest?: AgentResourceManifest; issues: Array<{ code: string; message: string }> } {
  const directory = resolve(input.resourcesDir ?? defaultAgentResourcesDir(input)), issues: Array<{ code: string; message: string }> = []
  let manifest: AgentResourceManifest | undefined
  try {
    if (!existsSync(join(directory, 'resources.json'))) throw new Error('目标架构运行资源尚未准备')
    manifest = JSON.parse(readFileSync(join(directory, 'resources.json'), 'utf8'))
    const warn = (message: string) => issues.push({ code: 'resources_warning', message })
    if (![1, 2].includes(manifest?.schemaVersion ?? 0)) warn(`资源清单 schemaVersion 记录为 ${manifest?.schemaVersion ?? '缺失'}`)
    if (manifest?.arch !== input.arch) warn(`resources.json 的 arch 期望 ${input.arch}，实际 ${manifest?.arch ?? '缺失'}`)
    if (!manifest?.image?.archive) warn('资源清单缺少 image.archive')
    for (const key of ['id', 'fingerprint'] as const) if (!manifest?.image?.[key]) warn(`资源清单 image.${key} 未记录`)
    try {
      const expected = identity ?? expectedImage(input.programRoot, input.arch)
      for (const key of ['tag', 'fingerprint'] as const) if (manifest?.image?.[key] !== expected[key]) warn(`image.${key} 与标准 Runtime 记录不同：期望 ${expected[key]}，实际 ${manifest?.image?.[key] ?? '缺失'}`)
    } catch (error) { warn(`来源镜像信息无法读取：${error instanceof Error ? error.message : error}`) }
    if (!manifest?.image?.archive || !existsSync(join(directory, manifest.image.archive))) issues.push({ code: 'resources_missing', message: '运行资源镜像归档尚未准备' })
  } catch (error) { issues.push({ code: 'resources_missing', message: error instanceof Error ? error.message : '运行资源检查失败' }) }
  return { directory, manifest, issues }
}
export interface PrepareAgentInput extends AgentPackageInput { localImageId?: string }
export class AgentRuntimeUnavailable extends Error {}

export function selectAgentRuntime(input: PrepareAgentInput) {
  if (input.imageArchive && input.localImageId) throw new Error('独立包须指定单一镜像来源')
  const expected = expectedImage(input.programRoot, input.arch)
  const issues: string[] = []
  const validate = (image: ImageInfo, id?: string) => {
    const problems = verifyStandaloneImageInfo(image, { id, arch: input.arch, fingerprint: expected.fingerprint })
    if (problems.length) throw new Error(problems.join('；'))
    return image
  }
  const unavailable = () => new AgentRuntimeUnavailable(
    `${input.mode === 'offline' ? '离线准备' : '独立包准备'}缺少兼容的 standalone Runtime：目标 linux/${input.arch}，期望指纹 ${expected.fingerprint}；${issues.join('；') || '未找到匹配的归档或本地镜像'}。请通过 --image-archive 提供同架构归档，或先运行 agent-prepare --mode online。`)
  if (input.imageArchive) {
    const archive = resolve(input.imageArchive)
    try { return { archive, image: validate(inspectImageArchive(archive, expected.tag, input.arch)), expected } }
    catch (error) { issues.push(`指定归档：${(error as Error).message}`); throw unavailable() }
  }
  if (input.localImageId) {
    try { return { image: validate(inspectImage(input.localImageId), input.localImageId), expected } }
    catch (error) { issues.push(`指定镜像：${(error as Error).message}`); throw unavailable() }
  }
  const { directory, manifest } = inspectAgentResources(input, expected)
  const archives = new Set([join(directory, 'images/dsh-runtime.tar')])
  if (manifest?.image?.archive) {
    try { archives.add(join(directory, safeRelative(manifest.image.archive))) }
    catch (error) { issues.push(`资源清单：${(error as Error).message}`) }
  }
  for (const archive of archives) {
    if (!existsSync(archive)) continue
    try { return { archive, image: validate(inspectImageArchive(archive, expected.tag, input.arch)), expected } }
    catch (error) { issues.push(`已有归档：${(error as Error).message}`) }
  }
  const selected = selectedRuntimeImage(input.assetRoot)
  const local = selected?.arch === input.arch && selected.role !== 'managed' ? selected : undefined
  const candidates = new Set([local?.id, local?.tag, expected.tag, manifest?.image?.id, manifest?.image?.tag])
  for (const candidate of candidates) {
    if (!candidate) continue
    let image: ImageInfo
    try { image = inspectImage(candidate) }
    catch {
      if (candidate === local?.id) issues.push(`当前默认登记 ${candidate} 在本地不可用`)
      continue
    }
    try { return { image: validate(image), expected } }
    catch (error) { issues.push(`本地镜像 ${candidate}：${(error as Error).message}`) }
  }
  // 相同构建合同可用其他 tag 导入，仍按实际 Image ID、角色与平台核验。
  let cachedIds: string[] = []
  try {
    cachedIds = run('docker', ['image', 'ls', '--filter', `label=org.harness-engineering-platform.dsh.image-build-fingerprint=${expected.fingerprint}`,
      '--no-trunc', '--format', '{{.ID}}']).trim().split('\n').sort()
  } catch { /* 保留已核对的归档与默认镜像诊断。 */ }
  for (const id of new Set(cachedIds)) {
    if (!/^sha256:[a-f0-9]{64}$/.test(id) || candidates.has(id)) continue
    try { return { image: validate(inspectImage(id), id), expected } }
    catch (error) { issues.push(`本地镜像 ${id}：${(error as Error).message}`) }
  }
  if (!issues.length && selected?.role === 'managed') issues.push('当前默认镜像用途为 managed')
  throw unavailable()
}

export async function saveAgentRuntimeImage(image: ImageInfo, expectedTag: string, archive: string, hooks: AgentPackageHooks) {
  const reference = image.repoTags?.find(tag => tag === expectedTag) ?? image.repoTags?.[0] ?? image.id
  try { await agentCommand('docker', ['save', '-o', archive, reference], { signal: hooks.signal }) }
  catch (error) {
    hooks.signal?.throwIfAborted()
    throw new Error(`本地 Runtime 镜像归档失败：${(error as Error).message}`, { cause: error })
  }
}

/** 目标机预装 Docker；准备机只归档已含全部依赖的共享标准镜像。 */
export async function prepareAgentResources(input: PrepareAgentInput, hooks: AgentPackageHooks = {}, selected?: ReturnType<typeof selectAgentRuntime>): Promise<{ resourcesDir: string; manifest: AgentResourceManifest }> {
  hooks.signal?.throwIfAborted()
  const target = resolve(input.resourcesDir ?? defaultAgentResourcesDir(input))
  if (existsSync(target) && (lstatSync(target).isSymbolicLink() || !lstatSync(target).isDirectory())) throw new Error('运行资源目标必须是普通目录')
  const { archive: existingArchive, image: info, expected } = selected ?? selectAgentRuntime(input)
  const offline = hooks.offline ?? (input.mode === 'offline')
  await prepareSelectedBusinessBuilds(input.assetRoot, input.experimentId, hooks, { offline })
  const snapshot = inspectAgentSnapshot(input)
  const missing = runtimeDependencies(input, snapshot).filter(item => !item.ready)
  if (missing.length) throw new Error(missing.map(item => `${item.name}：${item.reason}`).join('；'))
  mkdirSync(dirname(target), { recursive: true })
  const staging = mkdtempSync(join(dirname(target), '.prepare-'))
  try {
    hooks.onProgress?.({ stage: 'resources', message: '正在准备包含通用适配器与依赖的标准 DSH 镜像' })
    const imageArchive = 'images/dsh-runtime.tar'
    mkdirSync(join(staging, 'images'), { recursive: true })
    if (existingArchive) {
      await agentCommand('/bin/cp', ['--', existingArchive, join(staging, imageArchive)], { signal: hooks.signal })
    } else {
      await saveAgentRuntimeImage(info, expected.tag, join(staging, imageArchive), hooks)
    }
    assertStandardRuntimeImage(input.programRoot, input.assetRoot, input.arch, { archive: join(staging, imageArchive), id: info.id, role: 'standalone' }, input.experimentId)
    const manifest: AgentResourceManifest = { schemaVersion: 2, arch: input.arch, createdAt: new Date().toISOString(),
      image: { tag: info.repoTags?.find(tag => tag === expected?.tag) ?? info.repoTags?.[0] ?? info.id, id: info.id,
        fingerprint: info.labels?.['org.harness-engineering-platform.dsh.image-build-fingerprint'], arch: (info.arch ?? input.arch) as AgentResourceManifest['arch'], archive: imageArchive },
      dependencies: [] }
    writeFileSync(join(staging, 'resources.json'), JSON.stringify(manifest, null, 2) + '\n')
    hooks.signal?.throwIfAborted()
    if (existsSync(target)) {
      const previous = `${target}.previous-${process.pid}`
      if (existsSync(previous)) throw new Error('运行资源备份目录已存在，请先核对上次准备结果')
      renameSync(target, previous)
      try { renameSync(staging, target) } catch (error) { renameSync(previous, target); throw error }
      rmSync(previous, { recursive: true, force: true })
    } else renameSync(staging, target)
    return { resourcesDir: target, manifest }
  } finally { rmSync(staging, { recursive: true, force: true }) }
}
