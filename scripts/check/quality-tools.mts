import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { workspaceLocalPath } from '../../packages/host/hep-context/contracts/paths.ts'
import { allocatePublicationScratch } from '../../packages/host/hep-context/contracts/migration-file.ts'
import { aggregateDependencyConsumers } from './quality-dependencies.mts'
import type { Context, Finding } from './types.mts'

const directory = dirname(fileURLToPath(import.meta.url))
const program = resolve(directory, '../..')
export const pythonSource = /\.py$|(?:^|\/)dsh-(?:dev|eval)$/
export const additionalMetrics = ['duplicate-blocks', 'ruff-complexity', 'python-file-lines', 'unused-python',
  'unused-js-files', 'unused-js-exports', 'unused-js-dependencies']

export function isQualitySource(path: string, size: Context['size']): boolean {
  return (/\.[cm]?[tj]sx?$/.test(path) || pythonSource.test(path))
    && !/\.d\.[cm]?ts$|\.test\.[cm]?[tj]sx?$|(?:^|\/)test_.*\.py$|_test\.py$/.test(path)
    && !/(?:^|\/)(?:\.[^/]+|tests?|fixtures?|examples?|templates?|node_modules|dist|lib|artifacts|evidence)(?:\/|$)/.test(path)
    // C-DATA-01 处置超出入仓合同的历史制品，源码度量跳过这些体积失控的文件。
    && size(path) <= 1_000_000
}

function tool(command: string, args: string[], cwd: string, allow: number[]) {
  const result = spawnSync(command, args, { cwd, encoding: 'utf8', timeout: 90_000, maxBuffer: 32 * 1024 * 1024 })
  if (result.error || !allow.includes(result.status ?? -1)) throw Error(`${command} 无法生成度量（${result.error?.message ?? result.status}）`)
  return result.stdout
}

function pythonTool(name: 'ruff' | 'vulture') {
  const prepared = workspaceLocalPath(program, 'check-tools', 'quality', 'bin', name)
  const explicit = name === 'ruff' ? process.env.HEP_RUFF : process.env.HEP_VULTURE
  return explicit || (existsSync(prepared) ? prepared : name)
}

function duplicates(snapshot: string, output: string, original: Map<string, string>): Finding[] {
  tool(process.execPath, [join(directory, 'node_modules/jscpd/bin/jscpd'), snapshot, '--silent', '--absolute',
    '--reporters', 'json', '--output', output, '--max-size', '1mb', '--max-lines', '20000', '--no-gitignore'], snapshot, [0])
  const path = join(output, 'jscpd-report.json')
  if (!existsSync(path)) return []
  const report = JSON.parse(readFileSync(path, 'utf8'))
  return (report.duplicates as Array<{ firstFile: { name: string, start: number }; secondFile: { name: string, start: number }, fragment: string }>).map(({ firstFile, secondFile, fragment }) => {
    const path = original.get(resolve(snapshot, firstFile.name)) ?? relative(snapshot, firstFile.name)
    const other = original.get(resolve(snapshot, secondFile.name)) ?? relative(snapshot, secondFile.name)
    return { path, relatedPath: other, line: firstFile.start, relatedLine: secondFile.start, metric: 'duplicate-blocks', detail: fragment,
      message: `复用 ${other}:${secondFile.start} 的现有代码` }
  })
}

function pythonQuality(snapshot: string, files: string[], original: Map<string, string>): Finding[] {
  if (!files.length) return []
  const report = JSON.parse(tool(pythonTool('ruff'), ['check', '--no-cache', '--config', join(directory, 'quality-ruff.toml'), '--output-format', 'json', ...files], snapshot, [0, 1]))
  const complexity: Finding[] = report.map((item: { filename: string, location: { row: number }, message: string }) => ({
    path: original.get(resolve(snapshot, item.filename)) ?? relative(snapshot, item.filename), line: item.location.row,
    metric: 'ruff-complexity', detail: item.message, message: '拆分超过 15 的 Python 函数复杂度',
  }))
  const unused = tool(pythonTool('vulture'), ['--min-confidence', '80', ...files], snapshot, [0, 3])
  for (const line of unused.trim().split('\n')) {
    const match = /^(.+):(\d+): /.exec(line)
    if (match) complexity.push({ path: original.get(resolve(snapshot, match[1])) ?? relative(snapshot, resolve(snapshot, match[1])),
      line: Number(match[2]), metric: 'unused-python', message: '核对 Python 声明的消费者' })
  }
  return complexity
}

