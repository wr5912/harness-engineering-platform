import type {} from '@deepseek-ai/dsh-api-session-controller'
import type {} from '@deepseek-ai/dsh-api-settings-controller'
import type {} from '@deepseek-ai/dsh-credentials'
import type {} from '@deepseek-ai/dsh-llm'
import type { Context } from '@deepseek-ai/cordis'
import { projectModelPolicy } from './model-policy.ts'
import { defaultProgramRoot } from '@harness-engineering-platform/hep-context/paths'

export { modelCompatibilityIssues, modelProviderReadiness, projectModelPolicy, type ProviderReadiness } from './model-policy.ts'

export function platformModelProjection(ctx: Context, assetRoot: string) {
  let current: Context | undefined
  ctx.inject(['modelController', 'settingsController', 'credentials', 'llm'], owner => owner.effect(() => {
    current = owner
    return () => { if (current === owner) current = undefined }
  }))
  return async (agentId: string, selected?: { provider: string; model: string; reasoningEffort?: string }, candidatePath?: string, instance?: string, evaluationExecutor?: 'api' | 'browser') => {
    const owner = current
    if (!owner) throw new Error('原生模型服务尚未就绪，请在模型服务装载后重试')
    const result = await projectModelPolicy(assetRoot, agentId, owner, selected, candidatePath, defaultProgramRoot(), instance, evaluationExecutor)
    if (owner !== current) throw new Error('原生模型服务已变化，请重新预览')
    return result
  }
}
