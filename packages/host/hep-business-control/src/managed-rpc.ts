import type { Context } from '@deepseek-ai/cordis'
import type {} from '@harness-engineering-platform/hep-context'
import type { PlatformModules } from '@harness-engineering-platform/hep-context/platform-web'
import type { ConnectionRpcHandler } from '@deepseek-ai/dsh-client-connection'
import { feedbackReadActions } from '@harness-engineering-platform/hep-context/platform-rpc'
import { failure } from '@harness-engineering-platform/hep-context/rpc-result'
import { authenticatedManagementUser } from '@harness-engineering-platform/hep-context/authenticated-peer'
import { BusinessControlError } from '@harness-engineering-platform/hep-business-control/runtime-control'
import { managementRequest } from '@harness-engineering-platform/hep-business-control/management-request'

type ManagementDomain = 'agents' | 'instances' | 'mcp' | 'models'
type Notify = (domains: readonly (Exclude<ManagementDomain, 'models'> | 'catalog')[]) => void

export function managedRpc(assetRoot: string, notify: Notify, domain: ManagementDomain, handler: ConnectionRpcHandler, operationPrefix = ''): ConnectionRpcHandler {
  return async (endpoint, payload, signal, peer) => {
    if (!authenticatedManagementUser(peer)) return failure('forbidden', '平台管理操作要求已认证的管理身份')
    let admitted = false
    try {
      return await managementRequest(assetRoot, peer, authorization => {
        admitted = true
        return handler(endpoint, payload, AbortSignal.any([signal, authorization]), peer)
      })
    } catch (error) {
      if (error instanceof BusinessControlError && error.code === 'forbidden') return failure(error.code, error.message)
      throw error
    }
    finally {
      const operation = operationPrefix + endpoint
      const mcpRead = domain === 'mcp' && ['catalogPage', 'connectionGet', 'compositionGet', 'compositionRevision', 'compositionDefinition', 'compositionGraph', 'compositionSource', 'compositionRun', 'compositionDetails', 'compositionArtifact', 'dryRunComposition'].includes(operation)
      if (admitted && !mcpRead && !(domain === 'instances' && ['preview', 'batch-preview', 'operation', 'registrations', 'overview', 'provider-rebind/preview', 'sdk-enrollment/preview', 'runtime-images/readiness', 'runtime-images/list'].includes(operation)) && !['identity', 'business/list', 'business/detail', 'business/read', 'external/list', 'external/detail', 'external/records', 'external/request', 'agentAccess/status', 'sdk/status', 'sdk/list', 'sdk/guide', 'deployment/preview', 'deployment/status', 'deployment/list', 'control/status', 'control/probeProvider', 'control/providerProtocol', 'description', 'research/read-reference', 'research/validate', 'legacy/inspect', 'migrations/inspect', 'migrations/read', 'migrations/preview', 'migrations/status', 'assets/build-preview', 'decision/preview', 'list', 'detail', 'sources', 'url', 'logs', 'edit/read', 'cases/list', 'cases/read', 'cases/reorder-preview', 'eval/list', 'eval/status', 'runs/index', 'runs/overview', 'runs/show', 'runs/evidence', 'runs/report', 'runs/files', 'runs/read-file', 'runs/compare', 'runs/trace', ...feedbackReadActions, 'feedback/draft-read', 'feedback/case-options', 'assets/diff', 'assets/read-fixed', 'compute-variants/list', 'compute-variants/resolve', 'compute-variants/context', 'compute-variants/preview', 'compute-variants/compare', 'compute-variants/build-preview', 'compute-variants/freeze-preview', 'training-servers/list', 'training-servers/probe', 'tasks/capabilities', 'datasets/source', 'datasets/list', 'datasets/read', 'datasets/export', 'cases/create-context', 'cases/from-run', 'cases/create-preview', 'fusion/status', 'fusion/proposal', 'features/proposal', 'features/read-source', 'configuration'].includes(operation)) notify(domain === 'models' ? ['catalog'] : [domain, 'catalog'])
    }
  }
}

export function managementService(ctx: Context, route: 'instances' | 'delivery' | 'sdk', handler: ConnectionRpcHandler) {
  const lifetime = new AbortController()
  ctx.effect(() => () => lifetime.abort())
  const notify: PlatformModules['notify'] = (...args) => ctx.get('platformWeb')?.notify(...args)
  const prefix = { instances: '', delivery: 'deployment/', sdk: 'sdk/' }[route]
  const secured = managedRpc(ctx.platformContext.dataRoot, notify, route === 'instances' ? route : 'agents', handler, prefix)
  const request: ConnectionRpcHandler = async (endpoint, payload, signal, peer) => {
    if (lifetime.signal.aborted) return failure('unavailable', '对应平台服务已卸载')
    if (peer?.principal.kind !== 'owner') return failure('forbidden', '此操作需要管理身份')
    if (signal.aborted) return failure('aborted', '管理操作已取消')
    return secured(endpoint, payload, AbortSignal.any([signal, lifetime.signal]), peer)
  }
  ctx.inject(['platformWeb'], child => child.platformWeb.register(child, route, request))
  return { request }
}
