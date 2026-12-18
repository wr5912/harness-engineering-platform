import { randomUUID } from 'node:crypto'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { basename, dirname, isAbsolute, join, resolve } from 'node:path'
import { gunzipSync } from 'node:zlib'
import { strFromU8, unzipSync } from 'fflate'
import { workspaceLocalRelativePath } from '@harness-engineering-platform/hep-context/paths'
import { allocatePublicationScratch, publishStagedDirectory } from '@harness-engineering-platform/hep-context/migration-file'
import { transportCandidates } from '@harness-engineering-platform/hep-context/repository-remotes'
import { dataPath, sha256 } from '@harness-engineering-platform/hep-assets/asset-files'
import { assetText } from '@harness-engineering-platform/hep-assets/assets'

export { inspectLegacy } from './legacy-import-inspection.ts'

export type MigrationMap = Record<string, any>
export class MigrationError extends Error { constructor(readonly code: string, message: string) { super(message) } }
export function migrationFail(message: string, code = 'invalid_request'): never { throw new MigrationError(code, message) }
export const canonical = (value: unknown): string => JSON.stringify(value, (_key, item) => item && typeof item === 'object' && !Array.isArray(item) ? Object.fromEntries(Object.keys(item).sort().map(key => [key, item[key]])) : item)
const execute = promisify(execFile)
const MAX_FILES = 5000, MAX_FILE = 8 * 1024 * 1024, MAX_TOTAL = 64 * 1024 * 1024
const SKIP = new Set(['.git', '.local', '.hep', '.tmp', '.DS_Store', 'node_modules', '.venv', 'venv', '__pycache__', '.pytest_cache', '.cache', 'cache', 'caches', 'sessions', 'session', 'RuntimeHOME', 'attachments', '.dsh', '.codex', '.claude', '.ssh'])
export function safeSourcePath(value: unknown): string {
  if (typeof value !== 'string' || !value || value.includes('\\') || value.startsWith('/') || /^[A-Za-z]:/.test(value) || value.includes('\0') || value.split('/').some(p => !p || p === '.' || p === '..')) migrationFail('来源路径必须是普通 POSIX 相对路径')
  return value
}
export function excludedMigrationPath(path: string): string | undefined {
  const parts = path.split('/'), name = parts.at(-1)!
  if (parts.some(p => SKIP.has(p))) return '运行状态、缓存或依赖目录'
  if (/^(?:\.env(?:\..*)?|id_(?:rsa|ed25519)|.*\.llm-api-key)$/i.test(name) || /^credentials?(?:\..*)?$/i.test(name) && !/\.(?:[cm]?[jt]s|[jt]sx)$/i.test(name)) return '凭据文件'
  if (/\.(?:safetensors|ckpt|pth|pt|gguf|onnx)$/i.test(name) || /^(?:pytorch_model|model|consolidated|adapter_model).*\.bin$/i.test(name)) return '模型权重；未修改的基础模型不进入 Harness 资产'
  return undefined
}
export type SourceEntry = { path: string; bytes: number; sha256?: string; mode?: number; binary?: boolean; excluded?: string }
export type MigrationSource = { schema_version: 1; source_id: string; fingerprint: string; inspected_at: string; provenance: MigrationMap; entries: SourceEntry[]; frameworks: string[]; versions: MigrationMap; warnings: string[] }
function sourceDirectory(root: string, id: unknown) {
  if (typeof id !== 'string' || !/^source-[0-9a-f-]{36}$/.test(id)) migrationFail('source_id 无效')
  return dataPath(root, workspaceLocalRelativePath(`migrations/sources/${id}`))
}
export function loadMigrationSource(root: string, id: unknown, fingerprint?: unknown): MigrationSource {
  const file = join(sourceDirectory(root, id), 'manifest.json')
  if (!existsSync(file)) migrationFail('来源快照不存在，请重新清点', 'not_found')
  const source = JSON.parse(readFileSync(file, 'utf8')) as MigrationSource
  if (fingerprint !== undefined && fingerprint !== source.fingerprint) migrationFail('来源指纹不匹配，请读取本次清点结果', 'conflict')
  const actual = sha256(canonical({ provenance: source.provenance, entries: source.entries, frameworks: source.frameworks, versions: source.versions }))
  if (actual !== source.fingerprint) migrationFail('来源快照清单发生变化，请重新清点', 'conflict')
  return source
}
export function migrationSourceBytes(root: string, source: MigrationSource, path: unknown, expected?: unknown): Buffer {
  const relative = safeSourcePath(path), entry = source.entries.find(item => item.path === relative)
  if (!entry || entry.excluded || !entry.sha256) migrationFail('来源文件未纳入可用快照', 'source_rejected')
  const bytes = readFileSync(dataPath(sourceDirectory(root, source.source_id), `files/${relative}`))
  if (sha256(bytes) !== entry.sha256 || (expected !== undefined && expected !== entry.sha256)) migrationFail('来源文件摘要变化，请重新清点', 'conflict')
  return bytes
}
function binary(bytes: Buffer) { return bytes.includes(0) || bytes.toString('utf8').includes('\ufffd') }
export function readMigrationSource(root: string, body: MigrationMap) {
  if (typeof body.fingerprint !== 'string') migrationFail('读取来源必须携带 fingerprint')
  const source = loadMigrationSource(root, body.source_id, body.fingerprint), bytes = migrationSourceBytes(root, source, body.path)
  const entry = source.entries.find(item => item.path === body.path)!
  if (entry.binary) return { source_id: source.source_id, fingerprint: source.fingerprint, ...entry, content: null, note: '二进制文件可通过 source_path 固定摘要复制，不作为文本展示。' }
  const text = assetText(entry.path, bytes.toString('utf8'))
  const offset = body.offset ?? 0, limit = body.limit ?? 64 * 1024
  if (!Number.isInteger(offset) || offset < 0 || offset > text.content.length || !Number.isInteger(limit) || limit < 1 || limit > 128 * 1024) migrationFail('offset 必须位于正文范围内，limit 必须为 1–131072 个字符')
  const content = text.content.slice(offset, offset + limit), next = offset + content.length, truncated = next < text.content.length
  return { source_id: source.source_id, fingerprint: source.fingerprint, ...entry, ...text, content, offset, truncated, total_characters: text.content.length, next_offset: truncated ? next : null,
    read_input: truncated ? { source_id: source.source_id, fingerprint: source.fingerprint, path: entry.path, offset: next, limit } : null }
}
function realSourcePath(value: unknown): string {
  if (typeof value !== 'string' || !value.trim() || !isAbsolute(value)) migrationFail('请选择本机绝对来源路径')
  const path = resolve(value)
  let cursor = path
  while (dirname(cursor) !== cursor) { if (lstatSync(cursor).isSymbolicLink()) migrationFail('来源不接受符号链接'); cursor = dirname(cursor) }
  return realpathSync(path)
}
async function git(cwd: string, args: string[], signal?: AbortSignal, buffer = MAX_FILE) {
  try {
    return (await execute('git', ['-c', 'core.hooksPath=/dev/null', '-c', 'protocol.ext.allow=never', '-c', 'gc.auto=0', ...args], { cwd, encoding: 'buffer', timeout: 60_000, maxBuffer: buffer, signal, env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_CONFIG_NOSYSTEM: '1' } })).stdout as Buffer
  } catch (error: any) {
    if (signal?.aborted) throw error
    const stage = ({ clone: '克隆仓库', 'rev-parse': '解析提交', 'ls-tree': '读取文件清单', show: '读取文件内容' } as Record<string, string>)[args[0]] ?? args[0]
    if (error.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') migrationFail(`Git ${stage}失败：输出超过读取上限，请缩小来源范围`, 'source_read_failed')
    if (error.killed) migrationFail(`Git ${stage}超时（60 秒），请核对仓库访问与网络后重试`, 'source_read_timeout')
    const detail = assetText('git-error.txt', String(error.stderr ?? error.message ?? '')).content.trim().slice(0, 1000)
    migrationFail(`Git ${stage}失败（退出码 ${error.code ?? 'unknown'}）${detail ? `：${detail}` : ''}`, 'source_read_failed')
  }
}
type ZipEntry = { path: string; mode: number; directory: boolean; excluded?: string }

