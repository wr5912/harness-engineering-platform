import type { Context } from '@deepseek-ai/cordis'
import type { ConnectionRpcHandler } from '@deepseek-ai/dsh-client-connection'
import { managedRpc } from '@harness-engineering-platform/hep-business-control/managed-rpc'
import { managementDispatch } from '@harness-engineering-platform/hep-business-control/runtime-control'
import { failure } from '@harness-engineering-platform/hep-context/rpc-result'
import { createManagedMcpHandler } from './managed-composition.ts'
import { McpContractConflict } from '@harness-engineering-platform/hep-persistence-postgres/mcp-contracts'
import { applyMcpGateway } from './composition-protocol.ts'

async function saveMcpConfiguration(manager: Context['platformMcp'], payload: unknown) {
  if (!manager?.saveConfiguration) return failure('unavailable', 'MCP 数据配置尚未装载')
  const input = payload as { ops?: unknown; revision?: unknown } | undefined
  if (!Array.isArray(input?.ops) || typeof input.revision !== 'string') {
    return failure('invalid_request', 'MCP 保存需要原始版本和修改操作')
  }
  try { return { ok: true as const, value: await manager.saveConfiguration(input.ops, input.revision) } }
  catch (error) { return failure('configuration_save_failed', (error as Error).message) }
}

async function acceptMcpContract(manager: Context['platformMcp'], payload: unknown, signal: AbortSignal) {
  if (!manager?.acceptContract) return failure('unavailable', 'MCP 合同存储尚未启用')
  const input = payload as { serverId?: unknown; digest?: unknown } | undefined
  if (typeof input?.serverId !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/.test(input.serverId)
    || typeof input.digest !== 'string' || !/^[a-f0-9]{64}$/.test(input.digest)) {
    return failure('invalid_request', 'MCP 确认需提供原服务 ID 和待确认摘要')
  }
  try { return { ok: true as const, value: await manager.acceptContract(input.serverId, input.digest, signal) } }
  catch (error) {
    if (error instanceof McpContractConflict) return failure('contract_conflict', error.message)
    return failure('contract_accept_failed', 'MCP 合同确认失败，请检查数据服务')
  }
}

export function registerMcpRoutes(ctx: Context) {
  const modules = ctx.platformWeb
  const { assetRoot } = modules
  const manager = ctx.platformMcp
  const mcp = manager.compositionHandler ?? createManagedMcpHandler(assetRoot, () => manager.servers.get())
  const mcpManagement: ConnectionRpcHandler = async (endpoint, payload, signal, peer) => {
    if (['configuration', 'saveConfiguration', 'acceptContract'].includes(endpoint) && peer?.principal?.kind !== 'owner') {
      return failure('forbidden', 'MCP 配置读写要求平台管理身份')
    }
    if (endpoint === 'configuration') {
      if (!manager?.configuration) return failure('unavailable', 'MCP 数据配置尚未装载')
      try { return { ok: true, value: manager.configuration() } }
      catch (error) { return failure('configuration_failed', (error as Error).message) }
    }
    if (endpoint === 'saveConfiguration') return saveMcpConfiguration(manager, payload)
    if (endpoint === 'acceptContract') return acceptMcpContract(manager, payload, signal)
    return mcp(endpoint, payload, signal, peer)
  }
  modules.register(ctx, 'mcp', managedRpc(assetRoot, modules.notify, 'mcp', mcpManagement))
  ctx.on('settings/document-updated' as any, (() => modules.notify(['mcp', 'catalog'])) as any)
  applyMcpGateway(ctx.extend({ webServer: ctx.webServer }), assetRoot, mcp, dispatch => managementDispatch(assetRoot, dispatch))
}
