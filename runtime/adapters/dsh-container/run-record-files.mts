import { createHash, randomUUID } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync, readSync, readdirSync, renameSync, rmSync, writeFileSync, type BigIntStats } from 'node:fs'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { digest, isFile, isObject, pathInfo, type JsonMap } from '@harness-engineering-platform/hep-evaluation/run-evidence-files'

export {
  RUN_ID, RUN_STATUSES, FINAL_STATUSES, EXECUTION_STATUSES, VERDICTS, GAP_CLASSIFICATIONS,
  digest, has, objectKeysAre, isObject, isOn, textValue, pathInfo, isFile, validateEvidenceRef, type JsonMap,
} from '@harness-engineering-platform/hep-evaluation/run-evidence-files'

export const jsonText = (value: unknown) => JSON.stringify(value, null, 2) + '\n'
export const utcNow = () => new Date().toISOString().replace(/\.\d{3}Z$/, 'Z')
const order = (left: string, right: string) => Buffer.compare(Buffer.from(left), Buffer.from(right))
const ignored = new Set(['runs', 'history', 'RuntimeHOME', 'sessions', 'cache', '.git', 'node_modules', '__pycache__'])
function excluded(name: string, atRoot: boolean, entries: readonly string[]) {
  return ignored.has(name) || name.endsWith('.llm-api-key') || atRoot && entries.includes(name)
}

export function sortedJson(value: unknown): string {
  if (Array.isArray(value)) return '[' + value.map(sortedJson).join(',') + ']'
  if (isObject(value)) return '{' + Object.keys(value).sort(order).map(key => JSON.stringify(key) + ':' + sortedJson(value[key])).join(',') + '}'
  return JSON.stringify(value) ?? 'null'
}

export function candidateDigest(root: string, excludeRootNames: readonly string[] = []) {
  if (!pathInfo(root)?.isDirectory()) throw new Error('Candidate must be a real directory')
  const hash = createHash('sha256')
  function walk(directory: string) {
    for (const name of readdirSync(directory).sort(order)) {
      if (excluded(name, directory === root, excludeRootNames)) continue
      const path = join(directory, name), stat = lstatSync(path)
      if (stat.isSymbolicLink()) throw new Error('Candidate must not contain symlinks')
      if (stat.isDirectory()) walk(path)
      else if (stat.isFile()) hash.update(JSON.stringify([relative(root, path), stat.mode & 0o111 ? 0o755 : 0o644, digest(readFileSync(path))]))
    }
  }
  walk(root)
  return hash.digest('hex')
}

const MAX_FILE_BYTES = 64 * 1024 * 1024
const MAX_TOTAL_BYTES = 1024 * 1024 * 1024
const MAX_DEPTH = 256
const MAX_NODES = 100_000
type FileRecord = { mode: string, path: string, sha256: string, size: number }
const mode = (value: number) => (value & 0o7777).toString(8).padStart(4, '0')
function frozenFile(path: string, name: string, prior: BigIntStats): FileRecord {
  if (!prior.isFile()) throw new Error(`unsupported asset type: ${name}`)
  if (prior.nlink !== 1n) throw new Error(`hardlinked asset is not an isolated source: ${name}`)
  if (prior.size > MAX_FILE_BYTES) throw new Error(`asset file exceeds 64 MiB limit: ${name}`)
  const descriptor = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW)
  try {
    const opened = fstatSync(descriptor, { bigint: true })
    if (!opened.isFile() || opened.nlink !== 1n || opened.dev !== prior.dev || opened.ino !== prior.ino) throw new Error(`asset changed type during scan: ${name}`)
    if (opened.size > MAX_FILE_BYTES) throw new Error(`asset file exceeds 64 MiB limit: ${name}`)
    const hash = createHash('sha256'), buffer = Buffer.allocUnsafe(1024 * 1024)
    let size = 0
    for (let count = readSync(descriptor, buffer, 0, buffer.length, null); count; count = readSync(descriptor, buffer, 0, buffer.length, null)) {
      size += count
      if (size > MAX_FILE_BYTES) throw new Error(`asset file grew beyond limit: ${name}`)
      hash.update(buffer.subarray(0, count))
    }
    const after = fstatSync(descriptor, { bigint: true })
    if (BigInt(size) !== opened.size || after.size !== opened.size || after.mtimeNs !== opened.mtimeNs || after.ctimeNs !== opened.ctimeNs || after.mode !== opened.mode) throw new Error(`asset changed during scan: ${name}`)
    return { mode: mode(Number(opened.mode)), path: name, sha256: hash.digest('hex'), size }
  } finally { closeSync(descriptor) }
}

