import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync } from 'node:fs'
import type { ImageInfo } from './image.mts'
import type { Arch } from './manifest.mts'

type Member = { offset: number; size: number }
type Descriptor = { digest: string; size: number; mediaType?: string; platform?: { architecture?: string; os?: string } }
type Source = { fd: number; files: Map<string, Member>; layers: Map<string, string> }
type Candidate = ImageInfo & { config: string; layers: string[] }
const sha = (bytes: Buffer) => 'sha256:' + createHash('sha256').update(bytes).digest('hex')
const digestPattern = /^sha256:[a-f0-9]{64}$/
function check(condition: unknown, reason: string): asserts condition {
  if (!condition) throw Error('镜像归档校验失败：' + reason)
}

function read(fd: number, offset: number, size: number) {
  const result = Buffer.allocUnsafe(size)
  for (let position = 0; position < size;) {
    const count = readSync(fd, result, position, size - position, offset + position)
    check(count, '成员被截断')
    position += count
  }
  return result
}

function field(header: Buffer, offset: number, length: number) {
  return header.toString('utf8', offset, offset + length).split('\0')[0]
}

function octal(header: Buffer, offset: number, length: number) {
  const text = field(header, offset, length).trim()
  check(/^[0-7]+$/.test(text), '无效 tar 数字字段')
  return parseInt(text, 8)
}

