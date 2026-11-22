import { createMcpHandler } from './index.ts'
import { digestOf, redacted } from './openapi.ts'
import { loadOpenApi, execute } from 'harness-mcp-manager-openapi'
import type { ThreatRuntime, CompositionExtension } from './extension.ts'
import { managedServer } from './control.ts'
import type { McpContractStore } from '../../../store/mcp-contracts.mts'
import { blockedContractTool } from '../../../mcp/contracts.mts'

export function createManagedMcpHandler(assetRoot: string, servers: () => any[], options: {
  threat?: ThreatRuntime; extension?: CompositionExtension; contracts?: Pick<McpContractStore, 'status'>
  observeInvocation?<T>(serverId: string, operationId: string, dispatch: () => Promise<T>): Promise<T>
} = {}) {
  return createMcpHandler(assetRoot, {
    servers,
    threat: options.threat,
    extension: options.extension,
    contracts: options.contracts,
    native: {
      async load(connection, signal) {
        const unavailable = blockedContractTool((await options.contracts?.status([connection.id]))?.get(connection.id))
        if (unavailable) throw new Error(unavailable)
        const server = servers().find(item => item.id === connection.id && item.enabled !== false)
        if (!server?.specUrl) throw new Error('组合依赖的 OpenAPI 服务器未启用')
        return { ...await loadOpenApi({ ...managedServer(assetRoot, server, () => servers().find(item => item.id === connection.id)), platformSignal: signal }), connection }
      },
      async call(source, operationId, args, signal) {
        signal?.throwIfAborted()
        const status = (await options.contracts?.status([source.connection.id]))?.get(source.connection.id)
        const unavailable = blockedContractTool(status, operationId)
        if (unavailable) throw new Error(unavailable)
        const operation = source.operations.get(operationId)
        if (!operation) throw new Error(`OpenAPI 操作不存在：${operationId}`)
        const dispatch = async () => {
          const { response, text } = await execute(source, operation, args)
          let json
          try { json = redacted(JSON.parse(text)) } catch { json = text }
          return { ok: response.ok, status: response.status, json,
            receipt: { connectionId: source.connection.id, specDigest: digestOf(source.spec), operationId,
              method: operation.method.toUpperCase(), path: operation.path, schemaDigest: digestOf(operation.raw) } }
        }
        return options.observeInvocation?.(source.connection.id, operationId, dispatch) ?? dispatch()
      },
    },
  })
}
