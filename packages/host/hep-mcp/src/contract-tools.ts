import { setTimeout as delay } from 'node:timers/promises'
import { McpContractConflict, type McpContractStore } from '@harness-engineering-platform/hep-persistence-postgres/mcp-contracts'
import { blockedContractTool, classifyContractError, contractDigest, type ContractCatalog, type PublishedCatalog } from '../contracts/contract-catalog.ts'
import { contractConnection, contractService, probeMcpContract } from './contract-probe.ts'

const emptyCatalog = { tools: [], resources: [], resourceTemplates: [] }

function projection(catalog: ContractCatalog, issue?: string): PublishedCatalog {
  return {
    tools: catalog.tools.flatMap(tool => tool.publication?.tool ? [tool.publication.tool] : []),
    resources: catalog.nativeResources?.resources ?? catalog.tools.flatMap(tool => tool.publication?.resource ? [tool.publication.resource] : []),
    resourceTemplates: catalog.nativeResources?.resourceTemplates ?? catalog.tools.flatMap(tool => tool.publication?.template ? [tool.publication.template] : []),
    issue,
  }
}

function publishedCatalogReader(contracts?: McpContractStore) {
  const artifacts = new Map<string, { digest: string; catalog: ContractCatalog }>()
  const reading = new Map<string, Promise<PublishedCatalog>>()
  const loadCatalog = async (server: any, connection: string): Promise<PublishedCatalog> => {
    const status = (await contracts?.status([server.id]))?.get(server.id)
    const stage = status?.stage ?? (server.specUrl ? 'specification' : 'catalog')
    const issue = status && status.state !== 'ready'
      ? `stage=${stage} state=${status.state} observed_at=${status.at}` : undefined
    if (!status?.lkgDigest) {
      artifacts.delete(server.id)
      return { ...emptyCatalog, issue: issue ?? `stage=${stage} state=pending` }
    }
    const cached = artifacts.get(server.id)
    const catalog = cached?.digest === status.lkgDigest ? cached.catalog : await contracts?.retainedCatalog(server.id, status.lkgDigest)
    if (catalog?.connection !== connection) {
      artifacts.delete(server.id)
      return { ...emptyCatalog, issue: catalog ? `stage=${stage} state=pending` : 'stage=publication state=snapshot_unavailable' }
    }
    artifacts.delete(server.id)
    if (artifacts.size >= 256) artifacts.delete(artifacts.keys().next().value!)
    artifacts.set(server.id, { digest: status.lkgDigest, catalog })
    return projection(catalog, issue)
  }
  return async (server: any): Promise<PublishedCatalog> => {
    if (!contracts) return { ...emptyCatalog, issue: 'stage=publication state=store_unavailable' }
    const connection = contractConnection(server)
    const fallback = (state: string): PublishedCatalog => {
      const issue = `stage=publication state=${state}`
      const catalog = artifacts.get(server.id)?.catalog
      return catalog?.connection === connection ? projection(catalog, issue) : { ...emptyCatalog, issue }
    }
    let current = reading.get(connection)
    if (!current) {
      current = loadCatalog(server, connection).catch(() => fallback('store_unavailable'))
        .finally(() => { reading.delete(connection) })
      reading.set(connection, current)
    }
    const timer = new AbortController()
    try {
      return await Promise.race([current, delay(800, undefined, { signal: timer.signal, ref: false })
        .then(() => fallback('store_timeout'))])
    } finally { timer.abort() }
  }
}

export function contractTools(contracts?: McpContractStore) {
  return {
    publishedCatalog: publishedCatalogReader(contracts),
    acceptContract: contracts ? async (current: () => any, digest: string, signal?: AbortSignal) => {
      const server = current()
      if (!server || (!server.specUrl && !server.url)) throw new McpContractConflict()
      const before = (await contracts.status([server.id])).get(server.id)
      if (before?.pendingDigest !== digest) throw new McpContractConflict()
      const observation = await probeMcpContract(server, signal)
      signal?.throwIfAborted()
      if (JSON.stringify(current()) !== JSON.stringify(server)) throw new McpContractConflict()
      if ('error' in observation || contractDigest(observation.catalog) !== digest) {
        await contracts.observe(contractService(server), observation)
        throw new McpContractConflict()
      }
      return contracts.accept(contractService(server), observation, digest, 'owner')
    } : undefined,
    async assertContract(serverId: string, operationId: string) {
      const status = (await contracts?.status([serverId]))?.get(serverId)
      const unavailable = blockedContractTool(status, operationId)
      if (unavailable) throw new Error(`${unavailable}（阶段：${status?.stage ?? 'catalog'}，最近探测：${status?.at}，本次未发起上游操作）`)
    },
    async retainedTools(server: any, error?: unknown) {
      if (!contracts || server.platformComposition || server.platformGroup || !(server.specUrl || server.url)) return
      server.platformAssertCurrent?.()
      const status = error
        ? await contracts.observe(contractService(server), { at: new Date().toISOString(), latencyMs: 0,
          ...classifyContractError(error, 'protocol_incompatible') })
        : (await contracts.status([server.id])).get(server.id)
      const unavailable = blockedContractTool(status)
      if (!status?.lkgDigest || (!unavailable && status.state !== 'spec_drift')) return
      const catalog = await contracts.retainedCatalog(server.id, status.lkgDigest)
      if (!catalog) return
      const tools = catalog.tools.flatMap(tool => {
        if (!tool.definition) return []
        const reason = unavailable ?? blockedContractTool(status, tool.name)
        return [reason ? { ...tool.definition, description: [tool.definition.description, reason].filter(Boolean).join(' · ') }
          : tool.definition]
      })
      return { tools, drift: status.drift, unavailable: Boolean(unavailable) }
    },
  }
}
