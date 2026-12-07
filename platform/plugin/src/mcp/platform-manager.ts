// 平台 MCP 管理独占 OpenAPI 接入、上游 HTTPS 调用和组合编排执行器。
import type { Context } from '@deepseek-ai/cordis'
import type {} from '../plugins/persistence-postgres.ts'
import type {} from '../plugins/context.ts'
import { performance } from 'node:perf_hooks'
import * as manager from 'harness-mcp-platform-gateway'
import { loadOpenApi } from 'harness-mcp-manager-openapi'
import { workspaceConfigPath, workspaceIdentity } from '../workspace.ts'
import { publishedCompositionService, readCompositions } from './compositions.ts'
import { executableCatalog } from './extension.ts'
import { createCompositionProviderRegistry } from './composition-providers.ts'
import { inspectDraftBinding } from './draft-bindings.ts'
import { createPublishedCompositionClient } from './index.ts'
import { createManagedMcpHandler } from './native.ts'
import { applyManager, type ManagerConfig } from './manager.ts'
import { registerMcpRoutes } from '../modules/mcp-routes.ts'
import { saveMcpRegistry } from '../../../store/mcp-credentials.mts'
import { databaseUrlFile } from '../../../store/store.mts'
import { startMcpContractMonitor } from './contract-monitor.ts'
import { contractTools } from './contract-tools.ts'
import { classifyContractError, type ContractError } from '../../../mcp/contracts.mts'
import { serverFetch } from './http.ts'
import { ownsLocalAddressAsync } from '../business-control/runtime-address.ts'

function toolError(value: unknown): ContractError | undefined {
  if (!value || typeof value !== 'object') return
  const result = value as { status?: number; isError?: boolean }
  if (result.isError || typeof result.status === 'number' && result.status >= 400) return classifyContractError(result, 'tool_error').error
}

export const name = 'hep-mcp'
export const { validateConfiguration } = manager
export const inject = [...manager.inject, 'platformContext']
export { registerMcpRoutes } from '../modules/mcp-routes.ts'
// 数据工作区维护可写配置，不向原生 Settings 暴露 Config。
export function apply(ctx: Context, config: ManagerConfig) {
  const dataRoot = ctx.platformContext.dataRoot
  const contracts = ctx.get('platformPersistence')?.mcpContracts()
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
      void contracts.recordToolCall(serverId, latencyMs, failure).catch(() => { /* 调用结果已记录在平台日志。 */ })
    }
  } : undefined
  applyManager(ctx, config, {
    assetRoot: dataRoot, manager,
    control: () => ctx.get('platformBusinessControl')?.management,
    compositionProviders: dataRoot ? createCompositionProviderRegistry(workspaceIdentity(dataRoot).id) : undefined,
    mcpLocalTransport: { ownsAddress: ownsLocalAddressAsync, fetch: serverFetch },
    ...contractTools(contracts),
    publishedService(assetRoot, extension) {
      const { catalog, revision } = readCompositions(workspaceConfigPath(assetRoot, 'mcp-compositions.json'))
      const { compositions: drafts, error: draftBindingError } = inspectDraftBinding(assetRoot)
      const available = executableCatalog(catalog, extension)
      // 虚拟服务登记只提供路由身份，冻结合同和制品可用性由真实发现入口核验。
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
      const file = databaseUrlFile()
      if (!dataRoot || !file) throw new Error('缺少本工作区 MCP PostgreSQL 连接文件')
      return saveMcpRegistry(dataRoot, file, revision, value)
    },
  })
  ctx.inject?.(['platformWeb', 'platformMcp'], child => {
    try {
      registerMcpRoutes(child)
      if (dataRoot && contracts) child.effect(() => {
        monitor = startMcpContractMonitor(dataRoot, contracts, () => child.platformWeb.notify(['mcp']),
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
