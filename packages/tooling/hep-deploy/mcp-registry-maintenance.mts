import { workspaceIdentity } from '@harness-engineering-platform/hep-context/workspace'
import { decode, encode } from '@harness-engineering-platform/hep-mcp/configuration-codec'
import { McpConfigStore } from '@harness-engineering-platform/hep-mcp/configuration-store'
import { mcpRegistryEnabled } from '@harness-engineering-platform/hep-mcp/credential-projection'
import { projectMcpRegistry, refreshMcpRegistry, validateMcpRegistryServerIds, verifyLegacyMcpRegistry }
  from '@harness-engineering-platform/hep-mcp/postgres-registry'
import { createMcpRegistryMigration } from '@harness-engineering-platform/hep-persistence-postgres/mcp-registry-migration'
import { platformMcpConfigurationScope } from '@harness-engineering-platform/hep-mcp/mcp-configuration-scope'
import { planMcpSchemaMigration } from './mcp-schema-migration.mts'

function legacySource(dataRoot: string) {
  const workspace = workspaceIdentity(dataRoot)
  const plan = planMcpSchemaMigration(workspace.root)
  const value = encode(decode(plan.canonical))
  validateMcpRegistryServerIds(value.servers)
  return { workspace, revision: plan.sourceDigest, value }
}

export function planMcpRegistryImport(dataRoot: string) {
  const { workspace, revision, value } = legacySource(dataRoot)
  return { workspace_id: workspace.id, source_digest: revision, groups: value.groups.length,
    services: value.servers.map(item => ({ id: item.id, enabled: item.enabled !== false,
      kind: item.specUrl ? 'openapi' : 'mcp', auth_kind: item.auth.type, credential_configured: item.auth.type !== 'none' || Boolean(item.headers?.length) })),
    publication_configured: Boolean(value.publicationAuth.bearerToken) }
}

export const migrateMcpRegistry = createMcpRegistryMigration({
  readSource: legacySource, project: projectMcpRegistry, verify: verifyLegacyMcpRegistry,
})

export async function refreshMcpProjections(root: string, file: string, program: string) {
  const result = await refreshMcpRegistry(root, file)
  if (mcpRegistryEnabled(program)) new McpConfigStore(platformMcpConfigurationScope(root, program), () => {}).prepareRuntimeCatalog()
  return result
}
