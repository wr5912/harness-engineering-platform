import { Readable } from 'node:stream'
import { createGunzip } from 'node:zlib'
import { ArchiveLimitError, InspectionState, isConfig, limits, type MemberKind } from './inspect-source-report.mts'
import { archiveChunks, decompressBzip2 } from './inspect-source-stream.mts'

const blockSize = 512
const endBlock = Buffer.alloc(blockSize)
const metadataTypes = new Set(['x', 'g', 'X', 'L', 'K'])
const regularTypes = new Set(['0', '\0', '7'])
type ArchiveRead = (offset: number, count: number) => Buffer

class TarFormatError extends Error {}

class TarStream {
  readonly iterator: AsyncIterator<Buffer>
  chunk: Buffer = Buffer.alloc(0)
  offset = 0

  constructor(source: AsyncIterable<Buffer>) { this.iterator = source[Symbol.asyncIterator]() }

  async next() {
    while (this.offset === this.chunk.length) {
      const item = await this.iterator.next()
      if (item.done) return false
      this.chunk = item.value
      this.offset = 0
    }
    return true
  }

  async read(size: number, collect = true) {
    const value = collect ? Buffer.alloc(size) : undefined
    let count = 0
    while (count < size) {
      if (!(await this.next())) throw new TarFormatError('TAR 头或成员数据被截断')
      const available = Math.min(size - count, this.chunk.length - this.offset)
      if (value) this.chunk.copy(value, count, this.offset, this.offset + available)
      count += available
      this.offset += available
    }
    return value
  }

  async verifyPadding() {
    let count = 0
    while (await this.next()) {
      const bytes = this.chunk.subarray(this.offset)
      count += bytes.length
      if (count > limits.max_tar_padding_bytes) throw new ArchiveLimitError('TAR_PADDING_LIMIT', 'TAR 结束标记后的零填充超过 1 MiB 有界检查上限')
      if (bytes.some(byte => byte !== 0)) throw new ArchiveLimitError('TAR_TRAILING_DATA', 'TAR 结束标记后存在非零尾随数据或拼接归档')
      this.offset = this.chunk.length
    }
  }

  async close() { await this.iterator.return?.() }
}

function numberField(field: Buffer): bigint {
  if (field[0] === 0x80 || field[0] === 0xff) {
    const value = BigInt('0x' + field.subarray(1).toString('hex'))
    return field[0] === 0x80 ? value : value - (1n << BigInt((field.length - 1) * 8))
  }
  const end = field.indexOf(0)
  const text = field.subarray(0, end < 0 ? field.length : end).toString('latin1').trim()
  if (!text) return 0n
  if (!/^[0-7]+$/.test(text)) throw new TarFormatError('TAR 头数值字段无效')
  return BigInt('0o' + text)
}

function stringField(bytes: Buffer) {
  const end = bytes.indexOf(0)
  return bytes.subarray(0, end < 0 ? bytes.length : end).toString('utf8')
}

function tarHeader(header: Buffer) {
  const checksum = numberField(header.subarray(148, 156))
  let unsigned = 0, signed = 0
  for (let index = 0; index < header.length; index++) {
    const byte = index >= 148 && index < 156 ? 32 : header[index]
    unsigned += byte
    signed += byte < 128 ? byte : byte - 256
  }
  if (checksum !== BigInt(unsigned) && checksum !== BigInt(signed)) throw new TarFormatError('TAR 头校验和无效')
  for (const [start, end] of [[100, 108], [108, 116], [116, 124], [136, 148], [329, 337], [337, 345]]) {
    numberField(header.subarray(start, end))
  }
  const size = numberField(header.subarray(124, 136))
  if (size < 0n) throw new TarFormatError('TAR 成员大小为负数')
  let type = String.fromCharCode(header[156])
  const basicName = stringField(header.subarray(0, 100))
  if (type === '\0' && basicName.endsWith('/')) type = '5'
  const prefix = ['L', 'K', 'S'].includes(type) ? '' : stringField(header.subarray(345, 500))
  return { name: prefix ? `${prefix}/${basicName}` : basicName, size, type }
}

function parsePax(bytes: Buffer) {
  const attributes = new Map<string, string>()
  let offset = 0
  while (offset < bytes.length) {
    const separator = bytes.indexOf(32, offset)
    const digits = bytes.subarray(offset, separator < 0 ? bytes.length : separator).toString('latin1')
    if (separator < 0 || !/^[1-9][0-9]{0,6}$/.test(digits)) throw new TarFormatError('TAR PAX 元数据长度无效')
    const end = offset + Number(digits)
    const equal = bytes.indexOf(61, separator + 1)
    if (end > bytes.length || equal <= separator + 1 || equal >= end - 1 || bytes[end - 1] !== 10) {
      throw new TarFormatError('TAR PAX 元数据记录无效')
    }
    const key = bytes.subarray(separator + 1, equal).toString('utf8')
    if (key.startsWith('GNU.sparse.') || key === 'SCHILY.realsize') {
      throw new ArchiveLimitError('TAR_SPARSE_UNSUPPORTED', 'TAR sparse 元数据不在只读接收检查的有界支持范围内')
    }
    attributes.set(key, bytes.subarray(equal + 1, end - 1).toString('utf8'))
    offset = end
  }
  return attributes
}

const paddedSize = (size: number) => Math.ceil(size / blockSize) * blockSize

type TarHeader = ReturnType<typeof tarHeader>
const memberKinds = new Map<string, MemberKind>([['5', 'directory'], ['2', 'symlink'], ['1', 'hardlink']])

