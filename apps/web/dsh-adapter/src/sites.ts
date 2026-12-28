import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { isSitePath } from '../../../../packages/host/hep-context/contracts/paths.ts'

export function sitePath(site: 'assistant' | 'platform'): string {
  const agentId = process.env.HARNESS_BUSINESS_AGENT_ID
  const instanceId = process.env.HARNESS_BUSINESS_INSTANCE_ID
  if (site === 'assistant' && (agentId !== undefined || instanceId !== undefined)) {
    if (!agentId || !/^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/.test(agentId)) throw new Error('无效业务 Agent ID')
    if (instanceId !== undefined && !/^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/.test(instanceId)) throw new Error('无效业务实例 ID')
    return instanceId === undefined ? `/agents/${agentId}/` : `/agents/${agentId}/instances/${instanceId}/`
  }
  const path = process.env.HARNESS_SITES_CONFIG
    || (process.env.HARNESS_ASSET_ROOT ? join(process.env.HARNESS_ASSET_ROOT, 'config', 'sites.json') : undefined)
  const values = path ? JSON.parse(readFileSync(path, 'utf8')) : { assistant: '/assistant/', platform: '/hep/' }
  const value = values[site]
  if (!isSitePath(value)) throw new Error(`无效 ${site} 站点基址`)
  return value
}
