import type {} from '@deepseek-ai/dsh-agent-default-model'
import { managedModelCredential } from '@harness-engineering-platform/hep-context/model-credential'
import { modelCompatibilityIssues, modelProviderReadiness } from './model-policy.ts'
import { createModelsHandler } from './model-rpc.ts'
import { managedRpc } from '@harness-engineering-platform/hep-business-control/managed-rpc'
import type {} from '@deepseek-ai/dsh-api-settings-controller'
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@harness-engineering-platform/hep-context/platform-web'
import { defaultProgramRoot } from '@harness-engineering-platform/hep-context/paths'

export function registerModelSettings(ctx: Context) {
  const modules = ctx.platformWeb
  const { assetRoot, notify } = modules
  modules.register(ctx, 'models', managedRpc(assetRoot, notify, 'models', createModelsHandler(assetRoot, {
    modelCatalog: () => ctx.modelController.catalog(),
    settingsNamespaces: () => ctx.settingsController.describe().namespaces,
    modelIssues: (catalog, settings) => modelCompatibilityIssues(catalog, ctx.settingsController, settings),
    providerReadiness: (providers, settings) => modelProviderReadiness(providers, {
      settingsController: ctx.settingsController, credentials: ctx.credentials, llm: ctx.llm,
    }, managedModelCredential(defaultProgramRoot(), assetRoot), settings),
    currentSelection: () => ctx.agentDefaultModel.currentSelection(),
    saveSelection: value => ctx.agentDefaultModel.saveSelection(value as Parameters<typeof ctx.agentDefaultModel.saveSelection>[0]),
  }, defaultProgramRoot())))
}
