import { constants } from 'node:fs'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { crc32, createInflateRaw } from 'node:zlib'
import { InspectionReadError, InspectionState, isConfig, limits, maxPathChars, pathView, safeDisplay, utf8, type MemberKind } from './inspect-source-report.mts'
import { archiveChunks, Bzip2DecoderUnavailableError, decompressBzip2 } from './inspect-source-stream.mts'

type ArchiveRead = (offset: number, count: number) => Buffer
type ZipEnd = {
  offset: number
  disk: number
  centralDisk: number
  diskEntries: number
  entries: number
  centralSize: number
  centralOffset: number
}
type ZipMember = {
  name: string
  localOffset: number
  dataLimit: number
  flags: number
  method: number
  crc: number
  compressedSize: number
  size: number
  mode: number
}

const eocdBytes = 22
const centralHeaderBytes = 46
const localHeaderBytes = 30
const maxCentralBytes = 16 * 1024 ** 2
const maxZip32 = 0xffffffff
const supportedMethods = new Set([0, 8, 12])
const cp437HighCharacters = 'ÇüéâäàåçêëèïîìÄÅÉæÆôöòûùÿÖÜ¢£¥₧ƒáíóúñÑªº¿⌐¬½¼¡«»░▒▓│┤╡╢╖╕╣║╗╝╜╛┐└┴┬├─┼╞╟╚╔╩╦╠═╬╧╨╤╥╙╘╒╓╫╪┘┌█▄▌▐▀αßΓπΣσµτΦΘΩδ∞φε∩≡±≥≤⌠⌡÷≈°∙·√ⁿ²■ '

export function findZipEnd(read: ArchiveRead, size: number): ZipEnd | undefined {
  const start = Math.max(0, size - eocdBytes - 0xffff)
  const tail = read(start, size - start)
  for (let index = tail.length - eocdBytes; index >= 0; index--) {
    if (tail.readUInt32LE(index) !== 0x06054b50 || index + eocdBytes + tail.readUInt16LE(index + 20) !== tail.length) continue
    return { offset: start + index, disk: tail.readUInt16LE(index + 4), centralDisk: tail.readUInt16LE(index + 6),
      diskEntries: tail.readUInt16LE(index + 8), entries: tail.readUInt16LE(index + 10),
      centralSize: tail.readUInt32LE(index + 12), centralOffset: tail.readUInt32LE(index + 16) }
  }
}

function decodeName(raw: Buffer, flags: number) {
  if (flags & 0x800) return utf8.decode(raw)
  return Array.from(raw, byte => byte < 128 ? String.fromCharCode(byte) : cp437HighCharacters[byte - 128]).join('')
}

function inspectName(state: InspectionState, name: string, location: string) {
  const { tooLong, absolute, traversal } = pathView(name)
  const shown = safeDisplay(name)
  if (tooLong) state.error('PATH_TOO_LONG', `ZIP 路径超过 ${maxPathChars} 字符的检查上限`, location)
  if (absolute) state.error('ABSOLUTE_PATH', 'ZIP 路径视图使用绝对路径', shown)
  if (traversal) state.error('PATH_TRAVERSAL', 'ZIP 路径视图包含父级跳转', shown)
  if (name.includes('\0')) state.error('ZIP_FILENAME_ENCODING', 'ZIP 路径包含 NUL 字符', location)
}

function inspectUnicodePath(state: InspectionState, data: Buffer, rawName: Buffer, name: string, location: string) {
  if (data.length < 5 || data[0] !== 1) {
    state.error('ZIP_UNICODE_PATH_INVALID', 'Info-ZIP Unicode Path extra field 无效', location)
    return
  }
  if (data.readUInt32LE(1) !== crc32(rawName)) {
    state.error('ZIP_UNICODE_PATH_INVALID', 'Info-ZIP Unicode Path CRC 与主文件名不一致', location)
    return
  }
  let alternate: string
  try { alternate = utf8.decode(data.subarray(5)) } catch {
    state.error('ZIP_UNICODE_PATH_INVALID', 'Info-ZIP Unicode Path 不是有效 UTF-8', location)
    return
  }
  inspectName(state, alternate, location)
  if (alternate !== name) state.error('ZIP_ALTERNATE_PATH', 'ZIP alternate path 与主文件名不一致', location)
}

function inspectExtra(state: InspectionState, extra: Buffer, rawName: Buffer, name: string, location: string) {
  const seen = new Set<number>()
  let zip64: Buffer | undefined
  for (let index = 0; index < extra.length;) {
    if (extra.length - index < 4) {
      state.error('ZIP_EXTRA_INVALID', 'ZIP extra field 头被截断', location)
      break
    }
    const id = extra.readUInt16LE(index), end = index + 4 + extra.readUInt16LE(index + 2)
    if (end > extra.length) {
      state.error('ZIP_EXTRA_INVALID', 'ZIP extra field 内容被截断', location)
      break
    }
    const data = extra.subarray(index + 4, end)
    index = end
    if (seen.has(id)) state.error('ZIP_EXTRA_DUPLICATE', `ZIP extra field 标识重复：0x${id.toString(16).padStart(4, '0')}`, location)
    seen.add(id)
    if (id === 1) zip64 = data
    if (id === 0x7075) inspectUnicodePath(state, data, rawName, name, location)
  }
  return zip64
}

