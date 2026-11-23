import { resolve } from 'node:path'
import { McpConfigStore, mcpConfigurationSchemaVersion } from './plugin/src/mcp/store.ts'
import { mcpRegistryEnabled, readMcpAuthorityProjection } from './store/mcp-credentials-projection.mts'

try {
  const root = resolve(process.argv[2]!)
  if (mcpRegistryEnabled()) {
    if (mcpConfigurationSchemaVersion(root) !== 2) throw new Error('MCP 配置须为 v2；请先运行 hep mcp migrate')
    const { databaseUrlFile } = await import('./store/store.mts')
    const { refreshMcpRegistry } = await import('./store/mcp-credentials.mts')
    const file = databaseUrlFile()
    if (!file) throw new Error('缺少本工作区 MCP PostgreSQL 连接文件')
    try { await refreshMcpRegistry(root, file) }
    catch { readMcpAuthorityProjection(root) }
  }
  new McpConfigStore(root, () => {}).prepareRuntimeCatalog()
} catch (error) {
  process.stderr.write((error instanceof Error ? error.message : 'MCP 配置准备失败') + '\n')
  process.exitCode = 1
}
