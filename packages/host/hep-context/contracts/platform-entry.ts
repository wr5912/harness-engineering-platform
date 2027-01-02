import { execFile, spawnSync } from 'node:child_process'
import { isIP } from 'node:net'
import { networkInterfaces } from 'node:os'
import { promisify } from 'node:util'
import { chmodSync, existsSync, readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { defaultProgramRoot, isSitePath, platformServiceRoot, resolveWorkspaceLocation, workspaceLocalPath } from './paths.ts'
import { ensurePublicationParent, writeMigrationFile } from './migration-file.ts'
import { workspaceConfigPath, workspaceIdentity } from './workspace.ts'

export type PlatformStartup = { fallback: string; publicUrl?: string; host?: string }
type RuntimeAddress = { entry: string; host?: string }

export function workspaceAutostartService(dataRoot: string) {
  return `hep-platform-${workspaceIdentity(dataRoot).id}.service`
}

export function insideService(service: string, pid: number | 'self' = 'self'): boolean {
  try { return readFileSync(`/proc/${pid}/cgroup`, 'utf8').split('\n').some(line => line.endsWith('/' + service)) }
  catch { return false }
}

export function insidePlatformAutostartService(dataRoot: string) {
  return insideService(workspaceAutostartService(dataRoot))
}

type Binding = RuntimeAddress | { workspaceId: string }
const key = Symbol.for('harness.platform.entry-address.v3')
const globals = globalThis as typeof globalThis & { [key]?: Map<string, Binding> }
const entries = globals[key] ??= new Map<string, Binding>()

const ipAddressArgs = ['-j', '-4', 'address', 'show']
const ipAddressOptions = { encoding: 'utf8', timeout: 2000 } as const
const readIpAddresses = promisify(execFile)
let ipv4Snapshot: { expiresAt: number; addresses: Promise<Set<string>> } | undefined

export function ownsInterfaceAddress(host: string): boolean {
  return Object.values(networkInterfaces()).flat().some(item => item?.address === host)
}

function parseIpAddresses(output: string): Set<string> {
  try {
    const devices: Array<{ addr_info?: Array<{ local: string }> }> = JSON.parse(output)
    return new Set(devices.flatMap(device => device.addr_info?.map(item => item.local) ?? []))
  } catch { return new Set() }
}

export function ownsLocalAddress(host: string): boolean {
  if (ownsInterfaceAddress(host)) return true
  if (process.platform !== 'linux' || isIP(host) !== 4) return false
  const probe = spawnSync('ip', [...ipAddressArgs, 'to', host], ipAddressOptions)
  return probe.status === 0 && parseIpAddresses(probe.stdout).has(host)
}

export async function ownsLocalAddressAsync(host: string): Promise<boolean> {
  if (ownsInterfaceAddress(host)) return true
  if (process.platform !== 'linux' || isIP(host) !== 4) return false
  const now = Date.now()
  if (!ipv4Snapshot || now >= ipv4Snapshot.expiresAt) {
    ipv4Snapshot = { expiresAt: now + 5000, addresses: readIpAddresses('ip', ipAddressArgs, ipAddressOptions)
      .then(result => parseIpAddresses(result.stdout), () => new Set()) }
  }
  return (await ipv4Snapshot.addresses).has(host)
}

export function platformAddressArgs(address: { host: string; port: number; publicUrl?: string }): string[] {
  return ['--host', address.host, '--port', String(address.port),
    ...(address.publicUrl ? ['--public-url', address.publicUrl] : [])]
}

export function platformBasePath(assetRoot: string): string {
  const path = workspaceConfigPath(assetRoot, 'sites.json')
  const base = existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')).platform : '/hep/'
  if (!isSitePath(base)) throw new Error('平台站点基址无效')
  return base
}

function parsePublicUrl(configured: string): URL {
  const url = new URL(configured)
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash
    || ['0.0.0.0', '255.255.255.255', '[::]'].includes(url.hostname) || !isSitePath(url.pathname)) {
    throw new Error('平台管理入口须为无凭据、查询参数和片段的有效 HTTP(S) 站点地址')
  }
  return url
}

export function validatePlatformEntryUrl(assetRoot: string, configured: string): string {
  const url = parsePublicUrl(configured)
  if (url.pathname !== platformBasePath(assetRoot)) throw new Error('平台管理入口与站点基址不一致')
  return url.href
}

export function validatePlatformRemoteAccessUrl(assetRoot: string, configured: string): string {
  const url = new URL(validatePlatformEntryUrl(assetRoot, configured))
  if (url.protocol !== 'https:' || url.href !== url.origin + url.pathname) {
    throw new Error('远程连接的公网地址须使用 HTTPS，且无凭据、查询参数和片段')
  }
  return url.href
}

