import { spawnSync } from 'node:child_process'
import { join, relative } from 'node:path'
import type { Check, Context, Finding } from './types.mts'

function runTool(context: Context, executable: string, args: string[]) {
  const ran = spawnSync(join(context.root, 'platform/check/node_modules/.bin', executable), args, {
    cwd: context.root, encoding: 'utf8', timeout: 120_000, maxBuffer: 64 * 1024 * 1024,
  })
  if (ran.error) throw ran.error
  if (ran.status !== 0 && ran.status !== 1 || !ran.stdout) {
    throw Error(`${executable} 未生成检查报告（${ran.status ?? ran.signal}）：${ran.stderr.trim().slice(0, 800)}`)
  }
  return JSON.parse(ran.stdout)
}

const floating = '@typescript-eslint/no-floating-promises'
const misused = '@typescript-eslint/no-misused-promises'
type LintMessage = { ruleId: string | null; message: string; line?: number }
type LintFile = { filePath: string; messages: LintMessage[] }
const lintCache = new WeakMap<Context['read'], LintFile[]>()

function promiseLint(context: Context): LintFile[] {
  const cached = lintCache.get(context.read)
  if (cached) return cached
  const files = context.allFiles.filter(path => /^platform\/plugin\/src\/.+\.tsx?$/.test(path) && context.size(path) > 0)
  if (!files.length) return []
  const rows: LintFile[] = runTool(context, 'eslint', ['--config', 'platform/check/isolation-eslint.config.mts', '--format', 'json', ...files])
  lintCache.set(context.read, rows)
  return rows
}

export function floatingPromiseMetrics(context: Context): Finding[] {
  return promiseLint(context).flatMap(row => row.messages.filter(item => item.ruleId === floating).map(({ message, line }) => ({
    path: relative(context.root, row.filePath), line, message, metric: 'floating-promise',
  })))
}

function promiseFindings(context: Context): Finding[] {
  const rows = promiseLint(context)
  if (!rows.length) return []
  const changed = new Set([
    ...context.added,
    ...context.git(['diff', '--name-only', '-z', 'HEAD']).split('\0'),
  ])
  return rows.flatMap(row => {
    const path = relative(context.root, row.filePath)
    return row.messages.map(({ ruleId, message, line }) => ({
      path, line, message,
      ...(!changed.has(path) && ruleId === floating ? { metric: 'floating-promise' } : {}),
      ...(!changed.has(path) && ruleId === misused ? { metric: 'misused-promise' } : {}),
    }))
  })
}

type CruiseViolation = { from: string; to: string; via?: { name: string }[] }

export const isolationChecks: Check[] = [
  {
    id: 'C-ISO-01', mode: 'ratchet', scope: 'files', points: ['L'],
    metrics: ['floating-promise', 'misused-promise'],
    run: promiseFindings,
  },
  {
    id: 'C-ISO-02', mode: 'block', scope: 'files', points: ['L'],
    run(context) {
      const graph: { summary: { violations: CruiseViolation[]; totalCruised: number } } = runTool(context, 'depcruise', [
        '--config', 'platform/check/isolation-dependencies.cjs', '--output-type', 'json', 'platform/plugin/src/index.ts',
      ])
      if (!graph.summary.totalCruised) throw Error('未检查平台外壳依赖')
      return graph.summary.violations.map(({ from, to, via }) => ({
        path: from,
        message: `外壳依赖可选模块：${[...(via?.map(item => item.name) ?? []), to].filter((item, i, all) => item !== all[i - 1]).join(' → ')}`,
      }))
    },
  },
]
