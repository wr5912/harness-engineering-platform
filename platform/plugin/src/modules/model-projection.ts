import type {} from '@deepseek-ai/dsh-agent-default-model'
import { managedModelCredential } from '../../../env/model-credential.mts'
import { modelCompatibilityIssues, modelProviderReadiness } from '../models/projection.ts'
import { createModelsHandler } from '../models/index.ts'
import { managedRpc } from './rpc.ts'
import type { Context } from '@deepseek-ai/cordis'
import { projectModelPolicy } from '../models/projection.ts'
import { defaultProgramRoot } from '../../../paths.mts'

export function platformModelProjection(ctx: Context, assetRoot: string) {
  let current: Context | undefined
  ctx.inject(['sessionController', 'settingsController', 'credentials', 'llm'], owner => owner.effect(() => {
    current = owner
    return () => { if (current === owner) current = undefined }
  }))
  return async (agentId: string, selected?: { provider: string; model: string; reasoningEffort?: string }, candidatePath?: string, instance?: string) => {
    const owner = current
    if (!owner) throw new Error('原生模型服务尚未就绪，请在模型服务装载后重试')
    const result = await projectModelPolicy(assetRoot, agentId, owner, selected, candidatePath, defaultProgramRoot(), instance)
    if (owner !== current) throw new Error('原生模型服务已变化，请重新预览')
    return result
  }
}

export function registerModelSettings(ctx: Context) {
  const modules = ctx.platformWeb
  const { assetRoot, notify } = modules
  modules.register(ctx, 'models', managedRpc(assetRoot, notify, 'models', createModelsHandler(assetRoot, {
    modelCatalog: () => ctx.sessionController.modelCatalog(),
    settingsNamespaces: () => ctx.settingsController.describe().namespaces,
    modelIssues: catalog => modelCompatibilityIssues(catalog, ctx.settingsController),
    providerReadiness: providers => modelProviderReadiness(providers, {
      settingsController: ctx.settingsController, credentials: ctx.credentials, llm: ctx.llm,
    }, managedModelCredential(defaultProgramRoot(), assetRoot)),
    currentSelection: () => ctx.agentDefaultModel.currentSelection(),
    saveSelection: value => ctx.agentDefaultModel.saveSelection(value as Parameters<typeof ctx.agentDefaultModel.saveSelection>[0]),
  }, defaultProgramRoot())))
}
