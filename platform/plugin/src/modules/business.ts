import type { Context } from '@deepseek-ai/cordis'
import type {} from '../plugins/persistence-postgres.ts'
import type {} from '@deepseek-ai/dsh-agent-default-model'
import type {} from '../mcp/manager.ts'
import { createBusinessControlHandler } from '../business-control/management.ts'
import { platformGroupUrl } from '../business-control/group-link.ts'
import { createAgentsHandler } from '../agents/index.ts'
import { createInstancesHandler } from '../instances/index.ts'
import { createModelsHandler } from '../models/index.ts'
import { modelCompatibilityIssues, modelProviderReadiness } from '../models/projection.ts'
import { createDeployments } from '../deployment/index.ts'
import { createDeploymentSeed } from '../deployment/seed.ts'
import { managedRpc } from './rpc.ts'
import { platformModelProjection } from './model-projection.ts'
import { defaultProgramRoot } from '../../../paths.mts'
import { managedModelCredential } from '../../../env/model-credential.mts'

export const name = 'hep-business-control'
export const inject = ['hepModules', 'platformPersistence', 'connection', 'webServer', 'sessionController', 'settingsController', 'credentials', 'llm', 'agentDefaultModel']

export function apply(ctx: Context) {
  const modules = ctx.hepModules
  const { assetRoot, notify } = modules
  const registrationContext = ctx.extend({ webServer: ctx.webServer })
  const modelProjection = platformModelProjection(ctx, assetRoot)
  const deployments = createDeployments(assetRoot, { seed: createDeploymentSeed(assetRoot, modelProjection,
    id => platformGroupUrl(assetRoot, id)), notify: () => notify(['agents']) })
  ctx.effect(() => () => deployments.dispose())
  registrationContext.connection.fetch.register({ path: '/api/harness-platform/agent-deployments/download', methods: ['GET'], requestBody: 'buffered', fetch: deployments.download })
  let manager: Context['platformMcp'] | undefined
  ctx.inject(['platformMcp'], child => {
    child.effect(() => {
      manager = child.platformMcp
      return () => { manager = undefined }
    })
  })
  const agents = createAgentsHandler(assetRoot, () => notify(['agents', 'catalog']), {
    nativeServers: () => manager?.servers.get() ?? [],
    discoveredTools: async (serverId, signal) => {
      // 仅在明确选择服务时取其真实契约，避免一次查询遍历所有外部连接。
      if (!serverId || !manager?.dispatch) return []
      const found = await manager.dispatch({ action: 'test', serverId }, signal)
      if (found.status >= 400 || !Array.isArray(found.value?.tools)) throw new Error('无法读取所选 MCP 服务的工具契约')
      return found.value.tools.map((tool: any) => ({ ...tool, server_id: serverId }))
    },
    compositionBindings: async signal => {
      const listed = await manager?.compositionHandler?.('list', {}, signal ?? new AbortController().signal, undefined as never)
      if (!listed?.ok) return []
      const state = listed.value as any
      const callable = new Set((state.publishedService?.publishedTools ?? []).map((tool: any) => tool.toolName))
      return (state.compositions ?? []).filter((entry: any) => entry.published && entry.binding).flatMap((entry: any) => {
        const base = { composition_id: entry.binding.compositionId, version_id: entry.binding.versionId,
          tool_name: entry.published.toolName, source_digest: entry.binding.expectedImplementationDigest }
        const groups = (manager?.groups.get() ?? []).filter(group => callable.has(entry.published.toolName)
          && group.members?.some((member: any) => member.serverId === 'platform-compositions' && member.names?.includes(entry.published.toolName)))
        const bindings = groups.flatMap(group => {
          const actual = manager?.currentGroup?.(group.id, 2)
          return actual && /^[0-9a-f]{64}$/.test(actual.targetDigest) ? [{ ...base, fixed_binding: {
            group_id: actual.id, group_link_version: 2, group_target_digest: actual.targetDigest,
            tool_name: entry.published.toolName,
            compositionId: entry.binding.compositionId, versionId: entry.binding.versionId,
            expectedImplementationDigest: entry.binding.expectedImplementationDigest, input_schema: entry.inputSchema,
          } }] : []
        })
        return bindings.length ? bindings : [{ ...base, fixed_binding_unavailable: '尚无已登记且可核验目标身份的原生 MCP 分组包含该工具' }]
      })
    },
  }, modelProjection, deployments.handler, 'business')
  const control = createBusinessControlHandler(assetRoot)
  modules.register(ctx, 'control', managedRpc(assetRoot, notify, 'mcp', (endpoint, payload, signal, peer) =>
    control(endpoint.slice('control/'.length), payload, signal, peer)))
  modules.register(ctx, 'agents', managedRpc(assetRoot, notify, 'agents', agents))
  modules.register(ctx, 'instances', managedRpc(assetRoot, notify, 'instances', createInstancesHandler(assetRoot, modelProjection, ctx.platformPersistence.instances)))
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
