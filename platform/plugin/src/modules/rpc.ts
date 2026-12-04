import type { ConnectionRpcHandler } from '@deepseek-ai/dsh-client-connection'
import { managementDispatch } from '../mcp/control.ts'
import { currentBusinessContext, getBusinessControl } from '../business-control/core.ts'
import { failure } from '../rpc-failure.ts'
import { feedbackReadActions } from '../assistant/tool-contracts.ts'
import type { PlatformModules } from './service.ts'

export function managedRpc(assetRoot: string, notify: PlatformModules['notify'], domain: 'agents' | 'instances' | 'mcp' | 'models', handler: ConnectionRpcHandler): ConnectionRpcHandler {
  return async (endpoint, payload, signal, peer) => {
    if (getBusinessControl(assetRoot).enabled() && !currentBusinessContext() && peer?.principal.kind !== 'owner') return failure('forbidden', '平台管理操作要求管理身份')
    try { return await managementDispatch(assetRoot, () => handler(endpoint, payload, signal, peer)) }
    finally {
      const mcpRead = domain === 'mcp' && ['catalogPage', 'connectionGet', 'compositionGet', 'compositionRevision', 'compositionDefinition', 'compositionGraph', 'compositionSource', 'compositionRun', 'compositionDetails', 'compositionArtifact', 'dryRunComposition'].includes(endpoint)
      if (!mcpRead && !(domain === 'instances' && ['preview', 'batch-preview', 'operation', 'registrations', 'overview', 'provider-rebind/preview', 'runtime-images/readiness', 'runtime-images/list'].includes(endpoint)) && !['identity', 'business/list', 'business/detail', 'business/read', 'external/list', 'external/detail', 'external/records', 'external/request', 'agentAccess/status', 'sdk/status', 'sdk/list', 'sdk/guide', 'deployment/preview', 'deployment/status', 'deployment/list', 'control/status', 'control/probeProvider', 'control/providerProtocol', 'description', 'research/read-reference', 'research/validate', 'legacy/inspect', 'migrations/inspect', 'migrations/read', 'migrations/preview', 'migrations/status', 'assets/build-preview', 'decision/preview', 'list', 'detail', 'sources', 'url', 'logs', 'edit/read', 'cases/list', 'cases/read', 'cases/reorder-preview', 'eval/list', 'eval/status', 'runs/index', 'runs/overview', 'runs/show', 'runs/evidence', 'runs/report', 'runs/files', 'runs/read-file', 'runs/compare', 'runs/trace', ...feedbackReadActions, 'feedback/draft-read', 'feedback/case-options', 'assets/diff', 'assets/read-fixed', 'compute-variants/list', 'compute-variants/resolve', 'compute-variants/context', 'compute-variants/preview', 'compute-variants/compare', 'compute-variants/build-preview', 'compute-variants/freeze-preview', 'training-servers/list', 'training-servers/probe', 'tasks/capabilities', 'datasets/source', 'datasets/list', 'datasets/read', 'datasets/export', 'cases/create-context', 'cases/from-run', 'cases/create-preview', 'fusion/status', 'fusion/proposal', 'features/proposal', 'features/read-source', 'configuration'].includes(endpoint)) notify(domain === 'models' ? ['catalog'] : [domain, 'catalog'])
    }
  }
}
