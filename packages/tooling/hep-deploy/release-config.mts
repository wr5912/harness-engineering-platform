import { dshSourceLockPath } from '../../host/hep-context/contracts/source-lock.ts'
import { createRequire } from 'node:module'
import { existsSync, readFileSync, realpathSync } from 'node:fs'
import { basename, dirname, join, relative, resolve } from 'node:path'
import { isSubpath } from './fsutil.mts'
import { expectedImage, findAvailableImage, inspectImageArchive, verifySharedRuntimeImage, type ImageInfo } from './image.mts'
import { sha256File, type Arch } from './manifest.mts'
import { defaultAgentResourcesDir, registeredAgentRuntime } from './agent/prepare.mts'
import { selectedRuntimeImage } from './runtime-image.mts'
import { verifyRuntimeBundle, type RuntimeBundleIdentity } from './runtime-bundle.mts'
import { validatePlatformEntryUrl } from '../../host/hep-context/contracts/platform-entry.ts'
import { deploymentEnvironment, sharedRuntimeDeploymentErrors } from './deployment-environment.mts'

export { deploymentRuntimeEnvironment } from './deployment-environment.mts'

function physicalPath(path: string): string {
  if (existsSync(path)) return realpathSync(path)
  return join(physicalPath(dirname(path)), basename(path))
}

export function assertAgentResourceLayout({ agent, platform }: ReturnType<typeof releasePlan>) {
  const dir = physicalPath(agent.resourcesDir), assets = physicalPath(platform.assetsDir)
  const archive = physicalPath(platform.imageArchive)
  if (dir === assets || isSubpath(dir, assets) || isSubpath(assets, dir)) {
    throw new Error('agent.resourcesDir 与平台 assetsDir 重叠，请配置独立资源目录。')
  }
  const agentArchive = physicalPath(agent.imageArchive)
  if (archive !== agentArchive && (dir === archive || isSubpath(dir, archive))) {
    throw new Error('共享标准镜像归档须位于独立资源替换目录之外，或使用该目录中的标准归档路径。')
  }
}

export function assertPlatformResourceLayout({ platform }: ReturnType<typeof releasePlan>) {
  const assets = physicalPath(platform.assetsDir), archive = physicalPath(platform.imageArchive)
  if (assets === archive || isSubpath(assets, archive)) throw new Error('平台镜像归档位于即将替换的 assetsDir 中，请将归档移到平台资源目录之外。')
}

type ExpectedImage = ReturnType<typeof expectedImage>

function readArchive(archive: string, arch: Arch, tag: string, strict: boolean, warnings: string[]) {
  if (!existsSync(archive)) return
  try { return inspectImageArchive(archive, tag, arch) }
  catch (cause) {
    const message = '镜像归档信息无法读取：' + (cause as Error).message
    if (strict) throw new Error('正式候选：' + message, { cause })
    warnings.push(message)
  }
}

function planImage(arch: Arch, expected: ExpectedImage, image?: ImageInfo) {
  return { ...(image ? { id: image.id, tag: image.repoTags?.find(tag => !tag.startsWith('hep-runtime-')),
    fingerprint: image.labels?.['org.harness-engineering-platform.dsh.image-build-fingerprint'] } : expected), arch }
}

function assertCandidateImage(arch: Arch, expected: ExpectedImage, image: ImageInfo | undefined, id?: string) {
  if (!image) throw new Error('正式候选缺少共享标准 Runtime 镜像：linux/' + arch + '，期望指纹 ' + expected.fingerprint)
  const problems = verifySharedRuntimeImage(image, { arch, id, fingerprint: expected.fingerprint })
  if (problems.length) throw new Error('正式候选标准 Runtime：' + problems.join('；'))
}

function agentSettings(dataRoot: string, config: { resourcesDir: string; mode?: unknown; platformUrl?: unknown },
  locate: (ref: string) => string) {
  const resourcesDir = locate(config.resourcesDir)
  const mode = config.mode ?? 'online'
  if (mode !== 'online' && mode !== 'offline') throw Error('独立包模式须为 online 或 offline')
  const target = config.platformUrl
  if (target !== undefined && typeof target !== 'string') throw Error('agent.platformUrl 须为目标平台入口 URL')
  const platformUrl = target === undefined ? undefined : validatePlatformEntryUrl(dataRoot, target)
  return { resourcesDir, mode, platformUrl }
}

function developmentRuntime(programRoot: string, dataRoot: string, environment: string, arch: Arch, platformArchive: string,
  strictImage: boolean, warnings: string[]) {
  const expected = expectedImage(programRoot, arch)
  const archived = readArchive(platformArchive, arch, expected.tag, strictImage, warnings)
  const local = () => {
    const registered = selectedRuntimeImage(dataRoot, environment)
    const selectedImage = registered?.arch === arch ? findAvailableImage({ ...registered, arch }) : undefined
    return selectedImage && !verifySharedRuntimeImage(selectedImage, { arch, fingerprint: expected.fingerprint }).length
      ? selectedImage : findAvailableImage({ ...expected, arch })
  }
  const shared = archived ?? local()
  const image = planImage(arch, expected, shared)
  if (strictImage) assertCandidateImage(arch, expected, shared)
  else if (shared) warnings.push(...verifySharedRuntimeImage(shared, { arch, fingerprint: expected.fingerprint }))
  else warnings.push('共享标准 Runtime 尚未准备：' + expected.tag)

  return image
}

