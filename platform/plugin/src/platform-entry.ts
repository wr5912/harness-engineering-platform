import { spawnSync } from 'node:child_process'
import { isIP } from 'node:net'
import { networkInterfaces } from 'node:os'
import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { defaultProgramRoot, workspaceLocalPath } from '../../paths.mts'
import { workspaceConfigPath, workspaceIdentity } from './workspace.ts'
import { prepareBusinessRuntimeFile } from './business-control/secret-file.ts'

export type PlatformStartup = { fallback: string; publicUrl?: string; host?: string }
type RuntimeAddress = { entry: string; host?: string }
type Binding = RuntimeAddress | { workspaceId: string }
const key = Symbol.for('harness.platform.entry-address.v3')
const globals = globalThis as typeof globalThis & { [key]?: Map<string, Binding> }
const entries = globals[key] ??= new Map<string, Binding>()
const sitePath = /^\/(?:[A-Za-z0-9_-]+\/)*$/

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

/** 传递已确定的地址，供原生启动和明确指定的恢复操作使用。 */
export function platformAddressArgs(address: { host: string; port: number; publicUrl?: string }): string[] {
  return ['--host', address.host, '--port', String(address.port),
    ...(address.publicUrl ? ['--public-url', address.publicUrl] : [])]
}

export function platformBasePath(assetRoot: string): string {
  const path = workspaceConfigPath(assetRoot, 'sites.json')
  const base = existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')).platform : '/hep/'
  if (typeof base !== 'string' || !sitePath.test(base)) throw new Error('平台站点基址无效')
  return base
}

function parsePublicUrl(configured: string): URL {
  const url = new URL(configured)
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash
    || ['0.0.0.0', '255.255.255.255', '[::]'].includes(url.hostname) || !sitePath.test(url.pathname)) {
    throw new Error('平台管理入口须为无凭据、查询参数和片段的有效 HTTP(S) 站点地址')
  }
  return url
}

export function validatePlatformEntryUrl(assetRoot: string, configured: string): string {
  const url = parsePublicUrl(configured)
  if (url.pathname !== platformBasePath(assetRoot)) throw new Error('平台管理入口与站点基址不一致')
  return url.href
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

function writeRuntimeRecord(path: string, value: unknown, business = false): void {
  const temporary = `${path}.${randomUUID()}.tmp`
  try {
    writeFileSync(temporary, JSON.stringify(value, null, 2) + '\n', { mode: 0o600, flag: 'wx' })
    if (business) prepareBusinessRuntimeFile(temporary)
    renameSync(temporary, path)
  } finally { rmSync(temporary, { force: true }) }
}

export function publishPlatformEntry(assetRoot: string, publicUrl: string): void {
  const path = platformEntryProjectionPath(assetRoot)
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
  writeRuntimeRecord(path, {
    schemaVersion: 1,
    workspaceId: workspaceIdentity(assetRoot).id,
    publicUrl: validatePlatformEntryUrl(assetRoot, publicUrl),
  }, true)
}

/** 浏览器初始化时启动器已交还终端；由完成原生 Web 装载的同一进程确认入口。 */
export function finishPlatformBootstrap(assetRoot: string, publicUrl: string): void {
  const path = workspaceLocalPath(assetRoot, 'platform-service', 'state.json')
  if (!existsSync(path)) return
  const state = JSON.parse(readFileSync(path, 'utf8'))
  if (state.phase !== 'initializing' || state.dataRoot !== resolve(assetRoot) || state.programRoot !== defaultProgramRoot()
    || state.pid !== process.pid || !state.birth || state.birth !== processBirth(process.pid)) return
  publishPlatformEntry(assetRoot, publicUrl)
  writeRuntimeRecord(path, { ...state, phase: 'running', publicUrl })
}

export function bindPlatformEntry(assetRoot: string, entry: string, host?: string): void {
  entries.set(resolve(assetRoot), { entry: validatePlatformEntryUrl(assetRoot, entry), host })
}

export function bindPlatformEntryProjection(assetRoot: string, workspaceId: string): void {
  entries.set(resolve(assetRoot), { workspaceId })
}

/** 容器只读当前工作区的公开记录，宿主 CLI 核对受管进程的身份。 */
export function runningPlatformAddress(assetRoot: string): RuntimeAddress | undefined {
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
    if (state.dataRoot === root && state.programRoot === defaultProgramRoot() && state.phase === 'running'
      && Number.isInteger(state.pid) && state.pid > 1 && state.birth && processBirth(state.pid) === state.birth) {
      return { entry: validatePlatformEntryUrl(root, state.publicUrl ?? state.url), host: state.host }
    }
  } catch { /* 缺失、过期或无效的记录不能提供平台入口。 */ }
}

export function runningPlatformEntry(assetRoot: string): string | undefined {
  return runningPlatformAddress(assetRoot)?.entry
}
