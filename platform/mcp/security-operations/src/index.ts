import { assetAlertsFlow } from '@hep-extension/asset-alerts'
import { compositionSequencePolicy, compositionStageContract, seedThreatCompositions } from '@hep-extension/composition-templates'
import { diagnosticProposalPrompt } from '@hep-extension/diagnostic-proposal-prompt'
import { join } from 'node:path'
import { COMPOSITION_SERVICE_ID, readCompositions } from '@harness-platform/mcp/compositions'
import { createThreatRuntime } from './threat/index.ts'
import { createNativeThreatServices } from './threat-services.ts'
import { createSoc } from '@harness-platform/mcp/soc'
import { diagnosticProposalService } from '@harness-platform/mcp/diagnostic-proposal-service'
import workflowFactories from '@mcp/workflows'
import { frozenWorkflowKey } from '@harness-platform/mcp/definition'
import type { CompositionExtension, CompositionWorkflow } from '@harness-platform/mcp/extension'
import { frozenLfxWorkflow, lfxWorkflow } from '@harness-platform/mcp/lfx-runtime'
declare const __MCP_BUILD_DIGEST__: string
declare const __WORKFLOW_DIGESTS__: Record<string, string>

export const name = 'security-operations-compositions'
export const inject = ['platformMcp', 'llm', 'settingsController']

export async function apply(ctx: any) {
  const root = process.env.HARNESS_ASSET_ROOT
  if (!root) throw new Error('未设置 HARNESS_ASSET_ROOT')
  const extension: CompositionExtension = ctx.platformMcp.compositionExtension
  if (extension.id) throw new Error('组合编排业务扩展已登记')
  const dispatch = (request: any, signal?: AbortSignal) => ctx.platformMcp.dispatch(request, signal)
  const servers = () => ctx.platformMcp.servers.get()
  const soc = Object.assign(createSoc(dispatch, servers), { propose: diagnosticProposalService(ctx.llm,
    () => ctx.settingsController.describe().namespaces.find((item: any) => item.ns === 'agent-default-model')?.value, diagnosticProposalPrompt) })
  const workflows = Object.fromEntries(Object.entries(workflowFactories)
    .map(([id, create]) => [id, lfxWorkflow(root, id, { ...create(soc), sourceDigest: __WORKFLOW_DIGESTS__[id] }, soc)]))
  const frozenWorkflows = new Map<string, CompositionWorkflow>()
  const loadFrozenWorkflow: NonNullable<CompositionExtension['loadFrozenWorkflow']> = async config => {
    const key = frozenWorkflowKey(config)
    const workflow = frozenWorkflows.get(key) ?? await frozenLfxWorkflow(root, config, workflows[config.workflow!], soc)
    if (workflow) frozenWorkflows.set(key, workflow)
    return workflow
  }
  const { catalog } = readCompositions(join(root, 'mcp', 'compositions.json'))
  for (const entry of catalog.compositions) {
    for (const config of [entry.published, ...(entry.versions ?? []).map(version => version.config)]) {
      if (!config?.flowDigest) continue
      try { await loadFrozenWorkflow(config) }
      catch { ctx.logger?.(name).warn('固定 LFX 制品未装载 %s %s', config.workflow, config.flowDigest) }
    }
  }
  const threat = createThreatRuntime(root, createNativeThreatServices(root, dispatch, ctx.llm,
    () => ctx.settingsController.describe().namespaces.find((item: any) => item.ns === 'agent-default-model')?.value, servers))
  ctx.effect(() => {
    if (extension.id) throw new Error('组合编排业务扩展已登记')
    const registration = { id: name, sourceDigest: __MCP_BUILD_DIGEST__, threat, workflows, frozenWorkflows, loadFrozenWorkflow,
      flow: assetAlertsFlow, sequencePolicy: compositionSequencePolicy, stageContract: compositionStageContract,
      seed: seedThreatCompositions.bind(undefined, COMPOSITION_SERVICE_ID) }
    Object.assign(extension, registration)
    return () => { for (const key of Object.keys(registration) as (keyof typeof registration)[]) delete extension[key] }
  })
}
