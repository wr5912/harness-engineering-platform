import { existsSync, readFileSync } from 'node:fs'
import { workspaceConfigPath } from './workspace.ts'
import { addressRequiresMigration, automaticAddress, runningPlatformEntry } from './business-control/runtime-address.ts'

export type PlatformStartup = { fallback: string; publicUrl?: string; host?: string }

/** 公开入口与站点基址共用校验。 */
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

/** 外壳与网关按同一规则确定地址，只有网关初始化业务配置。 */
export function selectPlatformEntry(assetRoot: string, startup?: PlatformStartup) {
  const path = workspaceConfigPath(assetRoot, 'business-access.json')
  const access = existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) : { schemaVersion: 1, enabled: false, agents: [] }
  const saved = access.gateway?.managementUrl
  const automatic = automaticAddress(saved, access.gateway?.managementUrlMode)
    || addressRequiresMigration(saved, access.gateway?.managementUrlMode, startup?.host)
  const configured = startup
    ? automatic ? startup.publicUrl ?? startup.fallback : saved ?? startup.publicUrl ?? startup.fallback
    : runningPlatformEntry(assetRoot) ?? saved
  if (typeof configured !== 'string') throw new Error('业务网关缺少平台管理入口')
  const entry = validatePlatformEntryUrl(assetRoot, configured)
  if (startup?.publicUrl && new URL(startup.publicUrl).href !== entry) {
    throw new Error('DSH publicUrl 与 config/business-access.json 的 gateway.managementUrl 不一致，请统一平台入口')
  }
  return { entry, automatic }
}