function zipDirectory(bytes: Buffer) {
  let footer = bytes.length - 22
  const earliest = Math.max(0, bytes.length - 65557)
  for (; footer >= earliest; footer--) {
    if (bytes.readUInt32LE(footer) === 0x06054b50 && footer + 22 + bytes.readUInt16LE(footer + 20) === bytes.length) break
  }
  if (footer < earliest) migrationFail('ZIP 中央目录不存在或已截断')

  const count = bytes.readUInt16LE(footer + 10), size = bytes.readUInt32LE(footer + 12), start = bytes.readUInt32LE(footer + 16)
  if (bytes.readUInt16LE(footer + 4) || bytes.readUInt16LE(footer + 6) || bytes.readUInt16LE(footer + 8) !== count) {
    migrationFail('暂不支持分卷 ZIP，请提供普通 ZIP 或 TAR')
  }
  if (count === 0xffff || size === 0xffffffff || start === 0xffffffff) migrationFail('暂不支持 ZIP64，请缩小来源后提供普通 ZIP 或 TAR')
  const end = start + size
  if (count > MAX_FILES || end > footer) migrationFail('ZIP 中央目录范围或文件数量无效')
  return { count, start, end }
}

function zipCentralRecord(bytes: Buffer, offset: number, end: number): { name: string; next: number; entry: ZipEntry } {
  if (offset + 46 > end || bytes.readUInt32LE(offset) !== 0x02014b50) migrationFail('ZIP 中央目录项无效')
  const nameLength = bytes.readUInt16LE(offset + 28)
  const next = offset + 46 + nameLength + bytes.readUInt16LE(offset + 30) + bytes.readUInt16LE(offset + 32)
  if (next > end) migrationFail('ZIP 中央目录项被截断')

  const flags = bytes.readUInt16LE(offset + 8)
  const name = strFromU8(bytes.subarray(offset + 46, offset + 46 + nameLength), !(flags & 0x800))
  const path = safeSourcePath(name.replace(/\/$/, ''))
  const host = bytes.readUInt16LE(offset + 4) >>> 8, attributes = bytes.readUInt32LE(offset + 38)
  const unixMode = host === 3 || host === 19 ? attributes >>> 16 : 0
  const type = unixMode & 0o170000
  const directory = name.endsWith('/') || type === 0o040000 || Boolean(attributes & 0x10)
  const special = type !== 0 && type !== 0o100000 && type !== 0o040000
  const excluded = special ? '符号链接或特殊归档项' : flags & 1 ? '加密归档项' : undefined
  const mode = unixMode & 0o111 ? 0o755 : 0o644
  return { name, next, entry: { path, mode, directory, ...(excluded ? { excluded } : {}) } }
}

