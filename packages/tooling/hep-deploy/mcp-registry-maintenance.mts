import { createHash } from 'node:crypto'
import { lstatSync, readFileSync, realpathSync } from 'node:fs'
import { workspaceConfigPath, workspaceIdentity } from '@harness-engineering-platform/hep-context/workspace'
import { decode, encode } from '@harness-engineering-platform/hep-mcp/configuration-codec'
import { McpConfigStore } from '@harness-engineering-platform/hep-mcp/configuration-store'
import { mcpRegistryEnabled } from '@harness-engineering-platform/hep-mcp/credential-projection'
import { projectMcpRegistry, refreshMcpRegistry, validateMcpRegistryServerIds, verifyMcpRegistrySource }
  from '@harness-engineering-platform/hep-mcp/postgres-registry'
import { createMcpRegistryMigration } from '@harness-engineering-platform/hep-persistence-postgres/mcp-registry-migration'
import { platformMcpConfigurationScope } from '@harness-engineering-platform/hep-mcp/mcp-configuration-scope'
function currentMcpSource(dataRoot: string) {
  const workspace = workspaceIdentity(dataRoot)
  const source = workspaceConfigPath(workspace.root, 'mcp-manager.json')
  if (!lstatSync(source, { throwIfNoEntry: false })?.isFile() || realpathSync(source) !== source) {
    throw new Error('MCP 导入需要当前工作区 mcp/manager.json 实体文件')
  }
  if (lstatSync(source + '.lock', { throwIfNoEntry: false })) throw new Error('MCP 配置正在保存，请稍后重试')
  const raw = readFileSync(source)
  const document = JSON.parse(raw.toString('utf8'))
  if (document?.schemaVersion !== 2) throw new Error('MCP 导入只接受当前 v2 配置，请独立归档旧文件')
  const value = encode(decode(document))
  validateMcpRegistryServerIds(value.servers)
  return { workspace, revision: createHash('sha256').update(raw).digest('hex'), value }
}

export function planMcpRegistryImport(dataRoot: string) {
  const { workspace, revision, value } = currentMcpSource(dataRoot)
  return { workspace_id: workspace.id, source_digest: revision, groups: value.groups.length,
    services: value.servers.map(item => ({ id: item.id, enabled: item.enabled !== false,
      kind: item.specUrl ? 'openapi' : 'mcp', auth_kind: item.auth.type, credential_configured: item.auth.type !== 'none' || Boolean(item.headers?.length) })),
    publication_configured: Boolean(value.publicationAuth.bearerToken) }
}

export const migrateMcpRegistry = createMcpRegistryMigration({
  readSource: currentMcpSource, project: projectMcpRegistry, verify: verifyMcpRegistrySource,
})

export async function refreshMcpProjections(root: string, file: string, program: string) {
  const result = await refreshMcpRegistry(root, file)
  if (mcpRegistryEnabled(program)) new McpConfigStore(platformMcpConfigurationScope(root, program), () => {}).prepareRuntimeCatalog()
  return result
}
