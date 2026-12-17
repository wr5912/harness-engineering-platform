import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { projectBusinessAccess } from '../../hep-business-control/contracts/runtime-address.ts'
import { effectiveGatewayInstances, resolveBusinessInstance } from './business-instance.ts'

type Access = Parameters<typeof projectBusinessAccess>[1]
type Platform = NonNullable<Parameters<typeof projectBusinessAccess>[2]>['platform']

export function effectiveBusinessAccess<T extends Access>(assetRoot: string, access: T,
  { recoverInstances, platform }: { recoverInstances?: boolean; platform?: Platform } = {}): T {
  return projectBusinessAccess(assetRoot, access, {
    platform,
    recoverGatewayInstances: recoverInstances === false ? undefined : effectiveGatewayInstances,
  })
}

export async function businessGatewayEntry(assetRoot: string, agentId: string, instanceId: string): Promise<string> {
  const access = effectiveBusinessAccess(assetRoot, JSON.parse(readFileSync(join(assetRoot, 'config/business-access.json'), 'utf8')))
  const gateway = access.gateway
  const selected = gateway?.instances?.find((value: { agentId: string; instanceId: string }) => value.agentId === agentId && value.instanceId === instanceId)
  if (!selected || access.enabled !== true && selected.accessMode !== 'anonymous') throw new Error('实例未向业务网关开放')
  await resolveBusinessInstance(assetRoot, selected)
  const origin = new URL(gateway.publicOrigin)
  if (!['http:', 'https:'].includes(origin.protocol) || origin.username || origin.password || origin.pathname !== '/' || origin.search || origin.hash) throw new Error('业务网关公开来源无效')
  return `${origin.origin}/agents/${agentId}/instances/${instanceId}/`
}
