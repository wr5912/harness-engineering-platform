import { createHash, type Hash } from 'node:crypto'
import { closeSync, constants, fstatSync, lstatSync, openSync, opendirSync, readSync, type BigIntStats, type Dir, type Dirent, type OpenDirOptions } from 'node:fs'
import { resolve } from 'node:path'
import { errorResult, InspectionReadError, InspectionState, isConfig, limits, safeDisplay, type MemberKind } from './inspect-source-report.mts'
import { scanTar } from './inspect-source-tar.mts'
import { findZipEnd, scanZip } from './inspect-source-zip.mts'

const fileFlags = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK
const directoryFlags = constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW
const hashChunkSize = 1024 ** 2
const zero = Buffer.from([0])
const slash = Buffer.from('/')
const bufferNames = { encoding: 'buffer' } as unknown as OpenDirOptions
type DirectoryMember = { name: string; relative: Buffer; path: Buffer; metadata: BigIntStats }

function osErrorName(error: unknown) {
  const code = (error as NodeJS.ErrnoException | undefined)?.code
  if (code === 'ENOENT') return 'FileNotFoundError'
  if (code === 'EACCES' || code === 'EPERM') return 'PermissionError'
  if (code === 'ENOTDIR') return 'NotADirectoryError'
  return 'OSError'
}

function readAt(fd: number, offset: number, count: number) {
  const value = Buffer.allocUnsafe(count)
  let total = 0
  while (total < count) {
    const bytes = readSync(fd, value, total, count - total, offset + total)
    if (!bytes) break
    total += bytes
  }
  return value.subarray(0, total)
}

function verifyUnchanged(fd: number, expected: BigIntStats, path: string, directory: boolean) {
  const actual = fstatSync(fd, { bigint: true })
  const validKind = directory ? actual.isDirectory() : actual.isFile()
  if (!validKind || actual.dev !== expected.dev || actual.ino !== expected.ino || actual.size !== expected.size
    || actual.nlink !== expected.nlink || actual.mtimeNs !== expected.mtimeNs) {
    throw new InspectionReadError('SOURCE_CHANGED', '接收源在检查期间发生变化', safeDisplay(path))
  }
}

function checkedOpen(path: string | Buffer, identity: BigIntStats, display: string, directory: boolean) {
  let fd: number
  try { fd = openSync(path, directory ? directoryFlags : fileFlags) }
  catch (error) {
    throw new InspectionReadError('DIRECTORY_READ_ERROR', `无法安全读取接收源：${osErrorName(error)}`, safeDisplay(display))
  }
  try { verifyUnchanged(fd, identity, display, directory) }
  catch (error) { closeSync(fd); throw error }
  return fd
}

function hashFile(fd: number, size: number, digest: Hash, capture = false) {
  const content = capture ? Buffer.allocUnsafe(size) : undefined
  let offset = 0
  while (offset < size) {
    const bytes = readAt(fd, offset, Math.min(hashChunkSize, size - offset))
    if (!bytes.length) throw new InspectionReadError('SOURCE_CHANGED', '接收源在检查期间发生变化')
    digest.update(bytes)
    content?.set(bytes, offset)
    offset += bytes.length
  }
  return content
}

function boundedDirectoryEntries(directory: Dir) {
  const entries: Dirent<Buffer>[] = []
  let entry = directory.readSync() as unknown as Dirent<Buffer> | null
  while (entry && entries.length < limits.max_members) {
    entries.push(entry)
    entry = directory.readSync() as unknown as Dirent<Buffer> | null
  }
  if (entry) return null
  return entries.sort((left, right) => Number(right.isDirectory()) - Number(left.isDirectory()) || Buffer.compare(left.name, right.name))
}

function directoryEntries(fd: number, state: InspectionState, path: string) {
  let entries: Dirent<Buffer>[] | null
  try {
    const directory = opendirSync(`/proc/self/fd/${fd}`, bufferNames)
    try { entries = boundedDirectoryEntries(directory) }
    finally { directory.closeSync() }
  } catch (error) {
    throw new InspectionReadError('DIRECTORY_READ_ERROR', `目录遍历未完整完成：${osErrorName(error)}`, safeDisplay(path))
  }
  if (entries) return entries
  state.limit('SOURCE_MEMBER_LIMIT', `成员数量超过 ${limits.max_members} 的有界检查上限`)
  return []
}

function kindOf(metadata: BigIntStats): MemberKind {
  if (metadata.isDirectory()) return 'directory'
  if (metadata.isSymbolicLink()) return 'symlink'
  if (!metadata.isFile()) return 'special'
  return metadata.nlink > 1n ? 'hardlink' : 'file'
}