function validateZipMemberData(bytes: Buffer, offset: number, directoryStart: number) {
  const local = bytes.readUInt32LE(offset + 42)
  const compressed = bytes.readUInt32LE(offset + 20), original = bytes.readUInt32LE(offset + 24)
  if (local === 0xffffffff || compressed === 0xffffffff || original === 0xffffffff) migrationFail('暂不支持 ZIP64 目录项，请提供普通 ZIP 或 TAR')

  if (bytes.readUInt16LE(offset + 34) || local + 30 > directoryStart || bytes.readUInt32LE(local) !== 0x04034b50) {
    migrationFail('ZIP 正文范围无效')
  }
  const body = local + 30 + bytes.readUInt16LE(local + 26) + bytes.readUInt16LE(local + 28)
  if (body + compressed > directoryStart) migrationFail('ZIP 正文范围无效')
}

function zipMetadata(bytes: Buffer) {
  const { count, start, end } = zipDirectory(bytes)
  const entries = new Map<string, ZipEntry>(), paths = new Set<string>()
  let offset = start
  for (let index = 0; index < count; index++) {
    const { name, next, entry } = zipCentralRecord(bytes, offset, end)
    if (paths.has(entry.path)) migrationFail('ZIP 存在重复路径，无法固定唯一来源')
    paths.add(entry.path)
    validateZipMemberData(bytes, offset, start)
    entries.set(name, entry)
    offset = next
  }
  if (offset !== end) migrationFail('ZIP 中央目录长度不一致')
  return entries
}

