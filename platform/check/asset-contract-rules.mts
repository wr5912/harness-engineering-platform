import { spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { basename, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { businessAgentsRoot } from '../plugin/src/workspace.ts'
import { workspaceLocalPath } from '../paths.mts'
import type { Check, Context, Finding } from './types.mts'

const contractPath = 'contract/asset-contract.v1.schema.json'
const platformSuite = 'platform/plugin/test/business-asset-contract.test.mjs'
const businessSuite = 'tools/test_check_agents.py'

function roots() {
  const data = process.env.HARNESS_ASSET_ROOT
  const business = process.env.HARNESS_BUSINESS_AGENTS_ROOT || (data ? businessAgentsRoot(data) : undefined)
  if (!business) throw Error('业务合同检查需要五仓环境或 HARNESS_BUSINESS_AGENTS_ROOT')
  return { assets: resolve(data ?? business), business: resolve(business) }
}

function moduleFrom(context: Context, name: string) {
  return pathToFileURL(resolve(context.root, 'platform/plugin/src/agents', name)).href
}

function suite(command: string, args: string[], cwd: string, path: string, env: NodeJS.ProcessEnv): Finding[] {
  const result = spawnSync(command, args, { cwd, encoding: 'utf8', timeout: 45_000, env })
  return result.status === 0 ? [] : [{ path, message: `业务资产合同样例测试失败：${result.error?.message ?? (result.stderr.trim() || result.stdout.trim())}` }]
}

export const assetContractRules: Check[] = [
  { id: 'C-CON-01', scope: 'files', points: ['L'], mode: 'block', run(context) {
    return context.files.flatMap(path => {
      if (path === 'platform/check/asset-contract-rules.mts' || !/\.(?:json|[cm]?[jt]sx?|ya?ml)$/.test(path)) return []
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
    const { verifyBusinessAssetCatalog } = await import(moduleFrom(context, 'business-asset-contract.ts')) as
      typeof import('../plugin/src/agents/business-asset-contract.ts')
    try { verifyBusinessAssetCatalog(business); return [] }
    catch (error) { return [{ path: contractPath, message: (error as Error).message }] }
  } },
  { id: 'C-CON-03', scope: 'files', points: ['L', 'R'], mode: 'block', async run(context) {
    const { assets } = roots()
    const { businessSources } = await import(moduleFrom(context, 'business-source.ts')) as
      typeof import('../plugin/src/agents/business-source.ts')
    try {
      const { errors } = businessSources(assets)
      return Object.entries(errors).map(([id, message]) => ({ path: `agents/${id}/harness.yaml`, message }))
    } catch (error) { return [{ path: 'manifest.yaml', message: (error as Error).message }] }
  } },
  { id: 'C-CON-04', scope: 'files', points: ['L'], mode: 'block', run(context) {
    const { business } = roots()
    const qualityPython = workspaceLocalPath(context.root, 'check-tools', 'quality', 'bin', 'python')
    const env: NodeJS.ProcessEnv = { ...process.env, HARNESS_BUSINESS_AGENTS_ROOT: business }
    // Git hook 的仓库定位只用于检查器；夹具会自行创建和管理测试仓库。
    for (const name of context.git(['rev-parse', '--local-env-vars']).trim().split(/\s+/)) delete env[name]
    return [
      ...suite(process.execPath, ['--test', platformSuite], context.root, platformSuite, env),
      ...suite(existsSync(qualityPython) ? qualityPython : process.env.HEP_PYTHON || 'python3',
        ['-m', 'pytest', '-q', businessSuite, '-k', 'asset_contract_fixtures'], business, businessSuite, env),
    ]
  } },
]
