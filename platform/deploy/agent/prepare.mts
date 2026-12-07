import { workspaceLocalPath } from '../../paths.mts'
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { expectedImage, inspectImage, inspectImageArchive, verifyImageInfo, type ImageInfo } from '../image.mts'
import { safeRelative } from '../fsutil.mts'
import { nativeRuntimeArch, selectedRuntimeImage, type RuntimeImageRecord } from '../runtime-image.mts'
import { assertStandaloneRuntimeRole, readRuntimeRole, runtimeRoleLabel } from '../../../runtime/adapters/dsh-container/runtime-role.mts'
import type { Arch } from '../manifest.mts'
import { assertStandardRuntimeImage } from '../standard-runtime.mts'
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
    if (!manifest?.image?.id) warn('资源清单 image.id 未记录')
    try {
      const expected = identity ?? expectedImage(input.programRoot, input.arch)
      for (const key of ['tag', 'fingerprint'] as const) if (manifest?.image?.[key] !== expected[key]) warn(`image.${key} 与标准 Runtime 记录不同：期望 ${expected[key]}，实际 ${manifest?.image?.[key] ?? '缺失'}`)
    } catch (error) { warn(`来源镜像信息无法读取：${error instanceof Error ? error.message : error}`) }
    if (!manifest?.image?.archive || !existsSync(join(directory, manifest.image.archive))) issues.push({ code: 'resources_missing', message: '运行资源镜像归档尚未准备' })
  } catch (error) { issues.push({ code: 'resources_missing', message: error instanceof Error ? error.message : '运行资源检查失败' }) }
  return { directory, manifest, issues }
}
function platformDefault(dataRoot: string, requested?: Arch): RuntimeImageRecord & { arch: Arch } {
  const selected = selectedRuntimeImage(dataRoot)
  if (!selected) throw new Error('平台尚未设置默认标准 Runtime 镜像，请先在标准 Runtime 镜像管理中选择默认镜像。')
  if (!/^sha256:[a-f0-9]{64}$/.test(selected.id)) throw new Error('平台默认标准 Runtime 镜像的 ID 无效，请重新登记。')
  const arch = selected.arch
  if (arch !== 'amd64' && arch !== 'arm64') throw new Error('平台默认标准 Runtime 镜像的架构无效，请重新登记。')
  if (arch !== nativeRuntimeArch()) throw new Error(`平台默认标准 Runtime 架构与当前平台不一致（${nativeRuntimeArch()}），请重新选择。`)
  if (requested && requested !== arch) throw new Error(`独立包架构须与平台默认标准 Runtime 一致（${arch}），请求为 ${requested}。`)
  return { ...selected, arch }
}

export function platformAgentArch(dataRoot: string, requested?: Arch): Arch {
  return platformDefault(dataRoot, requested).arch
}

export function assertAgentRuntimeStillSelected(input: AgentPackageInput, imageId: string) {
  const selected = platformDefault(input.assetRoot, input.arch)
  const current = selected.role === 'managed' ? selectAgentRuntime(input).image.id : selected.id
  if (current !== imageId) throw new Error('独立交付 Runtime 镜像已更换，请重新检查安装包。')
}

function standaloneTarget(input: AgentPackageInput) {
  const selected = platformDefault(input.assetRoot, input.arch)
  if (readRuntimeRole(selected.role) === 'managed') {
    // 同架构托管默认下，独立交付只接受带有对应角色和当前源码指纹的现成镜像。
    const expected = expectedImage(input.programRoot, input.arch, process.env, 'standalone')
    return { reference: expected.tag, tag: expected.tag, id: input.expectedImageId, expected, requireCurrent: true }
  }
  if (input.expectedImageId && selected.id !== input.expectedImageId) throw new Error('平台默认标准 Runtime 镜像已更换，请重新检查安装包。')
  let expected: ReturnType<typeof expectedImage> | undefined
  try { expected = expectedImage(input.programRoot, input.arch) } catch { /* 已选独立镜像按不可变 ID 复用。 */ }
  return { reference: selected.id, tag: selected.tag, id: selected.id, expected, requireCurrent: false }
}