function directoryMember(fd: number, prefix: Buffer, entryName: Buffer): DirectoryMember {
  const relative = prefix.length ? Buffer.concat([prefix, slash, entryName]) : entryName
  const name = relative.toString('utf8')
  const path = Buffer.concat([Buffer.from(`/proc/self/fd/${fd}/`), entryName])
  try { return { name, relative, path, metadata: lstatSync(path, { bigint: true }) } }
  catch (error) {
    throw new InspectionReadError('DIRECTORY_READ_ERROR', `无法读取目录成员元数据：${osErrorName(error)}`, safeDisplay(name))
  }
}

function inspectFile({ name, relative, path, metadata }: DirectoryMember, size: number, state: InspectionState, digest: Hash) {
  const fd = checkedOpen(path, metadata, name, false)
  try {
    const config = isConfig(name)
    digest.update(relative).update(zero)
    const raw = hashFile(fd, size, digest, config && size <= limits.max_config_bytes)
    verifyUnchanged(fd, metadata, name, false)
    digest.update(zero)
    if (config) state.inspectConfig(name, raw, size)
  } finally { closeSync(fd) }
}

function scanDirectoryMember({ name, relative, path, metadata }: DirectoryMember, state: InspectionState, digest: Hash) {
  if (relative.length > 4096) {
    state.limit('DIRECTORY_PATH_LIMIT', '目录成员路径超过 4096 字节的有界遍历上限')
    return false
  }
  const fd = checkedOpen(path, metadata, name, true)
  try {
    if (!scanDirectory(fd, relative, state, digest)) return false
    verifyUnchanged(fd, metadata, name, true)
    return true
  } finally { closeSync(fd) }
}

function scanDirectory(fd: number, prefix: Buffer, state: InspectionState, digest: Hash): boolean {
  const directories: DirectoryMember[] = []
  for (const entry of directoryEntries(fd, state, prefix.toString('utf8'))) {
    const member = directoryMember(fd, prefix, entry.name), kind = kindOf(member.metadata)
    const size = kind === 'file' ? Number(member.metadata.size) : 0
    if (!state.addEntry(member.name, kind, size)) return false
    if (kind === 'directory') directories.push(member)
    if (kind === 'file') inspectFile(member, size, state, digest)
  }
  for (const directory of directories) {
    if (!scanDirectoryMember(directory, state, digest)) return false
  }
  return !state.scanTruncated
}

async function run(source: string) {
  const path = resolve(source)
  let metadata: BigIntStats
  try { metadata = lstatSync(path, { bigint: true }) }
  catch (error) { throw new Error(`${osErrorName(error)}: ${safeDisplay(source)}`) }
  if (metadata.isSymbolicLink()) throw new Error('ValueError: 根输入不得是符号链接')
  const directory = metadata.isDirectory()
  if (!directory && !metadata.isFile()) throw new Error('ValueError: 输入既不是普通文件也不是目录')
  const size = Number(metadata.size), digest = createHash('sha256')
  if (!directory && size > limits.max_archive_bytes) {
    const state = new InspectionState()
    state.limit('SOURCE_ARCHIVE_SIZE_LIMIT', '归档文件超过 1 GiB 接收检查上限')
    return state.result('archive', null, 'incomplete')
  }
  const fd = checkedOpen(path, metadata, source, directory)
  try {
    if (directory) {
      const state = new InspectionState()
      scanDirectory(fd, Buffer.alloc(0), state, digest)
      verifyUnchanged(fd, metadata, source, true)
      return state.result('directory', state.scanTruncated ? null : digest.digest('hex'), 'directory_tree')
    }
    hashFile(fd, size, digest)
    const read = (offset: number, count: number) => readAt(fd, offset, count)
    const end = findZipEnd(read, size)
    const state = end ? await scanZip(read, size, end) : await scanTar(read, size)
    verifyUnchanged(fd, metadata, source, false)
    return state.result(end ? 'zip' : 'tar', digest.digest('hex'), 'archive_file')
  } finally { closeSync(fd) }
}

export async function runInspectionCli(args: string[]) {
  if (args.length === 1 && ['--help', '-h'].includes(args[0])) {
    process.stdout.write('用法：node inspect-source.mts <待只读清点的目录、tar 或 zip>\n')
    return 0
  }
  if (args.length !== 1) {
    process.stderr.write('用法：node inspect-source.mts <待只读清点的目录、tar 或 zip>\n')
    return 2
  }
  const { code, report } = await run(args[0]).catch(errorResult)
  process.stdout.write(JSON.stringify(report, null, 2) + '\n')
  return code
}

if (import.meta.main) process.exitCode = await runInspectionCli(process.argv.slice(2))
