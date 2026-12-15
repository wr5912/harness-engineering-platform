import type { Context } from '@deepseek-ai/cordis'
import { projectModelPolicy, type EvaluationExecutor } from '../models/projection.ts'
import { defaultProgramRoot } from '../../../paths.mts'

export function platformModelProjection(ctx: Context, assetRoot: string) {
  return (agentId: string, selected?: { provider: string; model: string; reasoningEffort?: string }, candidatePath?: string,
    instance?: string, evaluationExecutor?: EvaluationExecutor) => projectModelPolicy(assetRoot, agentId, {
    modelController: ctx.modelController, settingsController: ctx.settingsController, credentials: ctx.credentials, llm: ctx.llm,
  }, selected, candidatePath, defaultProgramRoot(), instance, evaluationExecutor)
}
