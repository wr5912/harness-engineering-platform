import { spawnSync } from 'node:child_process'
import { closeSync, constants, fstatSync, fsyncSync, mkdirSync, openSync, readFileSync, realpathSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'

const summaries = ['原提问要点', 'AI错误要点', '我的纠正要点'] as const
const review = ['AI反思', '根因', '改进方法'] as const
const required = [...summaries, ...review]
const fields = new Set<string>(['时间', ...required, '标签'])
const placeholders = new Set(['n/a', 'na', 'none', 'null', 'todo', 'tbd', '待定', '待补', '待填写', '无', '空'])
const secrets = [
  ['证书或私钥块', /-----BEGIN [A-Z ]*PRIVATE KEY-----/],
  ['带凭据的 URL', /https?:\/\/[^\s/@]+:[^\s/@]+@/i],
  ['常见密钥前缀', /\b(?:sk|pk|ghp|gho|ghs|github_pat|xox[baprs])[-_][A-Za-z0-9_-]{16,}/i],
  ['Bearer 令牌', /\bbearer\s+[A-Za-z0-9._-]{16,}/i],
  ['键值形式的凭据', /\b(?:password|passwd|pwd|secret|token|api[_-]?key|apikey|access[_-]?key)\s*[:=：]\s*\S{6,}/i],
] as const
const usage = '用法：node record-correction.mts [--repo 目录] (--json 文本 | --file 路径或 -) [--time "YYYY-MM-DD HH:MM"]'
const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })

class CorrectionError extends Error {
  readonly exitCode: 2 | 3 | 4

  constructor(message: string, exitCode: 2 | 3 | 4) {
    super(message)
    this.exitCode = exitCode
  }
}

function fail(message: string, exitCode: 2 | 3 | 4 = 2): never { throw new CorrectionError(message, exitCode) }
function detail(error: unknown) { return error instanceof Error ? error.message : String(error) }
function object(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function options() {
  try {
    return parseArgs({ options: { repo: { type: 'string' }, json: { type: 'string' }, file: { type: 'string' },
      time: { type: 'string' }, help: { type: 'boolean', short: 'h' } } }).values
  } catch { fail(`参数无效。${usage}`) }
}

function projectRoot(explicit?: string) {
  const path = resolve(explicit ?? resolve(dirname(realpathSync(fileURLToPath(import.meta.url))), '../../../..'))
  if (!statSync(path, { throwIfNoEntry: false })?.isDirectory()) fail(`项目根目录不存在：${path}`)
  return realpathSync(path)
}

function readInput(file: string) {
  try { return utf8.decode(readFileSync(file === '-' ? 0 : file)) }
  catch (error) { fail(`读取输入失败：${detail(error)}`) }
}

function loadRecord(json?: string, file?: string) {
  if (json !== undefined && file !== undefined) fail('--json 与 --file 只能选一个')
  if (json === undefined && !file) fail('必须提供 --json 或 --file -（标准输入）')
  const raw = json ?? readInput(file!)
  let value: unknown
  try { value = JSON.parse(raw) } catch { fail('输入不是合法 JSON') }
  if (!object(value)) fail('输入必须是 JSON 对象')
  return value
}

function currentMinute() {
  const now = new Date()
  const pad = (value: number) => String(value).padStart(2, '0')
  return `${String(now.getFullYear()).padStart(4, '0')}-${pad(now.getMonth() + 1)}-${pad(now.getDate())} ${pad(now.getHours())}:${pad(now.getMinutes())}`
}

function rejectSecrets(field: string, text: string) {
  const match = secrets.find(([, pattern]) => pattern.test(text))
  if (match) fail(`${field} 命中疑似敏感信息（${match[0]}）；请改写要点，不要记录原文`, 3)
}

function summary(field: string, value: unknown, limit: number) {
  if (typeof value !== 'string') fail(`${field} 必须是字符串`)
  const text = value.trim()
  if (!text || placeholders.has(text.toLowerCase())) fail(`${field} 不能为空或占位值`)
  if (/[\r\n]/.test(text)) fail(`${field} 必须压成一行摘要`)
  if (Array.from(text).length > limit) fail(`${field} 超过 ${limit} 字上限，请压缩为要点而非原文`)
  rejectSecrets(field, text)
  return text
}

function labels(value: unknown) {
  if (value === null || value === undefined) return []
  if (!Array.isArray(value) || value.some(item => typeof item !== 'string')) fail('标签必须是字符串数组')
  const cleaned = new Set<string>()
  for (const item of value) {
    const text = item.trim()
    if (!text || Array.from(text).length > 20 || /[\r\n]/.test(text)) fail('标签必须是非空、单行且不超过 20 字的字符串')
    rejectSecrets('标签', text)
    cleaned.add(text)
  }
  if (cleaned.size > 5) fail('标签最多 5 个')
  return [...cleaned]
}

type RecordRow = { 时间: string; 标签?: string[] } & Record<(typeof required)[number], string>

function validate(value: Record<string, unknown>, override?: string): RecordRow {
  const unknown = Object.keys(value).filter(field => !fields.has(field)).sort()
  for (const field of unknown) rejectSecrets('字段名', field)
  if (unknown.length) fail(`字段不膨胀，只允许 7 必填 + 1 可选；多余字段：${unknown.join('、')}`)
  const missing = required.filter(field => !Object.hasOwn(value, field))
  if (missing.length) fail(`缺少必填字段：${missing.join('、')}`)

  const time = override || value.时间 || currentMinute()
  if (typeof time !== 'string' || time.length !== 16 || !/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/.test(time)) fail('时间必须为 YYYY-MM-DD HH:MM')
  const text = Object.fromEntries([...summaries.map(field => [field, summary(field, value[field], 200)]),
    ...review.map(field => [field, summary(field, value[field], 300)])]) as Record<(typeof required)[number], string>
  const tags = labels(value.标签)
  return { 时间: time, ...text, ...(tags.length ? { 标签: tags } : {}) }
}

function sameCorrection(text: string, record: RecordRow) {
  let found = false
  for (const [index, line] of text.split(/\r\n|\r|\n/).entries()) {
    if (!line.trim()) continue
    let row: unknown
    try { row = JSON.parse(line) } catch { fail(`当天记录第 ${index + 1} 行不是合法 JSON；请先修复文件再写入`, 4) }
    if (!object(row)) fail(`当天记录第 ${index + 1} 行不是 JSON 对象；请先修复文件再写入`, 4)
    if (summaries.every(field => String(row[field] ?? '').trim() === record[field])) found = true
  }
  return found
}

function openLog(directory: number, path: string, filename: string) {
  try {
    return openSync(`/proc/self/fd/${directory}/${filename}`,
      constants.O_RDWR | constants.O_APPEND | constants.O_CREAT | constants.O_NOFOLLOW | constants.O_NONBLOCK, 0o644)
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code === 'ELOOP' || code === 'EISDIR') fail(`记录路径被目录或链接占用：${path}`, 4)
    throw error
  }
}

