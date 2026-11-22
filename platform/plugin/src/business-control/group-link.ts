import { initializeBusinessGateway } from './configuration.ts'
import { bindPlatformEntry } from './runtime-address.ts'
import { selectPlatformEntry, type PlatformStartup } from '../platform-entry.ts'

export { validatePlatformEntryUrl } from '../platform-entry.ts'

/** 浏览器、MCP 和业务 Runtime 共用当前平台入口。 */
export function platformEntryUrl(assetRoot: string, startup?: PlatformStartup): string {
  const { entry, automatic } = selectPlatformEntry(assetRoot, startup)
  if (startup) {
    initializeBusinessGateway(assetRoot, entry, startup.host, undefined, startup.publicUrl !== undefined ? 'explicit' : automatic ? 'auto' : undefined)
    bindPlatformEntry(assetRoot, entry)
  }
  return entry
}

export function platformGroupUrl(assetRoot: string, groupId: string): string {
  if (!/^[A-Za-z0-9_-]{1,32}$/.test(groupId)) throw new Error('平台 MCP 分组 ID 无效')
  return new URL(`mcp/groups/${groupId}/v2`, platformEntryUrl(assetRoot)).href
}

/** 单来源出口复用平台已有连接，容器无需直连宿主回环地址。 */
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

/** 组形态的地址必须与当前受信平台入口逐字一致，禁止落到任意同形 URL。 */
export function platformGroupServer(assetRoot: string, server: { id?: string; url?: string }): boolean {
  if (!server.url) return false
  const url = new URL(server.url)
  if (!/\/mcp\/groups\/[^/]+\/v2$/.test(url.pathname)) return false
  if (url.href !== platformGroupUrl(assetRoot, server.id ?? '')) throw new Error('平台 MCP 分组连接地址与受信入口不一致')
  return true
}
