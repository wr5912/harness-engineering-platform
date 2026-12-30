import type { Context } from '@deepseek-ai/cordis'
import type {} from '@harness-engineering-platform/hep-persistence-postgres'
import type {} from '@harness-engineering-platform/hep-context'
import { serverFetch } from '@harness-engineering-platform/hep-mcp/http'
import { inspectDraftBinding } from '@harness-engineering-platform/hep-mcp/draft-bindings'
import { loadOpenApi } from '@harness-engineering-platform/hep-mcp/openapi-manager'
import * as manager from '@harness-engineering-platform/hep-mcp/platform-gateway'
import { loadMcpRegistryWriter } from '@harness-engineering-platform/hep-mcp/postgres-registry'
import { createMcpManagementAuthority } from '@harness-engineering-platform/hep-business-control/management-request'
import { performance } from 'node:perf_hooks'
import { createManagedMcpHandler } from './managed-composition.ts'
import { ownsLocalAddressAsync } from '@harness-engineering-platform/hep-context/platform-entry'
import { applyManager } from './manager-assembly.ts'
import type { ManagerConfig } from '../contracts/manager-services.ts'
import { classifyContractError, mcpCatalogPolicy, type ContractError } from '../contracts/contract-catalog.ts'
import { publishedCompositionService, readCompositions } from '../contracts/composition-catalog.ts'
import { executableCatalog } from './composition-availability.ts'
import { createCompositionProviderRegistry } from './composition-providers.ts'
import { startMcpContractMonitor } from './contract-monitor.ts'
import { contractTools } from './contract-tools.ts'
import { createPublishedCompositionClient } from './composition-protocol.ts'
import { registerMcpRoutes } from './mcp-routes.ts'
import { createSdkPublishedRead } from './sdk-published-read.ts'
import { registerAssetMcpView } from './task-capabilities.ts'

function toolError(value: unknown): ContractError | undefined {
  if (!value || typeof value !== 'object') return
  const result = value as { status?: number; isError?: boolean }
  if (result.isError || typeof result.status === 'number' && result.status >= 400) return classifyContractError(result, 'tool_error').error
}

export const name = 'hep-mcp'
export const { validateConfiguration } = manager
export const inject = [...manager.inject, 'platformContext', 'platformPersistence']
export { registerMcpRoutes } from './mcp-routes.ts'
export function apply(ctx: Context, config: ManagerConfig) {
  const platformContext = ctx.platformContext
  const dataRoot = platformContext.dataRoot
  const contracts = ctx.platformPersistence.mcpContracts(mcpCatalogPolicy)
  let monitor: ReturnType<typeof startMcpContractMonitor> | undefined
  const observeInvocation = contracts ? async <T>(serverId: string, operationId: string, dispatch: () => Promise<T>) => {
    const started = performance.now()
    let failure: ContractError | undefined
    try {
      const result = await dispatch()
      failure = toolError(result)
      return result
    } catch (error) {
      failure = classifyContractError(error, 'tool_error').error
      throw error
    } finally {
      const latencyMs = Math.round(performance.now() - started)
      ctx.logger('harness-platform').debug('MCP %s/%s %dms %s', serverId, JSON.stringify(operationId), latencyMs, failure ?? 'ready')
      void contracts.recordToolCall(serverId, latencyMs, failure).catch(() => {   })
    }
  } : undefined
  const readProbeServers = applyManager(ctx, config, {
    assetRoot: dataRoot, manager, createSdkPublishedRead,
    management: dataRoot ? createMcpManagementAuthority(dataRoot, () => ctx.get('platformBusinessControl')?.management) : undefined,
    compositionProviders: dataRoot ? createCompositionProviderRegistry(platformContext.workspaceId) : undefined,
    mcpLocalTransport: { ownsAddress: ownsLocalAddressAsync, fetch: serverFetch },
    ...contractTools(contracts),
    publishedService(assetRoot, extension) {
      const { catalog, revision } = readCompositions(platformContext.mcpCompositionsConfigPath())
      const { compositions: drafts, error: draftBindingError } = inspectDraftBinding(assetRoot, catalog)
      const available = executableCatalog(catalog, extension)
      return { ...publishedCompositionService({ ...catalog, compositions: [...available.compositions.filter(item => !drafts.some(draft => draft.config.toolName === item.published?.toolName)), ...drafts.map(item => ({ id: item.id, published: item.config }))] }),
        publicationRevision: revision, draftBindingError }
    },
    compositionClient(assetRoot, servers, extension) {
      const compositionHandler = createManagedMcpHandler(assetRoot, servers, { extension, contracts, observeInvocation })
      return { compositionHandler, platformClient: createPublishedCompositionClient(assetRoot, compositionHandler) }
    },
    async connectionOrigins(server) {
      return server.specUrl
        ? new Set([...(await loadOpenApi(server)).operations.values()].map(operation => operation.base.origin))
        : new Set([new URL(server.url).origin])
    },
    configurationChanged: () => monitor?.refresh(),
    observeInvocation,
    saveRegistry(revision, value) {
      const persistence = ctx.get('platformPersistence')
      if (!persistence?.saveMcpRegistry) throw new Error('缺少本工作区 MCP PostgreSQL 连接文件')
      return persistence.saveMcpRegistry(revision, value, loadMcpRegistryWriter)
    },
  })
  registerAssetMcpView(ctx)
  ctx.inject?.(['platformWeb', 'platformMcp', 'webServer'], child => {
    try {
      registerMcpRoutes(child)
      if (dataRoot && contracts) child.effect(() => {
        monitor = startMcpContractMonitor(readProbeServers, contracts, () => child.platformWeb.notify(['mcp']),
          () => child.logger('harness-platform').warn('MCP 合同探测未能写入数据服务'))
        return () => { monitor?.stop(); monitor = undefined }
      })
    }
    catch {
      child.platformWeb.degraded('mcp', 'MCP 管理接口注册失败，请查看平台日志')
      child.logger('harness-platform').warn('MCP 管理接口注册失败')
    }
  })
}
