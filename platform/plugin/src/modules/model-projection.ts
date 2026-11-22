import type { Context } from '@deepseek-ai/cordis'
import { projectModelPolicy } from '../models/projection.ts'
import { defaultProgramRoot } from '../../../paths.mts'

export function platformModelProjection(ctx: Context, assetRoot: string) {
  return (agentId: string, selected?: { provider: string; model: string; reasoningEffort?: string }, candidatePath?: string, instance?: string) => projectModelPolicy(assetRoot, agentId, {
    sessionController: ctx.sessionController, settingsController: ctx.settingsController, credentials: ctx.credentials, llm: ctx.llm,
  }, selected, candidatePath, defaultProgramRoot(), instance)
}
