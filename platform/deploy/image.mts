import { basename, join } from 'node:path'
import { existsSync } from 'node:fs'
import { run } from './fsutil.mts'
import { sha256Text } from './manifest.mts'
import type { Arch } from './manifest.mts'
import { assertStandaloneRuntimeRole, type RuntimeRole } from '../../runtime/adapters/dsh-container/runtime-role.mts'

export interface ImageInfo {
  id: string
  arch?: string
  os?: string
  labels?: Record<string, string>
  repoTags?: string[]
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
  }
}

export function expectedImage(programRoot: string, arch: Arch, env: NodeJS.ProcessEnv = process.env, role: RuntimeRole = 'standalone'): { tag: string; fingerprint: string } {
  const script = join(programRoot, 'runtime', 'adapters', 'dsh-container', 'image-identity.mts')
  const node = env.HEP_NODE || env.HARNESS_NODE || process.execPath
  const args = [script, '--image-identity-for', `linux/${arch}`]
  if (role !== 'standalone') args.push('--runtime-role', role)
  return JSON.parse(run(node, args, { env }))
}

export function imageSourceWarnings(programRoot: string, arch: Arch, image: { tag?: string; fingerprint?: string; role?: RuntimeRole }, env: NodeJS.ProcessEnv = process.env): string[] {
  try {
    const expected = expectedImage(programRoot, arch, env, image.role)
    return image.tag === expected.tag && image.fingerprint === expected.fingerprint ? []
      : [`标准 Runtime 与当前源码构建输入不同：源码标签 ${expected.tag}、指纹 ${expected.fingerprint}；实际镜像标签 ${image.tag || '缺失'}、指纹 ${image.fingerprint || '缺失'}`]
  } catch (error) { return [`当前镜像来源不可读取：${error instanceof Error ? error.message : String(error)}`] }
}