function appendLocked(fd: number, path: string, record: RecordRow) {
  if (!fstatSync(fd).isFile()) fail(`记录路径被目录或链接占用：${path}`, 4)
  const lock = spawnSync('flock', ['--exclusive', '--wait', '15', '3'], { stdio: ['ignore', 'ignore', 'ignore', fd], timeout: 16_000 })
  if (lock.error) fail(`获取记录文件锁失败：${detail(lock.error)}`, 4)
  if (lock.status !== 0) fail(`获取记录文件锁失败：${path}`, 4)

  let text: string
  try { text = utf8.decode(readFileSync(fd)) } catch (error) { fail(`读取当天记录失败：${detail(error)}`, 4) }
  if (sameCorrection(text, record)) return 'skipped-duplicate'
  const separator = text.length && !/[\r\n]$/.test(text) ? '\n' : ''
  writeFileSync(fd, `${separator}${JSON.stringify(record)}\n`)
  fsyncSync(fd)
  return 'appended'
}

function save(directory: string, filename: string, record: RecordRow) {
  const path = join(directory, filename)
  mkdirSync(directory, { recursive: true })
  const parent = openSync(directory, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW)
  try {
    const fd = openLog(parent, path, filename)
    try { return { status: appendLocked(fd, path, record), path, 时间: record.时间 } }
    finally { closeSync(fd) }
  } finally { closeSync(parent) }
}

try {
  const args = options()
  if (args.help) process.stdout.write(`${usage}\n`)
  else {
    const repo = projectRoot(args.repo)
    const record = validate(loadRecord(args.json, args.file), args.time)
    const docs = join(repo, 'docs')
    mkdirSync(docs, { recursive: true })
    if (realpathSync(docs) !== docs) fail('纠错记录的 docs 须为实体目录', 4)
    const result = save(join(docs, 'AI纠错记录'), `${record.时间.slice(0, 10)}.jsonl`, record)
    process.stdout.write(`${JSON.stringify(result)}\n`)
  }
} catch (error) {
  const expected = error instanceof CorrectionError
  process.stderr.write(`record_correction failed: ${expected ? error.message : `写入失败：${detail(error)}`}\n`)
  process.exitCode = expected ? error.exitCode : 4
}
