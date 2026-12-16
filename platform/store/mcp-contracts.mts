import { mcpCatalogPolicy } from '../../packages/host/hep-mcp/contracts/contract-catalog.ts'
import { createMcpContractStore as createStoreForPolicy } from '../../packages/host/hep-persistence-postgres/contracts/mcp-contract-store.ts'
import { appendAuditEvent } from '@harness-engineering-platform/hep-persistence-postgres/audit'
import { createStore, databaseUrlFile, readDatabaseUrl, sql, withReadStore, type UseReadStore } from '@harness-engineering-platform/hep-persistence-postgres/postgres-store'

export { McpContractConflict, type McpContractStore } from '../../packages/host/hep-persistence-postgres/contracts/mcp-contracts.ts'

export function createMcpContractStore(dataRoot: string, urlFile = databaseUrlFile(), read: UseReadStore = withReadStore) {
  if (!urlFile) return undefined
  return createStoreForPolicy(dataRoot, urlFile, read, {
    sql, createStore, readDatabaseUrl, appendAuditEvent, policy: mcpCatalogPolicy,
  })
}
