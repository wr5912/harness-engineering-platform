import { createAssetOperations, createBusinessAssetRequest, type AssetOperations, type CapabilityOptions } from '@harness-engineering-platform/hep-assets/assets'
import { AssetOperationError } from '@harness-engineering-platform/hep-assets/asset-error'
import { managedRpc } from '@harness-engineering-platform/hep-business-control/managed-rpc'
import type { Context } from '@deepseek-ai/cordis'
import type { ConnectionRpcHandler } from '@deepseek-ai/dsh-client-connection'
import type {} from '@harness-engineering-platform/hep-context'
import type {} from '@harness-engineering-platform/hep-context/platform-web'
import type { AssetViews } from './management.ts'
export type { AssetOperations } from '@harness-engineering-platform/hep-assets/assets'

export const name = 'hep-assets'
export const inject = ['platformContext']

type Peer = Parameters<ConnectionRpcHandler>[3]
export interface PlatformAssets { forManagement(peer: Peer, signal: AbortSignal): AssetOperations }
export type PlatformAssetVariantView = (signal?: AbortSignal) => ReturnType<AssetViews['listVariants']>
export type PlatformAssetEvaluationView = (agentId: string, signal: AbortSignal | undefined, selector: string) => Promise<unknown>
export type PlatformAssetMcpView = Pick<CapabilityOptions, 'nativeServers' | 'discoveredTools' | 'compositionBindings'>

declare module '@deepseek-ai/cordis' {
  interface Context {
    platformAssets: PlatformAssets
    platformAssetVariantView: PlatformAssetVariantView
    platformAssetEvaluationView: PlatformAssetEvaluationView
    platformAssetMcpView: PlatformAssetMcpView
  }
}

export function apply(ctx: Context) {
  let active = true
  ctx.effect(() => () => { active = false })
  const assets: PlatformAssets = {
    forManagement(peer, signal) {
      if (peer?.principal.kind !== 'owner') throw new AssetOperationError('forbidden', '资产操作需要已认证的管理身份')
      return createAssetOperations(() => {
        if (!active) throw new AssetOperationError('unavailable', '业务资产服务已卸载')
        return ctx.platformContext.dataRoot
      }, signal)
    },
  }
  ctx.provide('platformAssets', assets)
  ctx.inject(['platformWeb'], child => {
    const { notify } = child.platformWeb
    const { dataRoot } = child.platformContext
    const lifetime = new AbortController()
    child.effect(() => () => lifetime.abort())
    const handler = createBusinessAssetRequest(dataRoot, {
      assets: assets.forManagement,
      onChange: () => notify(['agents', 'catalog']),
      listVariants: (_root, signal) => child.get('platformAssetVariantView')?.(signal) ?? { variants: [] },
      async loadEvaluation(_root, id, signal, selector) {
        const view = child.get('platformAssetEvaluationView')
        if (!view) throw new AssetOperationError('unavailable', '评测服务尚未装载')
        return view(id, signal, selector)
      },
      capabilities: {
        nativeServers: () => child.get('platformAssetMcpView')?.nativeServers?.() ?? [],
        discoveredTools: (serverId, signal) => child.get('platformAssetMcpView')?.discoveredTools?.(serverId, signal) ?? [],
        compositionBindings: signal => child.get('platformAssetMcpView')?.compositionBindings?.(signal) ?? [],
      },
    })
    const request = managedRpc(dataRoot, notify, 'agents', handler)
    child.platformWeb.register(child, 'agents', (endpoint, payload, signal, peer) =>
      request(endpoint, payload, AbortSignal.any([signal, lifetime.signal]), peer))
  })
}
