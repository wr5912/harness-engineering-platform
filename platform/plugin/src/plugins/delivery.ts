import type { Context } from '@deepseek-ai/cordis'
import type { ConnectionRpcHandler } from '@deepseek-ai/dsh-client-connection'
import { createDeployments } from '../deployment/index.ts'
import { createDeploymentSeed } from '../deployment/seed.ts'
import { platformGroupUrl } from '../business-control/group-link.ts'
import { platformModelProjection } from '../modules/model-projection.ts'
import { managementService } from '../modules/rpc.ts'

export const name = 'hep-delivery'
export const inject = ['platformContext']
declare module '@deepseek-ai/cordis' { interface Context { platformDelivery: { request: ConnectionRpcHandler } } }

export function apply(ctx: Context) {
  const root = ctx.platformContext.dataRoot
  const jobs = createDeployments(root, {
    seed: createDeploymentSeed(root, platformModelProjection(ctx, root), id => platformGroupUrl(root, id)),
    notify: () => ctx.get('platformWeb')?.notify(['agents']),
  })
  ctx.effect(() => () => jobs.dispose())
  ctx.provide('platformDelivery', managementService(ctx, 'delivery', jobs.handler))
  ctx.inject(['connection', 'webServer'], child => {
    child.extend({ webServer: child.webServer }).connection.fetch.register({
      path: '/api/harness-platform/agent-deployments/download', methods: ['GET'], requestBody: 'buffered', fetch: jobs.download,
    })
  })
}
