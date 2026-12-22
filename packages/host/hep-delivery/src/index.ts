import type { Context } from '@deepseek-ai/cordis'
import type { ConnectionRpcHandler } from '@deepseek-ai/dsh-client-connection'
import { managementReadResource } from '@harness-engineering-platform/hep-context/platform-web'
import { platformGroupUrl } from '@harness-engineering-platform/hep-mcp/platform-links'
import { managementService } from '@harness-engineering-platform/hep-business-control/managed-rpc'
import { platformModelProjection } from '@harness-engineering-platform/hep-instances/model-projection'
import { createDeploymentSeed } from '@harness-engineering-platform/hep-deploy/agent-project-seed'
import { createDeployments } from './jobs.ts'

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
  ctx.inject(['webServer'], child => {
    child.effect(() => child.webServer.register({
      kind: 'exact', path: '/api/harness-platform/agent-deployments/download', resource: managementReadResource(jobs.download),
    }))
  })
}
