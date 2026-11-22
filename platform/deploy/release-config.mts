import { dshSourceLockPath } from '../../runtime/adapters/dsh-container/source-lock.mts'
import { createRequire } from 'node:module'
import { existsSync, readFileSync } from 'node:fs'
import { join, relative, resolve } from 'node:path'
import { expectedImage, findAvailableImage, inspectImageArchive, verifyImageInfo, type ImageInfo } from './image.mts'
import { sha256File } from './manifest.mts'
import { selectedRuntimeImage } from './runtime-image.mts'
import { readRuntimeRole, runtimeRoleLabel } from '../../runtime/adapters/dsh-container/runtime-role.mts'

/** 部署控制面只保存引用；沿用原生模型、接入和 HOME 配置，不复制连接值。 */
export function releasePlan(programRoot: string, dataRoot: string, environment: string) {
  const yaml = createRequire(join(programRoot, 'platform/plugin/package.json'))('js-yaml')
  const configPath = join(dataRoot, 'config/deployment.yaml')
  const config = yaml.load(readFileSync(configPath, 'utf8'))
  const selected = config?.environments?.[environment]
  if (!selected) throw Error(`部署环境不存在：${environment}`)
  const warnings: string[] = []
  if (config?.schemaVersion !== 1) warnings.push(`部署配置版本为 ${config?.schemaVersion ?? '未声明'}；继续读取环境 ${environment}`)
  if (!['amd64', 'arm64'].includes(selected.arch)) throw Error('部署架构须为 amd64 或 arm64')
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
  const platform = { assetsDir: locate(selected.platform.assetsDir), imageArchive: locate(selected.platform.imageArchive), ...(selected.platform.python ? { python: selected.platform.python as string } : {}) }
  const agent = { resourcesDir: locate(selected.agent.resourcesDir), mode: selected.agent.mode ?? 'online' }
  if (!['online', 'offline'].includes(agent.mode)) throw Error('独立包模式须为 online 或 offline')
  const configured = selectedRuntimeImage(dataRoot, environment)
  const configuredRole = configured && configured.arch === selected.arch ? configured.role : undefined
  let expected: { tag?: string; fingerprint?: string } = {}
  try { expected = expectedImage(programRoot, selected.arch, process.env, readRuntimeRole(configuredRole)) }
  catch (error) { warnings.push(`镜像来源信息无法读取：${error instanceof Error ? error.message : error}`) }
  let image: ImageInfo | undefined
  if (existsSync(platform.imageArchive)) {
    try {
      image = inspectImageArchive(platform.imageArchive, expected.tag, selected.arch)
    } catch (error) { warnings.push(`镜像归档信息无法读取：${error instanceof Error ? error.message : error}`) }
  }
  if (!image && configured) image = findAvailableImage({ ...configured, arch: selected.arch })
  const observedRole = image ? image.labels?.[runtimeRoleLabel] : configuredRole
  if (observedRole !== configuredRole) {
    try { expected = expectedImage(programRoot, selected.arch, process.env, readRuntimeRole(observedRole)) }
    catch (error) { warnings.push(`归档镜像来源信息无法读取：${error instanceof Error ? error.message : error}`) }
  }
  if (image) warnings.push(...verifyImageInfo(image, { arch: selected.arch, fingerprint: expected.fingerprint }))
  let runtimeSha256: string | undefined
  try { runtimeSha256 = sha256File(dshSourceLockPath(programRoot)) }
  catch (error) { warnings.push(`Runtime 来源摘要无法读取：${error instanceof Error ? error.message : error}`) }
  return {
    environment, arch: selected.arch, platform, agent, warnings,
    image: image ? { id: image.id, tag: image.repoTags?.find(tag => !tag.startsWith('hep-runtime-')), fingerprint: image.labels?.['org.harness-engineering-platform.dsh.image-build-fingerprint'], arch: image.arch ?? selected.arch, ...(observedRole ? { role: observedRole } : {}) }
      : { ...expected, arch: selected.arch },
    runtime: { ref: 'program:runtime/adapters/dsh-container/source.lock.json', sha256: runtimeSha256 },
    config: { path: relative(join(programRoot, '..'), configPath), sha256: sha256File(configPath), references },
  }
}


/** 公开运行参数只读取当前数据根的持久部署配置。 */
export function deploymentRuntimeEnvironment(dataRoot: string): Record<string, string> {
  const path = join(dataRoot, 'config/deployment.yaml')
  if (!existsSync(path)) return {}
  const yaml = createRequire(new URL('../plugin/package.json', import.meta.url))('js-yaml')
  const config = yaml.load(readFileSync(path, 'utf8'))
  if (config !== undefined && config !== null && (typeof config !== 'object' || Array.isArray(config))) throw new Error(`部署配置须为映射：${path}`)
  const value = config?.runtimeEnvironment === undefined ? {} : config.runtimeEnvironment
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.entries(value).some(([key, entry]) => !/^[A-Za-z_][A-Za-z0-9_]*$/.test(key) || typeof entry !== 'string' || entry.includes('\0'))) {
    throw new Error(`runtimeEnvironment 必须是环境变量名到字符串的映射：${path}`)
  }
  return value
}