export function selectAgentRuntime(input: AgentPackageInput): { archive?: string; image: ImageInfo; tag: string; warnings: string[] } {
  const { reference, tag, id, expected, requireCurrent } = standaloneTarget(input)
  const validate = (image: ImageInfo) => {
    if (requireCurrent && image.labels?.[runtimeRoleLabel] !== 'standalone') throw new Error('独立交付要求带有 standalone 角色的镜像。')
    const problems = verifyImageInfo(image, { id, arch: input.arch, fingerprint: requireCurrent ? expected?.fingerprint : undefined })
    if (problems.length) throw new Error(problems.join('；'))
    assertStandaloneRuntimeRole(image.labels)
    return { image, tag: image.repoTags?.find(item => item === tag) ?? image.repoTags?.[0] ?? image.id,
      warnings: verifyImageInfo(image, { fingerprint: expected?.fingerprint }) }
  }
  const fromArchive = (archive: string) => ({
    archive, ...validate(inspectImageArchive(archive, tag ?? '', input.arch)),
  })
  if (input.imageArchive) return fromArchive(resolve(input.imageArchive))

  const { directory, manifest } = inspectAgentResources(input, expected)
  const archives = new Set([join(directory, 'images/dsh-runtime.tar')])
  const issues: string[] = []
  if (manifest?.image?.archive) {
    try { archives.add(join(directory, safeRelative(manifest.image.archive))) }
    catch (error) { issues.push(`资源清单：${(error as Error).message}`) }
  }
  for (const archive of archives) {
    if (!existsSync(archive)) continue
    try { return fromArchive(archive) }
    catch (error) { issues.push(`已有归档：${(error as Error).message}`) }
  }
  try { return validate(inspectImage(reference)) }
  catch (error) { issues.push(`本地镜像：${(error as Error).message}`) }
  const target = requireCurrent ? 'standalone 标准 Runtime 镜像' : '平台默认标准 Runtime 镜像'
  throw new Error(`${target} ${id ?? reference}（linux/${input.arch}）不可用于导出。${issues.join('；')}。请恢复镜像或通过 --image-archive 提供相同来源的归档。`)
}

export async function saveAgentRuntimeImage(imageId: string, archive: string, hooks: AgentPackageHooks) {
  try { await agentCommand('docker', ['save', '-o', archive, imageId], { signal: hooks.signal }) }
  catch (error) {
    hooks.signal?.throwIfAborted()
    throw new Error(`本地 Runtime 镜像归档失败：${(error as Error).message}`, { cause: error })
  }
}

/** 目标机预装 Docker；准备机只归档已含全部依赖的共享标准镜像。 */
export async function prepareAgentResources(input: AgentPackageInput, hooks: AgentPackageHooks = {}, selected?: ReturnType<typeof selectAgentRuntime>): Promise<{ resourcesDir: string; manifest: AgentResourceManifest }> {
  hooks.signal?.throwIfAborted()
  const target = resolve(input.resourcesDir ?? defaultAgentResourcesDir(input))
  if (existsSync(target) && (lstatSync(target).isSymbolicLink() || !lstatSync(target).isDirectory())) throw new Error('运行资源目标必须是普通目录')
  const { archive: existingArchive, image: info, tag } = selected ?? selectAgentRuntime(input)
  const offline = hooks.offline ?? (input.mode === 'offline')
  await prepareSelectedBusinessBuilds(input.assetRoot, input.experimentId, hooks, { offline })
  mkdirSync(dirname(target), { recursive: true })
  const staging = mkdtempSync(join(dirname(target), '.prepare-'))
  try {
    hooks.onProgress?.({ stage: 'resources', message: '正在准备包含通用适配器与依赖的标准 DSH 镜像' })
    const imageArchive = 'images/dsh-runtime.tar'
    mkdirSync(join(staging, 'images'), { recursive: true })
    if (existingArchive) {
      await agentCommand('/bin/cp', ['--', existingArchive, join(staging, imageArchive)], { signal: hooks.signal })
    } else {
      await saveAgentRuntimeImage(info.id, join(staging, imageArchive), hooks)
    }
    assertStandardRuntimeImage(input.programRoot, input.assetRoot, input.arch, { archive: join(staging, imageArchive), id: info.id, role: 'standalone', reuseDefault: true }, input.experimentId)
    const manifest: AgentResourceManifest = { schemaVersion: 2, arch: input.arch, createdAt: new Date().toISOString(),
      image: { tag, id: info.id,
        fingerprint: info.labels?.['org.harness-engineering-platform.dsh.image-build-fingerprint'], arch: (info.arch ?? input.arch) as AgentResourceManifest['arch'], archive: imageArchive },
      dependencies: [] }
    writeFileSync(join(staging, 'resources.json'), JSON.stringify(manifest, null, 2) + '\n')
    hooks.signal?.throwIfAborted()
    assertAgentRuntimeStillSelected(input, info.id)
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
