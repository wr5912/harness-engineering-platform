import { spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { basename, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { businessAgentsRoot } from '../../packages/host/hep-context/contracts/workspace.ts'
import { platformPluginTypeSources } from '../../packages/host/hep-context/contracts/plugin-catalog.ts'
import type { Check, Context, Finding } from './types.mts'

const contractPath = 'contract/asset-contract.v1.schema.json'
const platformSuite = 'tests/platform/hep-assets/business-asset-contract.test.mjs'
const businessSuite = 'tools/check-agents.test.mjs'
const businessPythonSuite = 'tools/test_check_agents.py'

function roots() {
  const data = process.env.HARNESS_ASSET_ROOT
  const business = process.env.HARNESS_BUSINESS_AGENTS_ROOT || (data ? businessAgentsRoot(data) : undefined)
  if (!business) throw Error('业务合同检查需要集成工作区或 HARNESS_BUSINESS_AGENTS_ROOT')
  return { assets: resolve(data ?? business), business: resolve(business) }
}

function suite(args: string[], cwd: string, path: string, env: NodeJS.ProcessEnv): Finding[] {
  const result = spawnSync(process.execPath, ['--test', '--test-reporter=tap', ...args], { cwd, encoding: 'utf8', timeout: 45_000, env })
  if (result.status === 0 && /^# tests [1-9]\d*$/m.test(result.stdout)) return []
  const detail = result.error?.message ?? (result.stderr?.trim() || result.stdout?.trim() || '没有发现业务资产合同样例')
  return [{ path, message: `业务资产合同样例测试失败：${detail}` }]
}

function businessContractSuite(business: string, env: NodeJS.ProcessEnv): Finding[] {
  if (existsSync(resolve(business, businessSuite))) return suite(['--test-name-pattern', 'asset_contract_fixtures', businessSuite], business, businessSuite, env)
  const result = spawnSync('pytest', ['-q', '-p', 'no:cacheprovider', `${businessPythonSuite}::test_asset_contract_fixtures`], {
    cwd: business, encoding: 'utf8', timeout: 45_000, env: { ...env, PYTHONDONTWRITEBYTECODE: '1' },
  })
  if (result.status === 0 && /^[1-9]\d* passed\b/m.test(result.stdout)) return []
  const detail = result.error?.message ?? (result.stderr?.trim() || result.stdout?.trim() || '没有发现业务资产合同样例')
  return [{ path: businessPythonSuite, message: `业务资产合同样例测试失败：${detail}` }]
}

export const assetContractRules: Check[] = [
  { id: 'C-CON-01', scope: 'files', points: ['L'], mode: 'block', run(context) {
    return context.files.flatMap(path => {
      if (path === 'scripts/check/asset-contract-rules.mts' || !/\.(?:json|[cm]?[jt]sx?|ya?ml)$/.test(path)) return []
      const sameName = /^asset-contract\.v\d+\.schema\.json$/.test(basename(path))
      const text = context.read(path)?.toString('utf8') ?? ''
      const sameId = /https:\/\/schemas\.hep-lab\.invalid\/business\/asset-contract\/\d+\./.test(text)
      const inline = /["']?properties["']?\s*:\s*\{/.test(text) && /["']?schema_version["']?\s*:/.test(text)
        && /["']?loadable_assets["']?\s*:\s*\{\s*(?:["']?(?:type|properties)["']?|["']\$ref["'])\s*:/.test(text)
      return sameName || sameId || inline ? [{ path, message: '业务资产合同的 schema 由业务仓提供，移除平台副本' }] : []
    })
  } },
  { id: 'C-CON-02', scope: 'files', points: ['B'], mode: 'block', async run(context) {
    const { business } = roots()
    try {
      const [source] = platformPluginTypeSources(context.root)['@harness-engineering-platform/hep-assets/business-asset-contract'] ?? []
      if (!source) throw Error('H02 未登记业务资产合同入口')
      const { verifyBusinessAssetCatalog } = await import(pathToFileURL(source).href) as
        typeof import('../../packages/host/hep-assets/contracts/business-asset-contract.ts')
      verifyBusinessAssetCatalog(business)
      return []
    }
    catch (error) { return [{ path: contractPath, message: (error as Error).message }] }
  } },
  { id: 'C-CON-03', scope: 'files', points: ['L', 'R'], mode: 'block', async run(context) {
    const { assets } = roots()
    try {
      const [source] = platformPluginTypeSources(context.root)['@harness-engineering-platform/hep-assets/source'] ?? []
      if (!source) throw Error('H02 未登记业务资产来源入口')
      const { businessSources } = await import(pathToFileURL(source).href) as typeof import('@harness-engineering-platform/hep-assets/source')
      const { errors } = businessSources(assets)
      return Object.entries(errors).map(([id, message]) => ({ path: `agents/${id}/harness.yaml`, message }))
    } catch (error) { return [{ path: 'manifest.yaml', message: (error as Error).message }] }
  } },
  { id: 'C-CON-04', scope: 'files', points: ['L'], mode: 'block', run(context) {
    const { business } = roots()
    const env: NodeJS.ProcessEnv = { ...process.env, HARNESS_BUSINESS_AGENTS_ROOT: business }
    // Git hook 的仓库定位只用于检查器；夹具会自行创建和管理测试仓库。
    for (const name of context.git(['rev-parse', '--local-env-vars']).trim().split(/\s+/)) delete env[name]
    return [
      ...suite([platformSuite], context.root, platformSuite, env),
      ...businessContractSuite(business, env),
    ]
  } },
]
