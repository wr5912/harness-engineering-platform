import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { workspaceConfigPath } from '../workspace.ts'
import { initializeBusinessGateway } from './configuration.ts'
import { addressRequiresMigration, automaticAddress, bindPlatformEntry, runningPlatformEntry } from './runtime-address.ts'

/** 公开入口与站点基址共用校验；不写配置或访问网络。 */
export function validatePlatformEntryUrl(assetRoot: string, configured: string): string {
  const base = new URL(configured)
  const sitesPath = workspaceConfigPath(assetRoot, 'sites.json')
  const basePath = existsSync(sitesPath) ? JSON.parse(readFileSync(sitesPath, 'utf8')).platform : base.pathname
  if (typeof basePath !== 'string' || !/^\/(?:[A-Za-z0-9_-]+\/)*$/.test(basePath)) throw new Error('平台站点基址无效')
  if (!['http:', 'https:'].includes(base.protocol) || base.username || base.password || base.search
    || ['0.0.0.0', '255.255.255.255', '[::]'].includes(base.hostname)
    || base.pathname !== basePath) throw new Error('平台管理入口与站点基址不一致')
  base.hash = ''
  return base.href
}

/** 浏览器、MCP 和业务 Runtime 共用当前平台入口，自动地址不以历史配置为准。 */
export function platformEntryUrl(assetRoot: string, startup?: { fallback: string; publicUrl?: string; host?: string }): string {
  const path = join(assetRoot, 'config', 'business-access.json')
  const access = existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) : { schemaVersion: 1, enabled: false, agents: [] }
  const saved = access.gateway?.managementUrl
  const startupHost = startup?.host
  const automatic = automaticAddress(saved, access.gateway?.managementUrlMode)
    || addressRequiresMigration(saved, access.gateway?.managementUrlMode, startupHost)
  const configured = startup
    ? automatic ? startup.publicUrl ?? startup.fallback : saved ?? startup.publicUrl ?? startup.fallback
    : runningPlatformEntry(assetRoot) ?? saved
  if (typeof configured !== 'string') throw new Error('业务网关缺少平台管理入口')
  const entry = validatePlatformEntryUrl(assetRoot, configured)
  if (startup?.publicUrl && new URL(startup.publicUrl).href !== entry) {
    throw new Error('DSH publicUrl 与 config/business-access.json 的 gateway.managementUrl 不一致，请统一平台入口')
  }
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
