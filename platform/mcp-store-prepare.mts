import { resolve } from 'node:path'
import { McpConfigStore } from './plugin/src/mcp/store.ts'

try {
  const store = new McpConfigStore(resolve(process.argv[2]!), () => {})
  store.migrate()
  store.prepareRuntimeCatalog()
} catch (error) {
  process.stderr.write((error instanceof Error ? error.message : 'MCP 配置准备失败') + '\n')
  process.exitCode = 1
}
