import type { Check, Context, Finding } from './types.mts'

const source = /^(?:platform|runtime|plugins)\/.*(?:\.(?:[cm]?[tj]sx?|py|sh|json|ya?ml)|\/dsh-(?:dev|eval|deploy|platform))$/
const fixtures = /(?:^|\/)(?:node_modules|lib|dist|test|tests|fixtures|evidence|check)(?:\/|$)|(?:^|\/)test_[^/]+\.(?:py|[cm]?[tj]sx?)$|\.test\.[cm]?[tj]sx?$/
const migration = /^platform\/deploy\/mcp-(?:(?:schema-)?migration\.mts|migration-layout\.json|migrate\.mts)$/
const experiment = /evolution(?:\/|["',\s]+)experiments/
const credentials = /(?:mcpCredentialFile|mcpCredentialPaths|mcp_credential_paths|mcp_store_paths|mcp_legacy_alias|mcp-credential-layout\.json|credentials\/mcp-manager(?:[./"']|$)|mcp\/\.local\/credentials\b)/
const legacyStore = /(?:migrate_mcp_patch|migrate_mcp_credentials_locked|read_mcp_store|check_mcp_store|split_legacy_mcp|legacy_mcp_row|legacyLockFile|\blegacy\b|\.schemaVersion\s*={2,3}\s*1|\.schemaVersion\s*!={1,2}\s*1)/
const mcpStoreSources = new Set(['configuration-store.ts', 'configuration-codec.ts', 'configuration-json.ts', 'runtime-catalog.ts']
  .map(name => `packages/host/hep-mcp/contracts/${name}`))

export function legacyReferences({ files, read }: Context): Finding[] {
  const findings: Finding[] = []
  for (const path of files) {
    if (!(source.test(path) || mcpStoreSources.has(path)) || fixtures.test(path) || migration.test(path)) continue
    const isMcpStore = mcpStoreSources.has(path)
    for (const [offset, line] of (read(path)?.toString('utf8') ?? '').split('\n').entries()) {
      const location = { path, line: offset + 1 }
      if (experiment.test(line)) findings.push({ ...location, metric: 'experiment-path', message: '将旧 Experiment 路径退出当前程序和配置' })
      if (credentials.test(line)) findings.push({ ...location, metric: 'mcp-credential-path', message: '通过显式迁移退出 MCP 旧凭据文件入口' })
      if (isMcpStore && legacyStore.test(line)) {
        findings.push({ ...location, metric: 'mcp-v1-store', message: '将 MCP v1 读取或分拆限制在显式迁移' })
      }
    }
  }
  return findings
}

export const legacyMechanismsCheck: Check = {
  id: 'C-SSOT-05', mode: 'ratchet', scope: 'files', points: ['L'],
  metrics: ['experiment-path', 'mcp-credential-path', 'mcp-v1-store'], run: legacyReferences,
}
