import { performance } from 'node:perf_hooks'
import { loadOpenApi } from '../../../../plugins/mcp-manager/openapi.ts'
import { discover } from '../../../../plugins/mcp-manager/discovery.ts'
import { classifyContractError, contractDigest, mcpContract, openApiContract, type ContractObservation, type ContractService, type ContractStage } from '../../../mcp/contracts.mts'
import type { McpContractStore } from '../../../store/mcp-contracts.mts'
import { listCatalog, withHttpClient } from './client-http.ts'
import { OpenApiError } from './openapi-http.ts'
import { McpConfigStore } from './store.ts'

export function contractService(server: any): ContractService {
  return { id: server.id, kind: server.specUrl ? 'openapi' : 'mcp', url: server.specUrl ?? server.url,
    authKind: server.authType ?? (server.headers?.length ? 'header' : server.apiKey ? 'openapi_security' : 'anonymous') }
}

export function contractConnection(server: any): string {
  return contractDigest([server.id, server.specUrl, server.url, server.managementUrl, server.insecureSkipVerify,
    server.authType, server.authHeader, server.apiKey, server.loginUrl, server.loginUsername, server.loginPassword,
    server.loginTokenPath, server.headers?.map(({ name, value }: any) => [name.toLowerCase(), value])])
}

function probeFailure(error: unknown, stage: ContractStage) {
  const classified = classifyContractError(error, 'protocol_incompatible')
  const specResponse = error instanceof OpenApiError && error.details.httpStatus !== undefined
    && error.details.stage !== 'authentication'
  return { error: classified.error, stage: classified.stage === 'transport' && !specResponse ? 'transport' as const : stage }
}

function optionalResourceCatalog(client: any, kind: 'resources' | 'resourceTemplates', signal?: AbortSignal) {
  return listCatalog(client, kind, signal).catch(error => {
    if (error?.code === -32601) return []
    throw error
  })
}

export async function nativeContractCatalog(server: any, client: any, protocol?: string, signal?: AbortSignal) {
  const [tools, resources, resourceTemplates] = await Promise.all([
    listCatalog(client, 'tools', signal), optionalResourceCatalog(client, 'resources', signal),
    optionalResourceCatalog(client, 'resourceTemplates', signal),
  ])
  const catalog = mcpContract(tools, protocol)
  const byName = new Map(tools.map(tool => [tool.name, tool]))
  if (byName.size !== tools.length) throw new Error('MCP 来源工具名重复')
  for (const tool of catalog.tools) tool.publication = { tool: byName.get(tool.name) }
  return { ...catalog, connection: contractConnection(server), nativeResources: { resources, resourceTemplates } }
}

async function probeNativeCatalog(server: any) {
  let stage: 'initialize' | 'catalog' = 'initialize'
  try {
    const catalog = await withHttpClient(server, async (client, transport) => {
      stage = 'catalog'
      return nativeContractCatalog(server, client, transport.protocolVersion, server.platformSignal)
    })
    return { catalog }
  } catch (error) {
    server.platformSignal?.throwIfAborted()
    return probeFailure(error, stage)
  }
}

function openApiPublication(server: any, source: any) {
  const catalog = openApiContract(source.operations.values(), source.version)
  const byName = (items: any[]) => new Map(items.map(item => [item.name, item]))
  const tools = byName(source.businessTools), resources = byName(source.resources), templates = byName(source.resourceTemplates)
  for (const tool of catalog.tools) tool.publication = {
    tool: tools.get(tool.name), resource: resources.get(tool.name), template: templates.get(tool.name),
  }
  return { ...catalog, connection: contractConnection(server) }
}

export async function probeMcpContract(server: any, signal?: AbortSignal): Promise<ContractObservation> {
  const at = new Date().toISOString()
  const started = performance.now()
  const elapsed = () => ({ at, latencyMs: Math.round(performance.now() - started) })
  try {
    const result = server.specUrl
      ? await loadOpenApi({ ...server, platformSignal: signal, platformContractProbe: true })
        .then(source => ({ catalog: openApiPublication(server, source) }))
      : await discover({ ...server, platformSignal: signal }, 'native:contract', probeNativeCatalog)
    return { ...elapsed(), ...result }
  } catch (error) {
    signal?.throwIfAborted()
    return { ...elapsed(), ...probeFailure(error, server.specUrl ? 'specification' : 'initialize') }
  }
}

export async function probeConfiguredMcp(dataRoot: string, store: McpContractStore, id?: string, signal?: AbortSignal,
  due?: (server: any) => boolean, observed?: (id: string, result: Awaited<ReturnType<McpContractStore['observe']>>) => void) {
  const settings = new McpConfigStore(dataRoot, () => {})
  const { servers } = settings.view().value
  const enabled = servers.filter(server => server.enabled !== false && (server.specUrl || server.url))
  const selected = id ? enabled.filter(server => server.id === id) : due ? enabled.filter(due) : enabled
  if (id && !selected.length) throw Object.assign(new Error('未找到已启用的 MCP 服务'), { code: 'mcp_service_not_found' })
  const results = []
  // 现有只读发现队列在服务之间提供限流；此处不因一个服务出错丢弃已完成结果。
  for (let start = 0; start < selected.length; start += 4) {
    const group = selected.slice(start, start + 4)
    const values = await Promise.all(group.map(async server => {
      const result = await probeMcpContract(server, signal)
      signal?.throwIfAborted()
      // Successful configuration changes cancel in-flight probes before these may publish.
      const status = await store.observe(contractService(server), result)
      observed?.(server.id, status)
      return { id: server.id, ...status }
    }))
    results.push(...values)
  }
  return results
}
