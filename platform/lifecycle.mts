import { spawn, spawnSync } from 'node:child_process'
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, readSync, readdirSync, readlinkSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { networkInterfaces } from 'node:os'
import { delimiter, dirname, isAbsolute, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { isIP } from 'node:net'
import { setTimeout as delay } from 'node:timers/promises'
import { defaultAssetRoot, workspaceIdentity } from './plugin/src/workspace.ts'
import { platformEntryUrl, validatePlatformEntryUrl } from './plugin/src/business-control/group-link.ts'
import { initializeBusinessGateway } from './plugin/src/business-control/configuration.ts'
import { addressRequiresMigration, automaticAddress, platformAddressArgs, processBirth } from './plugin/src/business-control/runtime-address.ts'
import { prepareBusinessRuntimeFile } from './plugin/src/business-control/secret-file.ts'
import { reportBusinessRuntimeImages, reportBusinessReadiness } from './business-readiness.mts'
import { managerHome } from './manager-home.mts'
import { EnvironmentError, ensurePlatformEnvironment, loadEnvironment, platformEnvPath, setEnvironment } from './env/config.mts'
import { DEFAULT_HEAP_MB, DEFAULT_PLATFORM_PORT } from './env/schema.mts'
import { nativeModelEnvironment, withoutPlatformInjectedModelCredential } from './env/model-credential.mts'
import { defaultProgramRoot, userHome, workspaceLocalPath } from './paths.mts'

const programRoot = defaultProgramRoot()
const legacyAutostartService = 'harness-engineering-platform.service'
const autostartMarker = '# Managed by harness-engineering-platform dsh-platform autostart.'
type State = { pid: number; birth: string; programRoot: string; dataRoot: string; url: string; publicUrl?: string; publicUrlExplicit?: boolean; host: string; port: number; log: string; phase: string; detached: boolean; nodeHeapMb?: number }
const json = (path: string) => JSON.parse(readFileSync(path, 'utf8'))
function rewritePlatformOwnedUrls(path: string, previousEntry: string | undefined, currentEntry: string) {
  if (!existsSync(path) || !previousEntry) return
  const oldUrl = new URL(previousEntry), nextUrl = new URL(currentEntry)
  const value = json(path)
  const visit = (item: any): any => {
    if (typeof item === 'string') {
      try {
        const url = new URL(item)
        if (url.hostname === oldUrl.hostname && (url.port === oldUrl.port || [String(DEFAULT_PLATFORM_PORT), '18121'].includes(url.port)) && url.pathname.startsWith('/hep')) {
          url.protocol = nextUrl.protocol; url.hostname = nextUrl.hostname; url.port = nextUrl.port
          return url.href
        }
      } catch {}
      return item
    }
    if (Array.isArray(item)) return item.map(visit)
    if (item && typeof item === 'object') return Object.fromEntries(Object.entries(item).map(([key, child]) => [key, visit(child)]))
    return item
  }
  const saved = `${JSON.stringify(visit(value), null, 2)}\n`, before = readFileSync(path, 'utf8')
  if (saved !== before) writeFileSync(path, saved, { mode: 0o600 })
}
export function platformNodeOptions(options = '', heapMb = DEFAULT_HEAP_MB): string {
  const heap = `--max-old-space-size=${heapMb}`
  return options.trimEnd().endsWith(heap) ? options : `${options} ${heap}`.trim()
}
/** 下载阶段的代理不能进入长期运行的平台、MCP 和业务进程。 */
export function platformRuntimeEnvironment(source: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  return Object.fromEntries(Object.entries(withoutPlatformInjectedModelCredential(source)).filter(([key]) => ![
    'http_proxy', 'https_proxy', 'HTTP_PROXY', 'HTTPS_PROXY', 'all_proxy', 'ALL_PROXY',
    'NODE_USE_ENV_PROXY', 'HEP_DOWNLOAD_PROXY',
  ].includes(key)))
}

/** 只有启动原生管理进程时才加载包管理器发现逻辑。 */
export async function nativePlatformRuntimeEnvironment(root: string, source: NodeJS.ProcessEnv = process.env, initializing = false): Promise<NodeJS.ProcessEnv> {
  const environment = platformRuntimeEnvironment(source)
  const { lockedPnpmVersion, preparedNativePnpm } = await import('./build-env.mts')
  const nativePnpm = preparedNativePnpm(root, environment)
  if (!nativePnpm) {
    if (initializing) return environment
    throw new ConfigurationError(`原生 DSH 缺少锁定的 pnpm@${lockedPnpmVersion(root)}；请运行 ./platform/dsh-platform prepare 准备工具`)
  }
  // 原生 PluginManager 按字面命令 pnpm 从 PATH 启动，缓存的发行入口可能叫 pnpm.mjs。
  const tools = join(root, 'platform/bin')
  environment.HEP_PNPM = nativePnpm
  environment.PATH = [tools, ...(environment.PATH ?? '').split(delimiter).filter(path => path && path !== tools)].join(delimiter)
  return environment
}
export function processHeapMb(pid: number): number | undefined {
  try {
    const options = readFileSync(`/proc/${pid}/environ`, 'utf8').split('\0').find(value => value.startsWith('NODE_OPTIONS=')) ?? ''
    const args = readFileSync(`/proc/${pid}/cmdline`, 'utf8').replaceAll('\0', ' ')
    const match = [...`${options.slice('NODE_OPTIONS='.length)} ${args}`.matchAll(/--max[-_]old[-_]space[-_]size[= ](\d+)/g)].at(-1)
    return match ? Number(match[1]) : undefined
  } catch { return undefined }
}
function previousState(dataRoot: string): State | undefined {
  try {
    const stored = json(workspaceLocalPath(dataRoot, 'platform-service', 'state.json')) as State
    if (stored.programRoot === programRoot && stored.dataRoot === resolve(dataRoot)) return stored
  } catch { /* 首次启动没有历史记录。 */ }
}
function atomic(path: string, value: unknown, business = false) {
  const temporary = `${path}.${process.pid}.tmp`
  writeFileSync(temporary, JSON.stringify(value, null, 2) + '\n', { mode: 0o600 })
  if (business) prepareBusinessRuntimeFile(temporary)
  renameSync(temporary, path)
}

export { processBirth } from './plugin/src/business-control/runtime-address.ts'

export function managedState(dataRoot: string, expectedProgram = programRoot): State | undefined {
  const path = workspaceLocalPath(dataRoot, 'platform-service', 'state.json')
  if (!existsSync(path)) return undefined
  const state = json(path) as State
  if (state.pid === 0 && state.phase === 'stopped') return undefined
  if (!Number.isInteger(state.pid) || state.pid <= 1 || !state.birth) throw new Error('平台进程记录无效；请检查 state.json')
  if (processBirth(state.pid) !== state.birth) return undefined
  if (state.dataRoot !== resolve(dataRoot) || state.programRoot !== resolve(expectedProgram)) {
    throw new Error('该数据根绑定了另一程序目录；请使用原启动入口停止后再切换')
  }
  return state
}

/** 核对监听 socket 归属；初始化服务器是受管进程的子进程。 */
export function ownsPort(pid: number, host: string, port: number): boolean {
  try {
    const address = host.split('.').reverse().map(n => Number(n).toString(16).padStart(2, '0')).join('').toUpperCase()
    const sockets = new Set(readFileSync('/proc/net/tcp', 'utf8').trim().split('\n').slice(1).map(line => line.trim().split(/\s+/))
      .filter(row => row[1] === `${address}:${port.toString(16).padStart(4, '0').toUpperCase()}` && row[3] === '0A').map(row => `socket:[${row[9]}]`))
    const pids = [pid]
    for (let index = 0; index < pids.length; index++) {
      const current = pids[index]
      for (const fd of readdirSync(`/proc/${current}/fd`)) {
        try { if (sockets.has(readlinkSync(`/proc/${current}/fd/${fd}`))) return true } catch { /* fd 已关闭。 */ }
      }
      const children = readFileSync(`/proc/${current}/task/${current}/children`, 'utf8').trim()
      if (children) pids.push(...children.split(' ').map(Number))
    }
  } catch { /* 进程退出或尚未监听。 */ }
  return false
}

async function httpPhase(url: string): Promise<'running' | 'initializing' | 'unavailable'> {
  try {
    const response = await fetch(url, { redirect: 'manual', signal: AbortSignal.timeout(1000) })
    void response.body?.cancel().catch(() => {})
    return [200, 302, 303].includes(response.status)
      ? (response.headers.get('x-harness-bootstrap') ? 'initializing' : 'running') : 'unavailable'
  } catch { return 'unavailable' }
}

export function launchAddress(dataRoot: string, host?: string, port?: string, publicUrl?: string): { host: string; port: number; url: string; publicUrl: string } {
  let configured: URL | undefined
  const access = join(dataRoot, 'config/business-access.json')
  if (existsSync(access) && json(access).gateway?.managementUrl !== undefined) configured = new URL(platformEntryUrl(dataRoot))
  const gateway = existsSync(access) ? json(access).gateway : undefined
  const autoConfigured = automaticAddress(gateway?.managementUrl, gateway?.managementUrlMode)
  const previous = previousState(dataRoot)
  const local = (value: string) => Object.values(networkInterfaces()).flat().some(item => item?.address === value)
  const separate = configured && (configured.protocol === 'https:' || !local(configured.hostname)
    || previous?.publicUrl === configured.href && previous.publicUrl !== previous.url)
  if (!host && separate && previous && (previous.host === '0.0.0.0' || local(previous.host))) host = previous.host
  if (!host && (!configured || separate)) {
    const route = spawnSync('ip', ['-j', '-4', 'route', 'get', '1.1.1.1'], { encoding: 'utf8', timeout: 5000 })
    try { host = JSON.parse(route.stdout)[0].prefsrc } catch { throw new Error('无法确定本机 IPv4，请指定 --host') }
  }
  host ??= configured!.hostname
  if (isIP(host) !== 4 || host === '255.255.255.255' || Number(host.split('.')[0]) >= 224) throw new Error('--host 必须是 IPv4 地址')
  if (host !== '0.0.0.0' && !local(host)) throw new Error(`监听地址 ${host} 不属于本机；请用 --host 指定本机地址`)
  const configuredPort = configured?.port || (configured ? 80 : DEFAULT_PLATFORM_PORT)
  const number = port === undefined ? Number(separate ? previous?.port ?? (autoConfigured ? configuredPort : DEFAULT_PLATFORM_PORT) : configuredPort) : Number(port)
  if (!Number.isInteger(number) || number < 1 || number > 65535) throw new Error('--port 必须是 1 至 65535 的整数')
  const sites = join(dataRoot, 'config/sites.json')
  const base = existsSync(sites) ? json(sites).platform : '/hep/'
  if (typeof base !== 'string' || !/^\/(?:[A-Za-z0-9_-]+\/)*$/.test(base)) throw new Error('config/sites.json 的平台基址无效')
  const wildcard = host === '0.0.0.0'
  const advertised = wildcard ? Object.values(networkInterfaces()).flat().find(item => item?.family === 'IPv4' && !item.internal)?.address : host
  if (!advertised && !publicUrl) throw new Error('没有可用的本机 IPv4，请指定 --public-url')
  const url = `http://${wildcard ? '127.0.0.1' : host}:${number}${base}`
  const advertisedUrl = `http://${advertised ?? '127.0.0.1'}:${number}${base}`
  if (publicUrl && new URL(publicUrl).hash) throw new Error('--public-url 不能包含片段')
  const migrateSaved = !publicUrl && configured && addressRequiresMigration(configured.href, gateway?.managementUrlMode, advertised)
  const entry = validatePlatformEntryUrl(dataRoot, publicUrl ?? (configured && !autoConfigured && !migrateSaved ? configured.href : advertisedUrl))
  if (new URL(entry).pathname !== base) throw new Error('平台管理入口与站点基址不一致')
  return { host, port: number, url, publicUrl: entry }
}

function privateArgs(args: string[]) { return [join(programRoot, 'platform/dsh-platform-internal.py'), ...args] }
function python() { return process.env.HEP_PYTHON || process.env.HARNESS_PYTHON || '/usr/bin/python3.10' }
function systemdQuote(value: string) {
  return `"${value.replaceAll('\\', '\\\\').replaceAll('"', '\\"').replaceAll('%', '%%').replaceAll('\n', '\\n')}"`
}
function systemdPath(value: string) {
  return value.replaceAll('\\', '\\\\').replaceAll('%', '%%').replaceAll(/\s/g, character => `\\x${character.charCodeAt(0).toString(16).padStart(2, '0')}`)
}
export function renderAutostartUnit(root = programRoot, dataRoot = defaultAssetRoot(), runtimePath = [dirname(process.execPath), process.env.PATH].filter(Boolean).join(':')) {
  return [autostartMarker, '[Unit]', 'Description=Harness Engineering Platform', '', '[Service]', 'Type=simple',
    `WorkingDirectory=${systemdPath(root)}`, `Environment=${systemdQuote(`HARNESS_PROGRAM_ROOT=${root}`)}`,
    `Environment=${systemdQuote(`HARNESS_ASSET_ROOT=${dataRoot}`)}`, `Environment=${systemdQuote(`PATH=${runtimePath}`)}`,
    `Environment=${systemdQuote(`HARNESS_MANAGER_DSH_HOME=${managerHome(dataRoot)}`)}`,
    `EnvironmentFile=-${systemdPath(platformEnvPath(root))}`,
    `ExecStart=${systemdQuote(join(root, 'platform/dsh-platform'))} start --foreground --recover`, 'Restart=always', 'RestartPreventExitStatus=78', 'RestartSec=1s',
    'TimeoutStartSec=10min', 'TimeoutStopSec=45s', 'KillMode=control-group', '', '[Install]', 'WantedBy=default.target', ''].join('\n')
}
export function systemdUserEnvironment(env = process.env, uid = process.getuid?.()) {
  if (uid === undefined) return env
  const runtime = env.XDG_RUNTIME_DIR || `/run/user/${uid}`
  return { ...env, XDG_RUNTIME_DIR: runtime, DBUS_SESSION_BUS_ADDRESS: env.DBUS_SESSION_BUS_ADDRESS || `unix:path=${runtime}/bus` }
}
function commandEnvironment(command: string, args: string[]) {
  return command === 'systemctl' && args.includes('--user') ? systemdUserEnvironment() : process.env
}
function commandResult(command: string, args: string[]) {
  const result = spawnSync(command, args, { encoding: 'utf8', env: commandEnvironment(command, args) })
  if (result.error) throw new Error(`无法执行 ${command}：${result.error.message}`)
  const output = `${result.stdout ?? ''}${result.stderr ?? ''}`.trim()
  if (result.status !== 0) throw new Error(output || `${command} 退出码 ${result.status ?? '未知'}`)
  return output
}
function systemctl(args: string[]) { return commandResult('systemctl', ['--user', ...args]) }
function stripLauncherPrefix(value: string): string {
  return value.replace(/^dsh-platform:\s*/gm, '')
}
class ConfigurationError extends Error { exitCode = 78 }
function runStartPreflight(args: string[]): string {
  const result = spawnSync(python(), privateArgs([...args, '--dry-run']), { encoding: 'utf8' })
  if (result.error) throw new Error(`无法执行启动预检：${result.error.message}`)
  const output = stripLauncherPrefix(`${result.stderr ?? ''}${result.stdout ?? ''}`).trim()
  if (result.status !== 0) throw new ConfigurationError(output || '启动预检未通过')
  return `${result.stdout ?? ''}`.trim()
}
async function checkStart(args: string[]) {
  const checked = runStartPreflight(args)
  const initializing = JSON.parse(checked).mode === 'initialization'
  const environment = await nativePlatformRuntimeEnvironment(programRoot, process.env, initializing)
  return { checked, environment }
}
function preflightSummary(output: string, dataRoot: string): string {
  try {
    const value = JSON.parse(output) as Record<string, unknown>
    if (value.mode === 'initialization') return `启动预检通过：数据根尚未初始化，将进入浏览器引导（${dataRoot}）`
    const dsh = typeof value.dsh_version === 'string' ? `DSH ${value.dsh_version}` : `Python ${python()}`
    const profile = typeof value.profile === 'string' ? `Profile ${value.profile}` : 'Profile 待读取'
    const home = typeof value.home === 'string' ? `HOME ${value.home}` : `数据根 ${dataRoot}`
    const repository = typeof value.repository === 'string' ? `程序根 ${value.repository}` : `程序根 ${programRoot}`
    const assets = typeof value.asset_root === 'string' ? `数据根 ${value.asset_root}` : `数据根 ${dataRoot}`
    return `启动预检通过：${repository}；${assets}；Python ${python()}；${dsh}；${profile}；${home}`
  } catch {
    return `启动预检通过：程序根 ${programRoot}；数据根 ${dataRoot}；Python ${python()}`
  }
}
function redactDiagnostic(value: string): string {
  return value
    .replace(/((?:password|token|secret|api[-_ ]?key)\s*[:=]\s*)("[^"]*"|'[^']*'|[^,\s]+)/gi, '$1[REDACTED]')
    .replace(/(authorization\s*:\s*bearer\s+|\bbearer\s+)[^\s,]+/gi, '$1[REDACTED]')
    .replace(/([?&](?:token|secret|password|api[-_]?key)=)[^&\s]+/gi, '$1[REDACTED]')
    .replace(/\bsk-[A-Za-z0-9_-]+\b/g, '[REDACTED]')
}
function startupDiagnostic(log: string, offset = 0): string {
  let descriptor: number | undefined
  try {
    const size = statSync(log).size
    const lower = Math.max(0, Math.min(offset, size))
    const start = Math.max(lower, size - 64 * 1024)
    const buffer = Buffer.alloc(size - start)
    descriptor = openSync(log, 'r')
    readSync(descriptor, buffer, 0, buffer.length, start)
    const lines = buffer.toString('utf8').split(/\r?\n/).filter(Boolean)
    const matches = lines.filter(line => /dsh-platform:|error|fail|failure|incompatible|invalid|cannot|无法|失败|不兼容|错误|异常/i.test(line))
    return matches.slice(-3).map(line => redactDiagnostic(stripLauncherPrefix(line))).join('\n')
  } catch {
    return ''
  } finally {
    if (descriptor !== undefined) closeSync(descriptor)
  }
}
function probe(command: string, args: string[]) {
  const result = spawnSync(command, args, { encoding: 'utf8', env: commandEnvironment(command, args) })
  if (result.error) return { available: false, status: undefined, output: result.error.message }
  return { available: true, status: result.status, output: `${result.stdout ?? ''}${result.stderr ?? ''}`.trim() }
}
export function workspaceAutostartService(dataRoot: string) {
  return `hep-platform-${workspaceIdentity(dataRoot).id}.service`
}
function autostartUnitPath(service: string) { return join(userHome(), '.config/systemd/user', service) }
function ownsAutostartUnit(service: string, dataRoot: string, root = programRoot) {
  const path = autostartUnitPath(service)
  if (!existsSync(path)) return false
  const unit = readFileSync(path, 'utf8')
  return unit.includes(autostartMarker)
    && unit.includes(`Environment=${systemdQuote(`HARNESS_PROGRAM_ROOT=${root}`)}`)
    && unit.includes(`Environment=${systemdQuote(`HARNESS_ASSET_ROOT=${resolve(dataRoot)}`)}`)
}
function selectedAutostartService(dataRoot: string, root = programRoot) {
  const scoped = workspaceAutostartService(dataRoot)
  if (!existsSync(autostartUnitPath(scoped)) && ownsAutostartUnit(legacyAutostartService, dataRoot, root)) return legacyAutostartService
  return scoped
}

export function autostartRelocation(root: string, from: string, to: string) {
  const service = selectedAutostartService(from, root)
  if (!ownsAutostartUnit(service, from, root)) return
  const path = autostartUnitPath(service)
  const setting = (key: string, value: string) => `Environment=${systemdQuote(`${key}=${value}`)}`
  const home = managerHome(from)
  const destination = home === from || home.startsWith(from + '/') ? to + home.slice(from.length) : home
  const next = readFileSync(path, 'utf8')
    .replace(setting('HARNESS_ASSET_ROOT', from), setting('HARNESS_ASSET_ROOT', to))
    .replace(setting('HARNESS_MANAGER_DSH_HOME', home), setting('HARNESS_MANAGER_DSH_HOME', destination))
  const reload = () => systemctl(['daemon-reload'])
  return { path, reload, update() {
    const temporary = path + `.${process.pid}.tmp`
    writeFileSync(temporary, next, { mode: 0o600, flag: 'wx' })
    try { renameSync(temporary, path); reload() }
    finally { rmSync(temporary, { force: true }) }
  } }
}
function ensureLinger() {
  if (typeof process.getuid !== 'function') throw new Error('当前系统不支持 Linux 用户自启动')
  const uid = String(process.getuid())
  const state = probe('loginctl', ['show-user', uid, '-p', 'Linger'])
  if (state.available && state.status === 0 && state.output === 'Linger=yes') return
  commandResult('loginctl', ['enable-linger', uid])
}
function autostartStatus(dataRoot: string, asJson: boolean) {
  const autostartService = selectedAutostartService(dataRoot)
  const unitPath = autostartUnitPath(autostartService)
  const unit = existsSync(unitPath) ? readFileSync(unitPath, 'utf8') : undefined
  const enabled = probe('systemctl', ['--user', 'is-enabled', autostartService])
  const active = probe('systemctl', ['--user', 'is-active', autostartService])
  const linger = typeof process.getuid === 'function' ? probe('loginctl', ['show-user', String(process.getuid()), '-p', 'Linger']) : undefined
  const result = { service: autostartService, unitPath, unitOwned: ownsAutostartUnit(autostartService, dataRoot),
    enabled: enabled.status === 0 ? enabled.output.split('\n')[0] || 'enabled' : unit ? 'disabled' : 'not-installed',
    active: active.status === 0 ? active.output.split('\n')[0] || 'active' : 'inactive',
    linger: linger?.status === 0 ? linger.output : 'unknown', programRoot, dataRoot: resolve(dataRoot) }
  console.log(asJson ? JSON.stringify(result, null, 2) : `自启动：${result.enabled}\n服务：${result.active}\n用户驻留：${result.linger}\n单元：${result.unitPath}`)
  return 0
}
function manageAutostart(subcommand: string, dataRoot: string, asJson: boolean) {
  if (process.platform !== 'linux') throw new Error('自启动当前只支持 Linux systemd；AMD64 与 ARM64 使用同一套入口')
  const autostartService = selectedAutostartService(dataRoot)
  const unitPath = autostartUnitPath(autostartService), directory = dirname(unitPath)
  const existing = existsSync(unitPath) ? readFileSync(unitPath, 'utf8') : undefined
  if (subcommand === 'status') return autostartStatus(dataRoot, asJson)
  if (subcommand !== 'enable' && subcommand !== 'disable') throw new Error(`未知自启动操作：${subcommand}`)
  if (existing && !ownsAutostartUnit(autostartService, dataRoot)) throw new Error(`systemd 单元归属与当前安装不匹配：${unitPath}`)
  if (subcommand === 'disable') {
    if (!existing) return 0
    systemctl(['disable', autostartService])
    console.log('平台自启动已停用（未停止当前平台进程）'); return 0
  }
  ensurePlatformEnvironment(programRoot)
  ensureLinger(); systemctl(['show-environment']); mkdirSync(directory, { recursive: true, mode: 0o700 })
  const temporary = `${unitPath}.${process.pid}.tmp`
  writeFileSync(temporary, renderAutostartUnit(programRoot, dataRoot), { mode: 0o600 })
  try { renameSync(temporary, unitPath); systemctl(['daemon-reload']); systemctl(['enable', autostartService]) }
  catch (error) {
    rmSync(temporary, { force: true });
    if (existing === undefined) rmSync(unitPath, { force: true }); else writeFileSync(unitPath, existing, { mode: 0o600 })
    try { systemctl(['daemon-reload']) } catch { /* 保留原始失败。 */ }
    throw error
  }
  console.log(`平台自启动已启用：${unitPath}\n数据根：${resolve(dataRoot)}\n当前进程不会被重启`); return 0
}
async function lock(directory: string): Promise<() => void> {
  mkdirSync(dirname(directory), { recursive: true })
  for (let attempt = 0; attempt < 600; attempt++) {
    try {
      mkdirSync(directory)
      atomic(join(directory, 'owner.json'), { pid: process.pid, birth: processBirth(process.pid) })
      let released = false
      return () => { if (!released) { released = true; rmSync(directory, { recursive: true, force: true }) } }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
      try {
        const owner = json(join(directory, 'owner.json'))
        if (processBirth(owner.pid) !== owner.birth) { rmSync(directory, { recursive: true, force: true }); continue }
      } catch {
        if (existsSync(directory) && Date.now() - statSync(directory).mtimeMs > 5000 && !existsSync(join(directory, 'owner.json'))) rmSync(directory, { recursive: true, force: true })
      }
      await delay(100)
    }
  }
  throw new Error('另一个启停操作仍在执行，请稍后重试')
}

export function serviceOwner(dataRoot: string): boolean {
  return ownsAutostartUnit(selectedAutostartService(dataRoot), dataRoot)
}
function insideService(autostartService: string): boolean {
  try { return readFileSync('/proc/self/cgroup', 'utf8').split('\n').some(line => line.endsWith('/' + autostartService)) }
  catch { return false }
}
async function waitForService(dataRoot: string): Promise<State> {
  const autostartService = selectedAutostartService(dataRoot)
  const deadline = Date.now() + 60_000
  while (Date.now() < deadline) {
    const state = managedState(dataRoot)
    if (state && ownsPort(state.pid, state.host, state.port) && await httpPhase(state.url) !== 'unavailable') return state
    if (probe('systemctl', ['--user', 'is-failed', autostartService]).status === 0) break
    await delay(200)
  }
  throw new Error(`systemd 平台未在 60 秒内就绪；请运行 journalctl --user -u ${autostartService} 查看实际启动错误`)
}

async function stop(dataRoot: string) {
  const state = managedState(dataRoot)
  if (!state) return
  try { process.kill(state.detached ? -state.pid : state.pid, 'SIGTERM') }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error }
  for (let n = 0; n < 300; n++) {
    // 保留上次监听地址，公开入口使用 NAT/反代时下次启动仍可复用原端口。
    if (processBirth(state.pid) !== state.birth) return
    await delay(100)
  }
  throw new Error(`平台 PID ${state.pid} 未在 30 秒内退出；请检查日志 ${state.log}，未强制终止`)
}

/** 恢复更新前已验证的运行命令；旧制品可能与当前源码的缓存路径不同，不能重新渲染Profile。 */
export async function restoreManagedProcess(original: State, command: string[], environment: NodeJS.ProcessEnv): Promise<State> {
  if (!original.detached || !isAbsolute(command[0] ?? '') || command[command.indexOf('--profile') + 1] !== 'harness-platform'
    || command[command.indexOf('--patch') + 1] !== join(managerHome(original.dataRoot, environment), 'profiles/harness-platform/harness-platform.patch.yml')
    || environment.HARNESS_PROGRAM_ROOT !== original.programRoot || environment.HARNESS_ASSET_ROOT !== original.dataRoot
    || environment.DSH_HOME !== managerHome(original.dataRoot, environment) || !isAbsolute(environment.HOME ?? '')) throw new Error('原平台启动身份不完整，未执行恢复')
  const autostartService = selectedAutostartService(original.dataRoot)
  if (serviceOwner(original.dataRoot) && !insideService(autostartService)) {
    atomic(workspaceLocalPath(original.dataRoot, 'platform-service', 'state.json'), original)
    systemctl(['reset-failed', autostartService]); systemctl(['start', autostartService])
    return waitForService(original.dataRoot)
  }
  const service = workspaceLocalPath(original.dataRoot, 'platform-service'), unlock = await lock(join(service, 'operation.lock'))
  try {
    if (managedState(original.dataRoot, original.programRoot)) throw new Error('平台已有受管进程，未覆盖恢复')
    const fd = openSync(original.log, 'a', 0o600)
    const child = spawn(command[0], command.slice(1), { cwd: original.dataRoot, env: environment, detached: true, stdio: ['ignore', fd, fd] })
    closeSync(fd)
    let failure: Error | undefined
    child.on('error', error => { failure = error })
    if (!child.pid) throw new Error('原平台命令无法启动，恢复未确认')
    const state = { ...original, pid: child.pid, birth: processBirth(child.pid)!, phase: 'starting' }
    atomic(join(service, 'state.json'), state)
    try {
      const deadline = Date.now() + 60_000
      while (Date.now() < deadline) {
        if (failure || processBirth(state.pid) !== state.birth) throw new Error(`原平台启动失败；日志：${state.log}`)
        if (ownsPort(state.pid, state.host, state.port) && await httpPhase(state.url) === 'running') {
          state.phase = 'running'; atomic(join(service, 'state.json'), state)
          return state
        }
        await delay(100)
      }
      throw new Error(`原平台恢复等待超过60秒；日志：${state.log}`)
    } finally { child.unref() }
  } finally { unlock() }
}

export async function main(args = process.argv.slice(2)): Promise<number> {
  const [command, ...rest] = args
  if (!command || ['-h', '--help'].includes(command)
    || ['prepare', 'start', 'stop', 'restart', 'status', 'autostart'].includes(command) && rest.some(arg => ['-h', '--help'].includes(arg))) {
    console.log(`用法：
  dsh-platform prepare [--offline] [--build-only | --business-only | --use-prebuilt]
  dsh-platform start [启动选项] [--dry-run]
  dsh-platform restart [启动选项]
  dsh-platform stop
  dsh-platform status [--json]
  dsh-platform autostart enable|disable|status [--json]

准备选项：
  --business-only              只准备当前业务工作树所需的插件制品

启动选项：
  --host IPv4                  本机监听地址，默认沿用当前配置或自动确定
  --port 端口                  监听端口，默认 ${DEFAULT_PLATFORM_PORT}；已有配置时沿用
  --public-url URL             对外访问地址，默认沿用当前配置
  --foreground                 前台运行，供 systemd 等进程管理器使用
  --max-old-space-size MiB      Node.js 老生代堆上限，首次默认 8192 MiB（8 GiB）
                               重启、再次启动和更新沿用上次设置；需改值时使用 restart
  --set KEY=value              临时覆盖已登记的配置键，可重复使用
  --save                       将本次显式覆盖存入 hep-platform.env
  --dry-run                    仅 start：检查启动条件，不启动或停止服务
  -h, --help                   显示帮助，也支持放在子命令后

示例：
  ./platform/dsh-platform start
  ./platform/dsh-platform restart --max-old-space-size 8192
  ./platform/dsh-platform start --help

堆上限通过 NODE_OPTIONS 传给平台 Node.js 进程，其他 Node.js 选项保留。
这是老生代堆上限，进程总内存还包括新生代、Buffer 和原生内存，可能高于此值。`)
    return 0
  }
  const flags = new Set<string>()
  const aliases: Record<string, string> = { '--host': 'HEP_PLATFORM_HOST', '--port': 'HEP_PLATFORM_PORT', '--public-url': 'HEP_PLATFORM_PUBLIC_URL', '--max-old-space-size': 'HEP_PLATFORM_HEAP_MB' }
  const launchFlags = ['--foreground', '--set', '--save', ...Object.keys(aliases)]
  const overrides: string[] = []
  const allowed: Record<string, string[]> = { prepare: ['--offline', '--build-only', '--business-only', '--use-prebuilt'], start: ['--recover', '--dry-run', ...launchFlags], restart: launchFlags, stop: [], status: ['--json'] }
  if (!allowed[command] && command !== 'autostart') throw new Error(`未知命令：${command}`)
  for (let n = 0; command !== 'autostart' && n < rest.length; n++) {
    const key = rest[n]
    if (!allowed[command].includes(key) || (key !== '--set' && flags.has(key))) throw new Error(`不支持或重复的选项：${key}`)
    flags.add(key)
    if (key === '--set' || aliases[key]) {
      if (!rest[n + 1] || rest[n + 1].startsWith('--')) throw new Error(`${key} 需要值`)
      const value = rest[++n]
      overrides.push(key === '--set' ? value : `${aliases[key]}=${value}`)
    }
  }
  if (flags.has('--save') && (!overrides.length || flags.has('--dry-run'))) throw new ConfigurationError('--save 需要显式启动覆盖，并且不能与 --dry-run 一起使用')
  let configuration: ReturnType<typeof loadEnvironment> = {}
  try { configuration = loadEnvironment({ root: programRoot, overrides }) }
  catch (error) {
    if (!['stop', 'status'].includes(command) || !(error instanceof EnvironmentError)) throw new ConfigurationError((error as Error).message)
  }
  const dataRoot = String(configuration.HEP_DATA_ROOT?.value ?? defaultAssetRoot())
  process.env.HARNESS_PROGRAM_ROOT = programRoot
  process.env.HARNESS_ASSET_ROOT = dataRoot
  process.env.HEP_DATA_ROOT = dataRoot
  const autostartService = selectedAutostartService(dataRoot)
  const service = workspaceLocalPath(dataRoot, 'platform-service')
  const requestPath = join(service, 'next-start-env.json')
  if (flags.has('--recover')) {
    if (!insideService(autostartService) || !flags.has('--foreground')) throw new ConfigurationError('--recover 仅供平台 systemd 服务恢复已应用制品')
    if (existsSync(requestPath)) {
      const submitted: unknown = json(requestPath)
      rmSync(requestPath)
      if (!Array.isArray(submitted) || submitted.some(value => typeof value !== 'string')) throw new ConfigurationError('systemd 启动的临时配置格式无效')
      try { configuration = loadEnvironment({ root: programRoot, overrides: submitted }) }
      catch (error) { throw new ConfigurationError((error as Error).message) }
    }
  }
  if (command === 'autostart') {
    const [subcommand = 'status', ...autostartArgs] = rest
    if (autostartArgs.some(arg => arg !== '--json') || autostartArgs.filter(arg => arg === '--json').length > 1) throw new Error('自启动仅支持一次 --json')
    return manageAutostart(subcommand, dataRoot, autostartArgs.includes('--json'))
  }
  if (command === 'prepare') {
    const offline = flags.has('--offline') || process.env.HEP_OFFLINE === '1'
    const businessOnly = flags.has('--business-only')
    if (businessOnly && (flags.has('--build-only') || flags.has('--use-prebuilt'))) {
      throw new ConfigurationError('--business-only 不能与其他准备模式一起使用')
    }
    const args = ['prepare', ...(offline ? ['--offline'] : []), ...['--build-only', '--use-prebuilt'].filter(flag => flags.has(flag))]
    let env = process.env
    if (!flags.has('--build-only')) {
      const { preparePlatformBusinessBuilds } = await import('./deploy/business-build.mts')
      await preparePlatformBusinessBuilds(dataRoot, {
        onProgress: ({ message }) => console.error(message),
      }, { offline, verifyOnly: flags.has('--use-prebuilt'), workingTree: true })
      if (businessOnly) return 0
      const { preparedNativePnpm, prepareNativePnpm } = await import('./build-env.mts')
      const nativePnpm = preparedNativePnpm(programRoot) ?? await prepareNativePnpm(programRoot, { ...process.env, ...(offline ? { HEP_OFFLINE: '1' } : {}) })
      if (!env.HEP_PNPM) env = { ...env, HEP_PNPM: nativePnpm }
      if (!offline) args.push('--native-pnpm', nativePnpm)
    }
    const result = spawnSync(python(), privateArgs(args), { stdio: 'inherit', env })
    if (result.error) throw new Error('无法执行 Python 3.10+；请检查 HARNESS_PYTHON')
    return result.status ?? 1
  }
  if (command === 'status') {
    const state = managedState(dataRoot)
    let status = state ? 'starting' : 'stopped'
    if (state && ownsPort(state.pid, state.host, state.port)) status = await httpPhase(state.url)
    const owner = serviceOwner(dataRoot) ? 'systemd' : 'direct'
    const logSource = owner === 'systemd' ? `journalctl --user -u ${autostartService}` : state?.log
    const runtimeNodeHeapMb = state ? processHeapMb(state.pid) : undefined
    const databaseUrlFile = configuration.HEP_DATABASE_URL_FILE?.value
    let database
    if (typeof databaseUrlFile === 'string') {
      try { database = await (await import('./store/store.mts')).inspectStore(databaseUrlFile) }
      catch { database = { state: 'configuration_error' } }
    }
    const lastExitFile = join(service, 'last-exit.json')
    const lastExit = existsSync(lastExitFile) ? json(lastExitFile) : undefined
    if (flags.has('--json')) {
      console.log(JSON.stringify({ status, ...state, runtimeNodeHeapMb, owner, logSource, lastExit, database }, null, 2))
    } else {
      const lines = [status + (state ? ' ' + (state.publicUrl ?? state.url) : '')]
      if (state) {
        const configuredHeap = state.nodeHeapMb === undefined ? '未知（旧启动记录）' : `${state.nodeHeapMb} MiB`
        const runtimeHeap = runtimeNodeHeapMb === undefined ? '未知（未读取到显式参数）' : `${runtimeNodeHeapMb} MiB`
        lines.push('PID：' + state.pid, '堆启动配置：' + configuredHeap, '运行进程堆参数：' + runtimeHeap, '日志：' + logSource)
      }
      if (database) lines.push('数据库：' + database.state + (database.state === 'schema_mismatch' ? '（运行 hep db migrate）' : ''))
      console.log(lines.join('\n'))
    }
    return 0
  }
  const defined = (key: string) => configuration[key]?.source?.layer !== 'schema' ? configuration[key]?.value : undefined
  const previous = previousState(dataRoot)
  const requested = flags.has('--recover') && previous?.phase === 'stopped' ? previous : undefined
  const host = requested?.host ?? defined('HEP_PLATFORM_HOST')
  const port = requested?.port ?? defined('HEP_PLATFORM_PORT')
  const publicUrl = requested?.publicUrl ?? defined('HEP_PLATFORM_PUBLIC_URL')
  const address = command === 'stop' ? undefined : launchAddress(dataRoot, host === undefined ? undefined : String(host), port === undefined ? undefined : String(port), publicUrl === undefined ? undefined : String(publicUrl))
  const nodeHeapMb = Number(requested?.nodeHeapMb ?? defined('HEP_PLATFORM_HEAP_MB') ?? previous?.nodeHeapMb ?? DEFAULT_HEAP_MB)
  if (!Number.isSafeInteger(nodeHeapMb) || nodeHeapMb <= 0) throw new Error('--max-old-space-size 必须是正整数，单位 MiB（8 GiB = 8192 MiB）')
  const explicitPublicUrl = requested ? (requested.publicUrlExplicit ?? requested.publicUrl !== requested.url) : publicUrl !== undefined
  const explicitHeap = defined('HEP_PLATFORM_HEAP_MB') !== undefined
  const startArgs = address ? ['start', ...(flags.has('--recover') ? ['--applied'] : []), ...platformAddressArgs(address, explicitPublicUrl)] : []
  if (flags.has('--dry-run')) {
    const { checked } = await checkStart(startArgs)
    console.log(JSON.stringify({ ...JSON.parse(checked), node_heap_mb: nodeHeapMb }, null, 2))
    return 0
  }
  if (flags.has('--save')) setEnvironment({ root: programRoot, entries: overrides })
  if (serviceOwner(dataRoot) && !insideService(autostartService)) {
    if (command === 'restart' || command === 'start' && !managedState(dataRoot)) await checkStart(startArgs)
    if (command === 'stop') {
      mkdirSync(service, { recursive: true })
      writeFileSync(join(service, 'explicit-stop'), new Date().toISOString(), { mode: 0o600 })
      systemctl(['stop', autostartService]); await stop(dataRoot)
      console.log('平台已停止（systemd）'); return 0
    }
    const existing = managedState(dataRoot)
    if (command === 'start' && existing && (existing.url !== address!.url || (existing.publicUrl ?? existing.url) !== address!.publicUrl
      || explicitHeap && existing.nodeHeapMb !== nodeHeapMb)) throw new Error('平台运行设置已变化；请用 restart 应用，原进程已保留')
    if (command === 'start' && existing) {
      if (!ownsPort(existing.pid, existing.host, existing.port) || await httpPhase(existing.url) === 'unavailable') throw new Error(`平台进程仍在运行但 HTTP 未就绪：${existing.url}；请检查日志 ${existing.log}`)
      await reportBusinessRuntimeImages(programRoot, dataRoot)
      console.log(`平台已启动：${existing.publicUrl ?? existing.url}\nPID：${existing.pid}`)
      return 0
    }
    if (command === 'restart') { systemctl(['stop', autostartService]); await stop(dataRoot) }
    const previous = previousState(dataRoot)
    mkdirSync(service, { recursive: true })
    atomic(join(service, 'state.json'), { detached: true, programRoot, dataRoot, log: join(service, 'platform.log'), ...previous, ...address!,
      pid: 0, birth: '', phase: 'stopped', nodeHeapMb, publicUrlExplicit: explicitPublicUrl })
    if (overrides.length && !flags.has('--save')) atomic(requestPath, overrides)
    else rmSync(requestPath, { force: true })
    rmSync(join(service, 'explicit-stop'), { force: true })
    try { systemctl(['reset-failed', autostartService]); systemctl(['start', autostartService]) }
    catch (error) { rmSync(requestPath, { force: true }); throw error }
    const state = await waitForService(dataRoot)
    console.log(`平台已启动（systemd）：${state.publicUrl ?? state.url}\nPID：${state.pid}\n日志：journalctl --user -u ${autostartService}`)
    return 0
  }
  const unlock = await lock(join(service, 'operation.lock'))
  try {
    let startup: Awaited<ReturnType<typeof checkStart>> | undefined
    if (command === 'restart') {
      try {
        startup = await checkStart(startArgs)
        console.log(preflightSummary(startup.checked, dataRoot))
      } catch (error) {
        throw new Error(`${error instanceof Error ? error.message : String(error)}；原平台进程已保留`)
      }
    }
    if (command === 'stop' || command === 'restart') await stop(dataRoot)
    if (command === 'stop') { writeFileSync(join(service, 'explicit-stop'), new Date().toISOString(), { mode: 0o600 }); console.log('平台已停止'); return 0 }
    const existing = managedState(dataRoot)
    if (existing) {
      if (existing.url !== address!.url) throw new Error(`平台已使用 ${existing.url} 启动；请用 restart 修改地址`)
      if ((existing.publicUrl ?? existing.url) !== address!.publicUrl) throw new Error('平台公开入口已变化；请用 restart 应用地址')
      if (explicitHeap && existing.nodeHeapMb !== nodeHeapMb) throw new Error('Node.js 堆上限需要重启生效；请用 restart --max-old-space-size 修改，原平台进程已保留')
      if (!ownsPort(existing.pid, existing.host, existing.port)) throw new Error(`平台进程仍在启动但尚未监听；请检查日志 ${existing.log}`)
      const phase = await httpPhase(existing.url)
      if (phase === 'unavailable') throw new Error(`平台进程仍在监听，但 HTTP 未就绪：${existing.url}；请检查日志 ${existing.log}`)
      console.log(`平台${phase === 'initializing' ? '等待初始化' : '已启动'}：${existing.publicUrl ?? existing.url}\nPID：${existing.pid}\n日志：${existing.log}`)
      if (phase === 'running') {
        await reportBusinessRuntimeImages(programRoot, dataRoot)
        await reportBusinessReadiness(programRoot, dataRoot)
      }
      return 0
    }
    const { checked, environment: launchEnvironment } = startup ?? await checkStart(startArgs)
    await reportBusinessRuntimeImages(programRoot, dataRoot)
    rmSync(join(service, 'explicit-stop'), { force: true })
    console.log(preflightSummary(checked, dataRoot))
    const accessPath = join(dataRoot, 'config/business-access.json')
    const before = existsSync(accessPath) ? readFileSync(accessPath, 'utf8') : undefined
    let saved: string | undefined
    // 数据尚未初始化时由浏览器引导建立配置，不能预先制造不完整数据根。
    if (existsSync(join(dataRoot, 'workspace.json'))) {
      const managementMode = explicitPublicUrl || address!.publicUrl !== address!.url ? 'explicit' : 'auto'
      initializeBusinessGateway(dataRoot, address!.publicUrl, address!.host, undefined, managementMode)
      rewritePlatformOwnedUrls(accessPath, before ? JSON.parse(before).gateway?.managementUrl : undefined, address!.publicUrl)
      rewritePlatformOwnedUrls(join(dataRoot, 'mcp/manager.json'), before ? JSON.parse(before).gateway?.managementUrl : undefined, address!.publicUrl)
      saved = readFileSync(accessPath, 'utf8')
    }
    const log = join(service, 'platform.log')
    const logOffset = existsSync(log) ? statSync(log).size : 0
    const foreground = flags.has('--foreground')
    const fd = foreground ? undefined : openSync(log, 'a', 0o600)
    const platformValues = Object.fromEntries(Object.entries(configuration).flatMap(([key, entry]) => entry.value === undefined ? [] : [[key, String(entry.value)]]))
    const child = spawn(python(), privateArgs(startArgs), { detached: true, stdio: foreground ? 'inherit' : ['ignore', fd!, fd!], env: { ...launchEnvironment, ...platformValues, ...nativeModelEnvironment(configuration, launchEnvironment), NODE_OPTIONS: platformNodeOptions(process.env.NODE_OPTIONS, nodeHeapMb) } })
    if (fd !== undefined) closeSync(fd)
    let failure: Error | undefined
    child.on('error', error => { failure = error })
    const exited = new Promise<number>(resolveExit => child.on('exit', (code, signal) => {
      const exit = { at: new Date().toISOString(), pid: child.pid, code, signal, owner: insideService(autostartService) ? 'systemd' : 'direct' }
      atomic(join(service, 'last-exit.json'), exit)
      console.error(`平台子进程退出：${JSON.stringify(exit)}`)
      resolveExit(code ?? (signal === 'SIGTERM' ? 143 : signal === 'SIGINT' ? 130 : 1))
    }))
    if (!child.pid) {
      if (saved && readFileSync(accessPath, 'utf8') === saved) {
        if (before === undefined) rmSync(accessPath); else writeFileSync(accessPath, before, { mode: 0o600 })
      }
      throw new Error('无法执行 Python 3.10+；平台未启动')
    }
    const state: State = { pid: child.pid, birth: processBirth(child.pid)!, programRoot, dataRoot, ...address!, publicUrlExplicit: explicitPublicUrl, log, phase: 'starting', detached: true, nodeHeapMb }
    atomic(join(service, 'state.json'), state)
    const forward = (signal: NodeJS.Signals) => { if (processBirth(state.pid) === state.birth) process.kill(-state.pid, signal) }
    const sigint = () => forward('SIGINT'), sigterm = () => forward('SIGTERM')
    process.on('SIGINT', sigint); process.on('SIGTERM', sigterm)
    try {
      const timeout = foreground ? 10 * 60_000 : 60_000
      const startedAt = Date.now()
      const deadline = startedAt + timeout
      let nextProgressAt = startedAt + 5_000
      console.log(`平台启动中：${address!.publicUrl ?? address!.url}\nPID：${state.pid}\n日志：${log}`)
      while (Date.now() < deadline) {
        if (failure || processBirth(state.pid) !== state.birth) {
          // /proc 可先于 Node 的 exit 回调观察到子进程退出，等退出码后再决定是否重试。
          const exitCode = failure ? undefined : await Promise.race([exited, delay(1000, undefined, { ref: false })])
          const detail = failure?.message || startupDiagnostic(log, logOffset)
          const message = `平台启动失败${detail ? `：\n${detail}` : ''}\n日志：${log}`
          if (exitCode === 78) throw new ConfigurationError(message)
          throw new Error(message)
        }
        if (ownsPort(state.pid, state.host, state.port)) {
          const phase = await httpPhase(state.url)
          if (phase !== 'unavailable') {
            state.phase = phase
            atomic(join(service, 'state.json'), state)
            console.log(`平台${state.phase === 'initializing' ? '等待初始化' : '已启动'}：${state.publicUrl ?? state.url}\nPID：${state.pid}\n日志：${log}`)
            if (state.phase === 'running') await reportBusinessReadiness(programRoot, dataRoot)
            unlock()
            if (foreground) return await exited
            child.unref()
            return 0
          }
        }
        if (!foreground && Date.now() >= nextProgressAt) {
          const elapsed = Math.floor((Date.now() - startedAt) / 1000)
          console.log(`平台仍在启动（已等待 ${elapsed} 秒）；日志：${log}`)
          nextProgressAt += 5_000
        }
        await delay(100)
      }
      const detail = startupDiagnostic(log, logOffset)
      throw new Error(`平台启动等待超过 ${foreground ? '10 分钟' : '60 秒'}${detail ? `；最近诊断：\n${detail}` : ''}\n日志：${log}`)
    } catch (error) {
      child.unref()
      if (saved && readFileSync(accessPath, 'utf8') === saved && processBirth(state.pid) !== state.birth) {
        if (before === undefined) rmSync(accessPath); else writeFileSync(accessPath, before, { mode: 0o600 })
      }
      throw error
    } finally { process.off('SIGINT', sigint); process.off('SIGTERM', sigterm) }
  } finally { unlock() }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().then(code => { process.exitCode = code }).catch(error => { console.error(`dsh-platform: ${error.message}`); process.exitCode = error.exitCode ?? 1 })
}
