import { workspaceLocalPath } from '../../paths.mts'
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { expectedImage, findAvailableImage, inspectImage, inspectImageArchive, verifyImageInfo } from '../image.mts'
import { inspectAgentSnapshot } from './snapshot.mts'
import { assertStandardRuntimeImage } from '../standard-runtime.mts'
import { runtimeDependencies } from './dependencies.mts'
import { agentCommand } from './process.mts'
import type { AgentPackageHooks, AgentPackageInput, AgentResourceManifest } from './types.mts'
import { assertStandaloneRuntimeRole } from '../../../runtime/adapters/dsh-container/runtime-role.mts'
import { prepareSelectedBusinessBuilds } from '../business-build.mts'

export function defaultAgentResourcesDir(input: Pick<AgentPackageInput, 'programRoot' | 'arch'>): string {
  return workspaceLocalPath(resolve(input.programRoot), 'deploy-assets', input.arch)
}
export function inspectAgentResources(input: AgentPackageInput): { directory: string; manifest?: AgentResourceManifest; issues: Array<{ code: string; message: string }> } {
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
      const expected = expectedImage(input.programRoot, input.arch)
      for (const key of ['tag', 'fingerprint'] as const) if (manifest?.image?.[key] !== expected[key]) warn(`image.${key} 与标准 Runtime 记录不同：期望 ${expected[key]}，实际 ${manifest?.image?.[key] ?? '缺失'}`)
    } catch (error) { warn(`来源镜像信息无法读取：${error instanceof Error ? error.message : error}`) }
    if (!manifest?.image?.archive || !existsSync(join(directory, manifest.image.archive))) issues.push({ code: 'resources_missing', message: '运行资源镜像归档尚未准备' })
  } catch (error) { issues.push({ code: 'resources_missing', message: error instanceof Error ? error.message : '运行资源检查失败' }) }
  return { directory, manifest, issues }
}
export interface PrepareAgentInput extends AgentPackageInput { imageArchive?: string; localImageId?: string }

/** 目标机预装 Docker；准备机只归档已含全部依赖的共享标准镜像。 */
export async function prepareAgentResources(input: PrepareAgentInput, hooks: AgentPackageHooks = {}): Promise<{ resourcesDir: string; manifest: AgentResourceManifest }> {
  hooks.signal?.throwIfAborted()
  if (input.imageArchive && input.localImageId) throw new Error('独立包须指定单一镜像来源')
  const target = resolve(input.resourcesDir ?? defaultAgentResourcesDir(input))
  let previous: AgentResourceManifest | undefined
  if (existsSync(target)) {
    if (lstatSync(target).isSymbolicLink() || !lstatSync(target).isDirectory()) throw new Error('运行资源目标必须是普通目录')
    try {
      previous = JSON.parse(readFileSync(join(target, 'resources.json'), 'utf8')) as AgentResourceManifest
      if (!previous || typeof previous !== 'object' || Array.isArray(previous)) {
        console.error('提醒：运行资源清单不是对象；继续按实际归档或镜像准备')
        previous = undefined
      }
    }
    catch (error) { console.error(`提醒：运行资源清单尚未生成或无法读取；继续按实际归档或镜像准备：${error instanceof Error ? error.message : error}`) }
    if (previous && (![1, 2].includes(previous.schemaVersion ?? 0) || previous.arch !== input.arch)) console.error('提醒：目标运行资源缓存的版本或架构记录不同；按当前资源准备')
  }
  const offline = hooks.offline === true
  if (offline && input.imageArchive && !existsSync(input.imageArchive)) {
    throw new Error(`离线准备指定的 Runtime 镜像归档不存在：${input.imageArchive}；请先准备归档后重试`)
  }
  if (offline && !input.imageArchive && !input.localImageId) {
    const archive = join(target, 'images/dsh-runtime.tar')
    const expected = expectedImage(input.programRoot, input.arch)
    const available = previous?.image ? findAvailableImage(previous.image) : undefined
    const fallback = available ?? (expected ? findAvailableImage(expected) : undefined)
    if (!existsSync(archive) && !fallback) throw new Error(`离线准备缺少兼容的 standalone Runtime：目标 linux/${input.arch}，期望指纹 ${expected?.fingerprint ?? '未读取'}；请先准备镜像归档并通过 --image-archive 提供`)
  }
  await prepareSelectedBusinessBuilds(input.assetRoot, input.experimentId, hooks, { offline })
  const snapshot = inspectAgentSnapshot(input)
  const missing = runtimeDependencies(input, snapshot).filter(item => !item.ready)
  if (missing.length) throw new Error(missing.map(item => `${item.name}：${item.reason}`).join('；'))
  mkdirSync(dirname(target), { recursive: true })
  const staging = mkdtempSync(join(dirname(target), '.prepare-'))
  try {
    const expected = expectedImage(input.programRoot, input.arch)
    hooks.onProgress?.({ stage: 'resources', message: '正在准备包含通用适配器与依赖的标准 DSH 镜像' })
    const imageArchive = 'images/dsh-runtime.tar'
    mkdirSync(join(staging, 'images'), { recursive: true })
    let info
    const existingArchive = input.imageArchive ?? (!input.localImageId && existsSync(join(target, imageArchive)) ? join(target, imageArchive) : undefined)
    if (existingArchive) {
      info = inspectImageArchive(existingArchive, expected?.tag, input.arch)
      assertStandaloneRuntimeRole(info.labels)
      await agentCommand('/bin/cp', ['--', existingArchive, join(staging, imageArchive)], { signal: hooks.signal })
    } else {
      if (input.arch !== (process.arch === 'arm64' ? 'arm64' : 'amd64')) console.error('提醒：准备资源的目标架构与宿主记录不同；继续使用所选镜像')
      info = input.localImageId ? inspectImage(input.localImageId)
        : (previous?.image ? findAvailableImage(previous.image) : undefined) ?? (expected ? findAvailableImage(expected) : undefined)
          ?? inspectImage(expected?.tag ?? previous?.image.id ?? previous?.image.tag ?? '')
      assertStandaloneRuntimeRole(info.labels)
      const problems = verifyImageInfo(info, { id: input.localImageId, arch: input.arch, fingerprint: expected?.fingerprint })
      if (problems.length) throw new Error(problems.join('；'))
      const reference = info.repoTags?.find(tag => tag === expected.tag) ?? info.repoTags?.[0] ?? info.id
      await agentCommand('docker', ['save', '-o', join(staging, imageArchive), reference], { signal: hooks.signal })
    }
    const problems = verifyImageInfo(info, { arch: input.arch, fingerprint: expected?.fingerprint })
    if (info.os !== 'linux') problems.push('标准镜像不是 Linux 镜像')
    if (problems.length) throw new Error(problems.join('；'))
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