const TAR_HEADER_BYTES = 512
const tarText = (part: Buffer) => part.toString('utf8').replace(/\0.*$/s, '')

function readTarRecord(bytes: Buffer, offset: number) {
  const header = bytes.subarray(offset, offset + TAR_HEADER_BYTES)
  if (header.every(value => value === 0)) return undefined
  const checksum = parseInt(tarText(header.subarray(148, 156)).trim(), 8)
  let sum = 8 * 32
  for (const value of header.subarray(0, 148)) sum += value
  for (const value of header.subarray(156)) sum += value
  if (!Number.isFinite(checksum) || sum !== checksum) migrationFail('TAR 头校验失败')

  const size = parseInt(tarText(header.subarray(124, 136)).trim() || '0', 8)
  const bodyStart = offset + TAR_HEADER_BYTES
  if (!Number.isSafeInteger(size) || size < 0 || bodyStart + size > bytes.length) migrationFail('TAR 内容长度无效')
  const mode = parseInt(tarText(header.subarray(100, 108)).trim() || '644', 8)
  const type = String.fromCharCode(header[156])
  const next = bodyStart + Math.ceil(size / TAR_HEADER_BYTES) * TAR_HEADER_BYTES
  return { header, size, mode, type, next, body: bytes.subarray(bodyStart, bodyStart + size) }
}

function tarMemberPath(header: Buffer, override?: string) {
  const prefix = tarText(header.subarray(345, 500)), name = tarText(header.subarray(0, 100))
  const path = (override ?? (prefix ? prefix + '/' + name : name)).replace(/\/$/, '')
  return path.startsWith('./') ? path.slice(2) : path
}

function tarEntries(bytes: Buffer): { path: string; bytes?: Buffer; mode?: number; excluded?: string; size: number }[] {
  const entries: ReturnType<typeof tarEntries> = [], seen = new Set<string>()
  let offset = 0, paxPath: string | undefined, longPath: string | undefined
  while (offset + TAR_HEADER_BYTES <= bytes.length) {
    const record = readTarRecord(bytes, offset)
    if (!record) break
    const { header, size, mode, type, body, next } = record
    offset = next
    switch (type) {
      case 'x': paxPath = /(?:^|\n)\d+ path=([^\n]+)/.exec(body.toString('utf8'))?.[1]; continue
      case 'g': continue
      case 'L': longPath = tarText(body); continue
    }

    const path = tarMemberPath(header, paxPath ?? longPath)
    paxPath = longPath = undefined
    if (!path) continue
    safeSourcePath(path)
    if (type === '5') continue
    if (seen.has(path)) migrationFail('归档存在重复路径，无法固定唯一来源')
    seen.add(path)
    const regular = type === '\0' || type === '0' || type === '7'
    entries.push({ path, size, mode, ...(regular ? { bytes: body } : { excluded: '链接或特殊归档项' }) })
    if (entries.length > MAX_FILES) migrationFail('来源文件数量超过 5000，请缩小范围')
  }
  return entries
}
function assertInspectionActive(signal?: AbortSignal) {
  if (signal?.aborted) migrationFail('来源清点已取消', 'aborted')
}

function collectSourceFiles(signal?: AbortSignal) {
  const entries = new Map<string, SourceEntry>(), files = new Map<string, Buffer>()
  let total = 0

  function add(path: string, bytes?: Buffer, mode = 0o644, excluded?: string, size = bytes?.length ?? 0) {
    assertInspectionActive(signal)
    safeSourcePath(path)
    if (entries.has(path)) migrationFail('来源存在重复路径')
    if (entries.size >= MAX_FILES) migrationFail('来源文件数量超过 5000，请缩小范围')

    const reason = excluded ?? excludedMigrationPath(path) ?? (size > MAX_FILE ? '单文件超过 8 MiB，请单独选择所需资产' : undefined)
    if (reason || !bytes) {
      entries.set(path, { path, bytes: size, ...(reason ? { excluded: reason } : {}) })
      return
    }

    total += bytes.length
    if (total > MAX_TOTAL) migrationFail('来源有效文件超过 64 MiB，请缩小范围')
    if (assetText(path, bytes.toString('utf8')).redacted) {
      entries.set(path, { path, bytes: size, excluded: '包含凭据常量，未保存原文' })
      return
    }
    files.set(path, bytes)
    entries.set(path, { path, bytes: size, mode: mode & 0o111 ? 0o755 : 0o644, sha256: sha256(bytes), binary: binary(bytes) })
  }

  return { add, entries, files }
}

