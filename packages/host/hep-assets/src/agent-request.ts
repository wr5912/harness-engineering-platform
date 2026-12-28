import type { ConnectionRpcHandler } from '@deepseek-ai/dsh-client-connection'
import { retiredResearchAction } from '@harness-engineering-platform/hep-assets/agent-actions'
import { RpcError, createAgentRpc, failure, ok, optionalString, rootOf } from '@harness-engineering-platform/hep-assets/asset-rpc'
import type { AssetOperations } from './assets.ts'
import { createAssetRequest, type AssetViews } from './management.ts'
import { applyTaskAssembly, previewTaskAssembly, type TaskAssemblyInput } from './task-assembly.ts'
import { discoverTaskCapabilities, type CapabilityOptions } from './task-capabilities.ts'

type Peer = Parameters<ConnectionRpcHandler>[3]
type AgentAssetRequest = AssetViews & {
  assets: (peer: Peer, signal: AbortSignal) => AssetOperations
  capabilities?: CapabilityOptions
}

export function createBusinessAssetRequest(assetRoot: string, views: AgentAssetRequest): ConnectionRpcHandler {
  const root = rootOf(assetRoot)
  const requestAssets = createAssetRequest(root, views)
  return createAgentRpc(async (endpoint, body, signal, peer) => {
    if (retiredResearchAction(endpoint)) throw new RpcError('retired', '研究版本已停用；请在 business-agents 维护 Harness，通过 Git tag 管理版本')
    const result = await requestAssets(endpoint, body, signal, () => views.assets(peer, signal))
    if (result) return result
    switch (endpoint) {
      case 'tasks/capabilities': return ok(await discoverTaskCapabilities(root, { ...views.capabilities, signal,
        agent_id: optionalString(body, 'agent_id'), source: optionalString(body, 'source'), server_id: optionalString(body, 'server_id') }))
      case 'tasks/assembly-preview': return ok(await previewTaskAssembly(root, body as unknown as TaskAssemblyInput, signal))
      case 'tasks/assembly-apply':
        if (body.confirmed !== true) throw new RpcError('confirmation_required', '请先确认资产装配方案')
        return ok(await applyTaskAssembly(root, body as unknown as TaskAssemblyInput, signal))
      default: return failure(new RpcError('not_found', '未知的智能体操作', { endpoint }))
    }
  })
}