export function inspectImageArchive(archive: string, tag = '', arch?: Arch): ImageInfo {
  const archiveMembers = new Set(run('tar', ['-tf', archive]).split('\n'))
  const readBlob = (digest: string): any => {
    const body = run('tar', ['-xOf', archive, `blobs/sha256/${digest.slice(7)}`])
    const actual = `sha256:${sha256Text(body)}`
    if (actual !== digest) console.warn(`image warning: 镜像归档 ${archive} 的 OCI 清单摘要不同：登记 ${digest}，实际 ${actual}`)
    return JSON.parse(body)
  }
  const referenceDigest = /@(sha256:[0-9a-f]{64})$/.exec(tag)?.[1]
  const ociOnly = archiveMembers.has('index.json') && !archiveMembers.has('manifest.json')
  if (referenceDigest || ociOnly) {
    if (!archiveMembers.has('index.json')) console.warn(`image warning: 镜像归档没有 ${tag} 的 OCI 来源记录，读取实际镜像`)
    else try {
      const content = run('tar', ['-xOf', archive, 'index.json']), index = JSON.parse(content)
      const indexDigest = `sha256:${sha256Text(content)}`
      const rootDigest = referenceDigest && (indexDigest === referenceDigest || index.manifests?.some((entry: any) => entry.digest === referenceDigest)) ? referenceDigest
        : index.manifests?.length === 1 ? index.manifests[0].digest : indexDigest
      const root = rootDigest === indexDigest ? index : readBlob(rootDigest)
      if (referenceDigest && rootDigest !== referenceDigest) console.warn(`image warning: OCI 来源记录与 ${tag} 不同，读取实际索引 ${rootDigest}`)
      const matches: Array<{ architecture?: string; os?: string; config?: { Labels?: Record<string, string> } }> = []
      const visit = (image: any) => {
        if (image.config?.digest) {
          const config = readBlob(image.config.digest)
          for (const layer of image.layers ?? []) if (!/^sha256:[0-9a-f]{64}$/.test(layer.digest) || !archiveMembers.has(`blobs/sha256/${layer.digest.slice(7)}`)) console.warn(`image warning: 镜像归档未登记完整镜像层：${layer.digest}`)
          matches.push(config)
        } else for (const child of image.manifests ?? []) {
          if (!archiveMembers.has(`blobs/sha256/${String(child.digest).slice(7)}`)) { console.warn(`image warning: OCI 子清单缺失：${child.digest}`); continue }
          visit(readBlob(child.digest))
        }
      }
      visit(root)
      if (matches.length) {
        if (matches.length !== 1) console.warn(`image warning: OCI 索引包含 ${matches.length} 个候选，使用首个实际配置`)
        const config = matches.find(value => !arch || value.architecture === arch && value.os === 'linux') ?? matches[0]
        return { id: rootDigest, arch: config.architecture, os: config.os, labels: config.config?.Labels ?? {}, repoTags: [] }
      }
      console.warn(`image warning: OCI 索引没有 linux/${arch ?? '目标'} 配置，读取归档实际镜像`)
    } catch (error) { console.warn(`image warning: OCI 来源记录不可读取，继续读取归档实际镜像：${error instanceof Error ? error.message : String(error)}`) }
  }
  if (ociOnly) throw new Error(`OCI 镜像归档没有可读取的镜像配置：${archive}`)
  const manifest = JSON.parse(run('tar', ['-xOf', archive, 'manifest.json'])) as Array<{
    Config: string
    RepoTags?: string[]
  }>
  const tagged = Array.isArray(manifest) ? manifest.filter(entry => entry.RepoTags?.includes(tag)) : []
  const configuration = (entry: { Config: string }) => {
    return JSON.parse(run('tar', ['-xOf', archive, entry.Config])) as { architecture?: string; os?: string }
  }
  const candidates = tagged.length ? tagged : Array.isArray(manifest) ? manifest : []
  const matching = arch ? candidates.filter(entry => { const value = configuration(entry); return value.architecture === arch && value.os === 'linux' }) : candidates
  const entries = matching.length ? matching : candidates
  if (tag && !tagged.length) console.warn(`image warning: 归档标签与 ${tag} 不同，使用归档实际镜像`)
  if (entries.length !== 1) {
    if (!entries.length) throw new Error(`镜像归档没有可读取的镜像配置：${archive}`)
    console.warn(`image warning: 镜像归档包含 ${entries.length} 个候选，使用首个实际镜像`)
  }
  const configPath = entries[0].Config
  const match = /^(?:blobs\/sha256\/)?([0-9a-f]{64})(?:\.json)?$/.exec(configPath)
  const content = run('tar', ['-xOf', archive, configPath])
  const actualDigest = sha256Text(content)
  if (match && actualDigest !== match[1]) console.warn(`image warning: 镜像配置登记摘要 sha256:${match[1]} 与实际 sha256:${actualDigest} 不同`)
  const config = JSON.parse(content) as {
    architecture?: string
    os?: string
    config?: { Labels?: Record<string, string> }
  }
  let id = `sha256:${actualDigest}`
  if (archiveMembers.has('index.json')) try {
    const index = JSON.parse(run('tar', ['-xOf', archive, 'index.json'])) as {
      manifests?: Array<{ digest: string }>
    }
    const matches = (index.manifests ?? []).filter(entry => {
      const image = readBlob(entry.digest)
      return image.config?.digest === id || image.manifests?.some((child: any) => {
        const platform = child.platform
        if (platform?.os && platform.os !== config.os || platform?.architecture && platform.architecture !== config.architecture) return false
        return readBlob(child.digest).config?.digest === id
      })
    })
    if (matches.length !== 1) console.warn(`image warning: OCI 索引与配置 ${id} 的登记关系不同，读取实际配置身份`)
    if (matches.length) id = matches[0].digest
  } catch (error) { console.warn(`image warning: OCI 来源登记不可读取，使用实际配置身份 ${id}：${error instanceof Error ? error.message : String(error)}`) }
  return {
    id,
    arch: config.architecture,
    os: config.os,
    labels: config.config?.Labels ?? {},
    repoTags: entries[0].RepoTags,
  }
}

export function saveImage(target: string, archive: string): ImageInfo {
  const info = inspectImage(target)
  run('docker', ['save', '-o', archive, target], { timeout: 0 })
  if (!existsSync(archive)) throw new Error(`docker save 未生成镜像归档：${archive}`)
  return info
}

export function loadImage(archive: string): string {
  return run('docker', ['load', '-i', archive], { timeout: 0 })
}

export function loadImageArchive(archive: string, expected: { tag?: string; id?: string; arch?: Arch; fingerprint?: string }): ImageInfo {
  const output = loadImage(archive)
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
  if (!info) info = [...loaded.values()][0]
  if (!info) throw new Error('docker load 未返回可读取的镜像身份')
  if (loaded.size > 1) console.warn(`image warning: 本次导入 ${loaded.size} 个镜像，选用 ${info.id}`)
  const problems = verifyImageInfo(info, expected)
  for (const warning of problems) console.warn(`image warning: ${warning}`)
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

export function verifyStandaloneImageInfo(info: ImageInfo, expected: { id?: string; arch: Arch; fingerprint: string }): string[] {
  try { assertStandaloneRuntimeRole(info.labels) }
  catch (error) { return [(error as Error).message] }
  return verifyImageInfo(info, expected)
}

export function imageArchiveName(tag: string | undefined, archive: string): string {
  return tag ? `${tag.replace(/[^A-Za-z0-9_.-]+/g, '_')}.tar` : basename(archive)
}
