import { constants, chmodSync, createWriteStream, lstatSync, mkdirSync, readlinkSync, readdirSync, realpathSync, rmSync, symlinkSync } from 'node:fs'
import { open } from 'node:fs/promises'
import { dirname, isAbsolute, join, relative, resolve } from 'node:path'
import { Transform, type Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { pathToFileURL } from 'node:url'
import { crc32 } from 'node:zlib'
import yazl from './platform-support/plugin/node_modules/yazl/index.js'
import yauzl, { type ZipEntry } from './platform-support/plugin/node_modules/yauzl/index.js'

// Git bundle 内部已是压缩 pack，离线 tgz 也可直接存入 ZIP。
const storedExtensions = /\.(?:bundle|tar|tgz|gz|xz|zip|png|jpg|woff2|br)$/

function entryPath(name: string) {
  const path = name.replace(/\/$/, '')
  if (!path || isAbsolute(path) || path.includes('\\') || path.includes('\0')
    || path.split('/').some(part => !part || part === '.' || part === '..')) throw new Error(`ZIP 包含越界路径：${name}`)
  return path
}

async function create(source: string, destination: string, external?: { source: string; path: string }) {
  const archive = new yazl.ZipFile()
  const files = new Set<string>()
  function add(file: string, name: string) {
    const stat = lstatSync(file)
    const options = { mode: stat.mode & 0xffff, mtime: stat.mtime }
    files.add(name)
    if (stat.isDirectory()) {
      archive.addEmptyDirectory(name, options)
      for (const entry of readdirSync(file).sort()) add(join(file, entry), entryPath(`${name}/${entry}`))
    } else if (stat.isSymbolicLink()) {
      archive.addBuffer(Buffer.from(readlinkSync(file)), name, options)
    } else if (stat.isFile()) {
      archive.addFile(file, name, { ...options, compress: !storedExtensions.test(name) })
    } else {
      throw new Error(`ZIP 不支持特殊文件：${name}`)
    }
  }
  for (const entry of readdirSync(source).sort()) add(join(source, entry), entryPath(entry))
  if (external) {
    const name = entryPath(external.path)
    const file = realpathSync(external.source)
    if (!lstatSync(file).isFile() || files.has(name)) throw new Error(`ZIP 外部文件不是普通文件或目标已经存在：${name}`)
    add(file, name)
  }
  const output = createWriteStream(destination, { mode: 0o600 })
  const written = pipeline(archive.outputStream, output)
  archive.end()
  await written
}

function inside(root: string, path: string) {
  const fromRoot = relative(root, path)
  return !isAbsolute(fromRoot) && fromRoot !== '..' && !fromRoot.startsWith('../')
}

function statIfPresent(path: string) {
  return lstatSync(path, { throwIfNoEntry: false })
}

function makeDirectory(root: string, directory: string) {
  if (directory === root) return
  makeDirectory(root, dirname(directory))
  const stat = statIfPresent(directory)
  if (!stat) mkdirSync(directory)
  else if (!stat.isDirectory()) throw new Error(`ZIP 目标的父目录不是普通目录：${directory}`)
}

function verifiedStream(entry: { crc32: number }) {
  let checksum = 0
  return new Transform({
    transform(chunk: Buffer, _encoding, done) { checksum = crc32(chunk, checksum); done(null, chunk) },
    flush(done) { done(checksum === entry.crc32 ? undefined : new Error('ZIP 条目的 CRC32 校验失败')) },
  })
}

type FileLimit = { bytes: number; stored?: boolean }
type Limits = { files: ReadonlyMap<string, FileLimit>; totalBytes: number }
type ZipEntrySize = Pick<ZipEntry, 'fileName' | 'uncompressedSize' | 'compressionMethod'>
type ZipLink = { path: string; target: string }

function entryBudget(limits?: Limits) {
  if (!limits) return () => {}
  let bytes = 0
  return (name: string, type: number, entry: ZipEntrySize) => {
    const limit = limits.files.get(name)
    bytes += entry.uncompressedSize
    if (!limit || entry.fileName.endsWith('/') || type && type !== constants.S_IFREG
      || bytes > limits.totalBytes || entry.uncompressedSize > limit.bytes || limit.stored && entry.compressionMethod !== 0) {
      throw new Error(`ZIP 条目与交付合同不符：${name}`)
    }
  }
}

async function zipLinkTarget(stream: Readable, entry: { crc32: number }, root: string, path: string, name: string) {
  const chunks: Buffer[] = []
  for await (const chunk of stream) chunks.push(chunk)
  const bytes = Buffer.concat(chunks)
  const target = bytes.toString('utf8')
  if (crc32(bytes) !== entry.crc32 || !target || target.includes('\0') || isAbsolute(target)
    || !inside(root, resolve(dirname(path), target))) throw new Error(`ZIP 链接目标位于包外：${name}`)
  return target
}

async function extractFile(stream: Readable, entry: { crc32: number }, path: string, mode: number, name: string) {
  const existing = statIfPresent(path)
  if (existing && !existing.isFile()) throw new Error(`ZIP 目标不是普通文件：${name}`)
  const file = await open(path, constants.O_WRONLY | constants.O_CREAT | constants.O_TRUNC | constants.O_NOFOLLOW)
  const output = file.createWriteStream({ autoClose: false })
  try {
    await pipeline(stream, verifiedStream(entry), output)
    if (mode) await file.chmod(mode & 0o777)
  } finally {
    output.destroy()
    await file.close()
  }
}

function installZipLinks(root: string, links: ZipLink[]) {
  const createdLinks: string[] = []
  try {
    for (const { path, target } of links) { symlinkSync(target, path); createdLinks.push(path) }
    for (const { path, target } of links) {
      let ancestor = resolve(dirname(path), target)
      while (!statIfPresent(ancestor)) ancestor = dirname(ancestor)
      if (!inside(root, realpathSync(ancestor))) throw new Error(`ZIP 链接目标位于包外：${relative(root, path)}`)
    }
  } catch (error) {
    for (const path of createdLinks) rmSync(path)
    throw error
  }
}

export async function extractZip(source: string, destination: string, limits?: Limits) {
  mkdirSync(destination, { recursive: true })
  const root = realpathSync(destination)
  const files = new Set<string>()
  const directories: { path: string; mode: number }[] = []
  const links: ZipLink[] = []
  const archive = await yauzl.openPromise(source, { lazyEntries: true, strictFileNames: true })
    .catch((error: Error) => { throw new Error(`ZIP 无法读取：${error.message}`) })
  const reserve = entryBudget(limits)
  const read = async (entry: ZipEntry) => {
    const name = entryPath(entry.fileName)
    if (files.has(name)) throw new Error(`ZIP 路径重复：${name}`)
    files.add(name)
    const path = join(root, name)
    const mode = entry.externalFileAttributes >>> 16
    const type = mode & constants.S_IFMT
    reserve(name, type, entry)
    if (entry.fileName.endsWith('/') && type !== constants.S_IFLNK) {
      makeDirectory(root, path)
      directories.push({ path, mode })
      return
    }
    makeDirectory(root, dirname(path))
    if (type === constants.S_IFLNK) {
      if (entry.uncompressedSize > 4096 || statIfPresent(path)) throw new Error(`ZIP 链接无效：${name}`)
      const stream = await archive.openReadStreamPromise(entry)
      links.push({ path, target: await zipLinkTarget(stream, entry, root, path, name) })
      return
    }
    if (type && type !== constants.S_IFREG) throw new Error(`ZIP 不支持特殊文件：${name}`)
    await extractFile(await archive.openReadStreamPromise(entry), entry, path, mode, name)
  }
  try {
    for await (const entry of archive.eachEntry()) await read(entry)
  } finally { archive.close() }
  installZipLinks(root, links)
  for (const { path, mode } of directories.reverse()) if (mode) chmodSync(path, mode & 0o777)
}

/** 按声明读取少量普通文件，避免为了验收附件解包整个标准镜像。 */
export async function readSelectedZipFiles(source: string, select: (name: string) => number | undefined,
  consume: (name: string, stream: Readable, bytes: number) => Promise<void>) {
  const archive = await yauzl.openPromise(source, { lazyEntries: true, strictFileNames: true })
  const seen = new Set<string>()
  try {
    for await (const entry of archive.eachEntry()) {
      const name = entryPath(entry.fileName)
      const limit = select(name)
      if (limit === undefined) continue
      const type = (entry.externalFileAttributes >>> 16) & constants.S_IFMT
      if (seen.has(name) || entry.fileName.endsWith('/') || type && type !== constants.S_IFREG || entry.uncompressedSize > limit) {
        throw new Error(`ZIP 文件类型、大小或路径重复：${name}`)
      }
      seen.add(name)
      await consume(name, await archive.openReadStreamPromise(entry), entry.uncompressedSize)
    }
  } finally { archive.close() }
  return seen
}

export async function zipCommand(args: string[]) {
  const [operation, source, destination, external, name] = args
  if (!source || !destination || (operation !== 'create' && operation !== 'extract')) throw new Error('用法：zip create|extract <来源> <目标>')
  if (operation === 'extract') {
    try { await extractZip(source, destination) } catch (error) {
      const message = (error as Error).message
      if (/relative path|absolute path|invalid characters/.test(message)) throw new Error(`ZIP 包含越界路径：${message}`)
      throw error
    }
  } else {
    await create(source, destination, external && name ? { source: external, path: name } : undefined)
  }
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  try { await zipCommand(process.argv.slice(2)) }
  catch (error) { console.error((error as Error).message); process.exitCode = 1 }
}
