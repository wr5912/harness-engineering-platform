import { callOpenApiOperation, loadOpenApi, normalizeConnection, publicConnection } from './openapi-connection.ts'
import { saveRegistry, type McpRegistry } from './executor.ts'
import { failure, success } from './composition-resolution.ts'

function totalSignal(signal?: AbortSignal) {
  const timeout = AbortSignal.timeout(20_000)
  return signal ? AbortSignal.any([signal, timeout]) : timeout
}

function statusOf(registry: McpRegistry, id: string) {
  const status = registry.status.get(id) ?? { registered: true, specLoaded: 'unknown' as const, toolCallSucceeded: 'unknown' as const }
  registry.status.set(id, status)
  return status
}

export type CompositionServers = () => any[]

export function createCompositionConnections(registry: McpRegistry, readServers?: CompositionServers) {
  function list() {
    if (readServers) return readServers().filter(server => server.enabled !== false).map(server => ({
      id: server.id, name: server.serverName || server.id, kind: server.specUrl ? 'openapi' : 'mcp-http',
    }))
    return [
      ...[...registry.openapi.values()].map(item => ({ id: item.id, kind: 'openapi', name: item.name })),
      ...[...registry.mcp.values()].map(item => ({ id: item.id, kind: 'mcp-http', name: item.name ?? item.id })),
    ]
  }
  function read(id: string) {
    if (readServers) {
      const server = readServers().find(item => item.id === id && item.enabled !== false)
      if (!server) return undefined
      return {
        id, name: server.serverName || id, kind: server.specUrl ? 'openapi' : 'mcp-http',
        credential_configured: Boolean(server.apiKey || server.loginUsername && server.loginPassword || server.headers?.some((header: any) => header.value)),
        status: registry.status.get(id) ?? { registered: true, specLoaded: 'unknown', toolCallSucceeded: 'unknown' },
      }
    }
    const openapi = registry.openapi.get(id), mcp = registry.mcp.get(id)
    const connection = openapi ?? mcp
    if (!connection) return undefined
    return {
      id, name: connection.name ?? id, kind: openapi ? 'openapi' : 'mcp-http',
      credential_configured: Boolean(connection.credentialRef),
      status: registry.status.get(id) ?? { registered: true, specLoaded: openapi ? false : 'unknown', toolCallSucceeded: openapi ? false : 'unknown' },
    }
  }
  function refresh() {
    if (readServers) {
      registry.openapi.clear()
      registry.mcp.clear()
      for (const server of readServers().filter(item => item.enabled !== false)) {
        if (server.specUrl) registry.openapi.set(server.id, { id: server.id, name: server.serverName || server.id, specUrl: server.specUrl, insecureSkipVerify: server.insecureSkipVerify !== false })
        else registry.mcp.set(server.id, { id: server.id, endpointUrl: server.url })
      }
    }
  }

  function managerRequirement(endpoint: string, payload: unknown) {
    const editsOrCallsConnection = ['deleteConnection', 'refreshSpec', 'callTool'].includes(endpoint)
    const useManager = readServers ? editsOrCallsConnection || endpoint === 'registerOpenApi'
      : editsOrCallsConnection && registry.mcp.has(String((payload as any)?.connectionId ?? ''))
    if (endpoint === 'registerMcp' || useManager) {
      return failure('use_mcp_manager', '请通过 MCP 配置管理页面操作服务器、工具与资源')
    }
  }

  return { list, read, refresh, managerRequirement }
}

export async function dispatchCompositionConnection(registry: McpRegistry, endpoint: string, payload: unknown, signal: AbortSignal) {
  if (endpoint === 'registerOpenApi') {
    const connection = normalizeConnection(payload)
    registry.openapi.set(connection.id, connection)
    registry.mcp.delete(connection.id)
    registry.status.set(connection.id, { registered: true, specLoaded: false, toolCallSucceeded: false })
    saveRegistry(registry)
    return success({ connection: publicConnection(connection), status: registry.status.get(connection.id) })
  }
  if (endpoint === 'deleteConnection') {
    const id = String((payload as any)?.connectionId ?? '')
    const removed = registry.openapi.delete(id)
    registry.status.delete(id)
    if (removed) saveRegistry(registry)
    return removed ? success({ deleted: true }) : failure('not_found', '连接不存在')
  }
  if (endpoint === 'refreshSpec') {
    const id = String((payload as any)?.connectionId ?? '')
    const connection = registry.openapi.get(id)
    if (!connection) return failure('not_found', '连接不存在')
    const status = statusOf(registry, id)
    const runSignal = totalSignal(signal)
    const { tools } = await loadOpenApi(connection, runSignal)
    status.specLoaded = true
    registry.status.set(id, status)
    return success({ tools, status })
  }
  if (endpoint === 'callTool') {
    const id = String((payload as any)?.connectionId ?? '')
    const name = String((payload as any)?.toolName ?? '')
    const connection = registry.openapi.get(id)
    if (!connection) return failure('not_found', '连接不存在')
    const runSignal = totalSignal(signal)
    const result = await callOpenApiOperation(await loadOpenApi(connection, runSignal), name, (payload as any)?.arguments ?? {}, runSignal, registry.control)
    const status = statusOf(registry, id)
    status.specLoaded = true
    status.toolCallSucceeded = result.ok
    if (!result.ok) status.lastError = `HTTP ${result.status}`
    registry.status.set(id, status)
    return success({ ...result, status })
  }
}
