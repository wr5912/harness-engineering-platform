import type { ManagerConfig } from '@harness-engineering-platform/hep-mcp/manager-services'

const credentialField = /password|token|api.?key|authorization|secret|credential|headers|loginUsername/i

function containsCredentialField(value: unknown): boolean {
  if (Array.isArray(value)) return value.some(containsCredentialField)
  if (!value || typeof value !== 'object') return false
  return Object.entries(value).some(([key, item]) => credentialField.test(key) || containsCredentialField(item))
}

function dispatchError(action: string, response: { status: number; value: any }) {
  const detail = [response.value?.message, response.value?.error, response.value?.detail]
    .find(value => typeof value === 'string' && value.trim())
  return {
    code: 'mcp_operation_failed',
    message: detail
      ? `${detail}（动作=${action}；MCP调度状态=${response.status}）`
      : `MCP调试操作未完成：动作=${action}；MCP调度状态=${response.status}；上游未提供错误详情`,
    details: { action, status: response.status },
  }
}

export function mcpCredentialEdit(input: Record<string, any>): boolean {
  return containsCredentialField(input) || Array.isArray(input.ops) && input.ops.some((op: any) =>
    Array.isArray(op?.path) && op.path.some((part: any) => credentialField.test(String(part))))
}

export function assistantMcp(manager: ManagerConfig) {
  return async (action: string, input: Record<string, any>, signal: AbortSignal) => {
    signal.throwIfAborted()
    if (action.startsWith('control/')) {
      if (!manager.control) throw new Error('业务运行权限服务尚未装载')
      return manager.control(action.slice('control/'.length), input, signal, undefined as never)
    }
    if (action === 'configuration') {
      if (!manager.configuration) throw new Error('MCP 数据配置尚未装载')
      const view = manager.configuration()
      const { servers, groups } = view.value
      const value = { revision: view.revision, serverCount: servers.length, groupCount: groups.length }
      if ([input.serverId, input.groupId, input.section].filter(item => item !== undefined).length > 1) throw new Error('请选择一个服务、一个分组或一个目录分节')
      if (input.serverId !== undefined) {
        const index = servers.findIndex(server => server.id === input.serverId)
        if (index < 0) throw new Error('MCP 服务不存在，请核对服务 ID')
        const { apiKey, loginUsername, loginPassword, headers, ...server } = servers[index]
        return { ok: true, value: { ...value, index, server, access: {
          credential_configured: Boolean(apiKey), login_configured: Boolean(loginUsername && loginPassword),
          headers: (headers ?? []).map((header: { name: string; value: string }) => ({ name: header.name, configured: Boolean(header.value) })),
        } } }
      }
      if (input.groupId !== undefined) {
        const index = groups.findIndex(group => group.id === input.groupId)
        if (index < 0) throw new Error('MCP 分组不存在，请核对分组 ID')
        return { ok: true, value: { ...value, index, group: groups[index], access_configured: Boolean(view.value.sharedToken) } }
      }
      if (input.section !== undefined) {
        const { section, offset = 0, limit = 20 } = input
        if (section !== 'servers' && section !== 'groups') throw new Error('请选择 servers 或 groups')
        if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(limit) || limit < 1 || limit > 50) throw new Error('目录偏移或每页条数无效')
        if (offset > 0 && input.revision !== view.revision) throw new Error('MCP 配置已变化或缺少上一页 revision，请从首页重新读取')
        const entries = section === 'servers' ? servers : groups
        const items = entries.slice(offset, offset + limit).map((item, index) => ({
          id: item.id, index: offset + index, ...(section === 'servers' ? { enabled: 'enabled' in item ? item.enabled !== false : true } : {}),
        }))
        const nextOffset = offset + items.length
        return { ok: true, value: { ...value, section, items, ...(nextOffset < entries.length ? { nextOffset } : {}) } }
      }
      return { ok: true, value }
    }
    if (action === 'saveConfiguration') {
      if (!manager.saveConfiguration) throw new Error('MCP 数据配置尚未装载')
      if (!Array.isArray(input.ops) || typeof input.revision !== 'string') throw new Error('配置保存需要原始 revision 和路径修改 ops')
      const current = manager.configuration?.()
      if (!current || current.revision !== input.revision) throw new Error('MCP 配置已变化；请刷新后重试')
      for (const op of input.ops) {
        const path = op?.path
        if (!Array.isArray(path) || path.length === 0 || path[0] === 'servers' && (path.length === 1
          || path.length === 2 && op.op === 'set' && Number(path[1]) !== current.value.servers.length)) {
          throw new Error('助手只能修改单个服务的公开字段；整体替换或凭据请使用 MCP 管理页面')
        }
      }
      if (mcpCredentialEdit(input)) throw new Error('MCP 凭据请使用管理页面维护')
      const saved = await manager.saveConfiguration(input.ops, input.revision)
      return { ok: true, value: { revision: saved.revision, appliedOperations: input.ops.length } }
    }
    if (!manager.dispatch) throw new Error('MCP 调试服务尚未就绪')
    const nativeAction = action === 'sources/list' ? 'sources' : action.startsWith('sources/') ? action.slice(8) : action
    const response = await manager.dispatch({ ...input, action: nativeAction }, signal)
    if (response.status >= 400) return { ok: false, error: dispatchError(nativeAction, response) }
    if (action === 'test' && typeof input.toolName === 'string') {
      const { tools, toolsUnavailable, toolsError } = response.value ?? {}
      const tool = Array.isArray(tools) ? tools.find(item => item.name === input.toolName) : undefined
      if (toolsUnavailable || !Array.isArray(tools)) return { ok: false, error: dispatchError(nativeAction, { status: response.status, value: { message: toolsError ?? '上游工具发现结果不可用' } }) }
      if (!tool) return { ok: false, error: { code: 'not_found', message: '发现结果没有所选工具', details: { serverId: input.serverId, toolName: input.toolName } } }
      return { ok: true, value: { serverId: input.serverId, tool } }
    }
    return { ok: true, value: response.value }
  }
}
