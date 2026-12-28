import { spawnSync } from 'node:child_process'
import { join, matchesGlob, relative } from 'node:path'
import type { Check, Context, Finding } from './types.mts'

export const promiseSourcePatterns = [
  'packages/tooling/hep-deploy/platform-support/plugin/src/**/*.{ts,tsx}',
  'packages/client/hep-platform-client/src/**/*.{ts,tsx}',
  'packages/host/hep-mcp/src/manager-ui/**/*.{ts,tsx}',
  'packages/host/hep-mcp/src/lfx-{runtime,worker}.ts',
  'packages/host/{hep-instances,hep-delivery,hep-sdk,hep-gateway,hep-assistant-tools,hep-web,hep-persistence-postgres,hep-feedback,hep-compute-variants,hep-database-browser}/src/**/*.{ts,tsx}',
  'packages/host/hep-compute-variants/contracts/training-servers.ts',
  'packages/host/hep-business-control/contracts/{http-assessment-wire,http-identity-wire,http-policy-wire,provider-http}.ts',
  'packages/host/hep-business-control/contracts/{local-assessment-settings,local-identity-settings,local-policy-settings}.ts',
  'packages/host/hep-business-control/contracts/postgres-authority.ts',
  'packages/host/hep-instances/contracts/gateway-registration.ts',
  'packages/provider/hep-identity-provider/{src,contracts}/**/*.ts',
  'packages/provider/hep-assessment-provider/{src,contracts}/**/*.ts',
  'packages/provider/hep-policy-provider/{src,contracts}/**/*.ts',
  'packages/host/hep-context/contracts/platform-entry.ts',
  'packages/host/hep-gateway/contracts/entry.ts',
  'packages/tooling/hep-document-parser/*.mts',
]

function runTool(context: Context, executable: string, args: string[]) {
  const ran = spawnSync(join(context.root, 'scripts/check/node_modules/.bin', executable), args, {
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
  const files = context.allFiles.filter(path => promiseSourcePatterns.some(pattern => matchesGlob(path, pattern)) && context.size(path) > 0)
  if (!files.length) return []
  const rows: LintFile[] = runTool(context, 'eslint', ['--config', 'scripts/check/isolation-eslint.config.mts', '--format', 'json', ...files])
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
        '--config', 'scripts/check/isolation-dependencies.cjs', '--output-type', 'json',
        'packages/host/hep-web/src/index.ts', 'packages/host/hep-web/src/host-services.ts',
      ])
      if (!graph.summary.totalCruised) throw Error('未检查平台外壳依赖')
      return graph.summary.violations.map(({ from, to, via }) => ({
        path: from,
        message: `外壳依赖可选模块：${[...(via?.map(item => item.name) ?? []), to].filter((item, i, all) => item !== all[i - 1]).join(' → ')}`,
      }))
    },
  },
]
