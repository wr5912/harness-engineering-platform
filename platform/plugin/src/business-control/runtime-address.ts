import { spawnSync } from 'node:child_process'
import { isIP } from 'node:net'
import { networkInterfaces } from 'node:os'
import { runningPlatformAddress } from '../platform-entry.ts'
import { effectiveGatewayInstances, type BusinessGatewayInstance } from './instance.ts'

export { bindPlatformEntry, runningPlatformEntry } from '../platform-entry.ts'

export function ownsLocalAddress(host: string): boolean {
  if (Object.values(networkInterfaces()).flat().some(item => item?.address === host)) return true
  if (process.platform !== 'linux' || isIP(host) !== 4) return false
  // Docker bridge 无载波时，Node 可能省略接口，但 Linux 仍允许监听已分配的地址。
  const probe = spawnSync('ip', ['-j', '-4', 'address', 'show', 'to', host], { encoding: 'utf8', timeout: 2000 })
  if (probe.status !== 0) return false
  try {
    return JSON.parse(probe.stdout).some((device: { addr_info?: { local?: string }[] }) =>
      device.addr_info?.some(address => address.local === host))
  } catch { return false }
}

export const DEFAULT_BUSINESS_GATEWAY_PORT = 53105

/** 传递已确定的地址，供原生启动和明确指定的恢复操作使用。 */
export function platformAddressArgs(address: { host: string; port: number; publicUrl?: string }): string[] {
  return ['--host', address.host, '--port', String(address.port),
    ...(address.publicUrl ? ['--public-url', address.publicUrl] : [])]
}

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
  gateway.sharedSecretFile ??= '.local/credentials/business-shared.key'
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
