import { createMcpHandler, type SdkSignedCompositionHost } from './composition-handler.ts'
import { digestOf, redacted } from './openapi-connection.ts'
import { loadOpenApi, execute } from '@harness-engineering-platform/hep-mcp/openapi-manager'
import type { ThreatRuntime, CompositionExtension } from '../contracts/composition-runtime.ts'
import { managedServer } from '@harness-engineering-platform/hep-business-control/mcp-operation'
import type { McpRegistry } from './executor.ts'
import { blockedContractTool } from '../contracts/contract-catalog.ts'

export function createManagedMcpHandler(assetRoot: string, servers: () => any[], options: {
  threat?: ThreatRuntime; extension?: CompositionExtension; contracts?: McpRegistry['contracts']
  sdkSignedOnly?: SdkSignedCompositionHost
  observeInvocation?<T>(serverId: string, operationId: string, dispatch: () => Promise<T>): Promise<T>
} = {}) {
  return createMcpHandler(assetRoot, {
    servers,
    threat: options.threat,
    extension: options.extension,
    contracts: options.contracts,
    sdkSignedOnly: options.sdkSignedOnly,
    native: {
      async load(connection, signal, readonlyPublication) {
        const unavailable = blockedContractTool((await options.contracts?.status([connection.id]))?.get(connection.id))
        if (unavailable) throw new Error(unavailable)
        const server = servers().find(item => item.id === connection.id && item.enabled !== false)
        if (!server?.specUrl) throw new Error('组合依赖的 OpenAPI 服务器未启用')
        if (readonlyPublication && server.authType === 'login') throw new Error('只读组合不能执行需要前置登录的连接')
        return { ...await loadOpenApi({ ...managedServer(assetRoot, server, () => servers().find(item => item.id === connection.id)), platformSignal: signal }), connection }
      },
      async call(source, operationId, args, signal, authorizeLeaf) {
        signal?.throwIfAborted()
        const status = (await options.contracts?.status([source.connection.id]))?.get(source.connection.id)
        const unavailable = blockedContractTool(status, operationId)
        if (unavailable) throw new Error(unavailable)
        const operation = source.operations.get(operationId)
        if (!operation) throw new Error(`OpenAPI 操作不存在：${operationId}`)
        const selected = authorizeLeaf ? sdkLeafSource(source) : source
        const dispatch = async () => {
          const { response, text } = await execute(selected, operation, args, undefined, authorizeLeaf)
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

function sdkLeafSource(source: any) {
  const { server } = source
  if (server.authType === 'login' || typeof server.platformAssertCurrent !== 'function') {
    throw new Error('SDK 只读组合的连接没有受控读取入口')
  }
  return { ...source, server: { ...server, platformExecute: undefined, platformRequestHeaders: undefined } }
}
