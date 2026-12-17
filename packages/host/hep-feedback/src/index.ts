import type { Context } from '@deepseek-ai/cordis'
import type { ConnectionRpcHandler } from '@deepseek-ai/dsh-client-connection'
import type {} from '@harness-engineering-platform/hep-context'
import type {} from '@harness-engineering-platform/hep-context/platform-web'
import type {} from '@harness-engineering-platform/hep-persistence-postgres'
import type {} from '@harness-engineering-platform/hep-evaluation'
import { failure } from '@harness-engineering-platform/hep-context/rpc-result'
import { managedRpc } from '@harness-engineering-platform/hep-business-control/managed-rpc'
import type { InstanceBinding } from '@harness-engineering-platform/hep-business-control/contract'
import {
  FeedbackCaptureError, type FeedbackSelection, type FeedbackSelectionRequest, type NativeFeedbackItem,
} from '@harness-engineering-platform/hep-business-feedback/evidence'
import { isPrivateEvaluationWorkspace, privateEvaluationMessage } from '@harness-engineering-platform/hep-evaluation/workspace'
import { createFeedbackHandler, receiveNativeFeedback } from '@harness-engineering-platform/hep-feedback/feedback'

export const name = 'hep-feedback'
export const inject = ['platformContext']
export interface PlatformFeedback {
  management: ConnectionRpcHandler
  receive(binding: InstanceBinding, source: string, request: FeedbackSelectionRequest,
    packet: FeedbackSelection & { item?: NativeFeedbackItem }): ReturnType<typeof receiveNativeFeedback>
}
declare module '@deepseek-ai/cordis' { interface Context { platformFeedback: PlatformFeedback } }

export function apply(ctx: Context) {
  const lifetime = new AbortController()
  ctx.effect(() => () => lifetime.abort())
  const service: PlatformFeedback = {
    async management(endpoint, payload, signal, peer) {
      if (lifetime.signal.aborted) return failure('unavailable', '反馈服务已卸载')
      if (peer?.principal.kind !== 'owner') return failure('forbidden', '评测反馈要求管理身份')
      const root = ctx.platformContext.dataRoot
      if (isPrivateEvaluationWorkspace(root)) return failure('forbidden', privateEvaluationMessage)
      const evaluation = ctx.get('platformEvaluation')
      return createFeedbackHandler(ctx.get('platformPersistence')?.feedback() ?? null,
        evaluation?.feedbackCases, evaluation && ((body, proof, active) => evaluation.amendFeedbackCase(body, proof, active, peer)))(
          endpoint, payload, AbortSignal.any([signal, lifetime.signal]), peer)
    },
    receive(binding, source, request, packet) {
      if (lifetime.signal.aborted) throw new FeedbackCaptureError(503, '反馈服务已卸载')
      const root = ctx.platformContext.dataRoot
      if (binding.workspaceId !== ctx.platformContext.describe().workspace.id || isPrivateEvaluationWorkspace(root)) {
        throw new FeedbackCaptureError(403, '反馈实例不属于当前管理工作区')
      }
      return receiveNativeFeedback(binding, source, request, packet, ctx.get('platformPersistence')?.feedback() ?? null)
    },
  }
  ctx.provide('platformFeedback', service)
  ctx.inject(['platformWeb'], owner => {
    const web = owner.platformWeb
    web.register(owner, 'feedback', managedRpc(ctx.platformContext.dataRoot, web.notify, 'agents', service.management))
  })
}
