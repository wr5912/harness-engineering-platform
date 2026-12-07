import type { Context } from '@deepseek-ai/cordis'
import type { ConnectionRpcHandler } from '@deepseek-ai/dsh-client-connection'
import { createSdkHandler } from '../sdk/operations.ts'
import { platformModelProjection } from '../modules/model-projection.ts'
import { managementService } from '../modules/rpc.ts'

export const name = 'hep-sdk'
export const inject = ['platformContext']
declare module '@deepseek-ai/cordis' { interface Context { platformSdk: { request: ConnectionRpcHandler } } }

export function apply(ctx: Context) {
  const root = ctx.platformContext.dataRoot
  const handler = createSdkHandler(root, {
    modelPolicy: platformModelProjection(ctx, root),
    onChange: () => ctx.get('platformWeb')?.notify(['agents']),
  })
  ctx.provide('platformSdk', managementService(ctx, 'sdk', handler))
}