/** 部署控制面只保存引用；沿用原生模型、接入和 HOME 配置，不复制连接值。 */
function deploymentConfig(programRoot: string, dataRoot: string, environment: string) {
  const yaml = createRequire(join(programRoot, 'packages/tooling/hep-deploy/platform-support/plugin/package.json'))('js-yaml')
  const configPath = join(dataRoot, 'config/deployment.yaml')
  const config = yaml.load(readFileSync(configPath, 'utf8'))
  const errors = sharedRuntimeDeploymentErrors(config)
  if (errors.length) throw new Error(errors.join('；'))
  const selected = config?.environments?.[environment]
  if (!selected) throw Error(`部署环境不存在：${environment}`)
  if (!['amd64', 'arm64'].includes(selected.arch)) throw Error('部署架构须为 amd64 或 arm64')
  return { config, configPath, selected, arch: selected.arch as Arch }
}

export function releaseArchitecture(programRoot: string, dataRoot: string, environment: string): Arch {
  return deploymentConfig(programRoot, dataRoot, environment).arch
}

export function releasePlan(programRoot: string, dataRoot: string, environment: string,
  { strictImage = false, registeredAgent = false, runtimeBundle, lockedImage, inspectArchive }:
    { strictImage?: boolean; registeredAgent?: boolean; runtimeBundle?: string;
      lockedImage?: RuntimeBundleIdentity; inspectArchive?: typeof inspectImageArchive } = {}) {
  const { config, configPath, selected, arch } = deploymentConfig(programRoot, dataRoot, environment)
  const warnings: string[] = []
  if (config?.schemaVersion !== 1) warnings.push(`部署配置版本为 ${config?.schemaVersion ?? '未声明'}；继续读取环境 ${environment}`)
  const roots: Record<string, string> = { program: programRoot, data: dataRoot, home: join(programRoot, '../platform-manager-dsh-home') }
  const locate = (ref: string): string => {
    const match = /^(program|data|home):(.+)$/.exec(ref ?? '')
    if (!match) throw Error(`配置引用须使用 program:、data: 或 home:：${ref}`)
    return resolve(roots[match[1]], match[2])
  }
  const references = Object.entries(selected.references ?? {}).map(([name, ref]) => {
    try { return { name, ref, sha256: sha256File(locate(ref as string)) } }
    catch (error) { warnings.push(`引用摘要无法读取 ${name}：${error instanceof Error ? error.message : error}`); return { name, ref } }
  })
  const platform = { assetsDir: locate(selected.platform.assetsDir), imageArchive: locate(selected.platform.imageArchive),
    ...(selected.platform.python ? { python: selected.platform.python as string } : {}) }
  const { resourcesDir, mode, platformUrl } = agentSettings(dataRoot, selected.agent, locate)
  let runtimeSha256: string | undefined
  try { runtimeSha256 = sha256File(dshSourceLockPath(programRoot)) }
  catch (error) { warnings.push(`Runtime 来源摘要无法读取：${error instanceof Error ? error.message : error}`) }
  const runtime = { ref: 'program:packages/runtime/hep-business-runtime/adapter/source.lock.json', sha256: runtimeSha256 }
  const deployment = { path: relative(join(programRoot, '..'), configPath), sha256: sha256File(configPath), references }
  if (registeredAgent) {
    const { selected: registered, original } = registeredAgentRuntime(dataRoot)
    const image = { id: registered.id, tag: registered.tag, arch: registered.arch, fingerprint: registered.fingerprint, archiveSha256: original.sha256 }
    return { environment, arch: image.arch, platform,
      agent: { mode, resourcesDir: defaultAgentResourcesDir({ programRoot, arch: image.arch }), platformUrl, imageArchive: original.path },
      warnings, image, runtime, config: deployment }
  }
  if (runtimeBundle) {
    const { archive, image } = verifyRuntimeBundle(programRoot, arch, runtimeBundle, lockedImage, inspectArchive)
    return { environment, arch, warnings, image, runtime, config: deployment,
      platform: { ...platform, imageArchive: archive }, agent: { resourcesDir, mode, platformUrl, imageArchive: archive } }
  }
  if (lockedImage) throw Error('缺少锁定的 Runtime 原件；请运行 hep-lab runtime import')
  const image = developmentRuntime(programRoot, dataRoot, environment, arch, platform.imageArchive, strictImage, warnings)
  const agent = { mode, resourcesDir, imageArchive: platform.imageArchive, ...(platformUrl === undefined ? {} : { platformUrl }) }
  return { environment, arch, platform, agent, warnings, image, runtime, config: deployment }

}

/** 构建子进程只获得当前数据根指定的下载源。 */
export function deploymentBuildEnvironment(dataRoot: string): Record<string, string> {
  const choices = deploymentEnvironment(dataRoot, 'buildEnvironment')
  return Object.fromEntries(['HEP_APT_MIRROR', 'HEP_NPM_REGISTRY', 'HEP_PIP_INDEX_URL']
    .filter(name => choices[name]).map(name => [name, choices[name]]))
}
