import { resolve } from 'node:path'
import { applyMcpSchemaMigration, hasCanonicalMcpSchema, planMcpSchemaMigration } from './deploy/mcp-schema-migration.mts'
import { McpConfigStore } from './plugin/src/mcp/store.ts'
import { mcpRegistryEnabled, readMcpAuthorityProjection } from './store/mcp-credentials-projection.mts'

try {
  const root = resolve(process.argv[2]!)
  if (mcpRegistryEnabled()) {
    const { databaseUrlFile } = await import('./store/store.mts')
    const { refreshMcpRegistry } = await import('./store/mcp-credentials.mts')
    const file = databaseUrlFile()
    if (!file) throw new Error('缺少本工作区 MCP PostgreSQL 连接文件')
    try { await refreshMcpRegistry(root, file) }
    catch { readMcpAuthorityProjection(root) }
    new McpConfigStore(root, () => {}).prepareRuntimeCatalog()
  } else if (hasCanonicalMcpSchema(root) || !applyMcpSchemaMigration(planMcpSchemaMigration(root))) {
    new McpConfigStore(root, () => {}).prepareRuntimeCatalog()
  }
} catch (error) {
  process.stderr.write((error instanceof Error ? error.message : 'MCP 配置准备失败') + '\n')
  process.exitCode = 1
}
