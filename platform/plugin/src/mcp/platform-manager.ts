// 平台 MCP 管理独占 OpenAPI 接入、上游 HTTPS 调用和组合编排执行器。
import type { Context } from '@deepseek-ai/cordis'
import * as manager from 'harness-mcp-platform-gateway'
import { loadOpenApi } from 'harness-mcp-manager-openapi'
import { workspaceConfigPath } from '../workspace.ts'
import { publishedCompositionService, readCompositions } from './compositions.ts'
import { executableCatalog } from './extension.ts'
import { inspectDraftBinding } from './draft-bindings.ts'
import { createPublishedCompositionClient } from './index.ts'
import { createManagedMcpHandler } from './native.ts'
import { applyManager, type ManagerConfig } from './manager.ts'
import { registerMcpRoutes } from '../modules/mcp-routes.ts'
import { createMcpContractStore } from '../../../store/mcp-contracts.mts'
import { startMcpContractMonitor } from './contract-monitor.ts'

export const { name, inject, validateConfiguration } = manager
export { registerMcpRoutes } from '../modules/mcp-routes.ts'
// 数据工作区维护可写配置，不向原生 Settings 暴露 Config。
export function apply(ctx: Context, config: ManagerConfig) {
  const dataRoot = process.env.HARNESS_ASSET_ROOT
  const contracts = dataRoot ? createMcpContractStore(dataRoot) : undefined
  let monitor: ReturnType<typeof startMcpContractMonitor> | undefined
  applyManager(ctx, config, {
    manager,
    publishedService(assetRoot, extension) {
      const catalog = readCompositions(workspaceConfigPath(assetRoot, 'mcp-compositions.json')).catalog
      const { compositions: drafts, error: draftBindingError } = inspectDraftBinding(assetRoot)
      const available = executableCatalog(catalog, extension)
      return { ...publishedCompositionService({ ...available, compositions: [...available.compositions.filter(item => !drafts.some(draft => draft.config.toolName === item.published?.toolName)), ...drafts.map(item => ({ id: item.id, published: item.config }))] }), draftBindingError }
    },
    compositionClient(assetRoot, servers, extension) {
      const compositionHandler = createManagedMcpHandler(assetRoot, servers, { extension, contracts })
      return { compositionHandler, platformClient: createPublishedCompositionClient(assetRoot, compositionHandler) }
    },
    async connectionOrigins(server) {
      return server.specUrl
        ? new Set([...(await loadOpenApi(server)).operations.values()].map(operation => operation.base.origin))
        : new Set([new URL(server.url).origin])
    },
    async assertContract(serverId, operationId) {
      const status = (await contracts?.status([serverId]))?.get(serverId)
      if (status?.drift.includes(operationId)) throw new Error('工具合同已变化，需复核')
    },
    configurationChanged: () => monitor?.refresh(),
  })
  ctx.inject?.(['hepModules', 'platformMcp'], child => {
    try {
      registerMcpRoutes(child)
      if (dataRoot && contracts) child.effect(() => {
        monitor = startMcpContractMonitor(dataRoot, contracts, () => child.hepModules.notify(['mcp']),
          () => child.logger('harness-platform').warn('MCP 合同探测未能写入数据服务'))
        return () => { monitor?.stop(); monitor = undefined }
      })
    }
    catch {
      child.hepModules.degraded('mcp', 'MCP 管理接口注册失败，请查看平台日志')
      child.logger('harness-platform').warn('MCP 管理接口注册失败')
    }
  })
}