function centralMembers(read: ArchiveRead, start: number, end: ZipEnd, state: InspectionState): ZipMember[] {
  const data = read(start, end.centralSize)
  const archivePrefix = start - end.centralOffset
  const entries: ZipMember[] = []
  for (let index = 0; index < data.length;) {
    if (data.length - index < centralHeaderBytes || data.readUInt32LE(index) !== 0x02014b50) {
      state.error('ZIP_CENTRAL_DIRECTORY_INVALID', 'ZIP 中央目录记录无效或包含不支持的数据')
      return []
    }
    const nameStart = index + centralHeaderBytes, extraStart = nameStart + data.readUInt16LE(index + 28)
    const extraEnd = extraStart + data.readUInt16LE(index + 30), next = extraEnd + data.readUInt16LE(index + 32)
    if (next > data.length) {
      state.error('ZIP_CENTRAL_DIRECTORY_INVALID', 'ZIP 中央目录可变字段越界')
      return []
    }
    if (entries.length >= limits.max_members) {
      state.limit('SOURCE_MEMBER_LIMIT', `ZIP 实际成员数量超过 ${limits.max_members} 的有界检查上限`)
      return []
    }
    const location = `central:${entries.length + 1}`
    const rawName = data.subarray(nameStart, extraStart), flags = data.readUInt16LE(index + 8)
    let name = ''
    try { name = decodeName(rawName, flags) } catch {
      state.error('ZIP_FILENAME_ENCODING', 'ZIP 中央目录文件名编码无效', location)
    }
    inspectName(state, name, location)
    const zip64 = inspectExtra(state, data.subarray(extraStart, extraEnd), rawName, name, location)
    let zip64Offset = 0
    const value = (field: number) => {
      const zip32Value = data.readUInt32LE(index + field)
      if (zip32Value !== maxZip32) return zip32Value
      if (zip64 && zip64Offset + 8 <= zip64.length) {
        const extended = Number(zip64.readBigUInt64LE(zip64Offset))
        zip64Offset += 8
        if (Number.isSafeInteger(extended)) return extended
      }
      state.error('ZIP64_LIMIT', 'ZIP64 成员的大小或偏移超出当前有界接收范围', location)
      return maxZip32
    }
    const size = value(24), compressedSize = value(20), localOffset = value(42) + archivePrefix
    const disk = data.readUInt16LE(index + 34)
    if (disk !== 0 && !(disk === 0xffff && zip64 && zip64Offset + 4 <= zip64.length && zip64.readUInt32LE(zip64Offset) === 0)) {
      state.error('ZIP_MULTIDISK_UNSUPPORTED', '不接收多卷 ZIP；无法在当前边界内完整核验', location)
    }
    entries.push({ name, flags, localOffset, dataLimit: start, method: data.readUInt16LE(index + 10), crc: data.readUInt32LE(index + 16),
      size, compressedSize, mode: (data.readUInt32LE(index + 38) >>> 16) & constants.S_IFMT })
    index = next
  }
  if (data.length !== end.centralSize || entries.length !== end.entries) {
    state.error('ZIP_ENTRY_COUNT_MISMATCH', `ZIP EOCD 声明 ${end.entries} 个成员，但中央目录实际为 ${entries.length}`)
  }
  const positions = [...entries].sort((a, b) => a.localOffset - b.localOffset)
  for (let index = 0; index + 1 < positions.length; index++) {
    positions[index].dataLimit = Math.min(start, positions[index + 1].localOffset)
  }
  return entries
}

function inspectLocalHeader(read: ArchiveRead, member: ZipMember, state: InspectionState) {
  const location = `local:${safeDisplay(member.name)}`, start = member.localOffset, limit = member.dataLimit
  if (start < 0 || start + localHeaderBytes > limit) {
    state.error('ZIP_LOCAL_HEADER_RANGE', 'ZIP local header 范围越界', location)
    return
  }
  const header = read(start, localHeaderBytes)
  if (header.length < localHeaderBytes || header.readUInt32LE(0) !== 0x04034b50) {
    state.error('ZIP_LOCAL_HEADER_INVALID', 'ZIP local header 无效', location)
    return
  }
  const flags = header.readUInt16LE(6), method = header.readUInt16LE(8)
  const nameLength = header.readUInt16LE(26), extraLength = header.readUInt16LE(28)
  const headerEnd = start + localHeaderBytes, dataStart = headerEnd + nameLength + extraLength
  if (dataStart > limit || member.compressedSize > limit - dataStart) {
    state.error('ZIP_MEMBER_RANGE', 'ZIP 成员压缩数据重叠或越界', location)
    return
  }
  const variable = read(headerEnd, nameLength + extraLength)
  if (variable.length !== nameLength + extraLength) {
    state.error('ZIP_LOCAL_HEADER_INVALID', 'ZIP local header 可变字段被截断', location)
    return
  }
  const rawName = variable.subarray(0, nameLength)
  let localName: string
  try { localName = decodeName(rawName, flags) } catch {
    state.error('ZIP_FILENAME_ENCODING', 'ZIP local header 文件名编码无效', location)
    return
  }
  inspectName(state, localName, location)
  inspectExtra(state, variable.subarray(nameLength), rawName, localName, location)
  if (localName !== member.name) state.error('ZIP_FILENAME_MISMATCH', 'ZIP local 与 central 文件名不一致', location)
  if (flags !== member.flags) state.error('ZIP_FLAGS_MISMATCH', 'ZIP local 与 central flags 不一致', location)
  if (method !== member.method) state.error('ZIP_METHOD_MISMATCH', 'ZIP local 与 central 压缩方法不一致', location)
  if (localName === member.name && flags === member.flags && method === member.method) return dataStart
}

