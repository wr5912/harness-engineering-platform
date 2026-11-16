import { basename, join } from 'node:path'
import { existsSync } from 'node:fs'
import { run } from './fsutil.mts'
import { sha256Text } from './manifest.mts'
import type { Arch } from './manifest.mts'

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

export function expectedImage(programRoot: string, arch: Arch, env: NodeJS.ProcessEnv = process.env): { tag: string; fingerprint: string } {
  const script = join(programRoot, 'runtime', 'adapters', 'dsh-container', 'source_contract.py')
  return JSON.parse(run(env.HEP_PYTHON || env.HARNESS_PYTHON || '/usr/bin/python3.10', [script, '--image-identity-for', `linux/${arch}`], { env }))
}

export function assertImageSource(programRoot: string, arch: Arch, image: { tag?: string; fingerprint?: string }, env: NodeJS.ProcessEnv = process.env): void {
  const expected = expectedImage(programRoot, arch, env)
  if (image.tag !== expected.tag || image.fingerprint !== expected.fingerprint) {
    throw new Error(`标准 Runtime 与安装后的构建输入不一致：期望标签 ${expected.tag}、指纹 ${expected.fingerprint}；安装清单标签 ${image.tag || '缺失'}、指纹 ${image.fingerprint || '缺失'}。请用相同构建输入重新打包平台与标准镜像`)
  }
}

