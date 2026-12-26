import { createHash, randomUUID } from 'node:crypto'
import { lstatSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { ensureDirectory } from '../../packages/host/hep-context/contracts/directory-layout.ts'
import type { LintMessage } from 'eslint'

type Diagnostic = Pick<LintMessage, 'line' | 'column' | 'ruleId' | 'message' | 'fatal'>
type Receipt = { key: string; sha256: string; diagnostics: Diagnostic[] }
const hash = (input: string | Buffer) => createHash('sha256').update(input).digest('hex')
const directory = resolve(fileURLToPath(new URL('../../', import.meta.url)))
const rules = new Set(['max-depth', 'max-lines', 'max-lines-per-function', 'sonarjs/cognitive-complexity'])

function valid(row: Diagnostic) {
  return Number.isSafeInteger(row.line) && row.line > 0 && Number.isSafeInteger(row.column) && row.column > 0
    && typeof row.message === 'string' && (row.fatal === true ? row.ruleId === null : rules.has(row.ruleId ?? ''))
}

function read(path: string, key: string) {
  try {
    const info = lstatSync(path, { throwIfNoEntry: false })
    if (!info?.isFile() || info.size > 4 * 1024 * 1024) return
    const row = JSON.parse(readFileSync(path, 'utf8')) as Receipt
    if (row.key === key && Array.isArray(row.diagnostics) && row.sha256 === hash(JSON.stringify(row.diagnostics))
      && row.diagnostics.every(valid)) return row.diagnostics
  } catch { /* 缓存缺损时重新分析。 */ }
}

function save(path: string, key: string, diagnostics: Diagnostic[]) {
  const pending = path + '.' + randomUUID()
  try {
    writeFileSync(pending, JSON.stringify({ key, sha256: hash(JSON.stringify(diagnostics)), diagnostics }), { flag: 'wx', mode: 0o600 })
    renameSync(pending, path)
  } catch { /* 缓存不可写时仍返回当前分析结果。 */ }
  finally { try { rmSync(pending, { force: true }) } catch { /* 下次重新分析。 */ } }
}

export function qualityLintCache(configuration: object, disabled?: boolean) {
  let cache: string | undefined, environment = ''
  if (!disabled) {
    try {
      cache = ensureDirectory(dirname(directory), join(basename(directory), '.tmp/cache/quality-lint'))
      environment = hash(JSON.stringify([process.versions.node, configuration,
        ...['package.json', 'pnpm-lock.yaml', 'quality.mts', 'quality-cache.mts'].map(file => hash(readFileSync(new URL(file, import.meta.url))))]))
    } catch { cache = undefined }
  }
  return async (path: string, source: string, lint: () => Promise<Diagnostic[]>) => {
    if (!cache) return { diagnostics: await lint(), cached: false }
    const key = hash(JSON.stringify([environment, path, hash(source)]))
    const file = join(cache, key + '.json'), diagnostics = read(file, key)
    if (diagnostics) return { diagnostics, cached: true }
    const result = await lint()
    save(file, key, result)
    return { diagnostics: result, cached: false }
  }
}
