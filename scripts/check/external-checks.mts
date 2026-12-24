import { spawnSync } from 'node:child_process'
import { resolve } from 'node:path'
import { inspectDshInternals } from '../../packages/tooling/hep-deploy/dsh/boundary.mts'
import { businessAgentsRoot } from '../../packages/host/hep-context/contracts/workspace.ts'
import { checkRole } from './repository-checks.mts'
import type { Check, Context, Finding } from './types.mts'

const sourceLocation = /^(?:packages\/tooling\/hep-deploy\/platform-support\/plugin\/src|packages\/(?:host|provider|client|runtime)\/[^/]+\/src|apps\/web\/dsh-adapter\/src|packages\/runtime\/hep-business-runtime\/adapter|plugins|agents\/[^/]+\/(?:dsh\/managed|dsh-home\/profiles\/(?:web|sdk)\/harness-bundle\/plugins))\//
const pluginPackageLocation = /^packages\/[a-z0-9-]+\/[a-z0-9-]+\//u
const sourceFile = /\.(?:[cm]?[tj]s|tsx|jsx|css)$/
const generated = /(?:^|\/)(?:node_modules|lib|dist|test|tests|fixtures|evidence)(?:\/|$)|\.test\.[cm]?[tj]sx?$|(?:^|\/)test_[^/]+\.[cm]?[tj]sx?$/
function sourceBoundary(context: Context): Finding[] {
  const role = checkRole(context.root)
  const pluginRepository = role === 'platformPlugins' || role === 'businessPlugins'
  const eligible = context.files.filter(path => (sourceLocation.test(path) || pluginRepository && pluginPackageLocation.test(path))
    && sourceFile.test(path) && !generated.test(path)
    && context.size(path) <= 1_000_000)
  return eligible.flatMap(path => inspectDshInternals(path, context.read(path)?.toString('utf8') ?? ''))
}

export const externalChecks: Check[] = [
  { id: 'C-EXT-01', mode: 'block', scope: 'files', points: ['L', 'B'], run: sourceBoundary },
  { id: 'C-EXT-02', mode: 'block', scope: 'files', points: ['B'], async run(context) {
    const data = process.env.HARNESS_ASSET_ROOT
    const business = process.env.HARNESS_BUSINESS_AGENTS_ROOT || (data ? businessAgentsRoot(data) : undefined)
    if (!business) throw Error('构建前请用集成工作区或 HARNESS_BUSINESS_AGENTS_ROOT 明确业务仓')
    const { checkDshApi } = await import('../../packages/tooling/hep-deploy/dsh/api.mts')
    return checkDshApi(context.root, resolve(business), undefined, undefined, data).findings
  } },
  { id: 'C-EXT-03', mode: 'block', scope: 'files', points: ['L'], run(context) {
    const path = 'tests/platform/hep-mcp/mcp-contracts.test.mjs'
    const fixtures = resolve(context.root, 'tests/support/composition-fixtures.mjs')
    const result = spawnSync(process.execPath, ['--import', fixtures, '--test', '--test-name-pattern', 'C-EXT-03', path],
      { cwd: context.root, encoding: 'utf8', timeout: 45_000 })
    return result.status === 0 ? [] : [{ path, message: `OpenAPI 逐操作合同回归失败：${result.error?.message ?? result.stdout.trim()}` }]
  } },
]