export function inspectImageArchive(archive: string, tag: string, arch?: Arch): ImageInfo {
  const archiveMembers = new Set(run('tar', ['-tf', archive]).split('\n'))
  const readBlob = (digest: string): any => {
    if (!/^sha256:[0-9a-f]{64}$/.test(digest)) throw new Error(`镜像归档 ${archive} 的 OCI 清单摘要格式无效：${digest}`)
    const body = run('tar', ['-xOf', archive, `blobs/sha256/${digest.slice(7)}`])
    const actual = `sha256:${sha256Text(body)}`
    if (actual !== digest) throw new Error(`镜像归档 ${archive} 的 OCI 清单摘要不符：期望 ${digest}，实际 ${actual}`)
    return JSON.parse(body)
  }
  const referenceDigest = /@(sha256:[0-9a-f]{64})$/.exec(tag)?.[1]
  if (referenceDigest) {
    if (!archiveMembers.has('index.json')) throw new Error(`镜像归档 ${archive} 无法证明固定基础镜像 ${tag}；需要保留原始 OCI 索引和目标架构内容的归档`)
    const content = run('tar', ['-xOf', archive, 'index.json']), index = JSON.parse(content)
    const root = `sha256:${sha256Text(content)}` === referenceDigest ? index
      : index.manifests?.some((entry: any) => entry.digest === referenceDigest) ? readBlob(referenceDigest) : undefined
    if (!root) throw new Error(`镜像归档 ${archive} 的 OCI 索引无法唯一定位固定镜像 ${tag}`)
    const matches: Array<{ architecture?: string; os?: string; config?: { Labels?: Record<string, string> } }> = []
    const visit = (image: any) => {
      if (image.config?.digest) {
        const config = readBlob(image.config.digest)
        if (!arch || config.os === 'linux' && config.architecture === arch) {
          for (const layer of image.layers ?? []) if (!/^sha256:[0-9a-f]{64}$/.test(layer.digest) || !archiveMembers.has(`blobs/sha256/${layer.digest.slice(7)}`)) throw new Error(`镜像归档 ${archive} 缺少目标平台的完整镜像层：${layer.digest}`)
          matches.push(config)
        }
      } else for (const child of image.manifests ?? []) {
        if (arch && (child.platform?.os && child.platform.os !== 'linux' || child.platform?.architecture && child.platform.architecture !== arch)) continue
        if (!archiveMembers.has(`blobs/sha256/${String(child.digest).slice(7)}`)) throw new Error(`镜像归档 ${archive} 的 linux/${arch ?? '目标'} 平台不完整：缺少 OCI 清单 ${child.digest}`)
        visit(readBlob(child.digest))
      }
    }
    visit(root)
    if (matches.length !== 1) throw new Error(`镜像归档 ${archive} 的 linux/${arch ?? '目标'} 平台不符：期望唯一配置，实际匹配 ${matches.length} 项`)
    const config = matches[0]
    return { id: referenceDigest, arch: config.architecture, os: config.os, labels: config.config?.Labels ?? {}, repoTags: [] }
  }
  const manifest = JSON.parse(run('tar', ['-xOf', archive, 'manifest.json'])) as Array<{
    Config: string
    RepoTags?: string[]
  }>
  const tagged = Array.isArray(manifest) ? manifest.filter(entry => entry.RepoTags?.includes(tag)) : []
  const configuration = (entry: { Config: string }) => {
    if (!/^(?:blobs\/sha256\/)?[0-9a-f]{64}(?:\.json)?$/.test(entry.Config)) throw new Error(`镜像归档 ${archive} 的配置路径无效：${entry.Config}`)
    return JSON.parse(run('tar', ['-xOf', archive, entry.Config])) as { architecture?: string; os?: string }
  }
  const entries = arch ? tagged.filter(entry => { const value = configuration(entry); return value.architecture === arch && value.os === 'linux' }) : tagged
  if (entries.length !== 1) {
    const actual = Array.isArray(manifest) ? manifest.flatMap(entry => entry.RepoTags ?? []) : []
    throw new Error(`镜像归档 ${archive} 的标准标签${arch ? `及 linux/${arch} 平台` : ''}不符：期望 ${tag} 唯一匹配，实际匹配 ${entries.length} 项，归档标签 ${actual.length ? actual.join(', ') : '缺失'}；请使用当前版本的标准 Runtime 镜像重新准备安装资源`)
  }
  const configPath = entries[0].Config
  const match = /^(?:blobs\/sha256\/)?([0-9a-f]{64})(?:\.json)?$/.exec(configPath)
  if (!match) throw new Error(`镜像归档 ${archive} 的配置路径无效：期望 <64位摘要>.json 或 blobs/sha256/<64位摘要>，实际 ${configPath}`)
  const content = run('tar', ['-xOf', archive, configPath])
  const actualDigest = sha256Text(content)
  if (actualDigest !== match[1]) throw new Error(`镜像归档 ${archive} 的配置 ${configPath} 摘要不符：期望 sha256:${match[1]}，实际 sha256:${actualDigest}；请重新导出未损坏的标准镜像归档`)
  const config = JSON.parse(content) as {
    architecture?: string
    os?: string
    config?: { Labels?: Record<string, string> }
  }
  let id = `sha256:${match[1]}`
  if (archiveMembers.has('index.json')) {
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
    if (matches.length !== 1) throw new Error(`镜像归档 ${archive} 的 OCI 索引无法唯一定位标准镜像：期望配置 ${id} 唯一匹配，实际匹配 ${matches.length} 项`)
    id = matches[0].digest
  }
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

export function loadVerifiedImage(archive: string, expected: { tag?: string; id?: string; arch?: Arch; fingerprint?: string }): ImageInfo {
  const output = loadImage(archive)
  const targets = [...output.matchAll(/^Loaded image(?: ID)?:\s*(.+)\s*$/gm)].map(match => match[1].trim())
  const loaded = new Map(targets.map(target => {
    const info = inspectImage(target)
    return [info.id, info] as const
  }))
  const target = expected.tag || expected.id
  const info = target ? inspectImage(target) : loaded.size === 1 ? [...loaded.values()][0] : undefined
  if (!info) throw new Error(`镜像归档包含 ${loaded.size} 个可定位镜像；请指定 --image-tag 或 --image-id 后重新打包`)
  if (!loaded.has(info.id)) throw new Error('指定镜像不属于本次导入的归档')
  const problems = verifyImageInfo(info, expected)
  if (problems.length) throw new Error(`导入镜像校验失败：\n${problems.join('\n')}`)
  return info
}

/**
 * Reuse an already imported standard Runtime image when its immutable identity
 * matches the package. Exported agents share this image across installations;
 * no image rebuild or archive import is needed for the next agent.
 */
export function findVerifiedImage(expected: { tag?: string; id?: string; arch?: Arch; fingerprint?: string }): ImageInfo | undefined {
  const target = expected.tag || expected.id
  if (!target) return undefined
  try {
    const info = inspectImage(target)
    return verifyImageInfo(info, expected).length ? undefined : info
  } catch {
    return undefined
  }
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
      problems.push(`镜像构建指纹不符：标签 org.harness-engineering-platform.dsh.image-build-fingerprint，期望 ${expected.fingerprint}，实际 ${actual ?? '缺失'}${!actual && legacy ? `；检测到旧版标签 org.ai-agent-harness.dsh.image-build-fingerprint=${legacy}，旧镜像禁止启动，请导入当前标准 Runtime` : ''}`)
    }
  }
  return problems
}

export function imageArchiveName(tag: string | undefined, archive: string): string {
  return tag ? `${tag.replace(/[^A-Za-z0-9_.-]+/g, '_')}.tar` : basename(archive)
}
