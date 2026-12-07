import type { Context } from '@deepseek-ai/cordis'
import type { ConnectionRpcHandler } from '@deepseek-ai/dsh-client-connection'
import { createInstancesHandler } from '../instances/index.ts'
import { platformModelProjection, registerModelSettings } from '../modules/model-projection.ts'
import { managementService } from '../modules/rpc.ts'

export const name = 'hep-instances'
export const inject = ['platformContext', 'platformPersistence']
declare module '@deepseek-ai/cordis' { interface Context { platformInstances: { request: ConnectionRpcHandler } } }

export function apply(ctx: Context) {
  ctx.inject(['platformWeb', 'sessionController', 'settingsController', 'llm', 'credentials', 'agentDefaultModel'], registerModelSettings)
  const root = ctx.platformContext.dataRoot
  const instances = createInstancesHandler(root, platformModelProjection(ctx, root), ctx.platformPersistence.instances, () => ctx.get('platformBusinessControl'))
  ctx.provide('platformInstances', managementService(ctx, 'instances', instances))
}
