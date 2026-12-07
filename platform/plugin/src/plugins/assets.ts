import { registerAssetRoutes } from '../modules/asset-routes.ts'
import type { Context } from '@deepseek-ai/cordis'
import type { ConnectionRpcHandler } from '@deepseek-ai/dsh-client-connection'
import type {} from './context.ts'
import { createAssetOperations, type AssetOperations } from '../agents/asset-operations.ts'
export type { AssetOperations } from '../agents/asset-operations.ts'
import { AssetOperationError } from '../tasks/asset-error.ts'

export const name = 'hep-assets'
export const inject = ['platformContext']

type Peer = Parameters<ConnectionRpcHandler>[3]
export interface PlatformAssets { forManagement(peer: Peer, signal: AbortSignal): AssetOperations }
declare module '@deepseek-ai/cordis' { interface Context { platformAssets: PlatformAssets } }

export function apply(ctx: Context) {
  let active = true
  ctx.effect(() => () => { active = false })
  ctx.provide('platformAssets', {
    forManagement(peer, signal) {
      if (peer?.principal.kind !== 'owner') throw new AssetOperationError('forbidden', '资产操作需要已认证的管理身份')
      return createAssetOperations(() => {
        if (!active) throw new AssetOperationError('unavailable', '业务资产服务已卸载')
        return ctx.platformContext.dataRoot
      }, signal)
    },
  })
  ctx.inject(['platformWeb', 'platformAssets'], registerAssetRoutes)
}
