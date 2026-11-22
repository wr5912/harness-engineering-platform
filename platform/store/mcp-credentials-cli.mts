import { resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { defaultAssetRoot, defaultProgramRoot } from '../paths.mts'
import { McpConfigStore } from '../plugin/src/mcp/store.ts'
import { mcpRegistryEnabled } from './mcp-credentials-projection.mts'
import { activateMcpRegistry, planMcpRegistryImport, importMcpRegistry, reconcileMcpRegistry, refreshMcpRegistry } from './mcp-credentials.mts'
import { databaseUrlFile } from './store.mts'

try {
  const { values } = parseArgs({ allowPositionals: false, options: {
    root: { type: 'string' }, 'data-root': { type: 'string' }, 'url-file': { type: 'string' }, 'source-digest': { type: 'string' },
    apply: { type: 'boolean' }, activate: { type: 'boolean' }, reconcile: { type: 'boolean' }, 'refresh-projection': { type: 'boolean' }, 'dry-run': { type: 'boolean' },
    help: { type: 'boolean', short: 'h' }, json: { type: 'boolean' },
  } })
  if (values.help) console.log('hep data migrate-domain mcp [--dry-run | --apply --source-digest SHA256 | --activate --source-digest SHA256 | --refresh-projection]\n'
    + 'hep data reconcile mcp [--data-root 目录] [--url-file 文件]\n'
    + '由平台服务的系统用户导入、激活和刷新，配置 HEP_MCP_PG_ENABLED 后切换读取来源。')
  else {
    const root = resolve(values['data-root'] ?? defaultAssetRoot())
    const program = resolve(values.root ?? defaultProgramRoot())
    const modes = [values.apply, values.activate, values['refresh-projection'], values['dry-run'], values.reconcile].filter(Boolean)
    if (modes.length > 1) throw new Error('预览、导入、激活、对账和刷新投影只能选择一项')
    if (!values.apply && !values.activate && !values['refresh-projection'] && !values.reconcile) {
      console.log(JSON.stringify({ status: 'planned', ...planMcpRegistryImport(root) }, null, 2))
    } else {
      const file = values['url-file'] ?? databaseUrlFile(program)
      if (!file) throw new Error('缺少 MCP PostgreSQL 连接文件')
      if (values.reconcile) {
        const result = await reconcileMcpRegistry(root, file)
        console.log(JSON.stringify({ status: result.issues.length ? 'discrepancy' : 'reconciled', ...result }, null, 2))
        if (result.issues.length) process.exitCode = 1
      } else if (values['refresh-projection']) {
        const result = await refreshMcpRegistry(root, file)
        if (mcpRegistryEnabled(program)) new McpConfigStore(root, () => {}).prepareRuntimeCatalog()
        console.log(JSON.stringify(result, null, 2))
      } else {
        const digest = values['source-digest']
        if (!digest || !/^[a-f0-9]{64}$/.test(digest)) throw new Error('需要使用预览回执中的 --source-digest')
        if (values.apply) console.log(JSON.stringify(await importMcpRegistry(root, file, digest), null, 2))
        else {
          const result = await activateMcpRegistry(root, file, digest)
          await refreshMcpRegistry(root, file)
          console.log(JSON.stringify(result, null, 2))
        }
      }
    }
  }
} catch (error) {
  process.stderr.write('hep data migrate-domain mcp: ' + (error instanceof Error ? error.message : 'MCP 迁移失败') + '\n')
  process.exitCode = 1
}