async function readConfig(read: ArchiveRead, offset: number, member: ZipMember) {
  const input = Readable.from(archiveChunks(read, offset, member.compressedSize), { objectMode: false })
  const collect = async (chunks: AsyncIterable<Buffer>) => {
    const result: Buffer[] = []
    let size = 0, checksum = 0
    for await (const bytes of chunks) {
      size += bytes.length
      if (size > member.size) throw new Error('归档配置大小超过声明值')
      checksum = crc32(bytes, checksum)
      result.push(bytes)
    }
    if (size !== member.size || checksum !== member.crc) throw new Error('归档配置大小或 CRC 不符')
    return Buffer.concat(result, size)
  }
  if (member.method === 8) return await pipeline(input, createInflateRaw(), collect)
  if (member.method === 12) return await collect(decompressBzip2(input))
  return await collect(input)
}

function centralDirectoryStart(state: InspectionState, size: number, end: ZipEnd) {
  if (end.disk !== 0 || end.centralDisk !== 0 || end.diskEntries !== end.entries) {
    state.limit('ZIP_MULTIDISK_UNSUPPORTED', '不接收多卷 ZIP；无法在当前边界内完整核验')
  } else if (end.entries === 0xffff || end.centralSize === maxZip32 || end.centralOffset === maxZip32) {
    state.limit('ZIP64_LIMIT', 'ZIP64 超出当前有界接收范围')
  } else if (end.entries > limits.max_members) {
    state.limit('SOURCE_MEMBER_LIMIT', `ZIP 成员数量超过 ${limits.max_members} 的有界检查上限`)
  } else if (end.centralSize > maxCentralBytes) {
    state.limit('ZIP_CENTRAL_DIRECTORY_LIMIT', 'ZIP 中央目录超过 16 MiB 有界检查上限')
  }
  if (state.scanTruncated) return

  const centralStart = end.offset - end.centralSize
  if (centralStart < end.centralOffset || end.offset + eocdBytes > size) {
    state.limit('ZIP_CENTRAL_DIRECTORY_RANGE', 'ZIP 中央目录范围越界')
    return
  }
  return centralStart
}

async function inspectMember(read: ArchiveRead, member: ZipMember, state: InspectionState) {
  const dataStart = inspectLocalHeader(read, member, state)
  const supported = supportedMethods.has(member.method)
  if (!supported) state.error('ZIP_COMPRESSION_UNSUPPORTED', `ZIP 成员使用无法在当前内存边界内安全检查的压缩方法：${member.method}`, safeDisplay(member.name))
  const kind: MemberKind = member.name.endsWith('/') ? 'directory' : member.mode === constants.S_IFLNK ? 'symlink'
    : member.mode === 0 || member.mode === constants.S_IFREG ? 'file' : 'special'
  const encrypted = Boolean(member.flags & 0x1)
  if (!state.addEntry(member.name, kind, member.size, encrypted)) return false
  if (kind !== 'file' || !isConfig(member.name)) return true
  if (member.size > limits.max_config_bytes) {
    state.inspectConfig(member.name, undefined, member.size)
    return true
  }
  if (!supported || encrypted || dataStart === undefined) return true
  let raw: Buffer
  try { raw = await readConfig(read, dataStart, member) } catch (error) {
    const reason = error instanceof Bzip2DecoderUnavailableError ? error.message : 'ZIP 数据损坏或与成员声明不符'
    throw new InspectionReadError('ARCHIVE_MEMBER_READ_ERROR', `无法读取归档配置成员：${reason}`, safeDisplay(member.name))
  }
  state.inspectConfig(member.name, raw, member.size)
  return true
}

export async function scanZip(read: ArchiveRead, size: number, end: ZipEnd): Promise<InspectionState> {
  const state = new InspectionState()
  const centralStart = centralDirectoryStart(state, size, end)
  if (centralStart === undefined) return state
  const entries = centralMembers(read, centralStart, end, state)
  if (state.errors.length) {
    state.scanTruncated = true
    return state
  }

  for (const member of entries) {
    if (!(await inspectMember(read, member, state))) break
  }
  return state
}