/** 根路径可能已转向登录页，平台扩展仍需通过同一站点的健康探针。 */
export async function platformHttpPhase(url: string, timeoutMs = 1000): Promise<'running' | 'initializing' | 'unavailable'> {
  if (!timeoutMs) return 'unavailable'
  try {
    const options = { redirect: 'manual', signal: AbortSignal.timeout(timeoutMs) } as const
    const response = await fetch(url, options)
    await response.body?.cancel().catch(() => {})
    if (![200, 302, 303].includes(response.status)) return 'unavailable'
    if (response.headers.get('x-harness-bootstrap')) return 'initializing'
    const health = await fetch(new URL('healthz', url), options)
    if (!health.ok || !health.headers.get('content-type')?.startsWith('application/json')) {
      await health.body?.cancel().catch(() => {})
      return 'unavailable'
    }
    return (await health.json())?.alive === true ? 'running' : 'unavailable'
  } catch { return 'unavailable' }
}

export function processBirth(pid: number): string | undefined {
  try {
    const fields = readFileSync(`/proc/${pid}/stat`, 'utf8').split(') ').at(-1)!.split(' ')
    return fields[0] === 'Z' ? undefined : fields[19]
  } catch { return undefined }
}

export function platformEntryProjectionPath(assetRoot: string): string {
  return workspaceLocalPath(assetRoot, 'platform-service', 'public', 'entry.json')
}

export function preparePlatformEntryProjection(assetRoot: string): string {
  const path = platformEntryProjectionPath(assetRoot)
  ensurePublicationParent(path, assetRoot, 0o700)
  chmodSync(dirname(path), 0o711)
  return path
}

export function writePlatformServiceRecord(assetRoot: string, path: string, value: unknown, mode = 0o600): void {
  ensurePublicationParent(path, assetRoot, 0o700)
  // 启停同步登记终态，由定期 GC 复核空的发布暂存，避免在故障恢复前扫描全部宿主资源。
  writeMigrationFile(assetRoot, path, JSON.stringify(value, null, 2) + '\n', { mode, deferCollection: true })
}

export function publishPlatformEntry(assetRoot: string, publicUrl: string): void {
  const path = preparePlatformEntryProjection(assetRoot)
  writePlatformServiceRecord(assetRoot, path, {
    schemaVersion: 1,
    workspaceId: workspaceIdentity(assetRoot).id,
    publicUrl: validatePlatformEntryUrl(assetRoot, publicUrl),
  }, 0o644)
}

export function finishPlatformBootstrap(assetRoot: string, publicUrl: string): void {
  const path = workspaceLocalPath(assetRoot, 'platform-service', 'state.json')
  if (!existsSync(path)) return
  const state = JSON.parse(readFileSync(path, 'utf8'))
  if (state.phase !== 'initializing' || state.dataRoot !== resolve(assetRoot) || state.programRoot !== defaultProgramRoot()
    || state.pid !== process.pid || !state.birth || state.birth !== processBirth(process.pid)) return
  publishPlatformEntry(assetRoot, publicUrl)
  writePlatformServiceRecord(assetRoot, path, { ...state, phase: 'running', publicUrl })
}

export function bindPlatformEntry(assetRoot: string, entry: string, host?: string): void {
  entries.set(resolve(assetRoot), { entry: validatePlatformEntryUrl(assetRoot, entry), host })
}

export function bindPlatformEntryProjection(assetRoot: string, workspaceId: string): void {
  entries.set(resolve(assetRoot), { workspaceId })
}

export function runningPlatformAddress(assetRoot: string, programRoot?: string): RuntimeAddress | undefined {
  const root = resolve(assetRoot)
  const binding = entries.get(root)
  if (binding && 'entry' in binding) return binding
  try {
    if (binding) {
      const projection = JSON.parse(readFileSync(platformEntryProjectionPath(root), 'utf8'))
      if (projection.schemaVersion === 1 && projection.workspaceId === binding.workspaceId && typeof projection.publicUrl === 'string') {
        return { entry: parsePublicUrl(projection.publicUrl).href }
      }
      return undefined
    }
    const state = JSON.parse(readFileSync(workspaceLocalPath(root, 'platform-service', 'state.json'), 'utf8'))
    const serviceRoot = programRoot === undefined ? platformServiceRoot() : resolveWorkspaceLocation(programRoot)
    if (state.dataRoot === root && state.programRoot === serviceRoot && state.phase === 'running'
      && Number.isInteger(state.pid) && state.pid > 1 && state.birth && processBirth(state.pid) === state.birth) {
      return { entry: validatePlatformEntryUrl(root, state.publicUrl ?? state.url), host: state.host }
    }
  } catch {   }
}

export function runningPlatformEntry(assetRoot: string, programRoot?: string): string | undefined {
  return runningPlatformAddress(assetRoot, programRoot)?.entry
}
