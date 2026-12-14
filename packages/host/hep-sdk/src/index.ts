import type { Context } from '@deepseek-ai/cordis'
import type { ConnectionRpcHandler } from '@deepseek-ai/dsh-client-connection'
import type { SdkMachineEvidence } from '@harness-engineering-platform/hep-business-control/contract'
import { managementService } from '@harness-engineering-platform/hep-business-control/managed-rpc'
import { platformModelProjection } from '@harness-engineering-platform/hep-instances/model-projection'
import { createSdkHandler } from '@harness-engineering-platform/hep-sdk/operations'
import { sdkToolAuthority } from './control-tools.ts'
import { createSdkPtcAvailability, createSdkPtcWorkerAuthority } from './control-ptc.ts'
import { startIsolatedPtcWorker } from './ptc-worker.ts'

export const name = 'hep-sdk'
export const inject = ['platformContext']
declare module '@deepseek-ai/cordis' { interface Context { platformSdk: { request: ConnectionRpcHandler } } }

export function apply(ctx: Context) {
  const root = ctx.platformContext.dataRoot
  const lifetime = new AbortController()
  const control = () => {
    const service = ctx.get('platformBusinessControl')
    if (!service) throw new Error('SDK 控制服务不可用')
    return service
  }
  async function readImage({ scope }: SdkMachineEvidence) {
    if (!scope.runtimeKind) return ctx.get('platformInstanceDirectory')?.readSdkRuntimeImage?.(scope.instanceId, scope.operationId)
  }
  ctx.effect(() => () => lifetime.abort(), 'SDK 执行专用控制通道')
  const handler = createSdkHandler(root, {
    modelPolicy: platformModelProjection(ctx, root),
    onChange: () => ctx.get('platformWeb')?.notify(['agents']),
    control: {
      lifetime: lifetime.signal,
      prepare: selection => control().prepareSdkMachineBinding(selection),
      async read(instanceId, operationId) { return ctx.get('platformInstanceDirectory')?.readSdkMachine?.(instanceId, operationId) },
      issue: (instanceId, operationId, signal) => control().issueSdkMachineIdentity(instanceId, operationId, signal),
      verify: (evidence, signal) => control().verifySdkMachineIdentity(evidence, signal),
      authorizeMessage: (evidence, message, signal) => control().authorizeSdkMessage(evidence, message, signal),
      authorizeTool: sdkToolAuthority(() => ctx.get('platformMcpSdkRead'), control),
      listTools: (evidence, sessionId, signal) => control().listSdkToolCatalogue(evidence, sessionId, signal),
      ptcAvailability: createSdkPtcAvailability({ readImage,
        eligible: (evidence, sessionId, signal) => control().checkSdkPtcEligibility(evidence, sessionId, signal) }),
      authorizePtcWorker: createSdkPtcWorkerAuthority({
        readImage,
        authorize: (evidence, request, signal) => control().authorizeSdkPtcRoot(evidence, request, signal),
        start: (imageId, programDigest, signal) => startIsolatedPtcWorker(imageId, programDigest, signal, ctx.platformContext.runtimeCompatibility().cliVersion),
      }),
    },
  })
  ctx.provide('platformSdk', managementService(ctx, 'sdk', handler))
}
