import { runningPlatformEntry } from '../../hep-context/contracts/platform-entry.ts'

export function platformEntryUrl(assetRoot: string, programRoot?: string): string {
  const entry = runningPlatformEntry(assetRoot, programRoot)
  if (!entry) throw new Error('当前工作区的平台管理入口不可用')
  return entry
}

export function platformGroupUrl(assetRoot: string, groupId: string, programRoot?: string): string {
  if (!/^[A-Za-z0-9_-]{1,32}$/.test(groupId)) throw new Error('平台 MCP 分组 ID 无效')
  return new URL(`mcp/groups/${groupId}/v2`, platformEntryUrl(assetRoot, programRoot)).href
}

export function platformSourceUrl(assetRoot: string, serverId: string): string {
  if (!/^[A-Za-z0-9_-]{1,32}$/.test(serverId)) throw new Error('平台 MCP 服务 ID 无效')
  return new URL(`mcp/servers/${serverId}/v2`, platformEntryUrl(assetRoot)).href
}

export function platformSourceServer(assetRoot: string, server: { id?: string; url?: string }): boolean {
  if (!server.url) return false
  const url = new URL(server.url)
  if (!/\/mcp\/servers\/[^/]+\/v2$/.test(url.pathname)) return false
  if (url.href !== platformSourceUrl(assetRoot, server.id ?? '')) throw new Error('平台 MCP 来源连接地址与受信入口不一致')
  return true
}

export function platformGroupServer(assetRoot: string, server: { id?: string; url?: string }): boolean {
  if (!server.url) return false
  const url = new URL(server.url)
  if (!/\/mcp\/groups\/[^/]+\/v2$/.test(url.pathname)) return false
  if (url.href !== platformGroupUrl(assetRoot, server.id ?? '')) throw new Error('平台 MCP 分组连接地址与受信入口不一致')
  return true
}
