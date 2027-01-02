import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { isSitePath } from '../../../../packages/host/hep-context/contracts/paths.ts'

type Site = 'assistant' | 'platform'

function savedSitePath(site: Site): unknown {
  const path = process.env.HARNESS_SITES_CONFIG
    || (process.env.HARNESS_ASSET_ROOT ? join(process.env.HARNESS_ASSET_ROOT, 'config', 'sites.json') : undefined)
  const values = path ? JSON.parse(readFileSync(path, 'utf8')) : { assistant: '/assistant/', platform: '/hep/' }
  return values[site]
}

function savedBusinessPath(): string | undefined {
  const agentId = process.env.HARNESS_BUSINESS_AGENT_ID
  const instanceId = process.env.HARNESS_BUSINESS_INSTANCE_ID
  if (!agentId && !instanceId) return
  if (!agentId || !/^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/.test(agentId)) throw new Error('无效业务 Agent ID')
  if (instanceId && !/^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/.test(instanceId)) throw new Error('无效业务实例 ID')
  return instanceId ? `/agents/${agentId}/instances/${instanceId}/` : `/agents/${agentId}/`
}

export function sitePath(site: Site, launchPath?: string): string {
  const runtimePath = site === 'assistant' ? launchPath ?? savedBusinessPath() : undefined
  const value = runtimePath ?? savedSitePath(site)
  if (!isSitePath(value)) throw new Error(`无效 ${site} 站点基址`)
  return value
}
