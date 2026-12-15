import { runningPlatformAddress } from '../platform-entry.ts'
import { effectiveGatewayInstances, type BusinessGatewayInstance } from './instance.ts'

export { bindPlatformEntry, ownsLocalAddress, ownsLocalAddressAsync, platformAddressArgs, runningPlatformEntry } from '../platform-entry.ts'

export const DEFAULT_BUSINESS_GATEWAY_PORT = 53105

export function isPlatformGroupTarget(target: unknown): target is string {
  return typeof target === 'string' && /^\/mcp\/groups\/[A-Za-z0-9_-]{1,32}\/v2$/.test(target)
}

type Access = {
  gateway?: { host?: string; publicOrigin?: string; publicOriginMode?: string; port?: number; sharedSecretFile?: string; instances?: BusinessGatewayInstance[] }
  operations?: Array<{ target: string }>
}

/** 在运行视图中补齐网关缺省值和平台分组目标。 */
export function effectiveBusinessAccess<T extends Access>(assetRoot: string, access: T,
  options: { recoverInstances?: boolean; platform?: ReturnType<typeof runningPlatformAddress> } = {}): T {
  const runtime = options.platform ?? runningPlatformAddress(assetRoot)
  const gateway = runtime ? access.gateway ??= {} : access.gateway
  if (options.recoverInstances !== false && gateway && (gateway.instances === undefined || Array.isArray(gateway.instances))) {
    gateway.instances = effectiveGatewayInstances(assetRoot, gateway.instances ?? [])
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
