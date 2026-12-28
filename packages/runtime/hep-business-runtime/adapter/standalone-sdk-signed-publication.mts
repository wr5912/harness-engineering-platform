import { join } from 'node:path'
import { publishedCompositionService, readCompositions } from '@harness-engineering-platform/hep-mcp/composition-catalog'
import { contractDigest, type ContractCatalog, type ContractStatus } from '@harness-engineering-platform/hep-mcp/contract-catalog'
import { createStandaloneSignedCompositionClient } from '@harness-engineering-platform/hep-mcp/sdk-published-read'
import type { StandalonePublicationFiles } from './standalone-sdk-publication.mts'

function acceptedContracts(document: Record<string, unknown>, check: () => void) {
  const catalogs = new Map<string, ContractCatalog>(), statuses = new Map<string, ContractStatus>()
  if (document.schemaVersion !== 1 || !Array.isArray(document.services)) throw new Error('独立 SDK 已接受 MCP 合同清单无效')
  for (const row of document.services) {
    const { serverId, catalog, status } = row ?? {}
    if (typeof serverId !== 'string' || statuses.has(serverId) || status?.state !== 'ready' || !Array.isArray(status.drift)
      || status.drift.some((id: unknown) => typeof id !== 'string') || !Array.isArray(catalog?.tools)
      || status.lkgDigest !== contractDigest(catalog)) throw new Error('独立 SDK 已接受 MCP 合同与摘要不符')
    catalogs.set(serverId, catalog)
    statuses.set(serverId, status)
  }
  function select<T>(source: Map<string, T>, ids: string[]) {
    check()
    return new Map([...source].filter(([id]) => ids.includes(id)))
  }
  return { async status(ids: string[]) { return select(statuses, ids) }, async catalogs(ids: string[]) { return select(catalogs, ids) } }
}

export function openSignedPublication(assetRoot: string, workspaceId: string, servers: unknown[], files: StandalonePublicationFiles) {
  const catalog = files.read('mcp-compositions.json')
  if (catalog.schema_version === '2.0' && Array.isArray(catalog.compositions)) {
    for (const entry of catalog.compositions) {
      if (typeof entry?.id !== 'string' || !/^[a-z0-9-]{1,80}$/.test(entry.id)
        || entry.path !== `compositions/${entry.id}/composition.json`) throw new Error('独立 SDK 组合包索引无效')
      files.read(entry.path)
    }
  }
  const compositionsFile = join(assetRoot, 'config/mcp-compositions.json')
  const composition = readCompositions(compositionsFile)
  const published = { ...publishedCompositionService(composition.catalog), publicationRevision: composition.revision }
  const contracts = acceptedContracts(files.read('mcp-contracts.json'), files.assertCurrent)
  const stateRoot = join(assetRoot, 'state')
  const client = createStandaloneSignedCompositionClient({ assetRoot, stateRoot, workspaceId, compositionsFile, contracts,
    executionsDirectory: join(stateRoot, 'composition-executions'),
    servers() { files.assertCurrent(); return servers },
  })
  files.assertCurrent()
  return { published, client }
}