type SourceFiles = ReturnType<typeof collectSourceFiles>

function readTextSource(input: MigrationMap, provenance: MigrationMap, { add }: SourceFiles) {
  if (typeof input.text !== 'string' || !input.text.trim()) migrationFail('文本来源必须提供 text')
  const path = safeSourcePath(input.filename ?? 'source.txt')
  add(path, Buffer.from(input.text))
  provenance.name = path
  provenance.version = typeof input.version === 'string' ? input.version : null
}

async function readLocalSource(input: MigrationMap, provenance: MigrationMap, { add }: SourceFiles, signal?: AbortSignal) {
  const path = realSourcePath(input.path)
  provenance.path = path

  function walk(current: string, relative: string) {
    assertInspectionActive(signal)
    const stat = lstatSync(current)
    if (stat.isSymbolicLink()) return add(relative, undefined, 0, '符号链接')

    const reason = relative ? excludedMigrationPath(relative) : undefined
    if (reason) return add(relative, undefined, 0, reason)
    if (stat.isDirectory()) {
      for (const name of readdirSync(current).sort()) walk(join(current, name), relative ? relative + '/' + name : name)
      return
    }
    if (stat.isFile()) return add(relative || basename(current), stat.size <= MAX_FILE ? readFileSync(current) : undefined, stat.mode, undefined, stat.size)
    if (relative) add(relative, undefined, 0, '特殊文件')
  }

  const directory = lstatSync(path).isDirectory()
  walk(path, directory ? '' : basename(path))
  try {
    provenance.commit = (await git(directory ? path : dirname(path), ['rev-parse', 'HEAD'], signal)).toString().trim()
    provenance.commit_scope = 'enclosing-repository-reference'
    provenance.content_identity = 'working-tree-snapshot-fingerprint'
  } catch {
    assertInspectionActive(signal)
  }
}

function unpackZipSource(raw: Buffer, { add, entries }: SourceFiles) {
  const metadata = zipMetadata(raw)
  let expanded = 0, count = 0
  const unpacked = unzipSync(raw, { filter: entry => {
    const meta = metadata.get(entry.name)
    if (!meta) migrationFail('ZIP 正文与中央目录不一致')
    if (++count > MAX_FILES) migrationFail('归档文件过多')
    if (meta.directory && !meta.excluded) return false

    expanded += entry.originalSize
    if (expanded > MAX_TOTAL) migrationFail('归档展开内容超过 64 MiB')
    const { path, mode } = meta
    const reason = meta.excluded ?? excludedMigrationPath(path) ?? (entry.originalSize > MAX_FILE ? '单文件超过 8 MiB，请单独选择所需资产' : undefined)
    if (!reason) return true
    add(path, undefined, mode, reason, entry.originalSize)
    return false
  } })
  for (const [name, meta] of metadata) {
    if (meta.directory || meta.excluded || entries.has(meta.path)) continue
    if (!Object.hasOwn(unpacked, name)) migrationFail('ZIP 正文无法按固定目录读取')
    add(meta.path, Buffer.from(unpacked[name]), meta.mode)
  }
}

