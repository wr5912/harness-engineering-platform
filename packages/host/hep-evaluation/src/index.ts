import type { Context } from '@deepseek-ai/cordis'
import { managedRpc } from '@harness-engineering-platform/hep-business-control/managed-rpc'
import type {} from '@harness-engineering-platform/hep-context'
import type {} from '@harness-engineering-platform/hep-assets'
import { managementReadResource } from '@harness-engineering-platform/hep-context/platform-web'
import { failure } from '@harness-engineering-platform/hep-context/rpc-result'
import type {} from '@harness-engineering-platform/hep-persistence-postgres'
import type { ConnectionRpcHandler } from '@deepseek-ai/dsh-client-connection'
import { platformModelProjection } from '@harness-engineering-platform/hep-instances/model-projection'
import { createEvaluationAgentsHandler, updateCaseFromFeedback } from '@harness-engineering-platform/hep-evaluation/evaluation'
import { createRunDownloadHandler, recentRuns } from '@harness-engineering-platform/hep-evaluation/runs'
import { loadEvaluation } from '@harness-engineering-platform/hep-evaluation/source'
import { isPrivateEvaluationWorkspace, privateEvaluationMessage } from './workspace.ts'

export { recentRuns } from '@harness-engineering-platform/hep-evaluation/runs'
export const name = 'hep-evaluation'
export const inject = ['platformWeb', 'platformContext', 'platformPersistence', 'connection', 'webServer', 'sessionController', 'settingsController', 'credentials', 'llm']

const feedbackCaseActions = new Set(['cases/list', 'cases/read', 'cases/create-context', 'cases/create-preview', 'cases/create'])
type FeedbackAmendment = Parameters<typeof updateCaseFromFeedback>
export interface PlatformEvaluation {
  request: ConnectionRpcHandler
  feedbackCases: ConnectionRpcHandler
  amendFeedbackCase(payload: FeedbackAmendment[1], proof: FeedbackAmendment[2], signal: AbortSignal,
    peer: Parameters<ConnectionRpcHandler>[3]): ReturnType<typeof updateCaseFromFeedback>
}
declare module '@deepseek-ai/cordis' { interface Context { platformEvaluation: PlatformEvaluation } }

export function apply(ctx: Context) {
  const modules = ctx.platformWeb
  const { notify } = modules
  const { dataRoot: assetRoot } = ctx.platformContext
  const { recent } = ctx.platformPersistence.evaluation
  const evaluate = createEvaluationAgentsHandler(assetRoot, {
    onChange: () => notify(['agents', 'catalog']),
    modelPolicy: platformModelProjection(ctx, assetRoot),
  })
  const manageEvaluation = managedRpc(assetRoot, notify, 'agents', evaluate)
  const feedbackCases: ConnectionRpcHandler = async (endpoint, payload, signal, peer) => {
    if (peer?.principal.kind !== 'owner' || !feedbackCaseActions.has(endpoint)) return failure('forbidden', '反馈用例操作需要管理身份和已知动作')
    return evaluate(endpoint, payload, signal, peer, 'feedback-review')
  }
  const lifetime = new AbortController()
  ctx.effect(() => () => lifetime.abort())
  ctx.provide('platformAssetEvaluationView', (agentId, signal, selector) =>
    loadEvaluation(assetRoot, agentId, signal ? AbortSignal.any([signal, lifetime.signal]) : lifetime.signal, selector))
  const service: PlatformEvaluation = {
    request: (endpoint, payload, signal, peer) => manageEvaluation(endpoint, payload, AbortSignal.any([signal, lifetime.signal]), peer),
    feedbackCases: (endpoint, payload, signal, peer) => feedbackCases(endpoint, payload, AbortSignal.any([signal, lifetime.signal]), peer),
    async amendFeedbackCase(payload, proof, signal, peer) {
      if (peer?.principal.kind !== 'owner' || isPrivateEvaluationWorkspace(assetRoot)) return failure('forbidden', '当前身份或工作区无法修改反馈用例')
      const active = AbortSignal.any([signal, lifetime.signal])
      if (active.aborted) return failure('aborted', '评测服务已卸载或操作已取消')
      return updateCaseFromFeedback(assetRoot, payload, proof, active)
    },
  }
  ctx.provide('platformEvaluation', service)
  modules.register(ctx, 'evaluation', async (endpoint, payload, signal, peer) => {
    if (isPrivateEvaluationWorkspace(assetRoot)) return failure('forbidden', privateEvaluationMessage)
    if (endpoint !== 'recent') return service.request(endpoint, payload, signal, peer)
    const agentIds = (payload as { agentIds?: unknown })?.agentIds
    if (!Array.isArray(agentIds) || agentIds.some(id => typeof id !== 'string' || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(id))) {
      return failure('invalid_request', '最近 Run 查询要求合法的智能体标识')
    }
    try { return { ok: true, value: await recentRuns(assetRoot, agentIds, signal, recent) } }
    catch (error) {
      if (signal.aborted) return failure('aborted', '最近 Run 查询已取消')
      const problem = error as NodeJS.ErrnoException
      const reason = problem.message === 'Connection terminated due to connection timeout' ? 'connection_timeout' : problem.code ?? problem.name
      ctx.logger('harness-platform').warn('最近 Run 查询失败（%s）', reason)
      return failure('run_read_failed', '无法读取最近 Run，请重试或查看评测数据状态。')
    }
  })
  const download = createRunDownloadHandler(assetRoot)
  ctx.effect(() => ctx.webServer.register({
    kind: 'exact', path: '/api/harness-platform/runs/download',
    resource: managementReadResource(async request => isPrivateEvaluationWorkspace(assetRoot)
      ? Response.json({ error: { code: 'forbidden', message: privateEvaluationMessage } }, { status: 403, headers: { 'cache-control': 'no-store' } })
      : download(request)),
  }))
}
