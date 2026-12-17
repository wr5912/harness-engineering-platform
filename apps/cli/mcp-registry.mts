import { relative, resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { defaultAssetRoot, defaultProgramRoot } from '../../packages/host/hep-context/contracts/paths.ts'
import { migrateMcpRegistry, planMcpRegistryImport, refreshMcpProjections } from '@harness-engineering-platform/hep-deploy/mcp-registry-maintenance'
import { reconcileMcpRegistry } from '@harness-engineering-platform/hep-mcp/postgres-registry'
import { digestPattern } from '@harness-engineering-platform/hep-persistence-postgres/cutover-evidence'
import { databaseUrlFile } from '@harness-engineering-platform/hep-persistence-postgres/postgres-store'
import { McpConfigStore } from '../../packages/host/hep-mcp/contracts/configuration-store.ts'
import { platformMcpConfigurationScope } from '@harness-engineering-platform/hep-mcp/mcp-configuration-scope'
import { workspaceConfigPath } from '../../packages/host/hep-context/contracts/workspace.ts'
import { mcpRegistryEnabled } from '@harness-engineering-platform/hep-mcp/credential-projection'

function inspectAuthority(root: string, program: string) {
  let authority: 'file' | 'postgres' | 'unknown' = 'unknown'
  let runtimeView = 'unavailable'
  try {
    authority = mcpRegistryEnabled(program) ? 'postgres' : 'file'
    new McpConfigStore(platformMcpConfigurationScope(root, program), () => {}).view()
    runtimeView = 'readable'
  } catch { /* 状态在回执中表达，避免输出配置内容。 */ }
  return {
    registry_and_credentials: authority,
    groups: 'file',
    runtime_read_source: authority === 'postgres' ? 'postgres_projection' : authority,
    runtime_view: runtimeView,
    configuration_file: relative(root, workspaceConfigPath(root, 'mcp-manager.json')),
  }
}

async function main() {
  const { values } = parseArgs({ allowPositionals: false, options: {
    root: { type: 'string' }, 'data-root': { type: 'string' }, 'url-file': { type: 'string' },
    'source-digest': { type: 'string' }, 'backup-file': { type: 'string' }, apply: { type: 'boolean' }, activate: { type: 'boolean' },
    reconcile: { type: 'boolean' }, authority: { type: 'boolean' }, 'refresh-projection': { type: 'boolean' }, 'dry-run': { type: 'boolean' },
    help: { type: 'boolean', short: 'h' }, json: { type: 'boolean' },
  } })
  if (values.help) {
    console.log('hep data migrate-domain mcp [--dry-run | --apply --source-digest SHA256 --backup-file FILE | --activate --source-digest SHA256 --backup-file FILE | --refresh-projection]\n'
      + 'hep data reconcile mcp [--data-root 目录] [--url-file 文件 | --authority]\n'
      + '--authority 只核对登记、凭据、分组的权威来源与本地读取结果。\n'
      + '由平台服务的系统用户导入、激活和刷新，配置 HEP_MCP_PG_ENABLED 后切换读取来源。')
    return
  }
  const root = resolve(values['data-root'] ?? defaultAssetRoot())
  const program = resolve(values.root ?? defaultProgramRoot())
  const modes = [values.apply, values.activate, values['refresh-projection'], values['dry-run'], values.reconcile].filter(Boolean)
  if (modes.length > 1) throw new Error('预览、导入、激活、对账和刷新投影只能选择一项')
  if (values.authority && (!values.reconcile || values['url-file'])) throw new Error('--authority 仅用于不指定 --url-file 的 MCP 对账')
  const write = values.apply || values.activate
  if (values['backup-file'] && !write) throw new Error('--backup-file 仅用于导入或激活 MCP 域')
  if (!write && !values['refresh-projection'] && !values.reconcile) return { status: 'planned', ...planMcpRegistryImport(root) }
  if (values.authority) return { status: 'inspected', authority: inspectAuthority(root, program) }

  const file = values['url-file'] ?? databaseUrlFile(program)
  if (!file) throw new Error('缺少 MCP PostgreSQL 连接文件')
  if (values.reconcile) {
    const result = await reconcileMcpRegistry(root, file)
    if (result.issues.length) process.exitCode = 1
    return { status: result.issues.length ? 'discrepancy' : 'reconciled', ...result, authority: inspectAuthority(root, program) }
  }
  if (values['refresh-projection']) return refreshMcpProjections(root, file, program)

  return writeRegistry(root, file, program, values.apply ? 'apply' : 'activate', values['source-digest'], values['backup-file'])
}

async function writeRegistry(root: string, file: string, program: string, phase: 'apply' | 'activate', digest?: string, backup?: string) {
  if (!digest || !digestPattern.test(digest)) throw new Error('需要使用预览回执中的 --source-digest')
  if (!backup) throw new Error('导入或激活 MCP 域需要由 hep db backup 生成的 --backup-file')
  const result = await migrateMcpRegistry(root, file, digest, phase, { archive: resolve(backup), program })
  if (phase === 'activate') await refreshMcpProjections(root, file, program)
  return result
}

try {
  const result = await main()
  if (result) console.log(JSON.stringify(result, null, 2))
} catch (error) {
  process.stderr.write('hep data migrate-domain mcp: ' + (error instanceof Error ? error.message : 'MCP 迁移失败') + '\n')
  process.exitCode = 1
}
