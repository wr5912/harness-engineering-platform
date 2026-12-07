import type { Context } from '@deepseek-ai/cordis'
import type {} from '../mcp/manager.ts'
import { createAgentsHandler } from '../agents/index.ts'
import { managedRpc } from './rpc.ts'

export function registerAssetRoutes(ctx: Context) {
  const modules = ctx.platformWeb
  const { assetRoot, notify } = modules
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
  }, undefined, undefined, 'business', () => ctx.get('platformAssets'), () => ctx.get('platformEngineering'))
  modules.register(ctx, 'agents', managedRpc(assetRoot, notify, 'agents', agents))
}
