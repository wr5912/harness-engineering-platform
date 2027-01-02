import { basename, join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { existsSync, renameSync, rmSync } from 'node:fs'
import { run } from './fsutil.mts'
import { inspectImageArchive } from './image-archive.mts'
import type { Arch } from './manifest.mts'
import { runtimeRoleLabel } from '../../runtime/hep-business-runtime/adapter/runtime-role.mts'

export interface ImageInfo {
  id: string
  arch?: string
  os?: string
  labels?: Record<string, string>
  repoTags?: string[]
  repoDigests?: string[]
  size?: number
  created?: string
}

export function dockerAvailable(): boolean {
  try {
    run('docker', ['version', '--format', '{{.Server.Arch}}'], { timeout: 20_000 })
    return true
  } catch {
    return false
  }
}

export function inspectImage(target: string): ImageInfo {
  const output = run('docker', ['image', 'inspect', target])
  const values = JSON.parse(output) as Array<{
    Id: string
    Size?: number
    Created?: string
    Architecture?: string
    Os?: string
    Config?: { Labels?: Record<string, string> }
    RepoTags?: string[]
    RepoDigests?: string[]
  }>
  if (!Array.isArray(values) || values.length !== 1) throw new Error(`无法唯一定位镜像：${target}`)
  const value = values[0]
  return {
    id: value.Id,
    size: value.Size,
    created: value.Created,
    arch: value.Architecture,
    os: value.Os,
    labels: value.Config?.Labels ?? {},
    repoTags: value.RepoTags ?? [],
    ...(value.RepoDigests?.length ? { repoDigests: value.RepoDigests } : {}),
  }
}

export function expectedImage(programRoot: string, arch: Arch, env: NodeJS.ProcessEnv = process.env, sourceLock?: string): { tag: string; fingerprint: string } {
  const script = join(programRoot, 'packages/runtime/hep-business-runtime/adapter', 'image-identity.mts')
  const node = env.HEP_NODE || env.HARNESS_NODE || process.execPath
  const args = [script, '--image-identity-for', `linux/${arch}`]
  if (sourceLock !== undefined) args.push('--lock-stdin')
  return JSON.parse(run(node, args, { env, input: sourceLock }))
}

export function imageSourceWarnings(programRoot: string, arch: Arch, image: { tag?: string; fingerprint?: string; arch?: Arch }, env: NodeJS.ProcessEnv = process.env): string[] {
  try {
    const expected = expectedImage(programRoot, arch, env)
    if (image.arch && image.arch !== arch) return [`标准 Runtime 归档架构 ${image.arch} 与源码目标 ${arch} 不一致`]
    return image.fingerprint === expected.fingerprint ? []
      : [`标准 Runtime 与当前源码构建输入不同：源码标签 ${expected.tag}、指纹 ${expected.fingerprint}；实际镜像标签 ${image.tag || '缺失'}、指纹 ${image.fingerprint || '缺失'}`]
  } catch (error) { return [`当前镜像来源不可读取：${error instanceof Error ? error.message : String(error)}`] }
}

export { inspectImageArchive } from './image-archive.mts'

export function verifiedImageArchive(archive: string, expected: { tag?: string; id?: string; arch?: Arch; fingerprint?: string }) {
  const archived = inspectImageArchive(archive, expected.tag, expected.arch)
  const problems = verifyImageInfo(archived, expected)
  if (problems.length) throw Error('镜像归档与所选镜像不一致：' + problems.join('；'))
  return archived
}

export function verifySavedImage(archive: string, info: ImageInfo) {
  return verifiedImageArchive(archive, { id: info.id, arch: info.arch as Arch,
    fingerprint: info.labels?.['org.harness-engineering-platform.dsh.image-build-fingerprint'] })
}

export function saveImage(target: string, archive: string): ImageInfo {
  const info = inspectImage(target)
  if (!/^sha256:[a-f0-9]{64}$/.test(target) || target !== info.id) throw Error('保存镜像必须指定已核对的完整 Image ID')
  const partial = archive + '.' + randomUUID() + '.partial'
  try {
    run('docker', ['save', '-o', partial, info.id], { timeout: 0 })
    if (!existsSync(partial)) throw new Error(`docker save 未生成镜像归档：${archive}`)
    verifySavedImage(partial, info)
    renameSync(partial, archive)
    return info
  } finally { rmSync(partial, { force: true }) }
}

export function loadImageArchive(archive: string, expected: { tag?: string; id?: string; arch?: Arch; fingerprint?: string }): ImageInfo {
  const original = verifiedImageArchive(archive, expected)
  return loadVerifiedArchive(archive, original, expected)
}

export function installImageArchive(archive: string, expected: Parameters<typeof verifiedImageArchive>[1], probe?: (id: string) => void) {
  const original = verifiedImageArchive(archive, expected)
  const cached = findAvailableImage({ ...expected, id: original.id })
  if (cached && !verifyImageInfo(cached, { ...expected, id: original.id }).length) {
    try {
      probe?.(cached.id)
      return { existing: cached, info: cached }
    } catch { console.warn('本机镜像未通过运行探测，尝试从已核验的同一归档恢复。') }
  }
  const info = loadVerifiedArchive(archive, original, expected)
  probe?.(info.id)
  return { existing: undefined, info }
}

function loadVerifiedArchive(archive: string, original: ImageInfo, expected: Parameters<typeof verifiedImageArchive>[1]) {
  const output = run('docker', ['load', '-i', archive], { timeout: 0 })
  const targets = [...output.matchAll(/^Loaded image(?: ID)?:\s*(.+)\s*$/gm)].map(match => match[1].trim())
  const loaded = new Map(targets.map(target => {
    const info = inspectImage(target)
    return [info.id, info] as const
  }))
  let info: ImageInfo | undefined
  for (const target of [expected.id, expected.tag].filter(Boolean) as string[]) {
    try { const candidate = inspectImage(target); if (loaded.has(candidate.id)) { info = candidate; break } }
    catch { /* 清单中的旧名称不影响本次实际导入。 */ }
  }
  if (!info) info = loaded.get(original.id)
  if (!info) throw new Error('docker load 未返回可读取的镜像身份')
  if (info.id !== original.id || loaded.size !== 1) {
    throw Error(`镜像归档与实际加载身份不符，归档为 ${original.id}，Docker 返回 ${[...loaded.keys()].join('、')}`)
  }
  return info
}

/** 按清单中的实际候选名称复用已有镜像，来源差异只作为诊断。 */
export function findAvailableImage(expected: { tag?: string; id?: string; arch?: Arch; fingerprint?: string }): ImageInfo | undefined {
  for (const target of [expected.id, expected.tag].filter(Boolean) as string[]) {
    try {
      const info = inspectImage(target)
      for (const warning of verifyImageInfo(info, expected)) console.warn(`image warning: ${warning}`)
      return info
    } catch { /* 实际镜像不存在时尝试同一清单的另一个名称。 */ }
  }
  return undefined
}

export function expectedArch(arch: Arch): string {
  return arch === 'arm64' ? 'arm64' : 'amd64'
}

export function verifyImageInfo(info: ImageInfo, expected: { id?: string; arch?: Arch; fingerprint?: string }): string[] {
  const problems: string[] = []
  if (!/^sha256:[0-9a-f]{64}$/.test(info.id)) problems.push(`镜像不可变 ID 无效：期望 sha256: 加 64 位小写十六进制，实际 ${info.id || '缺失'}`)
  if (expected.id && info.id !== expected.id) problems.push(`镜像 ID 不符：期望 ${expected.id}，实际 ${info.id}`)
  if (expected.arch && info.os !== 'linux') problems.push(`镜像系统不符：期望 linux，实际 ${info.os ?? '未知'}`)
  if (expected.arch && info.arch !== expectedArch(expected.arch)) problems.push(`镜像架构不符：期望 ${expected.arch}，实际 ${info.arch ?? '未知'}`)
  if (expected.fingerprint) {
    const actual = info.labels?.['org.harness-engineering-platform.dsh.image-build-fingerprint']
    if (actual !== expected.fingerprint) {
      const legacy = info.labels?.['org.ai-agent-harness.dsh.image-build-fingerprint']
      problems.push(`镜像构建指纹不符：标签 org.harness-engineering-platform.dsh.image-build-fingerprint，期望 ${expected.fingerprint}，实际 ${actual ?? '缺失'}${!actual && legacy ? `；旧版标签 org.ai-agent-harness.dsh.image-build-fingerprint=${legacy}` : ''}`)
    }
  }
  return problems
}

/** 新的默认镜像和交付使用共享配方，历史镜像的用途标签可供回读。 */
export function verifySharedRuntimeImage(info: ImageInfo, expected: { id?: string; arch: Arch; fingerprint?: string }): string[] {
  const problems = verifyImageInfo(info, expected)
  if (Object.hasOwn(info.labels ?? {}, runtimeRoleLabel)) {
    problems.push('须使用共享标准 Runtime 镜像，发现历史用途标签 ' + (info.labels?.[runtimeRoleLabel] || '空值'))
  }
  return problems
}

export function imageArchiveName(tag: string | undefined, archive: string): string {
  return tag ? `${tag.replace(/[^A-Za-z0-9_.-]+/g, '_')}.tar` : basename(archive)
}
