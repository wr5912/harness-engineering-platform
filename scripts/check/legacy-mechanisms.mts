import type { Check, Context, Finding } from './types.mts'

const source = /^(?:apps|packages|platform|runtime|plugins)\/.*(?:\.(?:[cm]?[tj]sx?|py|sh|json|ya?ml)|\/dsh-(?:dev|eval|deploy|platform))$/
const fixtures = /(?:^|\/)(?:node_modules|lib|dist|test|tests|fixtures|evidence)(?:\/|$)|(?:^|\/)test_[^/]+\.(?:py|[cm]?[tj]sx?)$|\.test\.[cm]?[tj]sx?$/
const mcpMigration = /^(?:platform\/deploy|packages\/tooling\/hep-deploy)\/mcp-(?:(?:schema-)?migration\.mts|migration-layout\.json|migrate\.mts)$/
// 两个固定提交读取入口按已封存身份读取历史资产。
const historicalAssets = new Set([
  'packages/host/hep-assets/contracts/version-source.ts',
  'packages/host/hep-assets/src/fixed-asset.ts',
])
const oldRegistry = /registry\/agents(?:[/"'`]|$)|["'`]registry["'`]\s*,\s*["'`]agents["'`]/
const registryPathContract = 'packages/host/hep-context/contracts/paths.ts'
const experiment = /evolution(?:\/|["',\s]+)experiments/
const credentials = /(?:mcpCredentialFile|mcpCredentialPaths|mcp_credential_paths|mcp_store_paths|mcp_legacy_alias|mcp-credential-layout\.json|credentials\/mcp-manager(?:[./"']|$)|mcp\/\.local\/credentials\b)/
const legacyStore = /(?:migrate_mcp_patch|migrate_mcp_credentials_locked|read_mcp_store|check_mcp_store|split_legacy_mcp|legacy_mcp_row|legacyLockFile|\blegacy\b|\.schemaVersion\s*={2,3}\s*1|\.schemaVersion\s*!={1,2}\s*1)/
const mcpStoreSources = new Set(['configuration-store.ts', 'configuration-codec.ts', 'configuration-json.ts', 'runtime-catalog.ts']
  .map(name => `packages/host/hep-mcp/contracts/${name}`))

const legacyRules = [
  { matches: experiment, applies: (path: string) => !historicalAssets.has(path), metric: 'experiment-path',
    message: '将旧 Experiment 路径退出当前程序和配置' },
  { matches: credentials, applies: (path: string) => !mcpMigration.test(path), metric: 'mcp-credential-path',
    message: '通过显式迁移退出 MCP 旧凭据文件入口' },
  { matches: oldRegistry, applies: (path: string) => path !== registryPathContract, metric: 'agent-registry',
    message: '业务来源按所属业务仓及固定提交解析，移除旧登记入口' },
  { matches: legacyStore, applies: (path: string) => mcpStoreSources.has(path), metric: 'mcp-v1-store',
    message: '将 MCP v1 读取或分拆限制在显式迁移' },
]

export function legacyReferences({ files, read }: Pick<Context, 'files' | 'read'>): Finding[] {
  const findings: Finding[] = []
  for (const path of files.filter(path => source.test(path) && !fixtures.test(path))) {
    const rules = legacyRules.filter(rule => rule.applies(path))
    const lines = (read(path)?.toString('utf8') ?? '').split('\n')
    lines.forEach((line, index) => {
      for (const { metric, message } of rules.filter(rule => rule.matches.test(line))) {
        findings.push({ path, line: index + 1, metric, message })
      }
    })
  }
  return findings
}

export const legacyMechanismsCheck: Check = {
  id: 'C-SSOT-05', mode: 'ratchet', scope: 'files', points: ['L'],
  metrics: legacyRules.map(rule => rule.metric), run: legacyReferences,
}
