import { McpContractConflict, type McpContractStore } from '../../../store/mcp-contracts.mts'
import { blockedContractTool, classifyContractError, contractDigest } from '../../../mcp/contracts.mts'
import { contractService, probeMcpContract } from './contract-probe.ts'

export function contractTools(contracts?: McpContractStore) {
  return {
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
      if (unavailable) throw new Error(unavailable)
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
