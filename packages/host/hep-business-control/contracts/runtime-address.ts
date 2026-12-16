import { runningPlatformAddress } from '../../hep-context/contracts/platform-entry.ts'
import type { BusinessGatewayInstance } from './contract.ts'

export const DEFAULT_BUSINESS_GATEWAY_PORT = 53105

export function isPlatformGroupTarget(target: unknown): target is string {
  return typeof target === 'string' && /^\/mcp\/groups\/[A-Za-z0-9_-]{1,32}\/v2$/.test(target)
}

type Access = {
  gateway?: { host?: string; publicOrigin?: string; publicOriginMode?: string; port?: number; sharedSecretFile?: string; instances?: BusinessGatewayInstance[] }
  operations?: Array<{ target: string }>
}

export type RecoverGatewayInstances = (assetRoot: string, configured: BusinessGatewayInstance[]) => BusinessGatewayInstance[]

export function projectBusinessAccess<T extends Access>(assetRoot: string, access: T,
  options: { recoverGatewayInstances?: RecoverGatewayInstances; platform?: ReturnType<typeof runningPlatformAddress> } = {}): T {
  const runtime = options.platform ?? runningPlatformAddress(assetRoot)
  const gateway = runtime ? access.gateway ??= {} : access.gateway
  if (options.recoverGatewayInstances && gateway && (gateway.instances === undefined || Array.isArray(gateway.instances))) {
    gateway.instances = options.recoverGatewayInstances(assetRoot, gateway.instances ?? [])
  }
  if (!runtime || !gateway) return access
  const { entry, host } = runtime
  const activeHostname = new URL(entry).hostname
  gateway.host ??= host ?? activeHostname.replace(/^\[|\]$/g, '')
  gateway.port ??= DEFAULT_BUSINESS_GATEWAY_PORT
  gateway.sharedSecretFile ??= '.hep/state/credentials/business-shared.key'
  gateway.instances ??= []
  if (gateway.publicOriginMode === 'auto' || gateway.publicOriginMode === undefined && gateway.publicOrigin === undefined) {
    gateway.publicOrigin = `http://${activeHostname}:${gateway.port}`
  }
  if (Array.isArray(access.operations)) {
    for (const operation of access.operations) {
      if (isPlatformGroupTarget(operation?.target)) operation.target = new URL(operation.target.slice(1), entry).href
    }
  }
  return access
}
