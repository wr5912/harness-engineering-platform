import { readdirSync } from 'node:fs'
import { join } from 'node:path'

/** 构建和源码模式对同一组运行文件计算实现摘要。 */
export function mcpImplementationFiles(programRoot: string): string[] {
  const implementationFiles = ['definition.ts', 'compositions.ts', 'composition-contract.ts', 'composition-providers.ts', 'composition-version.ts', 'json-canonical.ts', 'connections.ts', 'executor.ts', 'source-digest.ts', 'workflow-graph.ts', 'workflow-runs.ts', 'execution-receipts.ts', 'index.ts', 'openapi.ts', 'openapi-client.ts', 'openapi-http.ts', 'native.ts', 'nested.ts', 'extension.ts', 'control.ts', 'manager.ts', 'platform-manager.ts', 'draft-bindings.ts', 'client-http.ts', 'contract-probe.ts', 'contract-monitor.ts', 'contract-tools.ts', 'implementation-files.mts']
    .map(file => `platform/plugin/src/mcp/${file}`)
    .concat(['runtime/adapters/dsh-web/src/resolve-runtime.ts', 'platform/plugin/build.mjs', 'platform/plugin/build-runtime.mts', 'platform/plugin/business-boundary.mts', 'platform/plugin/package.json', 'platform/plugin/pnpm-lock.yaml', 'platform/plugin/src/index.ts',
      'platform/plugin/src/platform-entry.ts', 'platform/plugin/src/business-identity.ts', 'platform/plugin/src/platform-rpc.ts', 'platform/plugin/src/rpc-failure.ts', 'platform/plugin/src/modules/mcp-routes.ts', 'platform/plugin/src/modules/rpc.ts',
      'platform/plugin/src/evaluation/model-attempts.ts', 'platform/plugin/src/workflows/graph.ts',
      ...['contracts.ts', 'core.ts', 'gateway.ts', 'group-link.ts', 'providers.ts', 'replica.ts', 'reports.ts', 'provider-registry.ts', 'provider-transport.ts', 'provider-evidence.ts'].map(file => `platform/plugin/src/business-control/${file}`),
      'packages/business-host/src/runtime.ts', 'packages/business-control/src/dsh-adapter.ts', 'packages/business-control/src/contracts.ts',
      ...['mcp-platform-gateway.ts', 'mcp-client-core.ts', 'mcp-group-server.ts', 'openapi.ts', 'connection.ts', 'resource-address.ts', 'limits.ts', 'discovery.ts'].map(file => `plugins/mcp-manager/${file}`),
      'platform/plugin/src/mcp/store.ts', 'platform/mcp/contracts.mts', 'platform/store/mcp-contracts.mts',
      'platform/store/mcp-credentials.mts', 'platform/store/mcp-credentials-projection.mts', 'platform/deploy/mcp-schema-migration.mts',
      'platform/deploy/mcp-migration-layout.json'])
  for (const directory of ['agent-access', 'instances/external']) {
    const base = `platform/plugin/src/${directory}`
    for (const file of (readdirSync(join(programRoot, base))).filter(file => file.endsWith('.ts')).sort()) implementationFiles.push(`${base}/${file}`)
  }
  implementationFiles.push('platform/plugin/src/redact.ts', 'platform/plugin/src/mcp/lfx-runtime.ts', 'platform/plugin/src/mcp/lfx-http.ts', 'platform/plugin/src/mcp/lfx-assets.ts', 'platform/plugin/src/mcp/workflow-imports.ts', ...['hep_lfx.py', 'server.py', 'requirements.txt'].map(file => `platform/mcp/lfx/${file}`))
  return implementationFiles
}