function frozenDirectory(directory: string, root: string, excludes: readonly string[]) {
  const declared = lstatSync(directory)
  const name = relative(root, directory) || '.'
  if (!declared.isDirectory()) throw new Error(`asset directory changed type: ${name}`)
  const entries = readdirSync(directory).filter(entry => !excluded(entry, directory === root, excludes))
  if (entries.length === 0) throw new Error(`empty asset directory cannot be frozen: ${name}`)
  return { entries, record: { path: name, mode: mode(declared.mode) } }
}

export function externalTreeDigest(root: string, excludeRootNames: readonly string[] = []) {
  root = resolve(root)
  if (!pathInfo(root)?.isDirectory()) throw new Error('asset root must be a real directory')
  const files: FileRecord[] = [], directories: Array<{ path: string, mode: string }> = []
  const pending: Array<[string, number]> = [[root, 0]]
  let nodes = 1, totalBytes = 0
  while (pending.length > 0) {
    const [directory, depth] = pending.pop()!
    const { entries, record } = frozenDirectory(directory, root, excludeRootNames)
    directories.push(record)
    for (const entry of entries) {
      if (++nodes > MAX_NODES) throw new Error('asset scan exceeds node limit')
      const path = join(directory, entry), relativePath = relative(root, path)
      if (depth + 1 > MAX_DEPTH) throw new Error(`asset scan exceeds depth limit: ${relativePath}`)
      const stat = lstatSync(path, { bigint: true })
      if (stat.isDirectory()) { pending.push([path, depth + 1]); continue }
      if (BigInt(totalBytes) + stat.size > MAX_TOTAL_BYTES) throw new Error('asset scan exceeds 1 GiB total byte limit')
      const file = frozenFile(path, relativePath, stat)
      totalBytes += file.size
      if (totalBytes > MAX_TOTAL_BYTES) throw new Error('asset scan exceeds 1 GiB total byte limit')
      files.push(file)
    }
  }
  files.sort((a, b) => order(a.path, b.path))
  directories.sort((a, b) => order(a.path, b.path))
  return { tree_sha256: 'sha256:' + digest(JSON.stringify(files)), directory_sha256: 'sha256:' + digest(JSON.stringify(directories)),
    file_count: files.length, total_bytes: totalBytes, files, directories }
}

export function readFlatYaml(path: string) {
  const values: Record<string, string> = Object.create(null)
  for (const line of readFileSync(path, 'utf8').split(/\r?\n/)) {
    const trimmed = line.trim(), separator = trimmed.indexOf(':')
    if (!trimmed || trimmed.startsWith('#') || separator < 0) continue
    const name = trimmed.slice(0, separator), raw = trimmed.slice(separator + 1).trim()
    if (Object.hasOwn(values, name)) throw new Error(`duplicate key in ${basename(path)}: ${name}`)
    const value = raw.startsWith('"') && raw.endsWith('"') ? JSON.parse(raw) : raw
    if (typeof value !== 'string') throw new Error(`invalid string value in ${basename(path)}: ${name}`)
    values[name] = value
  }
  return values
}

export function atomicWrite(path: string, content: string | Buffer, mode?: number) {
  const temporary = join(dirname(path), `.${basename(path)}.${randomUUID()}.tmp`)
  try { writeFileSync(temporary, content, { flag: 'wx', mode }); renameSync(temporary, path) }
  finally { rmSync(temporary, { force: true }) }
}

export function writeFlatYaml(path: string, values: Record<string, string>) {
  atomicWrite(path, Object.entries(values).map(([key, value]) => `${key}: ${JSON.stringify(value)}\n`).join(''))
}

export function gitVersion(root: string) {
  const git = (...args: string[]) => spawnSync('git', args, { cwd: root, encoding: 'utf8', timeout: 60_000 })
  const commit = git('rev-parse', 'HEAD'), status = git('status', '--porcelain')
  if (commit.status !== 0 || status.status !== 0) return { commit: null, dirty: null, detail: '无法读取 Git 版本' }
  const changed = status.stdout.trim().split(/\r?\n/).filter(line => line.trim())
  return { commit: commit.stdout.trim(), dirty: changed.length > 0, changed_path_count: changed.length }
}

export function containedRelative(root: string, path: string) {
  const location = relative(root, path)
  if (!location || isAbsolute(location) || location === '..' || location.startsWith('..' + sep)) throw new Error('run inputs must live inside the repository')
  return location
}

export function trialRows(path: string) {
  return isFile(path) ? readFileSync(path, 'utf8').split(/\r?\n/).filter(line => line.trim()).map(line => JSON.parse(line) as JsonMap) : []
}

export function appendJsonLine(path: string, value: unknown) {
  const descriptor = openSync(path, constants.O_WRONLY | constants.O_APPEND | constants.O_CREAT | constants.O_NOFOLLOW)
  try { writeFileSync(descriptor, JSON.stringify(value) + '\n') }
  finally { closeSync(descriptor) }
}