function unusedJavaScript(context: Context): Finding[] {
  if (!context.allFiles.includes('packages/tooling/hep-deploy/platform-support/plugin/package.json')) return []
  const project = join(context.root, 'packages/tooling/hep-deploy/platform-support/plugin')
  const result = JSON.parse(tool(process.execPath, [join(directory, 'node_modules/knip/bin/knip.js'), '--config', join(directory, 'quality-knip.mts'),
    '--reporter', 'json', '--no-progress', '--no-config-hints'], project, [0, 1]))
  const sourcePath = (path: string) => relative(context.root, resolve(project, path))
  type DependencyIssue = { name: string; line?: number }
  const importer = 'packages/tooling/hep-deploy/platform-support/plugin/package.json'
  const issues: { file: string; exports?: DependencyIssue[]; dependencies?: DependencyIssue[]; devDependencies?: DependencyIssue[] }[] = result.issues ?? []
  const deps = (issue: typeof issues[number]) => [...issue.dependencies ?? [], ...issue.devDependencies ?? []]
  const aggregate = new Set(issues.filter(issue => sourcePath(issue.file) === importer).flatMap(issue => deps(issue).map(item => item.name)))
  const consumed = aggregate.size ? aggregateDependencyConsumers(context, aggregate) : new Set<string>()
  const findings: Finding[] = (result.files ?? []).map((path: string) => ({
    path: sourcePath(path), metric: 'unused-js-files', message: '核对源码文件的运行入口与消费者',
  }))
  for (const issue of issues) {
    const path = sourcePath(issue.file)
    for (const item of issue.exports ?? []) findings.push({ path, line: item.line, metric: 'unused-js-exports', message: `核对导出 ${item.name} 的消费者` })
    for (const item of deps(issue)) {
      if (path === importer && consumed.has(item.name)) continue
      findings.push({ path, line: item.line, metric: 'unused-js-dependencies', message: `核对依赖 ${item.name} 的消费者` })
    }
  }
  return findings
}

export function extraQuality(context: Context, sources: string[]): Finding[] {
  if (!sources.length) return []
  const scratch = allocatePublicationScratch(program), snapshot = join(scratch.path, 'source')
  const original = new Map<string, string>(), python: string[] = [], lengths: Finding[] = []
  try {
    for (const path of sources) {
      const text = context.read(path)?.toString('utf8')
      if (!text?.trim()) continue
      const isPython = pythonSource.test(path)
      const target = join(snapshot, path + (isPython && !path.endsWith('.py') ? '.py' : ''))
      mkdirSync(dirname(target), { recursive: true })
      writeFileSync(target, text, { mode: 0o600 })
      original.set(target, path)
      if (!isPython) continue
      python.push(target)
      const count = text.split('\n').filter(line => line.trim() && !line.trimStart().startsWith('#')).length
      if (count > 800) lengths.push({ path, line: 1, metric: 'python-file-lines', detail: String(count), message: '拆分超过 800 行的 Python 文件' })
    }
    if (!original.size) return []
    return [...lengths,
      ...measureQuality(context, 'jscpd', () => duplicates(snapshot, join(scratch.path, 'report'), original)),
      ...measureQuality(context, 'ruff-vulture', () => pythonQuality(snapshot, python, original)),
      ...measureQuality(context, 'knip', () => unusedJavaScript(context))]
  } finally { scratch.close() }
}

function measureQuality(context: Context, name: string, run: () => Finding[]) {
  const started = performance.now()
  try { return run() }
  finally { context.qualityPhase?.({ name, durationMs: Math.round(performance.now() - started) }) }
}
