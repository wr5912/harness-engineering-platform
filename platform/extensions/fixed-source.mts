import { createHash } from 'node:crypto'
import { lstatSync, readdirSync } from 'node:fs'
import { chmod, mkdir, mkdtemp, rename, rm, writeFile } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
import { readFrozenObject, maxTrackedCompositionBytes } from '../plugin/src/mcp/lfx-source-lock.ts'
import { assertCandidatePath } from '../plugin/src/models/harness-runtime.ts'
import { businessExport } from './business-module.mts'

const commitId = /^[a-f0-9]{40}$/
const sha256 = /^[a-f0-9]{64}$/
const hash = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex')
const digestOf = (value: unknown): value is string => typeof value === 'string' && sha256.test(value)
const record = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value)
const relativePath = (value: unknown): value is string => typeof value === 'string'
  && !value.includes('\\') && !value.includes('\0') && value.split('/').every(part => part && part !== '.' && part !== '..')

type FileLock = { sha256: string; bytes: number }
type FixedFile = FileLock & { content: string }
interface Manifest {
  schemaVersion: number
  commit: string
  digest: string
  origin: { programCommit: string; path: string }
  entrypoints: Record<string, string>
  files: Record<string, FixedFile>
}

const commitOf = (value: unknown): value is string => typeof value === 'string' && commitId.test(value)
const treeKey = (path: string) => path.replaceAll('/', '\0')
function treeOrder(left: string, right: string) {
  const a = treeKey(left), b = treeKey(right)
  return a < b ? -1 : a > b ? 1 : 0
}

function readManifest(bytes: Buffer): Manifest {
  const manifest: Manifest = JSON.parse(bytes.toString())
  if (manifest?.schemaVersion !== 1 || !commitOf(manifest.commit) || !digestOf(manifest.digest)
    || !commitOf(manifest.origin?.programCommit) || !relativePath(manifest.origin?.path)
    || !record(manifest.entrypoints) || !Object.keys(manifest.entrypoints).length || !Object.values(manifest.entrypoints).every(relativePath)
    || !record(manifest.files) || !Object.keys(manifest.files).length) throw new Error('固定源码清单结构无效')
  return manifest
}

function decodeFile(name: string, file: FixedFile): Buffer {
  if (!relativePath(name) || !record(file) || !digestOf(file.sha256) || typeof file.content !== 'string'
    || !Number.isSafeInteger(file.bytes) || file.bytes < 0) throw new Error('固定源码文件清单结构无效')
  const bytes = Buffer.from(file.content, 'base64')
  if (bytes.length !== file.bytes || bytes.toString('base64') !== file.content || hash(bytes) !== file.sha256) {
    throw new Error(`固定源码文件摘要不匹配：${name}`)
  }
  return bytes
}

function decodeFiles(manifest: Manifest) {
  const tree = createHash('sha256'), files = new Map<string, Buffer>()
  for (const name of Object.keys(manifest.files).sort(treeOrder)) {
    const bytes = decodeFile(name, manifest.files[name])
    if (name.split('/').slice(0, -1).some((_, index, parts) => files.has(parts.slice(0, index + 1).join('/')))) {
      throw new Error(`固定源码文件和目录冲突：${name}`)
    }
    tree.update(name).update('\0').update(bytes)
    files.set(name, bytes)
  }
  if (tree.digest('hex') !== manifest.digest) throw new Error('固定源码文件集合或整树摘要不匹配')
  const names = [...files.keys()]
  for (const path of Object.values(manifest.entrypoints)) {
    if (!files.has(path) && !names.some(name => name.startsWith(path + '/'))) throw new Error(`固定源码入口未登记：${path}`)
  }
  return files
}

/** 按旧快照的目录内排序核对物化后的文件集合与整树摘要。 */
export function verifyFixedImplementation(root: string, manifest: Manifest) {
  const tree = createHash('sha256')
  let count = 0
  function visit(directory: string, prefix = '') {
    if (!lstatSync(directory).isDirectory()) throw new Error('固定源码目录无效')
    for (const name of readdirSync(directory).sort()) {
      const relative = prefix + name, path = join(directory, name), info = lstatSync(path)
      if (info.isDirectory()) visit(path, relative + '/')
      else {
        if (!info.isFile() || !Object.hasOwn(manifest.files, relative)) throw new Error(`固定源码缓存文件未登记或类型无效：${relative}`)
        const { sha256, bytes } = manifest.files[relative]
        const contents = readFrozenObject(assertCandidatePath(root, relative), { id: relative, sha256, bytes })
        tree.update(relative).update('\0').update(contents)
        count++
      }
    }
  }
  visit(root)
  if (count !== Object.keys(manifest.files).length || tree.digest('hex') !== manifest.digest) {
    throw new Error('固定源码文件集合或整树摘要不匹配')
  }
}

export function readFixedSource(file: string, lock: FileLock) {
  if (!Number.isSafeInteger(lock.bytes) || lock.bytes <= 0 || lock.bytes > maxTrackedCompositionBytes || !digestOf(lock.sha256)) {
    throw new Error('固定源码制品字节数或摘要无效')
  }
  const path = assertCandidatePath(dirname(file), basename(file))
  const bytes = readFrozenObject(path, { id: basename(file), ...lock })
  const manifest = readManifest(bytes)
  return { manifest, bytes, files: decodeFiles(manifest), lock }
}

export function readBusinessFixedSource(dataRoot: string, specifier: string) {
  const binding = businessExport(dataRoot, specifier, '.json')
  return { ...readFixedSource(binding.file, { sha256: binding.sha256, bytes: binding.bytes }), file: binding.file,
    path: binding.path, repository: binding.repository }
}

export async function writeFixedImplementation(root: string, files: ReadonlyMap<string, Buffer>, mode = 0o644) {
  for (const [name, bytes] of files) {
    const path = join(root, name)
    await mkdir(dirname(path), { recursive: true })
    await writeFile(path, bytes, { mode, flag: 'wx' })
  }
}

export async function copyFixedSource(output: string, source: ReturnType<typeof readFixedSource>) {
  const temporary = await mkdtemp(join(dirname(output), '.fixed-source-'))
  try {
    await writeFile(join(temporary, 'source.json'), source.bytes)
    await chmod(temporary, 0o755)
    try { await rename(temporary, output) }
    catch (error) {
      if (!['EEXIST', 'ENOTEMPTY'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error
      readFixedSource(join(output, 'source.json'), source.lock)
    }
  } finally { await rm(temporary, { recursive: true, force: true }) }
}