class TarInspection {
  readonly state = new InspectionState()
  readonly global = new Map<string, string>()
  readonly local: Map<string, string>[] = []
  metadataBytes = 0
  metadataRecords = 0
  physicalBytes = 0
  physicalMembers = 0

  async verifyEnd(reader: TarStream) {
    let second: Buffer | undefined
    try { second = await reader.read(blockSize) }
    catch (error) { if (!(error instanceof TarFormatError)) throw error }
    if (!second?.equals(endBlock)) throw new ArchiveLimitError('TAR_TRAILING_DATA', 'TAR 结束标记后出现非规范或截断数据')
    if (this.local.length) throw new TarFormatError('TAR 扩展记录缺少后续成员')
    await reader.verifyPadding()
  }

  async readMetadata(reader: TarStream, { type, size }: TarHeader) {
    if (size > BigInt(limits.max_tar_metadata_entry_bytes)) {
      throw new ArchiveLimitError('TAR_METADATA_ENTRY_LIMIT', '单个 TAR PAX/GNU 扩展元数据超过 1 MiB 有界解析上限')
    }
    const length = Number(size), padded = paddedSize(length)
    this.metadataBytes += padded
    this.metadataRecords++
    if (this.metadataBytes > limits.max_tar_metadata_bytes || this.metadataRecords > limits.max_tar_metadata_records) {
      throw new ArchiveLimitError('TAR_METADATA_LIMIT', 'TAR PAX/GNU 扩展元数据超过总量或记录数有界解析上限')
    }
    const bytes = (await reader.read(padded))!.subarray(0, length)
    if (type === 'K') { this.local.push(new Map()); return }
    const attributes = type === 'L' ? new Map([['path', stringField(bytes)]]) : parsePax(bytes)
    if (type !== 'g') { this.local.push(attributes); return }
    for (const [key, value] of attributes) this.global.set(key, value)
  }

  accountMember(declaredSize: bigint) {
    if (++this.physicalMembers > limits.max_members) {
      throw new ArchiveLimitError('SOURCE_MEMBER_LIMIT', `TAR 成员数量超过 ${limits.max_members} 的有界检查上限`)
    }
    if (declaredSize > BigInt(limits.max_unpacked_bytes - this.physicalBytes)) {
      throw new ArchiveLimitError('SOURCE_SIZE_LIMIT', '声明的未压缩总大小超过 1 GiB 有界检查上限')
    }
    const size = Number(declaredSize)
    this.physicalBytes += size
    return size
  }

  effectiveName(initialName: string, size: number) {
    let name = this.global.get('path') ?? initialName, paxSize = this.global.get('size')
    for (const attributes of this.local.reverse()) {
      name = attributes.get('path') ?? name
      paxSize = attributes.get('size') ?? paxSize
    }
    this.local.length = 0
    if (paxSize !== undefined && (!/^[0-9]+$/.test(paxSize) || Number(paxSize) !== size)) {
      throw new TarFormatError('TAR PAX 声明大小与物理成员头不一致')
    }
    return name
  }

  async readMember(reader: TarStream, header: TarHeader) {
    const { type } = header
    if (type === 'S') throw new ArchiveLimitError('TAR_SPARSE_UNSUPPORTED', 'TAR sparse 成员不在只读接收检查的有界支持范围内')
    if (metadataTypes.has(type)) return await this.readMetadata(reader, header)
    const size = this.accountMember(header.size)
    const kind = regularTypes.has(type) ? 'file' : memberKinds.get(type) ?? 'special'
    const memberName = this.effectiveName(header.name, size)
    const name = kind === 'directory' ? memberName.replace(/\/+$/g, '') : memberName
    this.state.addEntry(name, kind, size)
    const config = kind === 'file' && isConfig(name)
    const data = await reader.read(paddedSize(size), config && size <= limits.max_config_bytes)
    if (config) this.state.inspectConfig(name, data?.subarray(0, size), size)
  }
}

async function parseTar(source: AsyncIterable<Buffer>) {
  const inspection = new TarInspection(), reader = new TarStream(source)
  try {
    while (true) {
      const block = (await reader.read(blockSize))!
      if (block.equals(endBlock)) {
        await inspection.verifyEnd(reader)
        return inspection.state
      }
      await inspection.readMember(reader, tarHeader(block))
    }
  } finally { await reader.close() }
}

export async function scanTar(read: ArchiveRead, size: number) {
  const magic = read(0, Math.min(size, 6))
  const source = Readable.from(archiveChunks(read, 0, size))
  try {
    if (magic.equals(Buffer.from([0xfd, 0x37, 0x7a, 0x58, 0x5a, 0]))) {
      throw new ArchiveLimitError('TAR_COMPRESSION_UNSUPPORTED', 'XZ/LZMA TAR 无法在当前内存上限内安全解码，接收检查按失败处理')
    }
    if (magic.subarray(0, 2).equals(Buffer.from([0x1f, 0x8b]))) {
      const expanded = createGunzip()
      source.on('error', error => expanded.destroy(error))
      return await parseTar(source.pipe(expanded))
    }
    const expanded = magic.subarray(0, 3).equals(Buffer.from('BZh')) ? decompressBzip2(source) : source
    return await parseTar(expanded)
  } catch (error) {
    if (error instanceof ArchiveLimitError) {
      const state = new InspectionState()
      state.limit(error.code, error.message)
      return state
    }
    if (error instanceof TarFormatError) throw new Error('ValueError: 仅支持目录、tar 系列归档或 zip 归档', { cause: error })
    throw error
  } finally { source.destroy() }
}
