import { spawnSync } from 'node:child_process'
import { resolve } from 'node:path'
import { checkDshApi } from '../dsh/api.mts'
import { inspectDshInternals } from '../dsh/boundary.mts'
import { businessAgentsRoot } from '../plugin/src/workspace.ts'
import type { Check, Context, Finding } from './types.mts'

const sourceLocation = /^(?:platform\/plugin\/src|runtime\/adapters\/dsh-web\/src|plugins|agents\/[^/]+\/dsh\/managed)\//
const sourceFile = /\.(?:[cm]?[tj]s|tsx|jsx|css)$/
const generated = /(?:^|\/)(?:node_modules|lib|dist|test|tests|fixtures|evidence)(?:\/|$)|\.test\.[cm]?[tj]sx?$/
function sourceBoundary(context: Context): Finding[] {
  const eligible = context.files.filter(path => sourceLocation.test(path) && sourceFile.test(path) && !generated.test(path)
    && context.size(path) <= 1_000_000)
  return eligible.flatMap(path => inspectDshInternals(path, context.read(path)?.toString('utf8') ?? ''))
}

export const externalChecks: Check[] = [
  { id: 'C-EXT-01', mode: 'block', scope: 'files', points: ['L', 'B'], run: sourceBoundary },
  { id: 'C-EXT-02', mode: 'block', scope: 'files', points: ['B'], run(context) {
    const data = process.env.HARNESS_ASSET_ROOT
    const business = process.env.HARNESS_BUSINESS_AGENTS_ROOT || (data ? businessAgentsRoot(data) : undefined)
    if (!business) throw Error('构建前请用五仓环境或 HARNESS_BUSINESS_AGENTS_ROOT 明确业务仓')
    return checkDshApi(context.root, resolve(business), undefined, undefined, data).findings
  } },
  { id: 'C-EXT-03', mode: 'block', scope: 'files', points: ['L'], run(context) {
    const path = 'platform/plugin/test/mcp-contracts.test.mjs'
    const result = spawnSync(process.execPath, ['--test', '--test-name-pattern', 'C-EXT-03', path],
      { cwd: context.root, encoding: 'utf8', timeout: 45_000 })
    return result.status === 0 ? [] : [{ path, message: `OpenAPI 逐操作合同回归失败：${result.error?.message ?? result.stdout.trim()}` }]
  } },
]
