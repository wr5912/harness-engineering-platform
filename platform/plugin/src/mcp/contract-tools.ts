import type { McpContractStore } from '../../../store/mcp-contracts.mts'
import { blockedContractTool, classifyContractError } from '../../../mcp/contracts.mts'
import { contractService } from './contract-probe.ts'

export function contractTools(contracts?: McpContractStore) {
  return {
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
      if (!unavailable || !status?.lkgDigest) return
      const catalog = await contracts.retainedCatalog(server.id, status.lkgDigest)
      return catalog?.tools.flatMap(tool => tool.definition
        ? [{ ...tool.definition, description: [tool.definition.description, unavailable].filter(Boolean).join(' · ') }]
        : [])
    },
  }
}
