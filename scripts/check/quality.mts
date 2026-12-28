import { createHash } from 'node:crypto'
import { join } from 'node:path'
import type { Context, Finding } from './types.mts'
import { additionalMetrics, extraQuality, isQualitySource, pythonSource } from './quality-tools.mts'
import { verifiedBrowserBuildArtifact, verifiedManagedBuildArtifact } from './quality-build-artifact.mts'
import { floatingPromiseMetrics } from './isolation.mts'
import { qualityLintCache } from './quality-cache.mts'

export const metrics = ['max-depth', 'max-lines', 'max-lines-per-function', 'sonarjs/cognitive-complexity', 'floating-promise', ...additionalMetrics]

function isCompiledModule(path: string, inputs: ReadonlyMap<string, Buffer | undefined>, ts: typeof import('typescript')) {
  if (!path.endsWith('.mjs')) return false
  const source = inputs.get(path.slice(0, -4) + '.ts')
  const output = inputs.get(path)
  if (!source?.length || !output?.length) return false
  const result = ts.transpileModule(source.toString('utf8'), {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext, strict: true },
    reportDiagnostics: true,
  })
  return !result.diagnostics?.some(item => item.category === ts.DiagnosticCategory.Error)
    && output.equals(Buffer.from(result.outputText))
}

const lintRules: import('eslint').Linter.RulesRecord = {
  'max-depth': ['error', 3],
  'max-lines-per-function': ['error', { max: 80, skipBlankLines: true, skipComments: true }],
  'sonarjs/cognitive-complexity': ['error', 15],
  'max-lines': ['error', { max: 800, skipBlankLines: true, skipComments: true }],
}

export async function quality(context: Context): Promise<Finding[]> {
  const { root, files, size, qualityPhase } = context
  const candidates = files.filter(path => isQualitySource(path, size))
  if (!candidates.length) return []
  const [{ ESLint }, { default: tseslint }, { default: sonarjs }, { default: ts }] = await Promise.all([
    import('eslint'), import('typescript-eslint'), import('eslint-plugin-sonarjs'), import('typescript'),
  ])
  const inputs = new Map(candidates.map(path => [path, context.read(path)]))
  let started = performance.now()
  const generated = await Promise.all(candidates.filter(path => /\.(?:mjs|js)$/u.test(path)).map(async path => {
    if (path.endsWith('.js')) return await verifiedBrowserBuildArtifact(context, path, inputs) ? path : undefined
    if (isCompiledModule(path, inputs, ts)) return path
    const source = path.slice(0, -4) + '.ts'
    if (inputs.has(source) && await verifiedManagedBuildArtifact(context, path, source, inputs.get(path))) return path
  }))
  const skipped = new Set(generated)
  const sources = candidates.filter(path => !skipped.has(path))
  qualityPhase?.({ name: 'generated-artifacts', durationMs: Math.round(performance.now() - started) })
  const eslint = new ESLint({
    cwd: root,
    overrideConfigFile: true,
    overrideConfig: {
      files: ['**/*.{js,jsx,mjs,cjs,ts,tsx,mts,cts}'],
      languageOptions: { parser: tseslint.parser, parserOptions: { ecmaFeatures: { jsx: true } } },
      plugins: { sonarjs },
      linterOptions: { noInlineConfig: true, reportUnusedDisableDirectives: 'off' },
      rules: lintRules,
    },
  })
  const snapshot = { ...context, read: (path: string) => inputs.has(path) ? inputs.get(path) : context.read(path) }
  const findings: Finding[] = extraQuality(snapshot, sources)
  started = performance.now()
  findings.push(...floatingPromiseMetrics(context))
  qualityPhase?.({ name: 'floating-promises', durationMs: Math.round(performance.now() - started) })
  findings.push(...await lintInputSources(context, sources, inputs, eslint))
  return identifyFindings(findings, inputs)
}

async function lintInputSources({ root, noCache, qualityPhase }: Context, sources: string[],
  inputs: ReadonlyMap<string, Buffer | undefined>, eslint: import('eslint').ESLint) {
  const cache = qualityLintCache(lintRules, noCache), findings: Finding[] = []
  let hits = 0
  const started = performance.now()
  for (const path of sources.filter(file => !pythonSource.test(file))) {
    const data = inputs.get(path)?.toString('utf8')
    if (!data) continue
    const result = await cache(path, data, async () => {
      const rows = await eslint.lintText(data, { filePath: join(root, path) })
      return rows.flatMap(row => row.messages.map(({ line, column, ruleId, message, fatal }) => ({ line, column, ruleId, message, fatal })))
    })
    if (result.cached) hits++
    for (const issue of result.diagnostics) {
      if (issue.fatal) findings.push({ path, line: issue.line, message: '修复源文件语法或检查解析配置' })
      else if (issue.ruleId) findings.push({ path, line: issue.line, metric: issue.ruleId, detail: [issue.column, issue.message].join(' '), message: `降低复杂度或拆分超长代码（${issue.ruleId}）` })
    }
  }
  qualityPhase?.({ name: 'file-lint', durationMs: Math.round(performance.now() - started), cached: hits })
  return findings
}

function identifyFindings(findings: Finding[], inputs: ReadonlyMap<string, Buffer | undefined>) {
  const lines = new Map<string, string[]>()
  const occurrences = new Map<string, number>()
  function anchor(path: string, line?: number) {
    if (!lines.has(path)) lines.set(path, (inputs.get(path)?.toString('utf8') ?? '').split('\n'))
    return lines.get(path)!.slice(Math.max(0, (line ?? 1) - 3), line ?? 1).map(row => row.trim())
  }
  return findings.map(({ detail, ...finding }) => {
    if (!finding.metric) return finding
    const { path, line, relatedPath, relatedLine, metric, message } = finding
    const identity = JSON.stringify([path, metric, anchor(path, line), relatedPath,
      relatedPath && anchor(relatedPath, relatedLine), detail ?? message])
    const count = (occurrences.get(identity) ?? 0) + 1
    occurrences.set(identity, count)
    const fingerprint = createHash('sha256').update(JSON.stringify([identity, count])).digest('hex')
    return { ...finding, fingerprint }
  })
}
