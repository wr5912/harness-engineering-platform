import type { Context } from '@deepseek-ai/cordis'
import type { ConnectionRpcHandler } from '@deepseek-ai/dsh-client-connection'
import { applyMcpGateway } from '../mcp/index.ts'
import { createManagedMcpHandler } from '../mcp/native.ts'
import { failure } from '../rpc-failure.ts'
import { managedRpc } from './rpc.ts'

export function registerMcpRoutes(ctx: Context) {
  const modules = ctx.hepModules
  const { assetRoot } = modules
  const manager = ctx.platformMcp
  const mcp = manager.compositionHandler ?? createManagedMcpHandler(assetRoot, () => manager.servers.get())
  const mcpManagement: ConnectionRpcHandler = async (endpoint, payload, signal, peer) => {
    if (['configuration', 'saveConfiguration'].includes(endpoint) && peer?.principal?.kind !== 'owner') {
      return failure('forbidden', 'MCP 配置读写要求平台管理身份')
    }
    if (endpoint === 'configuration') {
      if (!manager?.configuration) return failure('unavailable', 'MCP 数据配置尚未装载')
      try { return { ok: true, value: manager.configuration() } }
      catch (error) { return failure('configuration_failed', (error as Error).message) }
    }
    if (endpoint === 'saveConfiguration') {
      if (!manager?.saveConfiguration) return failure('unavailable', 'MCP 数据配置尚未装载')
      const input = payload as { ops?: unknown; revision?: unknown } | undefined
      if (!Array.isArray(input?.ops) || typeof input.revision !== 'string') {
        return failure('invalid_request', 'MCP 保存需要原始版本和修改操作')
      }
      try { return { ok: true, value: await manager.saveConfiguration(input.ops, input.revision) } }
      catch (error) { return failure('configuration_save_failed', (error as Error).message) }
    }
    return mcp(endpoint, payload, signal, peer)
  }
  modules.register(ctx, 'mcp', managedRpc(assetRoot, modules.notify, 'mcp', mcpManagement))
  ctx.on('settings/document-updated' as any, (() => modules.notify(['mcp', 'catalog'])) as any)
  applyMcpGateway(ctx.extend({ webServer: ctx.webServer }), assetRoot, mcp)
}