function readArchiveSource(input: MigrationMap, provenance: MigrationMap, files: SourceFiles) {
  const path = realSourcePath(input.path)
  if (lstatSync(path).size > MAX_TOTAL) migrationFail('归档超过 64 MiB，请缩小范围')
  const raw = readFileSync(path)
  if (raw.length > MAX_TOTAL) migrationFail('归档超过 64 MiB，请缩小范围')
  provenance.path = path
  provenance.archive_sha256 = sha256(raw)
  if (raw[0] === 0x50 && raw[1] === 0x4b) return unpackZipSource(raw, files)

  const bytes = raw[0] === 0x1f && raw[1] === 0x8b ? gunzipSync(raw, { maxOutputLength: MAX_TOTAL }) : raw
  for (const entry of tarEntries(bytes)) files.add(entry.path, entry.bytes, entry.mode, entry.excluded, entry.size)
}

async function cloneSourceRepository(root: string, url: string, repository: string, provenance: MigrationMap, signal?: AbortSignal) {
  mkdirSync(dirname(repository), { recursive: true })
  const candidates = transportCandidates(url)
  for (const [index, transport] of candidates.entries()) {
    try {
      await git(root, ['clone', '--bare', '--', transport, repository], signal, 1024 * 1024)
      if (transport !== url) provenance.transport_url = transport
      return
    } catch (error) {
      rmSync(repository, { recursive: true, force: true })
      assertInspectionActive(signal)
      if (index === candidates.length - 1) throw error
    }
  }
}

async function readGitFiles(repository: string, commit: string, { add }: SourceFiles, signal?: AbortSignal) {
  const tree = (await git(repository, ['ls-tree', '-r', '-l', '-z', commit], signal, MAX_TOTAL)).toString().split('\0').filter(Boolean)
  for (const row of tree) {
    assertInspectionActive(signal)
    const match = /^(\d+) (\S+) ([0-9a-f]+)\s+(\d+|-)\t([\s\S]+)$/.exec(row)
    if (!match) migrationFail('Git 文件清单无法解析')
    const [, mode, type, , size, path] = match
    const reason = type !== 'blob' || mode === '120000' ? '符号链接或子模块' : excludedMigrationPath(path)
    const length = Number(size)
    const bytes = !reason && length <= MAX_FILE ? await git(repository, ['show', commit + ':' + path], signal) : undefined
    add(path, bytes, parseInt(mode, 8), reason, length || 0)
  }
}

async function readGitSource(root: string, input: MigrationMap, provenance: MigrationMap, files: SourceFiles, signal?: AbortSignal) {
  const url = input.url ?? input.path
  if (typeof url !== 'string' || !url.trim() || url.startsWith('-') || /[\r\n]/.test(url) || /https?:\/\/[^/]*@|[?&](?:token|key|password)=/i.test(url)) migrationFail('Git 来源无效或包含凭据，请使用不带凭据的仓库引用')
  const ref = typeof input.ref === 'string' && input.ref.trim() ? input.ref.trim() : 'HEAD'
  if (ref.startsWith('-') || /[\r\n\0]/.test(ref)) migrationFail('Git ref 无效')
  const local = isAbsolute(url) && existsSync(url)
  if (!local && !/^(?:https?:\/\/|ssh:\/\/|git@)/.test(url)) migrationFail('远程 Git 仅接受 HTTP/HTTPS/SSH 仓库')
  const scratch = local ? undefined : allocatePublicationScratch(root)
  try {
    const repository = scratch ? join(scratch.path, 'repository.git') : realSourcePath(url)
    if (scratch) await cloneSourceRepository(root, url, repository, provenance, signal)
    const commit = (await git(repository, ['rev-parse', '--verify', ref + '^{commit}'], signal)).toString().trim()
    if (!/^[a-f0-9]{40}$/.test(commit)) migrationFail('Git 来源无法固定到提交')
    Object.assign(provenance, { url, requested_ref: ref, commit })
    await readGitFiles(repository, commit, files, signal)
  } finally {
    scratch?.close()
  }
}

