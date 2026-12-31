import { spawnSync } from 'node:child_process'
import { lstatSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { parse } from 'yaml'
import { inspectDshInternals } from '../../packages/tooling/hep-deploy/dsh/boundary.mts'
import { businessAgentsRoot } from '../../packages/host/hep-context/contracts/workspace.ts'
import { checkRole } from './repository-checks.mts'
import type { Check, Context, Finding } from './types.mts'

const sourceLocation = /^(?:packages\/tooling\/hep-deploy\/platform-support\/plugin\/src|packages\/(?:host|provider|client|runtime)\/[^/]+\/src|apps\/web\/dsh-adapter\/src|packages\/runtime\/hep-business-runtime\/adapter|plugins|agents\/[^/]+\/(?:dsh\/managed|dsh-home\/profiles\/(?:web|sdk)\/harness-bundle\/plugins))\//
const pluginPackageLocation = /^packages\/[^/]+\/[^/]+\//u
const sourceFile = /\.(?:[cm]?[tj]s|tsx|jsx|css)$/
const generated = /(?:^|\/)(?:node_modules|lib|dist|test|tests|fixtures|evidence)(?:\/|$)|\.test\.[cm]?[tj]sx?$|(?:^|\/)test_[^/]+\.[cm]?[tj]sx?$/
function retiredPluginWorkflow(context: Context): Finding[] {
  const path = '.github/workflows/plugins.yml'
  if (!context.files.includes(path)) return []
  const workflow = parse(context.read(path)?.toString('utf8') ?? '')
  const jobs = Object.values(workflow?.jobs ?? {}) as Array<{ uses?: string; environment?: string }>
  if (workflow?.on?.workflow_dispatch || workflow?.on?.push?.tags || workflow?.on?.push?.['tags-ignore']
    || jobs.some(job => job.uses?.includes('/plugin-release.yml@') || job.environment === 'plugin-release')) {
    return [{ path, message: '插件签发使用 Git 签名标签；仓库工作流只保留源码合入检查' }]
  }
  return []
}

function sourceBoundary(context: Context): Finding[] {
  const role = checkRole(context.root)
  const pluginRepository = role === 'platformPlugins' || role === 'businessPlugins'
  const eligible = context.files.filter(path => (sourceLocation.test(path) || pluginRepository && pluginPackageLocation.test(path))
    && sourceFile.test(path) && !generated.test(path)
    && context.size(path) <= 1_000_000)
  return [...(pluginRepository ? retiredPluginWorkflow(context) : []),
    ...eligible.flatMap(path => inspectDshInternals(path, context.read(path)?.toString('utf8') ?? ''))]
}

export const externalChecks: Check[] = [
  { id: 'C-EXT-01', mode: 'block', scope: 'files', points: ['L', 'B'], run: sourceBoundary },
  { id: 'C-EXT-02', mode: 'block', scope: 'files', points: ['B'], async run(context) {
    const data = process.env.HARNESS_ASSET_ROOT
    const business = process.env.HARNESS_BUSINESS_AGENTS_ROOT || (data ? businessAgentsRoot(data) : undefined)
    if (!business) throw Error('构建前请用集成工作区或 HARNESS_BUSINESS_AGENTS_ROOT 明确业务仓')
    const { checkDshApi } = await import('../../packages/tooling/hep-deploy/dsh/api.mts')
    const findings = checkDshApi(context.root, resolve(business), undefined, undefined, data).findings
    if (findings.length) return findings
    const control = dirname(context.root)
    const sourcesFile = join(control, '.hep/sources.json')
    if (!lstatSync(sourcesFile, { throwIfNoEntry: false })?.isFile()) return findings
    const { verifyPluginBuildInputs } = await import(pathToFileURL(join(control, 'tools/plugin-consumption.mts')).href)
    await verifyPluginBuildInputs(control, resolve(business), process.env.HEP_LAB_PLUGIN_PUBLICATIONS)
    return findings
  } },
  { id: 'C-EXT-03', mode: 'block', scope: 'files', points: ['L'], run(context) {
    const path = 'tests/platform/hep-mcp/mcp-contracts.test.mjs'
    const fixtures = resolve(context.root, 'tests/support/composition-fixtures.mjs')
    const result = spawnSync(process.execPath, ['--import', fixtures, '--test', '--test-name-pattern', 'C-EXT-03', path],
      { cwd: context.root, encoding: 'utf8', timeout: 45_000 })
    return result.status === 0 ? [] : [{ path, message: `OpenAPI 逐操作合同回归失败：${result.error?.message ?? result.stdout.trim()}` }]
  } },
]
