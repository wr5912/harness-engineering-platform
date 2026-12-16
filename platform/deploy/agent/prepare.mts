import { workspaceLocalPath } from '../../paths.mts'
import { existsSync, lstatSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { expectedImage, inspectImageArchive, verifyImageInfo } from '../image.mts'
import { nativeRuntimeArch, selectedRuntimeImage, type RuntimeImageRecord } from '../runtime-image.mts'
import { copyPlatformRuntimeArchive, platformRuntimeArchive } from '../runtime-image-archive.mts'
import { readRuntimeRole, runtimeRoleLabel } from '../../../runtime/adapters/dsh-container/runtime-role.mts'
import type { Arch } from '../manifest.mts'
import { assertStandardRuntimeImage } from '../standard-runtime.mts'
import type { AgentPackageHooks, AgentPackageInput, AgentResourceManifest } from './types.mts'
import { prepareSelectedBusinessBuilds } from '../business-build.mts'
import { createWorkspaceOperation } from '../../workspace-scratch.mts'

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

export function assertAgentRuntimeStillSelected(input: AgentPackageInput, imageId: string, archiveSha256: string) {
  const selected = platformDefault(input.assetRoot, input.arch)
  if (selected.id !== imageId || platformRuntimeArchive(input.assetRoot, selected).sha256 !== archiveSha256) {
    throw new Error('平台默认标准 Runtime 镜像或归档已更换，请重新检查安装包。')
  }
}

export function selectAgentRuntime(input: AgentPackageInput) {
  const selected = platformDefault(input.assetRoot, input.arch)
  if (input.expectedImageId && selected.id !== input.expectedImageId) throw new Error('平台默认标准 Runtime 镜像已更换，请重新检查安装包。')
  const registered = platformRuntimeArchive(input.assetRoot, selected, input.imageArchive)
  const image = inspectImageArchive(registered.path, selected.tag ?? '', input.arch)
  const problems = verifyImageInfo(image, selected)
  const role = readRuntimeRole(image.labels?.[runtimeRoleLabel])
  if (selected.role && selected.role !== role) problems.push('平台镜像的实际用途与登记不符')
  if (problems.length) throw new Error(problems.join('；'))
  let expected: ReturnType<typeof expectedImage> | undefined
  try { expected = expectedImage(input.programRoot, input.arch, process.env, role) } catch { /* 来源信息仅用于诊断。 */ }
  return { archive: registered.path, archiveSha256: registered.sha256, image, role,
    tag: image.repoTags?.find(tag => tag === selected.tag) ?? image.repoTags?.[0] ?? image.id,
    warnings: verifyImageInfo(image, { fingerprint: expected?.fingerprint }) }
}

function publishAgentResources(target: string, staged: string, previous: string): void {
  const existing = lstatSync(target, { throwIfNoEntry: false })
  if (!existing) { renameSync(staged, target); return }
  if (!existing.isDirectory()) throw new Error('运行资源目标必须是普通目录')
  renameSync(target, previous)
  try { renameSync(staged, target) }
  catch (error) {
    try { renameSync(previous, target) }
    catch (restore) { throw new AggregateError([error, restore], `运行资源回退未完成，保留备份 ${previous}`) }
    throw error
  }
  rmSync(previous, { recursive: true, force: true })
}

/** 复制平台原始镜像归档，核对所选业务版本的依赖。 */
export async function prepareAgentResources(input: AgentPackageInput, hooks: AgentPackageHooks = {}): Promise<{ resourcesDir: string; manifest: AgentResourceManifest }> {
  hooks.signal?.throwIfAborted()
  const target = resolve(input.resourcesDir ?? defaultAgentResourcesDir(input))
  if (existsSync(target) && (lstatSync(target).isSymbolicLink() || !lstatSync(target).isDirectory())) throw new Error('运行资源目标必须是普通目录')
  const { archive: existingArchive, archiveSha256, image: info, tag, role } = selectAgentRuntime(input)
  const offline = hooks.offline ?? (input.mode === 'offline')
  mkdirSync(dirname(target), { recursive: true })
  const temporary = createWorkspaceOperation(input.programRoot, 'agent-prepare', dirname(target))
  const staging = join(temporary, 'resources')
  const previous = join(temporary, 'previous')
  try {
    await prepareSelectedBusinessBuilds(input.assetRoot, input.experimentId, hooks, { offline })
    hooks.onProgress?.({ stage: 'resources', message: '正在复用平台标准 DSH 镜像的原始归档' })
    const imageArchive = 'images/dsh-runtime.tar'
    await copyPlatformRuntimeArchive({ path: existingArchive, sha256: archiveSha256 }, join(staging, imageArchive), hooks.signal)
    assertStandardRuntimeImage(input.programRoot, input.assetRoot, input.arch, {
      archive: join(staging, imageArchive), id: info.id, role, reuseDefault: true,
    }, input.experimentId)
    const manifest: AgentResourceManifest = { schemaVersion: 2, arch: input.arch, createdAt: new Date().toISOString(),
      image: { tag, id: info.id,
        fingerprint: info.labels?.['org.harness-engineering-platform.dsh.image-build-fingerprint'], arch: input.arch,
        archive: imageArchive, archiveSha256, role },
      dependencies: [] }
    writeFileSync(join(staging, 'resources.json'), JSON.stringify(manifest, null, 2) + '\n')
    hooks.signal?.throwIfAborted()
    assertAgentRuntimeStillSelected(input, info.id, archiveSha256)
    publishAgentResources(target, staging, previous)
    return { resourcesDir: target, manifest }
  } finally { if (!existsSync(previous)) rmSync(temporary, { recursive: true, force: true }) }
}
