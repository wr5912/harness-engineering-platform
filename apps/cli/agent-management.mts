import type { ConnectionRpcHandler } from '@deepseek-ai/dsh-client-connection'
import type { PlatformAssets } from '@harness-engineering-platform/hep-assets'
import { createAssetOperations, createBusinessAssetRequest, type CapabilityOptions } from '@harness-engineering-platform/hep-assets/assets'
import { RpcError, failure, rootOf } from '@harness-engineering-platform/hep-assets/asset-rpc'
import { createEngineeringRequest, type PlatformEngineering } from '@harness-engineering-platform/hep-engineering'
import { createComputeVariantRequest } from '@harness-engineering-platform/hep-compute-variants'
import { businessVariantList } from '@harness-engineering-platform/hep-compute-variants/variants'
import { agentManagementRoute, isEvaluationAction } from '@harness-engineering-platform/hep-context/platform-rpc'
import { loadEvaluation } from '@harness-engineering-platform/hep-evaluation/source'

type Peer = Parameters<ConnectionRpcHandler>[3]

export function createBusinessAgentsHandler(assetRoot: string, { onChange, capabilities, registeredAssets, registeredEngineering }: {
  onChange?: () => void
  capabilities?: CapabilityOptions
  registeredAssets?: () => PlatformAssets | undefined
  registeredEngineering?: () => PlatformEngineering | undefined
} = {}): ConnectionRpcHandler {
  const root = rootOf(assetRoot)
  const assets = (peer: Peer, signal: AbortSignal) => {
    if (!registeredAssets) return createAssetOperations(() => root, signal)
    const service = registeredAssets()
    if (!service) throw new RpcError('unavailable', '业务资产服务尚未装载')
    return service.forManagement(peer, signal)
  }
  const requests = {
    agents: createBusinessAssetRequest(root, { onChange, capabilities, assets, listVariants: businessVariantList, loadEvaluation }),
    engineering: createEngineeringRequest(root, registeredEngineering && ((peer, signal) => {
      const service = registeredEngineering()
      if (!service) throw new RpcError('unavailable', '工程服务 hep-engineering 尚未装载')
      return service.forManagement(peer, signal)
    }), assets),
    computeVariants: createComputeVariantRequest(root, onChange),
  }
  return async (endpoint, payload, signal, peer) => {
    if (signal.aborted) return failure(new RpcError('aborted', '智能体操作已取消'))
    if (isEvaluationAction(endpoint)) return failure(new RpcError('not_found', '未知的智能体操作', { endpoint }))
    return requests[agentManagementRoute(endpoint)](endpoint, payload, signal, peer)
  }
}
