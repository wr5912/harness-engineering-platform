import type { ConnectionRpcHandler } from '@deepseek-ai/dsh-client-connection'
import { createCompositionReader } from '../contracts/composition-catalog.ts'
import type { CompositionConfig } from '../contracts/composition-config.ts'
import { workspaceConfigPath, workspaceIdentity } from '@harness-engineering-platform/hep-context/workspace'
import { mcpLocalPath } from '../contracts/local-state-path.ts'
import { createCompositionExecutionStore } from '@harness-engineering-platform/hep-mcp/execution-receipts'
import { createRegistry, builtinCompositionReadProof, type McpRegistry } from './executor.ts'
import { createCompositionConnections, dispatchCompositionConnection, type CompositionServers } from './composition-connections.ts'
import { createBusinessControlHandler } from '@harness-engineering-platform/hep-business-control/management'
import { managedDispatch } from '@harness-engineering-platform/hep-business-control/mcp-operation'
import { currentBusinessContext, getBusinessControl } from '@harness-engineering-platform/hep-business-control/runtime-control'
import { isCompositionCommand, runCompositionCommand } from './composition-commands.ts'
import { failure, success } from './composition-resolution.ts'
import { contractUpdates, compositionPreview, compositionReceipt, compositionTools, createCompositionLookup, listState, workflowView } from './composition-views.ts'
import { bindCompositionDrafts, callBoundDraftComposition } from './composition-drafts.ts'
import { currentSdkSignedRead, currentSignedReadSelection } from '@harness-engineering-platform/hep-mcp/signed-read'

export type SdkSignedCompositionHost = Readonly<{ workspaceId: string; executionsDirectory: string; compositionsFile: string; scratchRoot: string }>

function signedEndpoint(endpoint: string) {
  const access = currentSdkSignedRead()
  if (endpoint === 'compositionTools') return !!access && !!currentSignedReadSelection()
  return endpoint === 'callPublishedComposition' && !!access?.dispatch
}

export function createMcpHandler(assetRoot: string, options: {
  stateFile?: string; compositionsFile?: string; servers?: CompositionServers; native?: McpRegistry['native'];
  threat?: McpRegistry['threat']; extension?: McpRegistry['extension']; contracts?: McpRegistry['contracts'];
  sdkSignedOnly?: SdkSignedCompositionHost;
} = {}): ConnectionRpcHandler {
  const registry = options.servers ? createRegistry() : createRegistry(assetRoot, options.stateFile)
  const signed = options.sdkSignedOnly
  const compositionsFile = signed?.compositionsFile ?? options.compositionsFile ?? workspaceConfigPath(assetRoot, 'mcp-compositions.json')
  const readCatalog = createCompositionReader(compositionsFile)
  const control = getBusinessControl(assetRoot)
  const readProof = (config: CompositionConfig, registry: McpRegistry, scope?: Parameters<typeof control.config>[0]) => {
    const server = options.servers?.().find(item => item.id === config.connectionId && item.enabled !== false)
    if (server?.specUrl && server.authType !== 'login' && control.enabled()) {
      return builtinCompositionReadProof(registry, config, control.config(scope).operations ?? []).catch(() => undefined)
    }
  }
  registry.native = options.native
  registry.threat = options.threat
  registry.control = managedDispatch(assetRoot)
  registry.contracts = options.contracts
  registry.access = {
    context: currentBusinessContext,
    assertRunRead(context, runId) { const control = getBusinessControl(assetRoot); if (control.enabled()) control.assert(context as any, 'read', [{ kind: 'run', id: runId }]) },
    bindRun(context, runId) { const control = getBusinessControl(assetRoot); if (!control.isManagement(context as any)) control.bindResource(context as any, { kind: 'run', id: runId }) },
  }
  registry.extension = options.extension
  const controlHandler = signed ? undefined : createBusinessControlHandler(assetRoot)
  const executions = createCompositionExecutionStore({ workspaceId: signed?.workspaceId ?? workspaceIdentity(assetRoot).id,
    directory: signed?.executionsDirectory ?? mcpLocalPath(assetRoot, 'executions'), scratchRoot: signed?.scratchRoot ?? assetRoot })
  const commandState = { assetRoot, registry, compositionsFile, readCatalog, executions, control, readProof,
    listState: () => listState(registry, assetRoot, compositionsFile) }
  const connections = createCompositionConnections(registry, options.servers)
  const readLookup = createCompositionLookup(readCatalog, connections.list, connections.read)
  const handler: ConnectionRpcHandler = async (endpoint, payload, signal = new AbortController().signal, peer) => {
    try {
      if (signed && !signedEndpoint(endpoint)) return failure('not_found', '未知的签发组合操作')
      if (controlHandler && endpoint.startsWith('control/')) return controlHandler(endpoint.slice('control/'.length), payload, signal, peer)
      if (registry.extension) registry.threat = registry.extension.threat
      const lookup = readLookup(endpoint, payload)
      if (lookup) return lookup
      connections.refresh()
      const denied = connections.managerRequirement(endpoint, payload)
      if (denied) return denied
      switch (endpoint) {
        case 'list': {
          switch ((payload as { view?: unknown } | undefined)?.view) {
            case 'contract-updates': return success(await contractUpdates(registry, assetRoot, compositionsFile))
            case 'connection-count': return success({ connection_count: registry.openapi.size + registry.mcp.size })
            default: return success(await commandState.listState())
          }
        }
        case 'compositionTools': return await compositionTools(commandState, payload, signal)
        case 'bindCompositionDrafts': return await bindCompositionDrafts(commandState, payload)
        case 'callBoundDraftComposition': return await callBoundDraftComposition(commandState, payload, signal)
        case 'compositionExecution': return compositionReceipt(commandState, executions, payload)
        case 'compositionSource':
        case 'compositionGraph': return await compositionPreview(commandState, endpoint, payload)
        case 'compositionRun':
        case 'compositionArtifact':
        case 'compositionDetails': return await workflowView(commandState, endpoint, payload, signal)
      }
      if (isCompositionCommand(endpoint)) return await runCompositionCommand(commandState, endpoint, payload, signal)
      return await dispatchCompositionConnection(registry, endpoint, payload, signal) ?? failure('not_found', '未知的 MCP 管理操作')
    } catch (error) {
      return failure('mcp_failed', error instanceof Error ? error.message : String(error))
    }
  }
  return handler
}