const frameworkDetectors: ReadonlyArray<readonly [string, (path: string, text: string) => boolean]> = [
  ['OpenCode', (path, text) => /(^|\/)(?:opencode\.jsonc?|\.opencode)(?:\/|$)/.test(path) || /["']\$schema["']\s*:\s*["'][^"']*opencode/.test(text)],
  ['AgentScope', (_path, text) => /\bagentscope\b/i.test(text)],
  ['DSH', (path, text) => /(?:@deepseek-ai\/dsh-|agent\.cordis\.ya?ml|preset\.ya?ml)/.test(path + '\n' + text)],
  ['LangGraph', (_path, text) => /\b(?:langgraph|StateGraph|MessageGraph)\b/.test(text)],
  ['LangChain', (_path, text) => /\b(?:langchain|create_agent|AgentExecutor)\b/.test(text)],
]

function describeSourceFiles(files: Map<string, Buffer>) {
  const frameworks = new Set<string>(), versions: MigrationMap = {}, warnings: string[] = []
  for (const [path, bytes] of files) {
    if (binary(bytes)) continue
    const text = bytes.toString('utf8')
    for (const [framework, matches] of frameworkDetectors) if (matches(path, text)) frameworks.add(framework)
    if (/(?:^|\/)package\.json$/.test(path)) {
      try {
        const pkg = JSON.parse(text)
        versions[path] = { name: pkg.name, version: pkg.version, dependencies: pkg.dependencies, devDependencies: pkg.devDependencies, peerDependencies: pkg.peerDependencies, engines: pkg.engines }
      } catch { warnings.push(path + ' 不是有效 JSON，按普通源码保留') }
    }
    if (/(?:^|\/)(?:requirements[^/]*\.txt|pyproject\.toml|uv\.lock|poetry\.lock)$/.test(path)) {
      versions[path] = { sha256: sha256(bytes), note: '按原文固定；准备依赖前须确定目标环境与精确锁定结果' }
    }
  }
  return { frameworks: [...frameworks].sort(), versions, warnings }
}

function writeMigrationSnapshot(directory: string, source: MigrationSource, files: Map<string, Buffer>, signal?: AbortSignal) {
  assertInspectionActive(signal)
  mkdirSync(join(directory, 'files'), { recursive: true })
  for (const [path, bytes] of files) {
    assertInspectionActive(signal)
    const file = dataPath(directory, 'files/' + path)
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(file, bytes, { flag: 'wx', mode: 0o600 })
  }
  assertInspectionActive(signal)
  writeFileSync(join(directory, 'manifest.json'), JSON.stringify(source, null, 2) + '\n', { flag: 'wx', mode: 0o600 })
}

export async function inspectMigrationSource(root: string, body: MigrationMap, signal?: AbortSignal): Promise<MigrationSource> {
  assertInspectionActive(signal)
  const input = body.source
  if (!input || typeof input !== 'object') migrationFail('缺少 source')
  const kind = input.kind === 'material' ? 'text' : input.kind
  if (!['local', 'git', 'archive', 'text'].includes(kind)) migrationFail('source.kind 只支持 local/git/archive/text')

  const sourceId = 'source-' + randomUUID(), directory = sourceDirectory(root, sourceId)
  const inventory = collectSourceFiles(signal), provenance: MigrationMap = { kind }
  try {
    switch (kind) {
      case 'text': readTextSource(input, provenance, inventory); break
      case 'local': await readLocalSource(input, provenance, inventory, signal); break
      case 'archive': readArchiveSource(input, provenance, inventory); break
      case 'git': await readGitSource(root, input, provenance, inventory, signal); break
    }
    assertInspectionActive(signal)
    const entries = [...inventory.entries.values()].sort((a, b) => a.path.localeCompare(b.path, 'en'))
    const { frameworks, versions, warnings } = describeSourceFiles(inventory.files)
    const identity = { provenance, entries, frameworks, versions }
    const source: MigrationSource = { schema_version: 1, source_id: sourceId, inspected_at: new Date().toISOString(),
      fingerprint: sha256(canonical(identity)), ...identity, warnings }
    const manifest = JSON.stringify(source, null, 2) + '\n'
    publishStagedDirectory(root, directory, 'source', staged => {
      writeMigrationSnapshot(staged, source, inventory.files, signal)
    }, published => {
      if (readFileSync(join(published, 'manifest.json'), 'utf8') !== manifest) migrationFail('来源快照写入结果不一致', 'conflict')
    })
    return source
  } catch (error) {
    assertInspectionActive(signal)
    throw error
  }
}
