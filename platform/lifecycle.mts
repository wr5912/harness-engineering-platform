import { execFile, spawn, spawnSync, type ExecFileException } from 'node:child_process'
import { closeSync, existsSync, lstatSync, mkdirSync, openSync, readFileSync, readSync, readdirSync, readlinkSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { networkInterfaces } from 'node:os'
import { delimiter, dirname, isAbsolute, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { isIP } from 'node:net'
import { setTimeout as delay } from 'node:timers/promises'
import { promisify } from 'node:util'
import { appliedPlatform, businessAgentsRoot, defaultAssetRoot, workspaceIdentity } from './plugin/src/workspace.ts'
import {
  ownsLocalAddress, platformAddressArgs, platformBasePath, platformEntryProjectionPath, platformHttpPhase,
  processBirth, validatePlatformEntryUrl,
} from './plugin/src/platform-entry.ts'
import { publishPlatformEntry, writePlatformServiceRecord } from './service-records.mts'
import { managerHome } from './manager-home.mts'
import { EnvironmentError, ensurePlatformEnvironment, loadEnvironment, platformEnvPath, setEnvironment } from './env/config.mts'
import { DEFAULT_HEAP_MB, DEFAULT_PLATFORM_PORT } from './env/schema.mts'
import { nativeModelEnvironment, withoutPlatformInjectedModelCredential } from './env/model-credential.mts'
import { defaultProgramRoot, userHome, workspaceLocalPath } from './paths.mts'
import { verifyPlatformWorkspace } from './workspace-roots.mts'

const programRoot = defaultProgramRoot()
const execute = promisify(execFile)
const legacyAutostartService = 'harness-engineering-platform.service'
const autostartMarker = '# Managed by harness-engineering-platform dsh-platform autostart.'
const defaultReadyTimeoutMs = 60_000
type State = { pid: number; birth: string; programRoot: string; dataRoot: string; url: string; publicUrl?: string; publicUrlExplicit?: boolean; host: string; port: number; log: string; phase: string; detached: boolean; nodeHeapMb?: number }
const json = (path: string) => JSON.parse(readFileSync(path, 'utf8'))

type RuntimeImageReadiness = import('./deploy/runtime-image.mts').RuntimeImageReadiness

async function readInstanceRuntime(dataRoot: string): Promise<RuntimeImageReadiness> {
  try {
    const { runtimeImageReadiness } = await import('./deploy/runtime-image.mts')
    return await runtimeImageReadiness(programRoot, dataRoot, AbortSignal.timeout(5000))
  } catch {
    return { state: 'unavailable', message: '暂时无法检查托管实例镜像，请稍后用 status 重试。' }
  }
}

function instanceRuntimeSummary(result: RuntimeImageReadiness): string {
  const labels = { ready: '已就绪', warning: '请核对镜像', missing: '未准备', unavailable: '暂时无法检查' }
  const reference = result.reference ? `（${result.reference}）` : ''
  return `托管实例镜像：${result.message ?? labels[result.state]}${reference}`
}

async function reportPreparedRuntime(status: number, flags: ReadonlySet<string>, dataRoot: string): Promise<number> {
  if (status !== 0 || flags.has('--build-only') || flags.has('--use-prebuilt')) return status
  const runtime = await readInstanceRuntime(dataRoot)
  const nextStep = runtime.state === 'missing'
    ? ' 在程序仓运行 ./platform/hep image build --runtime-role managed，或在实例页面导入已有镜像，然后设为默认。'
    : ''
  console.log(instanceRuntimeSummary(runtime) + nextStep)
  return status
}

async function reportBusinessDiagnostics(dataRoot: string, mode: 'images' | 'entries' | 'all') {
  try {
    const diagnostics = await import('./business-readiness.mts')
    if (mode !== 'entries') await diagnostics.reportBusinessRuntimeImages(programRoot, dataRoot)
    if (mode !== 'images') await diagnostics.reportBusinessReadiness(programRoot, dataRoot)
  } catch { console.error('平台已启动，业务诊断模块暂不可用') }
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
export async function nativePlatformRuntimeEnvironment(root: string, source: NodeJS.ProcessEnv = process.env,
  initializing: boolean | (() => Promise<boolean>) = false): Promise<NodeJS.ProcessEnv> {
  const environment = platformRuntimeEnvironment(source)
  const { lockedPnpmVersion, preparedNativePnpm } = await import('./build-env.mts')
  const nativePnpm = preparedNativePnpm(root, environment)
  if (!nativePnpm) {
    if (typeof initializing === 'function' ? await initializing() : initializing) return environment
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

function launchedDataExtensionGeneration(pid: number): string | undefined {
  try {
    return readFileSync(`/proc/${pid}/environ`, 'utf8').match(/(?:^|\0)HARNESS_DATA_EXTENSION_GENERATION=([a-f0-9]{64})(?:\0|$)/)?.[1]
  } catch { return undefined }
}
function previousState(dataRoot: string): State | undefined {
  try {
    const stored = json(workspaceLocalPath(dataRoot, 'platform-service', 'state.json')) as State
    if (stored.programRoot === programRoot && stored.dataRoot === resolve(dataRoot)) return stored
  } catch { /* 首次启动没有历史记录。 */ }
}
function startupScratch(dataRoot: string) {
  let directory = realpathSync(dataRoot)
  for (const part of ['.tmp', 'work', 'operation-platform-start']) {
    directory = join(directory, part)
    try { mkdirSync(directory, { mode: 0o700 }) }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error }
    if (!lstatSync(directory).isDirectory() || realpathSync(directory) !== directory) {
      throw new ConfigurationError('启动暂存路径须为数据仓 .tmp 下的实体目录')
    }
  }
  return directory
}

export { processBirth } from './plugin/src/platform-entry.ts'

function recordPlatformReadiness(state: State, phase: 'running' | 'initializing') {
  if (phase === 'running') publishPlatformEntry(state.dataRoot, state.publicUrl ?? state.url)
  state.phase = phase
  writePlatformServiceRecord(state.dataRoot, workspaceLocalPath(state.dataRoot, 'platform-service', 'state.json'), state)
}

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

function validateReadyTimeout(timeoutMs: number) {
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0) throw new Error('--ready-timeout-ms 必须是正整数，单位毫秒')
}

function remainingReadyTime(deadline: number, max = 1000): number {
  return Math.max(0, Math.min(max, Math.ceil(deadline - performance.now())))
}

function routeSourceIPv4(): string | undefined {
  const route = spawnSync('ip', ['-j', '-4', 'route', 'get', '1.1.1.1'], { encoding: 'utf8', timeout: 5000 })
  if (route.status !== 0) return undefined
  try {
    const source = JSON.parse(route.stdout)[0]?.prefsrc
    if (typeof source === 'string' && isIP(source) === 4 && ownsLocalAddress(source)) return source
  } catch { return undefined }
}

export function automaticPublicIPv4(
  interfaces = networkInterfaces(),
  routeSource = routeSourceIPv4(),
): string | undefined {
  const addresses = [...new Set(Object.values(interfaces).flatMap(items =>
    (items ?? []).filter(item => item.family === 'IPv4' && !item.internal).map(item => item.address)))]
  if (routeSource && !routeSource.startsWith('127.')) return routeSource
  if (addresses.length === 1) return addresses[0]
}

export function launchAddress(dataRoot: string, host?: string, port?: string, publicUrl?: string): { host: string; port: number; url: string; publicUrl: string } {
  host ??= automaticPublicIPv4()
  if (!host) throw new Error('无法确定本机 IPv4，请指定 --host')
  if (isIP(host) !== 4 || host === '255.255.255.255' || Number(host.split('.')[0]) >= 224) throw new Error('--host 必须是 IPv4 地址')
  if (host !== '0.0.0.0' && !ownsLocalAddress(host)) throw new Error(`监听地址 ${host} 不属于本机；请用 --host 指定本机地址`)
  const number = Number(port ?? DEFAULT_PLATFORM_PORT)
  if (!Number.isInteger(number) || number < 1 || number > 65535) throw new Error('--port 必须是 1 至 65535 的整数')
  const base = platformBasePath(dataRoot)
  const wildcard = host === '0.0.0.0'
  const url = `http://${wildcard ? '127.0.0.1' : host}:${number}${base}`
  if (!publicUrl) {
    const advertised = wildcard ? automaticPublicIPv4() : host
    if (!advertised) throw new Error('无法确定对外发布的本机 IPv4，请指定 --public-url')
    publicUrl = `http://${advertised}:${number}${base}`
  }
  return { host, port: number, url, publicUrl: validatePlatformEntryUrl(dataRoot, publicUrl) }
}

export function platformAddressFromEnvironment(dataRoot: string, configuration: ReturnType<typeof loadEnvironment>) {
  return launchAddress(dataRoot, configuration.HEP_PLATFORM_HOST?.value as string | undefined,
    configuration.HEP_PLATFORM_PORT?.value?.toString(), configuration.HEP_PLATFORM_PUBLIC_URL?.value as string | undefined)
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
async function runStartPreflight(args: string[]): Promise<string> {
  try {
    const { stdout } = await execute(python(), privateArgs([...args, '--dry-run']), { encoding: 'utf8' })
    return stdout.trim()
  } catch (error) {
    const failure = error as ExecFileException & { stdout?: string; stderr?: string }
    if (typeof failure.code !== 'number' && !failure.signal) throw new Error(`无法执行启动预检：${failure.message}`)
    const output = stripLauncherPrefix(`${failure.stderr ?? ''}${failure.stdout ?? ''}`).trim()
    throw new ConfigurationError(output || '启动预检未通过')
  }
}
async function checkStart(args: string[]) {
  const preflight = runStartPreflight(args).then(checked => ({ checked, initializing: JSON.parse(checked).mode === 'initialization' }))
  const runtime = nativePlatformRuntimeEnvironment(programRoot, process.env, async () => (await preflight).initializing)
  // 两项都只读，启动和停止旧进程须等两项完成。Python 预检错误优先返回。
  const [application, environment] = await Promise.allSettled([preflight, runtime])
  if (application.status === 'rejected') throw application.reason
  if (environment.status === 'rejected') throw environment.reason
  return { checked: application.value.checked, environment: environment.value }
}
class ReadyTimeoutError extends Error { code = 'ETIMEDOUT'; exitCode = 124 }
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
function probe(command: string, args: string[], timeout?: number) {
  const result = spawnSync(command, args, { encoding: 'utf8', env: commandEnvironment(command, args), timeout })
  if (result.error) return { available: false, status: undefined, output: result.error.message, timedOut: (result.error as NodeJS.ErrnoException).code === 'ETIMEDOUT' }
  return { available: true, status: result.status, output: `${result.stdout ?? ''}${result.stderr ?? ''}`.trim(), timedOut: false }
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
async function lock(assetRoot: string, directory: string): Promise<() => void> {
  mkdirSync(dirname(directory), { recursive: true })
  for (let attempt = 0; attempt < 600; attempt++) {
    try {
      mkdirSync(directory)
      try { writePlatformServiceRecord(assetRoot, join(directory, 'owner.json'), { pid: process.pid, birth: processBirth(process.pid) }) }
      catch (error) { rmSync(directory, { recursive: true, force: true }); throw error }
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
function acceptsHttpPhase(phase: Awaited<ReturnType<typeof platformHttpPhase>>, full: boolean): phase is 'running' | 'initializing' {
  return phase === 'running' || !full && phase === 'initializing'
}

async function waitForService(dataRoot: string, timeoutMs = defaultReadyTimeoutMs, full = false): Promise<State> {
  const autostartService = selectedAutostartService(dataRoot)
  const systemdLogs = `journalctl --user -u ${autostartService}`
  const deadline = performance.now() + timeoutMs
  while (remainingReadyTime(deadline)) {
    const state = managedState(dataRoot)
    if (state && (full || state.phase !== 'starting') && ownsPort(state.pid, state.host, state.port)) {
      const phase = await platformHttpPhase(state.url, remainingReadyTime(deadline))
      if (acceptsHttpPhase(phase, full) && processBirth(state.pid) === state.birth) return full ? { ...state, phase } : state
    }
    const remaining = remainingReadyTime(deadline)
    if (!remaining) break
    if (!full) {
      if (probe('systemctl', ['--user', 'is-failed', autostartService]).status === 0) break
    } else {
      // Type=simple 的 start 成功不代表服务就绪，崩溃也可能立即进入自动重启而不是 failed。
      const unit = probe('systemctl', ['--user', 'show', '-p', 'ActiveState', '-p', 'SubState', '-p', 'Result', autostartService], remaining)
      if (!unit.timedOut) {
        if (!unit.available || unit.status !== 0) throw new Error(`无法核对 systemd 平台启动状态；请运行 ${systemdLogs}`)
        const fields = Object.fromEntries(unit.output.split('\n').map(line => line.split('=', 2)))
        if (['failed', 'inactive'].includes(fields.ActiveState) || fields.SubState?.startsWith('auto-restart')) {
          throw new Error(`systemd 平台启动失败（${fields.ActiveState}/${fields.SubState}，Result=${fields.Result ?? 'unknown'}）；请运行 ${systemdLogs}`)
        }
      }
    }
    await delay(remainingReadyTime(deadline, 200))
  }
  if (!full) throw new Error(`systemd 平台未在 60 秒内就绪；请运行 ${systemdLogs} 查看实际启动错误`)
  throw new ReadyTimeoutError(`systemd 平台未在 ${timeoutMs} 毫秒内就绪；请运行 ${systemdLogs} 查看启动状态`)
}

async function waitForExistingProcess(state: State, timeoutMs: number) {
  const deadline = performance.now() + timeoutMs
  while (remainingReadyTime(deadline)) {
    if (processBirth(state.pid) !== state.birth) throw new Error(`平台启动失败：原受管进程已退出；日志：${state.log}`)
    if (ownsPort(state.pid, state.host, state.port) && await platformHttpPhase(state.url, remainingReadyTime(deadline)) === 'running'
      && processBirth(state.pid) === state.birth) return
    await delay(remainingReadyTime(deadline, 100))
  }
  if (processBirth(state.pid) !== state.birth) throw new Error(`平台启动失败：原受管进程已退出；日志：${state.log}`)
  throw new ReadyTimeoutError(`平台 HTTP 就绪等待超过 ${timeoutMs} 毫秒；日志：${state.log}`)
}

async function stop(dataRoot: string) {
  const state = managedState(dataRoot)
  const projection = platformEntryProjectionPath(dataRoot)
  if (!state) { rmSync(projection, { force: true }); return }
  try { process.kill(state.detached ? -state.pid : state.pid, 'SIGTERM') }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error }
  for (let n = 0; n < 300; n++) {
    if (processBirth(state.pid) !== state.birth) { rmSync(projection, { force: true }); return }
    await delay(100)
  }
  throw new Error(`平台 PID ${state.pid} 未在 30 秒内退出；请检查日志 ${state.log}，未强制终止`)
}

/** 恢复更新前已验证的运行命令；旧制品可能与当前源码的缓存路径不同，不能重新渲染Profile。 */
export async function restoreManagedProcess(original: State, command: string[], environment: NodeJS.ProcessEnv, timeoutMs?: number): Promise<State> {
  const timeout = timeoutMs === undefined ? defaultReadyTimeoutMs : timeoutMs
  validateReadyTimeout(timeout)
  if (!original.detached || !isAbsolute(command[0] ?? '') || command[command.indexOf('--profile') + 1] !== 'harness-platform'
    || command[command.indexOf('--patch') + 1] !== join(managerHome(original.dataRoot, environment), 'profiles/harness-platform/harness-platform.patch.yml')
    || environment.HARNESS_PROGRAM_ROOT !== original.programRoot || environment.HARNESS_ASSET_ROOT !== original.dataRoot
    || environment.DSH_HOME !== managerHome(original.dataRoot, environment) || !isAbsolute(environment.HOME ?? '')) throw new Error('原平台启动身份不完整，未执行恢复')
  const autostartService = selectedAutostartService(original.dataRoot)
  if (serviceOwner(original.dataRoot) && !insideService(autostartService)) {
    writePlatformServiceRecord(original.dataRoot, workspaceLocalPath(original.dataRoot, 'platform-service', 'state.json'), original)
    systemctl(['reset-failed', autostartService]); systemctl(['start', autostartService])
    return waitForService(original.dataRoot, timeout, timeoutMs !== undefined)
  }
  const service = workspaceLocalPath(original.dataRoot, 'platform-service'), unlock = await lock(original.dataRoot, join(service, 'operation.lock'))
  try {
    if (managedState(original.dataRoot, original.programRoot)) throw new Error('平台已有受管进程，未覆盖恢复')
    const fd = openSync(original.log, 'a', 0o600)
    const child = spawn(command[0], command.slice(1), { cwd: original.dataRoot, env: environment, detached: true, stdio: ['ignore', fd, fd] })
    closeSync(fd)
    let failure: Error | undefined
    child.on('error', error => { failure = error })
    const birth = child.pid && processBirth(child.pid)
    if (!child.pid || !birth) throw new Error(`原平台命令无法启动，恢复未确认；日志：${original.log}`)
    const state = { ...original, pid: child.pid, birth, phase: 'starting' }
    writePlatformServiceRecord(original.dataRoot, join(service, 'state.json'), state)
    const checkProcess = () => {
      if (failure || processBirth(state.pid) !== state.birth) throw new Error(`原平台启动失败；日志：${state.log}`)
    }
    try {
      const deadline = performance.now() + timeout
      while (remainingReadyTime(deadline)) {
        checkProcess()
        if (ownsPort(state.pid, state.host, state.port) && await platformHttpPhase(state.url, remainingReadyTime(deadline)) === 'running') {
          checkProcess()
          recordPlatformReadiness(state, 'running')
          return state
        }
        await delay(remainingReadyTime(deadline, 100))
      }
      checkProcess()
      if (timeoutMs === undefined) throw new Error(`原平台恢复等待超过60秒；日志：${state.log}`)
      throw new ReadyTimeoutError(`原平台恢复等待超过 ${timeoutMs} 毫秒；日志：${state.log}`)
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
  --port 端口                  监听端口，缺省为 ${DEFAULT_PLATFORM_PORT}
  --public-url URL             对外访问地址，缺省按监听地址和站点基址确定
  --foreground                 前台运行，供 systemd 等进程管理器使用
  --max-old-space-size MiB      Node.js 老生代堆上限，首次默认 8192 MiB（8 GiB）
                               重启、再次启动和更新沿用上次设置；需改值时使用 restart
  --set KEY=value              临时覆盖已登记的配置键，可重复使用
  --save                       将本次显式覆盖存入 hep-platform.env
  --ready-timeout-ms 毫秒       仅 start：等待完整 HTTP 就绪，不将初始化引导视为就绪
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
  const values: Record<string, string> = {}
  const allowed: Record<string, string[]> = { prepare: ['--offline', '--build-only', '--business-only', '--use-prebuilt'], start: ['--recover', '--dry-run', '--ready-timeout-ms', ...launchFlags], restart: launchFlags, stop: [], status: ['--json'] }
  if (!allowed[command] && command !== 'autostart') throw new Error(`未知命令：${command}`)
  for (let n = 0; command !== 'autostart' && n < rest.length; n++) {
    const key = rest[n]
    if (!allowed[command].includes(key) || (key !== '--set' && flags.has(key))) throw new Error(`不支持或重复的选项：${key}`)
    flags.add(key)
    if (key === '--set' || aliases[key] || key === '--ready-timeout-ms') {
      if (!rest[n + 1] || rest[n + 1].startsWith('--')) throw new Error(`${key} 需要值`)
      const value = rest[++n]
      if (key === '--ready-timeout-ms') values[key] = value
      else overrides.push(key === '--set' ? value : `${aliases[key]}=${value}`)
    }
  }
  if (flags.has('--save') && (!overrides.length || flags.has('--dry-run'))) throw new ConfigurationError('--save 需要显式启动覆盖，并且不能与 --dry-run 一起使用')
  let configuration: ReturnType<typeof loadEnvironment> = {}
  try { configuration = loadEnvironment({ root: programRoot, overrides }) }
  catch (error) {
    if (!['stop', 'status'].includes(command) || !(error instanceof EnvironmentError)) throw new ConfigurationError((error as Error).message)
  }
  const dataRoot = String(configuration.HEP_DATA_ROOT?.value ?? defaultAssetRoot())
  let workspaceLayout: ReturnType<typeof verifyPlatformWorkspace>
  if (['start', 'restart'].includes(command) || command === 'prepare' && !flags.has('--build-only')) {
    try { workspaceLayout = verifyPlatformWorkspace(programRoot, dataRoot, () => managerHome(dataRoot)) }
    catch (error) { throw new ConfigurationError((error as Error).message) }
  }
  process.env.HARNESS_PROGRAM_ROOT = programRoot
  process.env.HARNESS_ASSET_ROOT = dataRoot
  process.env.HEP_DATA_ROOT = dataRoot
  const autostartService = selectedAutostartService(dataRoot)
  const service = workspaceLocalPath(dataRoot, 'platform-service')
  const requestPath = join(dataRoot, '.tmp/work/operation-platform-start/next-start-env.json')
  const recover = flags.has('--recover')
  if (recover) {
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
  const readyTimeoutMs = flags.has('--ready-timeout-ms') ? Number(values['--ready-timeout-ms']) : undefined
  if (readyTimeoutMs !== undefined) validateReadyTimeout(readyTimeoutMs)
  if (command === 'prepare') {
    const offline = flags.has('--offline') || process.env.HEP_OFFLINE === '1'
    const businessOnly = flags.has('--business-only')
    if (businessOnly && (flags.has('--build-only') || flags.has('--use-prebuilt'))) {
      throw new ConfigurationError('--business-only 不能与其他准备模式一起使用')
    }
    const args = ['prepare', ...(offline ? ['--offline'] : []), ...['--build-only', '--use-prebuilt'].filter(flag => flags.has(flag))]
    let env = process.env
    if (!flags.has('--build-only')) {
      const usingInstalledExtensions = flags.has('--use-prebuilt') && Boolean(appliedPlatform(dataRoot))
      if ((businessOnly || !usingInstalledExtensions) && existsSync(join(businessAgentsRoot(dataRoot), 'agents'))) {
        const { preparePlatformBusinessBuilds } = await import('./deploy/business-build.mts')
        await preparePlatformBusinessBuilds(dataRoot, {
          onProgress: ({ message }) => console.error(message),
        }, { offline, verifyOnly: flags.has('--use-prebuilt'), workingTree: true })
      }
      if (businessOnly) return 0
      const { preparedNativePnpm, prepareNativePnpm } = await import('./build-env.mts')
      const nativePnpm = preparedNativePnpm(programRoot) ?? await prepareNativePnpm(programRoot, { ...process.env, ...(offline ? { HEP_OFFLINE: '1' } : {}) })
      if (!env.HEP_PNPM) env = { ...env, HEP_PNPM: nativePnpm }
      args.push('--native-pnpm', nativePnpm)
    }
    const result = spawnSync(python(), privateArgs(args), { stdio: 'inherit', env })
    if (result.error) throw new Error('无法执行 Python 3.10+；请检查 HARNESS_PYTHON')
    return reportPreparedRuntime(result.status ?? 1, flags, dataRoot)
  }
  if (command === 'status') {
    const instanceRuntimeCheck = readInstanceRuntime(dataRoot)
    const state = managedState(dataRoot)
    let status = state ? 'starting' : 'stopped'
    if (state && ownsPort(state.pid, state.host, state.port)) status = await platformHttpPhase(state.url)
    const owner = serviceOwner(dataRoot) ? 'systemd' : 'direct'
    const logSource = owner === 'systemd' ? `journalctl --user -u ${autostartService}` : state?.log
    const runtimeNodeHeapMb = state ? processHeapMb(state.pid) : undefined
    const dataExtensionGeneration = state ? launchedDataExtensionGeneration(state.pid) : undefined
    const databaseUrlFile = configuration.HEP_DATABASE_URL_FILE?.value
    let database
    if (typeof databaseUrlFile === 'string') {
      try { database = await (await import('./store/store.mts')).inspectStore(databaseUrlFile) }
      catch { database = { state: 'configuration_error' } }
    }
    const lastExitFile = join(service, 'last-exit.json')
    const lastExit = existsSync(lastExitFile) ? json(lastExitFile) : undefined
    const instanceRuntime = await instanceRuntimeCheck
    if (flags.has('--json')) {
      console.log(JSON.stringify({ status, ...state, runtimeNodeHeapMb, dataExtensionGeneration, owner, logSource, lastExit, database, instance_runtime: instanceRuntime }, null, 2))
    } else {
      const lines = [status + (state ? ' ' + (state.publicUrl ?? state.url) : '')]
      if (state) {
        const configuredHeap = state.nodeHeapMb === undefined ? '未知（旧启动记录）' : `${state.nodeHeapMb} MiB`
        const runtimeHeap = runtimeNodeHeapMb === undefined ? '未知（未读取到显式参数）' : `${runtimeNodeHeapMb} MiB`
        lines.push('PID：' + state.pid, '堆启动配置：' + configuredHeap, '运行进程堆参数：' + runtimeHeap, '日志：' + logSource)
      }
      if (database) lines.push('数据库：' + database.state + (database.state === 'schema_mismatch' ? '（运行 hep db migrate）' : ''))
      lines.push(instanceRuntimeSummary(instanceRuntime))
      console.log(lines.join('\n'))
    }
    return 0
  }
  const defined = (key: string) => configuration[key]?.source?.layer !== 'schema' ? configuration[key]?.value : undefined
  const previous = previousState(dataRoot)
  let address: ReturnType<typeof launchAddress> | undefined
  if (command !== 'stop') {
    try { address = platformAddressFromEnvironment(dataRoot, configuration) }
    catch (error) { throw new ConfigurationError((error as Error).message) }
  }
  const nodeHeapMb = Number(defined('HEP_PLATFORM_HEAP_MB') ?? previous?.nodeHeapMb ?? DEFAULT_HEAP_MB)
  if (!Number.isSafeInteger(nodeHeapMb) || nodeHeapMb <= 0) throw new Error('--max-old-space-size 必须是正整数，单位 MiB（8 GiB = 8192 MiB）')
  const explicitPublicUrl = defined('HEP_PLATFORM_PUBLIC_URL') !== undefined
  const explicitHeap = defined('HEP_PLATFORM_HEAP_MB') !== undefined
  const startArgs = address ? ['start', ...(recover ? ['--applied'] : []), ...platformAddressArgs(address)] : []
  if (flags.has('--dry-run')) {
    const { checked } = await checkStart(startArgs)
    console.log(JSON.stringify({ ...JSON.parse(checked), node_heap_mb: nodeHeapMb, workspace_layout: workspaceLayout }, null, 2))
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
      if (readyTimeoutMs !== undefined) await waitForExistingProcess(existing, readyTimeoutMs)
      else if (!ownsPort(existing.pid, existing.host, existing.port) || await platformHttpPhase(existing.url) === 'unavailable') throw new Error(`平台进程仍在运行但 HTTP 未就绪：${existing.url}；请检查日志 ${existing.log}`)
      await reportBusinessDiagnostics(dataRoot, 'images')
      console.log(`平台已启动：${existing.publicUrl ?? existing.url}\nPID：${existing.pid}`)
      return 0
    }
    if (command === 'restart') { systemctl(['stop', autostartService]); await stop(dataRoot) }
    mkdirSync(service, { recursive: true })
    if (overrides.length && !flags.has('--save')) writePlatformServiceRecord(dataRoot, join(startupScratch(dataRoot), 'next-start-env.json'), overrides)
    else rmSync(requestPath, { force: true })
    rmSync(join(service, 'explicit-stop'), { force: true })
    try { systemctl(['reset-failed', autostartService]); systemctl(['start', autostartService]) }
    catch (error) { rmSync(requestPath, { force: true }); throw error }
    const state = await waitForService(dataRoot, readyTimeoutMs, readyTimeoutMs !== undefined)
    console.log(`平台已启动（systemd）：${state.publicUrl ?? state.url}\nPID：${state.pid}\n日志：journalctl --user -u ${autostartService}`)
    return 0
  }
  const unlock = await lock(dataRoot, join(service, 'operation.lock'))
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
      let phase: Awaited<ReturnType<typeof platformHttpPhase>> = 'running'
      if (readyTimeoutMs !== undefined) await waitForExistingProcess(existing, readyTimeoutMs)
      else {
        if (!ownsPort(existing.pid, existing.host, existing.port)) throw new Error(`平台进程仍在启动但尚未监听；请检查日志 ${existing.log}`)
        phase = await platformHttpPhase(existing.url)
        if (phase === 'unavailable') throw new Error(`平台进程仍在监听，但 HTTP 未就绪：${existing.url}；请检查日志 ${existing.log}`)
      }
      if (existing.phase === 'starting' || existing.phase === 'initializing' && phase === 'running') recordPlatformReadiness(existing, phase)
      console.log(`平台${phase === 'initializing' ? '等待初始化' : '已启动'}：${existing.publicUrl ?? existing.url}\nPID：${existing.pid}\n日志：${existing.log}`)
      if (phase === 'running') await reportBusinessDiagnostics(dataRoot, 'all')
      return 0
    }
    // systemd 恢复直接执行已应用制品的启动校验，避免先用同一参数再跑一次 Python 预检。
    const launch = startup ?? (recover
      ? { environment: await nativePlatformRuntimeEnvironment(programRoot), checked: undefined }
      : await checkStart(startArgs))
    rmSync(join(service, 'explicit-stop'), { force: true })
    if (launch.checked) console.log(preflightSummary(launch.checked, dataRoot))
    rmSync(platformEntryProjectionPath(dataRoot), { force: true })
    const log = join(service, 'platform.log')
    const logOffset = existsSync(log) ? statSync(log).size : 0
    const foreground = flags.has('--foreground')
    const fd = foreground ? undefined : openSync(log, 'a', 0o600)
    const platformValues = Object.fromEntries(Object.entries(configuration).flatMap(([key, entry]) => entry.value === undefined ? [] : [[key, String(entry.value)]]))
    const child = spawn(python(), privateArgs(startArgs), { detached: true, stdio: foreground ? 'inherit' : ['ignore', fd!, fd!], env: {
      ...launch.environment, ...platformValues, ...nativeModelEnvironment(configuration, launch.environment),
      NODE_OPTIONS: platformNodeOptions(process.env.NODE_OPTIONS, nodeHeapMb),
    } })
    if (fd !== undefined) closeSync(fd)
    let failure: Error | undefined
    child.on('error', error => { failure = error })
    const exited = new Promise<number>(resolveExit => child.on('exit', (code, signal) => {
      const exit = { at: new Date().toISOString(), pid: child.pid, code, signal, owner: insideService(autostartService) ? 'systemd' : 'direct' }
      writePlatformServiceRecord(dataRoot, join(service, 'last-exit.json'), exit)
      console.error(`平台子进程退出：${JSON.stringify(exit)}`)
      resolveExit(code ?? (signal === 'SIGTERM' ? 143 : signal === 'SIGINT' ? 130 : 1))
    }))
    async function failStart(): Promise<never> {
      // /proc 可先于 Node 的 exit 回调观察到子进程退出。
      const exitCode = failure ? undefined : await Promise.race([exited, delay(1000, undefined, { ref: false })])
      const detail = failure?.message || startupDiagnostic(log, logOffset)
      const message = `平台启动失败${detail ? `：\n${detail}` : ''}\n日志：${log}`
      if (exitCode === 78) throw new ConfigurationError(message)
      throw new Error(message)
    }
    if (!child.pid) throw new Error('无法执行 Python 3.10+；平台未启动')
    const birth = child.pid && processBirth(child.pid)
    if (!birth) return await failStart()
    const state: State = { pid: child.pid, birth, programRoot, dataRoot, ...address!, publicUrlExplicit: explicitPublicUrl, log, phase: 'starting', detached: true, nodeHeapMb }
    writePlatformServiceRecord(dataRoot, join(service, 'state.json'), state)
    const forward = (signal: NodeJS.Signals) => { if (processBirth(state.pid) === state.birth) process.kill(-state.pid, signal) }
    const sigint = () => forward('SIGINT'), sigterm = () => forward('SIGTERM')
    process.on('SIGINT', sigint); process.on('SIGTERM', sigterm)
    const checkProcess = async () => {
      if (failure || processBirth(state.pid) !== state.birth) await failStart()
    }
    try {
      const timeout = readyTimeoutMs ?? (foreground ? 10 * 60_000 : defaultReadyTimeoutMs)
      const startedAt = performance.now()
      const deadline = startedAt + timeout
      let nextProgressAt = startedAt + 5_000
      console.log(`平台启动中：${address!.publicUrl ?? address!.url}\nPID：${state.pid}\n日志：${log}`)
      while (remainingReadyTime(deadline)) {
        await checkProcess()
        if (ownsPort(state.pid, state.host, state.port)) {
          const phase = await platformHttpPhase(state.url, remainingReadyTime(deadline))
          if (acceptsHttpPhase(phase, readyTimeoutMs !== undefined)) {
            await checkProcess()
            recordPlatformReadiness(state, phase)
            console.log(`平台${state.phase === 'initializing' ? '等待初始化' : '已启动'}：${state.publicUrl ?? state.url}\nPID：${state.pid}\n日志：${log}`)
            unlock()
            if (state.phase === 'running') await reportBusinessDiagnostics(dataRoot, 'entries')
            if (foreground) return await exited
            child.unref()
            return 0
          }
        }
        if (!foreground && performance.now() >= nextProgressAt) {
          const elapsed = Math.floor((performance.now() - startedAt) / 1000)
          console.log(`平台仍在启动（已等待 ${elapsed} 秒）；日志：${log}`)
          nextProgressAt += 5_000
        }
        await delay(remainingReadyTime(deadline, 100))
      }
      await checkProcess()
      const detail = startupDiagnostic(log, logOffset)
      const duration = readyTimeoutMs === undefined ? (foreground ? '10 分钟' : '60 秒') : `${readyTimeoutMs} 毫秒`
      const message = `平台启动等待超过 ${duration}${detail ? `；最近诊断：\n${detail}` : ''}\n日志：${log}`
      throw readyTimeoutMs === undefined ? new Error(message) : new ReadyTimeoutError(message)
    } catch (error) {
      child.unref()
      throw error
    } finally { process.off('SIGINT', sigint); process.off('SIGTERM', sigterm) }
  } finally { unlock() }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().then(code => { process.exitCode = code }).catch(error => { console.error(`dsh-platform: ${error.message}`); process.exitCode = error.exitCode ?? 1 })
}
