import { performance } from 'node:perf_hooks'
import { loadOpenApi } from '../../../../plugins/mcp-manager/openapi.ts'
import { discover } from '../../../../plugins/mcp-manager/discovery.ts'
import { classifyContractError, mcpContract, openApiContract, type ContractObservation, type ContractService, type ContractStage } from '../../../mcp/contracts.mts'
import type { McpContractStore } from '../../../store/mcp-contracts.mts'
import { listCatalog, withHttpClient } from './client-http.ts'
import { McpConfigStore } from './store.ts'

export function contractService(server: any): ContractService {
  return { id: server.id, kind: server.specUrl ? 'openapi' : 'mcp', url: server.specUrl ?? server.url,
    authKind: server.authType ?? (server.headers?.length ? 'header' : server.apiKey ? 'openapi_security' : 'anonymous') }
}

function probeFailure(error: unknown, stage: ContractStage) {
  const classified = classifyContractError(error, 'protocol_incompatible')
  return { error: classified.error, stage: classified.stage === 'transport' ? classified.stage : stage }
}

async function probeNativeCatalog(server: any) {
  let stage: 'initialize' | 'catalog' = 'initialize'
  try {
    const catalog = await withHttpClient(server, async (client, transport) => {
      stage = 'catalog'
      const tools = await listCatalog(client, 'tools', server.platformSignal)
      return mcpContract(tools, transport.protocolVersion)
    })
    return { catalog }
  } catch (error) {
    server.platformSignal?.throwIfAborted()
    return probeFailure(error, stage)
  }
}

export async function probeMcpContract(server: any, signal?: AbortSignal): Promise<ContractObservation> {
  const at = new Date().toISOString()
  const started = performance.now()
  const elapsed = () => ({ at, latencyMs: Math.round(performance.now() - started) })
  try {
    const result = server.specUrl
      ? await loadOpenApi({ ...server, platformSignal: signal, platformContractProbe: true })
        .then(source => ({ catalog: openApiContract(source.operations.values(), source.version) }))
      : await discover({ ...server, platformSignal: signal }, 'native:contract', probeNativeCatalog)
    return { ...elapsed(), ...result }
  } catch (error) {
    signal?.throwIfAborted()
    return { ...elapsed(), ...probeFailure(error, server.specUrl ? 'specification' : 'initialize') }
  }
}

export async function probeConfiguredMcp(dataRoot: string, store: McpContractStore, id?: string, signal?: AbortSignal) {
  const { servers } = new McpConfigStore(dataRoot, () => {}).view().value
  const enabled = servers.filter(server => server.enabled !== false && (server.specUrl || server.url))
  const selected = id ? enabled.filter(server => server.id === id) : enabled
  if (id && !selected.length) throw Object.assign(new Error('未找到已启用的 MCP 服务'), { code: 'mcp_service_not_found' })
  const results = []
  // 现有只读发现队列在服务之间提供限流；此处不因一个服务出错丢弃已完成结果。
  for (let start = 0; start < selected.length; start += 4) {
    const group = selected.slice(start, start + 4)
    const values = await Promise.all(group.map(async server => {
      const result = await probeMcpContract(server, signal)
      signal?.throwIfAborted()
      return { id: server.id, ...await store.observe(contractService(server), result) }
    }))
    results.push(...values)
  }
  return results
}
