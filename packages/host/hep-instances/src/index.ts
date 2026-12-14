import type { Context } from '@deepseek-ai/cordis'
import type { ConnectionRpcHandler } from '@deepseek-ai/dsh-client-connection'
import type {} from '@harness-engineering-platform/hep-business-control'
import type {} from '@harness-engineering-platform/hep-persistence-postgres'
import { managementService } from '@harness-engineering-platform/hep-business-control/managed-rpc'
import { platformModelProjection } from '@harness-engineering-platform/hep-instances/model-projection'
import { registerModelSettings } from '@harness-engineering-platform/hep-instances/model-settings'
import { createInstancesHandler } from '@harness-engineering-platform/hep-instances/management'
import { effectiveGatewayInstances } from '@harness-engineering-platform/hep-instances/business-instance'
import { readSdkMachineRegistration, readSdkRuntimeImage } from './sdk-machine-registration.ts'

export const name = 'hep-instances'
export const inject = ['platformContext', 'platformPersistence']
declare module '@deepseek-ai/cordis' { interface Context { platformInstances: { request: ConnectionRpcHandler } } }

export function apply(ctx: Context) {
  ctx.inject(['platformWeb', 'modelController', 'settingsController', 'llm', 'credentials', 'agentDefaultModel'], registerModelSettings)
  const root = ctx.platformContext.dataRoot
  const instances = createInstancesHandler(root, platformModelProjection(ctx, root), ctx.platformPersistence.instances,
    () => ctx.get('platformBusinessControl'), () => ctx.get('platformInstanceVariantSources'))
  ctx.provide('platformInstances', managementService(ctx, 'instances', instances))
  ctx.provide('platformInstanceDirectory', {
    recover: effectiveGatewayInstances,
    readSdkMachine: (instanceId, operationId) => readSdkMachineRegistration(root, instanceId, operationId),
    readSdkRuntimeImage: (instanceId, operationId) => readSdkRuntimeImage(root, instanceId, operationId),
  })
}