// 只接受 Docker save 和 OCI 的普通文件，固定打开的文件描述符，绝不解包到宿主目录。
function members(fd: number, length: number) {
  const files = new Map<string, Member>()
  let offset = 0
  while (offset < length) {
    const header = read(fd, offset, 512)
    if (header.every(byte => byte === 0)) {
      check(length - offset >= 1024 && length % 512 === 0, 'tar 尾部不完整')
      for (; offset < length; offset += 65536) {
        check(read(fd, offset, Math.min(length - offset, 65536)).every(byte => !byte), 'tar 结束后存在多余数据')
      }
      return files
    }
    const checksum = octal(header, 148, 8)
    header.fill(32, 148, 156)
    check(header.reduce((total, byte) => total + byte, 0) === checksum, 'tar 头校验和错误')
    const prefix = field(header, 345, 155)
    const name = ((prefix ? prefix + '/' : '') + field(header, 0, 100)).replace(/^\.\//, '')
    const size = octal(header, 124, 12)
    offset += 512
    check(offset + size <= length && !name.startsWith('/') && !name.split('/').includes('..'), '成员越界')
    if (header[156] !== 53) {
      check([0, 48].includes(header[156]) && name && !files.has(name), '成员类型或重名冲突 ' + name)
      files.set(name, { offset, size })
    }
    offset += Math.ceil(size / 512) * 512
  }
  throw Error('镜像归档缺少 tar 结束标记')
}

function blobPath(digest: string) {
  check(digestPattern.test(digest), '描述符摘要无效')
  return 'blobs/sha256/' + digest.slice(7)
}

function member(source: Source, path: string, descriptor?: Descriptor) {
  const data = source.files.get(path)
  check(data, '缺失 ' + path)
  if (descriptor) check(data.size === descriptor.size, '成员长度不符 ' + path)
  return data
}

function document(source: Source, path: string, descriptor?: Descriptor) {
  const file = member(source, path, descriptor)
  check(file.size <= 16 * 1024 * 1024, '元数据过大')
  const bytes = read(source.fd, file.offset, file.size)
  const digest = sha(bytes)
  if (descriptor) check(digest === descriptor.digest, '元数据摘要错误 ' + path)
  try { return { digest, value: JSON.parse(bytes.toString('utf8')) } }
  catch { throw Error('镜像归档元数据不是 JSON：' + path) }
}

// 同步 CLI 由独立 Node 流逐层计算压缩和展开摘要。子进程只读取继承的 fd 区间。
const streamHash = `
import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { pipeline } from 'node:stream/promises'
import { createGunzip, createZstdDecompress } from 'node:zlib'
const [start, size, compression] = process.argv.slice(1).map(Number)
const raw = createHash('sha256'), expanded = createHash('sha256')
const input = createReadStream(null, { fd: 3, start, end: start + size - 1, highWaterMark: 1024 * 1024 })
const filters = compression === 1 ? [createGunzip({ chunkSize: 262144 })] : compression === 2 ? [createZstdDecompress({ chunkSize: 262144 })] : []
await pipeline(input, async function* (chunks) { for await (const chunk of chunks) { raw.update(chunk); yield chunk } },
  ...filters, async chunks => { for await (const chunk of chunks) expanded.update(chunk) })
process.stdout.write(raw.digest('hex') + ' ' + expanded.digest('hex'))
`

function layer(source: Source, path: string, descriptor?: Descriptor) {
  const file = member(source, path, descriptor)
  check(file.size > 0, '镜像层为空')
  const magic = read(source.fd, file.offset, Math.min(file.size, 4)).toString('hex')
  const compression = magic.startsWith('1f8b') ? 1 : magic === '28b52ffd' ? 2 : 0
  const media = descriptor?.mediaType
  if (media) check(compression === (media.endsWith('gzip') ? 1 : media.endsWith('zstd') ? 2 : 0), '层压缩格式不符')
  if (!source.layers.has(path)) {
    let hashes: string
    try {
      hashes = execFileSync(process.execPath, ['--input-type=module', '-e', streamHash, String(file.offset), String(file.size), String(compression)],
        { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe', source.fd] })
    } catch { throw Error('镜像归档镜像层解压失败 ' + path) }
    const [raw, diff] = hashes.split(' ')
    check(!path.startsWith('blobs/') || path === 'blobs/sha256/' + raw, '镜像层摘要错误 ' + path)
    source.layers.set(path, 'sha256:' + diff)
  }
  return source.layers.get(path)!
}

function image(source: Source, id: string | undefined, path: string, paths: string[], config?: Descriptor, layers?: Descriptor[]): Candidate {
  const { digest, value } = document(source, path, config)
  check(path === blobPath(digest) || path === digest.slice(7) + '.json', '配置摘要错误')
  check(Array.isArray(paths), '缺少层清单')
  const diffs = value.rootfs?.diff_ids
  check(value.rootfs?.type === 'layers' && Array.isArray(diffs) && diffs.length === paths.length, '配置与镜像层数量不一致')
  paths.forEach((name, i) => {
    check(layer(source, name, layers?.[i]) === diffs[i], '镜像层 diff_id 不一致 ' + name)
  })
  return { id: id ?? digest, config: digest, layers: paths, arch: value.architecture, os: value.os, labels: value.config?.Labels ?? {} }
}

function ociImages(source: Source, descriptor: Descriptor, id: string, depth = 0): Candidate[] {
  check(depth <= 6, '嵌套索引过深')
  const { value } = document(source, blobPath(descriptor.digest), descriptor)
  check(value.schemaVersion === 2, '不支持的 OCI 清单')
  if (Array.isArray(value.manifests)) return value.manifests.flatMap((entry: Descriptor) => ociImages(source, entry, id, depth + 1))
  check(value.config?.digest && Array.isArray(value.layers), '缺少 OCI 配置或镜像层')
  const paths = value.layers.map((entry: Descriptor) => blobPath(entry.digest))
  const result = image(source, id, blobPath(value.config.digest), paths, value.config, value.layers)
  const platform = descriptor.platform
  if (platform) check(platform.os === result.os && platform.architecture === result.arch, 'OCI 平台与配置不符')
  return [result]
}

function candidates(source: Source) {
  const index = source.files.has('index.json') ? document(source, 'index.json').value : null
  if (index) check(index.schemaVersion === 2 && Array.isArray(index.manifests) && index.manifests.length, '无效 OCI 索引')
  const images: Candidate[] = index?.manifests.flatMap((entry: Descriptor) => ociImages(source, entry, entry.digest)) ?? []
  if (!source.files.has('manifest.json')) return images
  const entries = document(source, 'manifest.json').value
  check(Array.isArray(entries), '无效 Docker 清单')
  const docker = entries.map(entry => {
    const result = image(source, undefined, entry.Config, entry.Layers)
    const matching = images.filter(item => item.config === result.config && JSON.stringify(item.layers) === JSON.stringify(result.layers))
    check(!index || matching.length === 1, 'Docker 与 OCI 清单不一致')
    return { ...result, id: matching[0]?.id ?? result.id, repoTags: entry.RepoTags ?? [] }
  })
  return docker.length ? docker : images
}

export function inspectImageArchive(archive: string, tag = '', arch?: Arch): ImageInfo {
  const fd = openSync(archive, constants.O_RDONLY | constants.O_NOFOLLOW)
  try {
    const before = fstatSync(fd, { bigint: true })
    check(before.isFile() && before.size <= Number.MAX_SAFE_INTEGER, '输入须为普通文件')
    const images = candidates({ fd, files: members(fd, Number(before.size)), layers: new Map() })
    const compatible = images.filter(item => item.os === 'linux' && (!arch || item.arch === arch))
    const tagged = compatible.filter(item => item.repoTags?.includes(tag))
    const matches = tagged.length ? tagged : compatible
    check(matches.length === 1, '目标平台镜像不唯一或不存在')
    const after = fstatSync(fd, { bigint: true })
    check(before.size === after.size && before.ctimeNs === after.ctimeNs, '校验期间文件发生变化')
    const { id, arch: architecture, os, labels, repoTags } = matches[0]
    const expected = /@(sha256:[0-9a-f]{64})$/.exec(tag)?.[1]
    if (expected && expected !== id) console.warn('image warning: 归档来源记录与锁定摘要不同，使用实际身份 ' + id)
    return { id, arch: architecture, os, labels, repoTags }
  } finally { closeSync(fd) }
}

/** 同一准备阶段内复用完整核验。重新写入、替换和复制都会要求重新解析。 */
export function imageArchiveInspection() {
  const results = new Map<string, { stamp: string; info: ImageInfo }>()
  const stamp = (archive: string) => {
    const stat = lstatSync(archive, { bigint: true })
    check(stat.isFile(), '输入须为普通文件')
    return [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join(':')
  }
  return (archive: string, tag = '', arch?: Arch) => {
    const before = stamp(archive)
    const key = JSON.stringify([archive, tag, arch])
    const cached = results.get(key)
    if (cached?.stamp === before) return structuredClone(cached.info)
    const info = inspectImageArchive(archive, tag, arch)
    check(stamp(archive) === before, '校验期间原件发生变化')
    results.set(key, { stamp: before, info: structuredClone(info) })
    return info
  }
}
