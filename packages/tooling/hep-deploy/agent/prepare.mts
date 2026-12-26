import { workspaceLocalPath } from '../../../host/hep-context/contracts/paths.ts'
import { allocatePublicationScratch } from '../../../host/hep-context/contracts/migration-file.ts'
import { existsSync, lstatSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { expectedImage, inspectImage, inspectImageArchive, verifySharedRuntimeImage, verifyImageInfo, type ImageInfo } from '../image.mts'
import { assertArchiveDestination, safeRelative } from '../fsutil.mts'
import { nativeRuntimeArch, selectedRuntimeImage, type RuntimeImageRecord } from '../runtime-image.mts'
import { sha256File, type Arch } from '../manifest.mts'
import { copyPlatformRuntimeArchive, platformRuntimeArchive } from '../runtime-image-archive.mts'
import { agentCommand } from './process.mts'
import { assertStandardRuntimeImage } from '../standard-runtime.mts'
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
export function registeredAgentRuntime(dataRoot: string, requested?: Arch, archive?: string) {
  const selected = platformDefault(dataRoot, requested)
  const original = platformRuntimeArchive(dataRoot, selected, archive)
  return { selected, original }
}

function platformDefault(dataRoot: string, requested?: Arch): RuntimeImageRecord & { arch: Arch; fingerprint: string } {
  const selected = selectedRuntimeImage(dataRoot)
  if (!selected) throw new Error('平台尚未设置默认标准 Runtime 镜像，请先在标准 Runtime 镜像管理中选择默认镜像。')
  if (!/^sha256:[a-f0-9]{64}$/.test(selected.id)) throw new Error('平台默认标准 Runtime 镜像的 ID 无效，请重新登记。')
  if (!selected.fingerprint || !/^sha256:[a-f0-9]{64}$/.test(selected.fingerprint)) throw new Error('平台默认标准 Runtime 缺少有效构建指纹')
  const arch = selected.arch
  if (arch !== 'amd64' && arch !== 'arm64') throw new Error('平台默认标准 Runtime 镜像的架构无效，请重新登记。')
  if (arch !== nativeRuntimeArch()) throw new Error(`平台默认标准 Runtime 架构与当前平台不一致（${nativeRuntimeArch()}），请重新选择。`)
  if (requested && requested !== arch) throw new Error(`独立包架构须与平台默认标准 Runtime 一致（${arch}），请求为 ${requested}。`)
  return { ...selected, arch, fingerprint: selected.fingerprint }
}

export function platformAgentArch(dataRoot: string, requested?: Arch): Arch {
  return platformDefault(dataRoot, requested).arch
}

export function assertAgentRuntimeStillSelected(input: AgentPackageInput, imageId: string, archiveSha256: string, preparation?: AgentPackageHooks['runtimePreparation']) {
  if (input.currentRuntime) {
    if (selectAgentRuntime(input, preparation).image.id !== imageId) throw new Error('独立交付 Runtime 镜像已更换，请重新检查安装包。')
    return
  }
  const selected = platformDefault(input.assetRoot, input.arch)
  if (selected.id !== imageId || platformRuntimeArchive(input.assetRoot, selected).sha256 !== archiveSha256) {
    throw new Error('平台标准 Runtime 镜像或原始归档已更换，请重新核对制品。')
  }
}

function agentRuntimeTarget(input: AgentPackageInput) {
  if (input.currentRuntime) {
    const expected = expectedImage(input.programRoot, input.arch)
    return { reference: input.expectedImageId ?? expected.tag, tag: expected.tag, id: input.expectedImageId, expected, requireCurrent: true }
  }
  const selected = platformDefault(input.assetRoot, input.arch)
  if (input.expectedImageId && selected.id !== input.expectedImageId) throw new Error('平台默认标准 Runtime 镜像已更换，请重新检查安装包。')
  let expected: ReturnType<typeof expectedImage> | undefined
  try { expected = expectedImage(input.programRoot, input.arch) } catch { /* 已选独立镜像按不可变 ID 复用。 */ }
  return { reference: selected.id, tag: selected.tag, id: selected.id, expected, requireCurrent: false }
}

export function selectAgentRuntime(input: AgentPackageInput, preparation?: AgentPackageHooks['runtimePreparation']): {
  archive?: string; archiveSha256?: string; image: ImageInfo; tag: string; warnings: string[]
} {
  const { reference, tag, id, expected, requireCurrent } = agentRuntimeTarget(input)
  const inspect = preparation?.inspect ?? inspectImageArchive
  const validate = (image: ImageInfo) => {
    const problems = verifySharedRuntimeImage(image, { id, arch: input.arch, fingerprint: requireCurrent ? expected?.fingerprint : undefined })
    if (problems.length) throw new Error(problems.join('；'))
    return { image, tag: image.repoTags?.find(item => item === tag) ?? image.repoTags?.[0] ?? image.id,
      warnings: verifyImageInfo(image, { fingerprint: expected?.fingerprint }) }
  }
  if (!requireCurrent) {
    const { original } = registeredAgentRuntime(input.assetRoot, input.arch, input.imageArchive)
    if (input.expectedArchiveSha256 && input.expectedArchiveSha256 !== original.sha256) throw Error('平台默认标准 Runtime 原始归档已更换')
    return { archive: original.path, archiveSha256: original.sha256,
      ...validate(inspect(original.path, id ? '' : tag, input.arch)) }
  }
  const fromArchive = (archive: string) => {
    const archiveSha256 = sha256File(archive)
    if (input.expectedArchiveSha256 && input.expectedArchiveSha256 !== archiveSha256) throw Error('本批标准 Runtime 归档摘要已变更')
    return { archive, archiveSha256, ...validate(inspect(archive, id ? '' : tag, input.arch)) }
  }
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
  const target = requireCurrent ? '当前标准 Runtime 镜像' : '平台默认标准 Runtime 镜像'
  throw new Error(`${target} ${id ?? reference}（linux/${input.arch}）不可用于导出。${issues.join('；')}。请恢复镜像或通过 --image-archive 提供相同来源的归档。`)
}

export async function saveAgentRuntimeImage(imageId: string, archive: string, hooks: AgentPackageHooks) {
  try {
    await agentCommand('docker', ['save', '-o', archive, imageId], { signal: hooks.signal })
    const saved = inspectImageArchive(archive)
    if (saved.id !== imageId) throw Error('保存后镜像不可变 ID 与选定版本不一致')
  }
  catch (error) {
    hooks.signal?.throwIfAborted()
    throw new Error(`本地 Runtime 镜像归档失败：${(error as Error).message}`, { cause: error })
  }
}

/** 普通独立包直接检查平台登记的原包。 */
export async function prepareRegisteredAgentRelease(input: AgentPackageInput, hooks: AgentPackageHooks = {}) {
  const { archive, archiveSha256, image } = selectAgentRuntime(input, hooks.runtimePreparation)
  if (!archive || !archiveSha256) throw Error('普通独立包须使用平台已登记的原始归档')
  const offline = hooks.offline ?? input.mode === 'offline'
  await prepareSelectedBusinessBuilds(input.assetRoot, input.experimentId, hooks, { offline })
  hooks.signal?.throwIfAborted()
  assertStandardRuntimeImage(input.programRoot, input.assetRoot, input.arch, { archive, id: image.id, reuseDefault: !input.currentRuntime }, input.experimentId, hooks.runtimePreparation)
  assertAgentRuntimeStillSelected(input, image.id, archiveSha256, hooks.runtimePreparation)
}

/** 复制平台原始镜像归档，核对所选业务版本的依赖。 */
export async function prepareAgentResources(input: AgentPackageInput, hooks: AgentPackageHooks = {}): Promise<{ resourcesDir: string; manifest: AgentResourceManifest }> {
  hooks.signal?.throwIfAborted()
  const target = resolve(input.resourcesDir ?? defaultAgentResourcesDir(input))
  if (existsSync(target) && (lstatSync(target).isSymbolicLink() || !lstatSync(target).isDirectory())) throw new Error('运行资源目标必须是普通目录')
  const { archive: existingArchive, archiveSha256: selectedSha256, image: info, tag } = selectAgentRuntime(input, hooks.runtimePreparation)
  const offline = hooks.offline ?? (input.mode === 'offline')
  await prepareSelectedBusinessBuilds(input.assetRoot, input.experimentId, hooks, { offline })
  mkdirSync(dirname(target), { recursive: true })
  const scratch = allocatePublicationScratch(input.programRoot), temporary = scratch.path
  const staging = join(temporary, 'resources')
  let replacing = false, preserveBackup = false
  try {
    assertArchiveDestination(temporary, dirname(target))
    hooks.onProgress?.({ stage: 'resources', message: '正在准备共享标准 DSH 镜像' })
    const imageArchive = 'images/dsh-runtime.tar'
    mkdirSync(join(staging, 'images'), { recursive: true })
    const stagedArchive = join(staging, imageArchive)
    if (existingArchive && selectedSha256) {
      await copyPlatformRuntimeArchive({ path: existingArchive, sha256: selectedSha256 }, stagedArchive, hooks.signal)
    } else {
      await saveAgentRuntimeImage(info.id, stagedArchive, hooks)
    }
    const archiveSha256 = selectedSha256 ?? sha256File(stagedArchive)
    assertStandardRuntimeImage(input.programRoot, input.assetRoot, input.arch, { archive: join(staging, imageArchive), id: info.id, reuseDefault: !input.currentRuntime }, input.experimentId, hooks.runtimePreparation)
    const manifest: AgentResourceManifest = { schemaVersion: 2, arch: input.arch, createdAt: new Date().toISOString(),
      image: { tag, id: info.id,
        fingerprint: info.labels?.['org.harness-engineering-platform.dsh.image-build-fingerprint'], arch: input.arch,
        archive: imageArchive, archiveSha256 },
      dependencies: [] }
    writeFileSync(join(staging, 'resources.json'), JSON.stringify(manifest, null, 2) + '\n')
    hooks.signal?.throwIfAborted()
    assertAgentRuntimeStillSelected(input, info.id, archiveSha256)
    if (existsSync(target)) {
      const previous = join(temporary, 'previous')
      scratch.setReferences(['runtime-resource-restore:' + target])
      replacing = true
      renameSync(target, previous)
      try { renameSync(staging, target) } catch (error) {
        try { renameSync(previous, target) } catch (restore) {
          preserveBackup = true
          throw new AggregateError([error, restore], `运行资源回退未完成，保留备份 ${previous}`)
        }
        throw error
      }
    } else renameSync(staging, target)
    return { resourcesDir: target, manifest }
  } finally {
    try { if (replacing && !preserveBackup) scratch.setReferences([]) }
    finally { scratch.close() }
  }
}
