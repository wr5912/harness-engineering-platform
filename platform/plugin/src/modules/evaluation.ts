import type { Context } from '@deepseek-ai/cordis'
import type {} from '../plugins/context.ts'
import type {} from '../plugins/persistence-postgres.ts'
import { createAgentsHandler, updateCaseFromFeedback } from '../agents/index.ts'
import { createRunDownloadHandler } from '../agents/run-files.ts'
import { recentRuns } from '../dashboard.ts'
import { failure } from '../rpc-failure.ts'
import { managedRpc } from './rpc.ts'
import { platformModelProjection } from './model-projection.ts'
import { createFeedbackHandler } from '../evaluation/feedback.ts'
import { isPrivateEvaluationWorkspace, privateEvaluationMessage } from '../evaluation/evaluation-asset.ts'

export { recentRuns } from '../dashboard.ts'
export const name = 'hep-evaluation'
export const inject = ['hepModules', 'platformContext', 'platformPersistence', 'connection', 'webServer', 'sessionController', 'settingsController', 'credentials', 'llm']

export function apply(ctx: Context) {
  const modules = ctx.hepModules
  const { notify } = modules
  const { dataRoot: assetRoot } = ctx.platformContext
  const { recent } = ctx.platformPersistence.evaluation
  const evaluate = createAgentsHandler(assetRoot, () => notify(['agents', 'catalog']), {}, platformModelProjection(ctx, assetRoot), undefined, 'evaluation')
  const manageEvaluation = managedRpc(assetRoot, notify, 'agents', evaluate)
  const feedback = managedRpc(assetRoot, notify, 'agents', createFeedbackHandler(assetRoot, undefined,
    (endpoint, payload, signal, peer) => evaluate(endpoint, payload, signal, peer, 'feedback-review'),
    (payload, source, signal) => updateCaseFromFeedback(assetRoot, payload, source, signal)))
  modules.register(ctx, 'evaluation', async (endpoint, payload, signal, peer) => {
    if (isPrivateEvaluationWorkspace(assetRoot)) return failure('forbidden', privateEvaluationMessage)
    if (endpoint.startsWith('feedback/')) return feedback(endpoint, payload, signal, peer)
    if (endpoint !== 'recent') return manageEvaluation(endpoint, payload, signal, peer)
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
  const registrationContext = ctx.extend({ webServer: ctx.webServer })
  const download = createRunDownloadHandler(assetRoot)
  registrationContext.connection.fetch.register({
    path: '/api/harness-platform/runs/download', methods: ['GET'], requestBody: 'buffered',
    fetch: async request => isPrivateEvaluationWorkspace(assetRoot)
      ? Response.json({ error: { code: 'forbidden', message: privateEvaluationMessage } }, { status: 403, headers: { 'cache-control': 'no-store' } })
      : download(request),
  })
}
