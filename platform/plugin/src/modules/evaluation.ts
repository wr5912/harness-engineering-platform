import type { Context } from '@deepseek-ai/cordis'
import { createAgentsHandler, updateCaseFromFeedback } from '../agents/index.ts'
import { createRunDownloadHandler } from '../agents/run-files.ts'
import { recentRuns } from '../dashboard.ts'
import { failure } from '../rpc-failure.ts'
import { managedRpc } from './rpc.ts'
import { platformModelProjection } from './model-projection.ts'
import { createFeedbackHandler } from '../evaluation/feedback.ts'

export { recentRuns } from '../dashboard.ts'
export const name = 'hep-evaluation'
export const inject = ['hepModules', 'connection', 'webServer', 'sessionController', 'settingsController', 'credentials', 'llm']

export function apply(ctx: Context) {
  const modules = ctx.hepModules
  const { assetRoot, notify } = modules
  const evaluate = createAgentsHandler(assetRoot, () => notify(['agents', 'catalog']), {}, platformModelProjection(ctx, assetRoot), undefined, 'evaluation')
  const manageEvaluation = managedRpc(assetRoot, notify, 'agents', evaluate)
  const feedback = managedRpc(assetRoot, notify, 'agents', createFeedbackHandler(assetRoot, undefined,
    (endpoint, payload, signal, peer) => evaluate(endpoint, payload, signal, peer, 'feedback-review'),
    (payload, source, signal) => updateCaseFromFeedback(assetRoot, payload, source, signal)))
  modules.register(ctx, 'evaluation', async (endpoint, payload, signal, peer) => {
    if (endpoint.startsWith('feedback/')) return feedback(endpoint, payload, signal, peer)
    if (endpoint !== 'recent') return manageEvaluation(endpoint, payload, signal, peer)
    const agentIds = (payload as { agentIds?: unknown })?.agentIds
    if (!Array.isArray(agentIds) || agentIds.some(id => typeof id !== 'string' || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(id))) {
      return failure('invalid_request', '最近 Run 查询要求合法的智能体标识')
    }
    try { return { ok: true, value: await recentRuns(assetRoot, agentIds, signal) } }
    catch { return failure('run_read_failed', '无法读取 Run 索引，请核对记录和 Python 环境。') }
  })
  const registrationContext = ctx.extend({ webServer: ctx.webServer })
  registrationContext.connection.fetch.register({
    path: '/api/harness-platform/runs/download', methods: ['GET'], requestBody: 'buffered', fetch: createRunDownloadHandler(assetRoot),
  })
}
