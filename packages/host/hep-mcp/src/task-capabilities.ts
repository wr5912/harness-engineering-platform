import type { Context } from '@deepseek-ai/cordis'
import type { PlatformAssetMcpView } from '@harness-engineering-platform/hep-assets'
import { COMPOSITION_SERVICE_ID } from '../contracts/connections.ts'
import type { ManagerConfig } from '../contracts/manager-services.ts'

type PublishedEntry = {
  published?: { toolName: string }
  binding?: { compositionId: string; versionId: string; expectedImplementationDigest: string }
  inputSchema?: unknown
}

type PublishedView = {
  publishedService?: { publishedTools?: { toolName: string }[] }
  compositions?: PublishedEntry[]
}

function fixedBindings(manager: ManagerConfig, { publishedService, compositions = [] }: PublishedView) {
  const callable = new Set(publishedService?.publishedTools?.map(tool => tool.toolName))
  const groups = manager.groups.get()
  return compositions.flatMap(({ published, binding, inputSchema }) => {
    if (!published || !binding) return []
    const { toolName } = published
    const { compositionId, versionId, expectedImplementationDigest } = binding
    const summary = { composition_id: compositionId, version_id: versionId, tool_name: toolName, source_digest: expectedImplementationDigest }
    const selected = callable.has(toolName) ? groups.filter(group => group.members?.some((member: {
      serverId: string; names?: string[]
    }) => member.serverId === COMPOSITION_SERVICE_ID && member.names?.includes(toolName))) : []
    const bindings = selected.flatMap(group => {
      const actual = manager.currentGroup?.(group.id, 2)
      if (!actual || actual.id !== group.id || !/^[a-f0-9]{64}$/.test(actual.targetDigest)) return []
      return [{ ...summary, fixed_binding: {
        group_id: actual.id, group_link_version: 2 as const, group_target_digest: actual.targetDigest, tool_name: toolName,
        compositionId, versionId, expectedImplementationDigest, input_schema: inputSchema,
      } }]
    })
    const unavailable = { ...summary, fixed_binding_unavailable: '尚无已登记且可核验目标身份的原生 MCP 分组包含该工具' }
    const result: Array<typeof bindings[number] | typeof unavailable> = bindings
    if (!result.length) result.push(unavailable)
    return result
  })
}

export function registerAssetMcpView(ctx: Context) {
  if (ctx.get('businessRuntime')) return
  ctx.inject?.(['platformMcp'], child => {
    const manager = child.platformMcp
    const lifetime = new AbortController()
    child.effect(() => () => lifetime.abort())
    const activeSignal = (signal?: AbortSignal) => signal ? AbortSignal.any([signal, lifetime.signal]) : lifetime.signal
    const view: PlatformAssetMcpView = {
      nativeServers() {
        if (lifetime.signal.aborted) return []
        return manager.servers.get().map(server => ({
          id: server.id, enabled: server.enabled !== false, transport: server.specUrl ? 'openapi' : server.transport ?? 'streamable-http',
          tools: { names: Array.isArray(server.tools?.names) ? server.tools.names.filter((name: unknown) => typeof name === 'string') : [] },
        }))
      },
      async discoveredTools(serverId, signal) {
        const active = activeSignal(signal)
        active.throwIfAborted()
        if (!serverId || !manager.dispatch) return []
        const result = await manager.dispatch({ action: 'test', serverId }, active)
        active.throwIfAborted()
        if (result.status >= 400 || !Array.isArray(result.value?.tools)) throw new Error('无法读取所选 MCP 服务的工具契约')
        return result.value.tools.map((tool: Record<string, unknown>) => ({ ...tool, server_id: serverId }))
      },
      async compositionBindings(signal) {
        const active = activeSignal(signal)
        active.throwIfAborted()
        // 只读内部查询沿用管理派发已建立的上下文，无需伪造连接 Peer。
        const result = await manager.compositionHandler?.('list', {}, active, undefined as never)
        active.throwIfAborted()
        return result?.ok ? fixedBindings(manager, (result.value ?? {}) as PublishedView) : []
      },
    }
    child.provide('platformAssetMcpView', view)
  })
}
