import { execFile, spawn, spawnSync, type ExecFileException } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { closeSync, constants, existsSync, mkdirSync, openSync, readFileSync, readlinkSync, realpathSync, rmSync, statSync } from 'node:fs'
import { networkInterfaces } from 'node:os'
import { delimiter, dirname, isAbsolute, join, resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { promisify } from 'node:util'
import { ownsLocalAddress, platformAddressArgs, platformBasePath, platformEntryProjectionPath, processBirth, publishPlatformEntry, validatePlatformEntryUrl, writePlatformServiceRecord } from '../../host/hep-context/contracts/platform-entry.ts'
import { appliedPlatform, businessAgentsRoot } from '../../host/hep-context/contracts/workspace.ts'
import { managerHome } from '../../host/hep-context/contracts/manager-home.ts'
import { EnvironmentError, loadEnvironment, requireInstalledPostgresConfiguration, setEnvironment } from '../../host/hep-context/contracts/environment.ts'
import { DEFAULT_HEAP_MB, DEFAULT_PLATFORM_PORT } from '../../host/hep-context/contracts/environment-schema.ts'
import { nativeModelEnvironment, withoutPlatformInjectedModelCredential } from '../../host/hep-context/contracts/model-credential.ts'
import { isListenIPv4, routeSourceIPv4 } from '../../host/hep-context/contracts/listen-address.ts'
import { defaultAssetRoot, defaultProgramRoot, workspaceLocalPath, workspaceScratchDirectory } from '../../host/hep-context/contracts/paths.ts'
import { checkSourceWorkspaceDataRoot, lockSourceWorkspaceLayout, sourceWorkspaceRoot } from './workspace-layout-lock.mts'
import { managedSourcePlatformState, pendingSourceBootstrap, platformReadyState, sourceBootstrapHandoff, sourceBootstrapServicePath,
  sourceDataRoot, sourcePlatformServiceDataRoot } from './bootstrap/source-layout.mts'

import { tryConfigLock } from '../../host/hep-context/contracts/config-lock.ts'
import { ensurePublicationParent } from '../../host/hep-context/contracts/migration-file.ts'
import { assertNoPendingPlatformSwitch, assertPlatformLaunchReady } from './platform-update-receipt.mts'
import { hasPlatformInstallation, requireInstalledPlatformGeneration } from '../../host/hep-context/contracts/installed-workspace-identity.ts'
import { defaultReadyTimeoutMs, existingHttpPhase, formatPlatformStatus, httpPhase, platformStartPreflightTimeoutMs, preflightSummary, printReady, ReadyTimeoutError, remainingReadyTime, startupDiagnostic,
  stripLauncherPrefix, waitForDirectHttp, waitForPlatformHttp, waitForPlatformModules } from './platform-readiness.mts'

import { managedState, ownsPort, stopPlatformProcess, type PlatformServiceState as State } from './platform-service-state.mts'

import { assertNoRetiredAutostart, insidePlatformAutostartService, insideService, manageAutostart, probe, serviceOwner,
  systemctl, workspaceAutostartService } from './platform-autostart.mts'

export { insidePlatformAutostartService, insideService, renderAutostartUnit, serviceOwner, workspaceAutostartService } from './platform-autostart.mts'
export { managedState, ownsPort, waitForPlatformModuleReadiness } from './platform-service-state.mts'
export { platformHealthEndpointsMissing, waitForPlatformModules } from './platform-readiness.mts'
export { systemdUserEnvironment } from '../../host/hep-context/contracts/runtime-environment.ts'

const programRoot = defaultProgramRoot()
const execute = promisify(execFile)
const json = (path: string) => JSON.parse(readFileSync(path, 'utf8'))
const layoutCommands = new Set(['prepare', 'start', 'restart', 'stop', 'autostart'])

type RuntimeImageReadiness = import('./runtime-image.mts').RuntimeImageReadiness

async function readInstanceRuntime(dataRoot: string): Promise<RuntimeImageReadiness> {
  try {
    const { runtimeImageReadiness } = await import('./runtime-image.mts')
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
    ? ' 在程序仓运行 ./packages/tooling/hep-deploy/platform-support/hep image build，或在实例页面导入已有镜像，然后设为默认。'
    : ''
  console.log(instanceRuntimeSummary(runtime) + nextStep)
  return status
}

async function reportBusinessDiagnostics(dataRoot: string, mode: 'images' | 'entries' | 'all', signal?: AbortSignal) {
  try {
    const diagnostics = await import('./business-readiness.mts')
    if (signal?.aborted) return
    if (mode !== 'entries') await diagnostics.reportBusinessRuntimeImages(programRoot, dataRoot)
    if (mode !== 'images') await diagnostics.reportBusinessReadiness(programRoot, dataRoot, signal)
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
    'TMPDIR', 'TMP', 'TEMP', 'PYTEST_ADDOPTS',
  ].includes(key)))
}

/** 只有启动原生管理进程时才加载包管理器发现逻辑。 */
export async function nativePlatformRuntimeEnvironment(root: string, source: NodeJS.ProcessEnv = process.env,
  initializing: boolean | (() => Promise<boolean>) = false,
  toolDiscovery?: Pick<typeof import('./build/build-env.mts'), 'lockedPnpmVersion' | 'preparedNativePnpmAsync'>): Promise<NodeJS.ProcessEnv> {
  const environment = platformRuntimeEnvironment(source)
  const { lockedPnpmVersion, preparedNativePnpmAsync } = toolDiscovery ?? await import('./build/build-env.mts')
  const nativePnpm = await preparedNativePnpmAsync(root, environment)
  if (!nativePnpm) {
    if (typeof initializing === 'function' ? await initializing() : initializing) return environment
    throw new ConfigurationError(`原生 DSH 缺少锁定的 pnpm@${lockedPnpmVersion(root)}；请运行 ./packages/tooling/hep-deploy/platform-support/dsh-platform prepare 准备工具`)
  }
  // 原生 PluginManager 按字面命令 pnpm 从 PATH 启动，缓存的发行入口可能叫 pnpm.mjs。
  const tools = join(root, 'packages/tooling/hep-deploy/platform-support/bin')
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

export { processBirth } from '../../host/hep-context/contracts/platform-entry.ts'

function recordPlatformReadiness(state: State, phase: 'running' | 'initializing') {
  if (phase === 'running') publishPlatformEntry(state.dataRoot, state.publicUrl ?? state.url)
  state.phase = phase
  writePlatformServiceRecord(state.dataRoot, workspaceLocalPath(state.dataRoot, 'platform-service', 'state.json'), state)
}

function validateReadyTimeout(timeoutMs: number) {
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0) throw new Error('--ready-timeout-ms 必须是正整数，单位毫秒')
}

function localRouteSourceIPv4(): string | undefined {
  const source = routeSourceIPv4()
  if (source && ownsLocalAddress(source)) return source
}

export function automaticPublicIPv4(
  interfaces = networkInterfaces(),
  routeSource = localRouteSourceIPv4(),
): string | undefined {
  const addresses = [...new Set(Object.values(interfaces).flatMap(items =>
    (items ?? []).filter(item => item.family === 'IPv4' && !item.internal).map(item => item.address)))]
  if (routeSource && !routeSource.startsWith('127.')) return routeSource
  if (addresses.length === 1) return addresses[0]
}

export function launchAddress(dataRoot: string, host?: string, port?: string, publicUrl?: string): { host: string; port: number; url: string; publicUrl: string } {
  host ??= automaticPublicIPv4()
  if (!host) throw new Error('无法确定本机 IPv4，请指定 --host')
  if (!isListenIPv4(host) || Number(host.split('.')[0]) >= 240) throw new Error('--host 必须是 IPv4 地址')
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

function managerStartArgs(args: string[]) { return [join(programRoot, 'apps/cli/manager-start.mts'), ...args.slice(1)] }
class ConfigurationError extends Error { exitCode = 78 }
async function runStartPreflight(args: string[]): Promise<string> {
  try {
    const { stdout } = await execute(process.execPath, managerStartArgs([...args, '--dry-run']), {
      encoding: 'utf8', timeout: platformStartPreflightTimeoutMs, killSignal: 'SIGKILL',
    })
    return stdout.trim()
  } catch (error) {
    const failure = error as ExecFileException & { stdout?: string; stderr?: string }
    if (failure.killed) throw new ReadyTimeoutError(`启动预检等待超过 ${platformStartPreflightTimeoutMs} 毫秒`)
    if (failure.signal) throw new Error(`启动预检异常退出（${failure.signal}）`)
    if (typeof failure.code !== 'number') throw new Error(`无法执行启动预检：${failure.message}`)
    const output = stripLauncherPrefix(`${failure.stderr ?? ''}${failure.stdout ?? ''}`).trim()
    throw new ConfigurationError(output || '启动预检未通过')
  }
}
async function checkStart(args: string[]) {
  const preflight = runStartPreflight(args).then(checked => ({ checked, initializing: JSON.parse(checked).mode === 'initialization' }))
  const runtime = nativePlatformRuntimeEnvironment(programRoot, process.env, async () => (await preflight).initializing)
  // 两项都只读，启动和停止旧进程须等两项完成。应用预检错误优先返回。
  const [application, environment] = await Promise.allSettled([preflight, runtime])
  if (application.status === 'rejected') throw application.reason
  if (environment.status === 'rejected') throw environment.reason
  return { checked: application.value.checked, environment: environment.value }
}
export async function lockPlatformServiceOperation(dataRoot: string): Promise<() => void> {
  const directory = workspaceLocalPath(dataRoot, 'platform-service')
  if (!existsSync(directory)) ensurePublicationParent(join(directory, 'state.json'), dataRoot, 0o700)
  const fd = openSync(directory, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW)
  try {
    for (let attempt = 1; !tryConfigLock(fd); attempt++) {
      if (attempt === 600) throw new Error('另一个启停操作仍在执行，请稍后重试')
      await delay(100)
    }
    if (realpathSync(`/proc/self/fd/${fd}`) !== directory) throw new Error('平台服务目录已变化')
    let released = false
    return () => {
      if (released) return
      released = true
      closeSync(fd)
    }
  } catch (error) {
    closeSync(fd)
    throw error
  }
}

function acceptsHttpPhase(phase: Awaited<ReturnType<typeof httpPhase>>, full: boolean): phase is 'running' | 'initializing' {
  return phase === 'running' || !full && phase === 'initializing'
}

function systemdServiceState(service: string, timeout: number) {
  const unit = probe('systemctl', ['--user', 'show', '-p', 'ActiveState', '-p', 'SubState', '-p', 'Result',
    '-p', 'ExecMainStatus', '-p', 'Job', '-p', 'MainPID', service], timeout)
  if (unit.timedOut) return
  if (!unit.available || unit.status !== 0) throw new Error(`无法核对 systemd 平台启动状态；请运行 journalctl --user -u ${service}`)
  return Object.fromEntries(unit.output.split('\n').map(line => line.split('=', 2)))
}

export function assertSystemdStartup(fields: Record<string, string>, logs: string, recovering = false) {
  const { ActiveState: active, SubState: sub, Result: result, ExecMainStatus: status } = fields
  // 首次启动失败和故障注入后的合法重启必须区分。78 被单元明确禁止重启。
  const restarting = sub?.startsWith('auto-restart')
  if (active !== 'inactive' && active !== 'failed' && !restarting) return
  const detail = `systemd 平台启动失败（${active}/${sub}，Result=${result ?? 'unknown'}，ExecMainStatus=${status ?? 'unknown'}）；请运行 ${logs}`
  if (result === 'exit-code' && status === '78') throw new ConfigurationError(detail)
  if (active === 'inactive' && Number(fields.Job) > 0) return
  if (recovering && restarting && active === 'activating') return
  throw new Error(detail)
}

export function checkSystemdStartup(service: string, timeout: number, logs = `journalctl --user -u ${service}`, recovering = false) {
  const fields = systemdServiceState(service, timeout)
  if (fields) assertSystemdStartup(fields, logs, recovering)
  return fields
}

async function readyManagedService(state: State | undefined, deadline: number, full: boolean) {
  if (!state || !full && state.phase === 'starting' || !ownsPort(state.pid, state.host, state.port)) return
  const phase = await httpPhase(state.url, remainingReadyTime(deadline))
  if (acceptsHttpPhase(phase, full) && processBirth(state.pid) === state.birth) return full ? { ...state, phase } : state
}

async function waitForService(dataRoot: string, timeoutMs = defaultReadyTimeoutMs, full = false, requestId?: string): Promise<State> {
  const autostartService = workspaceAutostartService(dataRoot)
  const systemdLogs = `journalctl --user -u ${autostartService}`
  const deadline = performance.now() + timeoutMs
  while (remainingReadyTime(deadline)) {
    const registered = managedState(dataRoot)
    if (registered && requestId && registered.startRequestId !== requestId) {
      throw new Error('本次 systemd 启动请求已由另一启停操作替代')
    }
    const state = await readyManagedService(registered, deadline, full)
    if (state) return state
    const remaining = remainingReadyTime(deadline)
    if (!remaining) break
    if (full) checkSystemdStartup(autostartService, remaining, systemdLogs)
    else if (probe('systemctl', ['--user', 'is-failed', autostartService]).status === 0) break
    await delay(remainingReadyTime(deadline, 200))
  }
  if (!full) throw new Error(`systemd 平台未在 60 秒内就绪；请运行 ${systemdLogs} 查看实际启动错误`)
  throw new ReadyTimeoutError(`systemd 平台未在 ${timeoutMs} 毫秒内就绪；请运行 ${systemdLogs} 查看启动状态`)
}

async function waitForManagedHttp(state: State, timeoutMs: number, checkProcess: () => void): Promise<boolean> {
  return Boolean(await waitForPlatformHttp({ url: state.url, timeout: timeoutMs, full: true, checkProcess,
    ownsListener: () => ownsPort(state.pid, state.host, state.port) }))
}

async function stop(dataRoot: string) {
  const state = managedSourcePlatformState(programRoot, dataRoot)
  if (!state) { rmSync(platformEntryProjectionPath(dataRoot), { force: true }); return }
  await stopPlatformProcess(state)
  const finalRoot = sourceBootstrapHandoff(state, false)?.dataRoot ?? state.dataRoot
  rmSync(platformEntryProjectionPath(finalRoot), { force: true })
}

/** 恢复更新前已验证的运行命令；旧制品可能与当前源码的缓存路径不同，不能重新渲染Profile。 */
export async function restoreManagedProcess(original: State, command: string[], environment: NodeJS.ProcessEnv, timeoutMs?: number): Promise<State> {
  const timeout = timeoutMs === undefined ? defaultReadyTimeoutMs : timeoutMs
  validateReadyTimeout(timeout)
  if (!original.detached || !isAbsolute(command[0] ?? '') || command[command.indexOf('--profile') + 1] !== 'harness-platform'
    || command[command.indexOf('--patch') + 1] !== join(managerHome(original.dataRoot, environment), 'profiles/harness-platform/harness-platform.patch.yml')
    || environment.HARNESS_PROGRAM_ROOT !== original.programRoot || environment.HARNESS_ASSET_ROOT !== original.dataRoot
    || environment.DSH_HOME !== managerHome(original.dataRoot, environment) || !isAbsolute(environment.HOME ?? '')) throw new Error('原平台启动身份不完整，未执行恢复')
  const autostartService = workspaceAutostartService(original.dataRoot)
  if (serviceOwner(original.dataRoot) && !insideService(autostartService)) {
    writePlatformServiceRecord(original.dataRoot, workspaceLocalPath(original.dataRoot, 'platform-service', 'state.json'), original)
    systemctl(['reset-failed', autostartService]); systemctl(['start', autostartService])
    return waitForService(original.dataRoot, timeout, timeoutMs !== undefined)
  }
  const service = workspaceLocalPath(original.dataRoot, 'platform-service')
  const unlock = await lockPlatformServiceOperation(original.dataRoot)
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
    writePlatformServiceRecord(state.dataRoot, join(service, 'state.json'), state)
    const checkProcess = () => {
      if (failure || processBirth(state.pid) !== state.birth) throw new Error(`原平台启动失败；日志：${state.log}`)
    }
    try {
      const ready = await waitForManagedHttp(state, timeout, checkProcess)
      if (!ready) {
        if (timeoutMs === undefined) throw new Error(`原平台恢复等待超过60秒；日志：${state.log}`)
        throw new ReadyTimeoutError(`原平台恢复等待超过 ${timeoutMs} 毫秒；日志：${state.log}`)
      }
      recordPlatformReadiness(state, 'running')
      return state
    } finally { child.unref() }
  } finally { unlock() }
}

export async function platformCommandWithLayoutLock(args = process.argv.slice(2)): Promise<number> {
  if (!layoutCommands.has(args[0]) || args.some(arg => arg === '-h' || arg === '--help')) return main(args)
  const workspace = sourceWorkspaceRoot(programRoot)
  const unlock = workspace ? lockSourceWorkspaceLayout(workspace, 'use') : undefined
  try { return await main(args) }
  finally { unlock?.() }
}

function selectedDataRoot(configuration: ReturnType<typeof loadEnvironment>, command: string) {
  const authored = !process.env.HEP_DATA_ROOT && !process.env.HARNESS_ASSET_ROOT ? sourceDataRoot(programRoot) : undefined
  const root = resolve(String(configuration.HEP_DATA_ROOT?.value ?? authored ?? defaultAssetRoot()))
  if (layoutCommands.has(command)) checkSourceWorkspaceDataRoot(programRoot, root)
  return root
}

function showPlatformHelp() {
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
  ./packages/tooling/hep-deploy/platform-support/dsh-platform start
  ./packages/tooling/hep-deploy/platform-support/dsh-platform restart --max-old-space-size 8192
  ./packages/tooling/hep-deploy/platform-support/dsh-platform start --help

堆上限通过 NODE_OPTIONS 传给平台 Node.js 进程，其他 Node.js 选项保留。
这是老生代堆上限，进程总内存还包括新生代、Buffer 和原生内存，可能高于此值。`)
}

type PlatformConfiguration = ReturnType<typeof loadEnvironment>

function addPlatformFlag(flags: Set<string>, allowed: string[], key: string) {
  if (!allowed.includes(key) || key !== '--set' && flags.has(key)) throw new Error(`不支持或重复的选项：${key}`)
  flags.add(key)
}

function validatePlatformPersistence(flags: Set<string>, overrides: string[]) {
  if (flags.has('--save') && (!overrides.length || flags.has('--dry-run'))) throw new ConfigurationError('--save 需要显式启动覆盖，并且不能与 --dry-run 一起使用')
}

function parsePlatformOptions(command: string, rest: string[]) {
  const flags = new Set<string>()
  const aliases: Record<string, string> = { '--host': 'HEP_PLATFORM_HOST', '--port': 'HEP_PLATFORM_PORT', '--public-url': 'HEP_PLATFORM_PUBLIC_URL', '--max-old-space-size': 'HEP_PLATFORM_HEAP_MB' }
  const launchFlags = ['--foreground', '--set', '--save', ...Object.keys(aliases)]
  const allowed: Record<string, string[]> = { prepare: ['--offline', '--build-only', '--business-only', '--use-prebuilt'], start: ['--recover', '--dry-run', '--ready-timeout-ms', ...launchFlags], restart: launchFlags, stop: [], status: ['--json'] }
  const overrides: string[] = []
  let readyTimeoutMs: number | undefined
  if (command === 'autostart') return { flags, overrides, readyTimeoutMs }
  if (!allowed[command]) throw new Error(`未知命令：${command}`)
  for (let n = 0; n < rest.length; n++) {
    const key = rest[n]
    addPlatformFlag(flags, allowed[command], key)
    if (key !== '--set' && !aliases[key] && key !== '--ready-timeout-ms') continue
    const value = rest[++n]
    if (!value || value.startsWith('--')) throw new Error(`${key} 需要值`)
    if (key === '--ready-timeout-ms') readyTimeoutMs = Number(value)
    else overrides.push(key === '--set' ? value : `${aliases[key]}=${value}`)
  }
  validatePlatformPersistence(flags, overrides)
  return { flags, overrides, readyTimeoutMs }
}

async function prepareBuildOnly(dataRoot: string, offline: boolean, usePrebuilt: boolean) {
  if (usePrebuilt) throw new ConfigurationError('--use-prebuilt 和 --build-only 不能同时使用。')
  const { buildSourceArtifacts } = await import('./build/source-build.mts')
  try { buildSourceArtifacts(programRoot, dataRoot, offline) }
  catch (error) { throw new ConfigurationError((error as Error).message) }
  return 0
}

function launchConfiguration(command: string, overrides: string[]): PlatformConfiguration {
  try { return loadEnvironment({ root: programRoot, overrides }) }
  catch (error) {
    if (['stop', 'status'].includes(command) && error instanceof EnvironmentError) return {}
    throw new ConfigurationError((error as Error).message)
  }
}

function systemdStartRequestPath(dataRoot: string) {
  return join(dataRoot, '.tmp/work/operation-platform-start/next-start-env.json')
}

export function hasPendingSystemdStart(service: string) {
  const fields = systemdServiceState(service, 3000)
  return !fields || Number(fields.Job) > 0 || Number(fields.MainPID) > 0
}

function consumeSystemdStart(requestPath: string, activation: string | undefined) {
  if (!existsSync(requestPath)) return
  const submitted = json(requestPath)
  rmSync(requestPath, { force: true })
  if (typeof submitted?.id !== 'string' || !Array.isArray(submitted.overrides)
    || submitted.overrides.some((value: unknown) => typeof value !== 'string')) {
    throw new Error('systemd 启动的临时配置格式无效')
  }
  if (submitted.activation !== activation) return
  const configuration = submitted.overrides.length ? launchConfiguration('start', submitted.overrides) : undefined
  return { id: submitted.id as string, configuration }
}

async function prepareCommand(dataRoot: string, flags: Set<string>) {
  const offline = flags.has('--offline') || process.env.HEP_OFFLINE === '1'
  const businessOnly = flags.has('--business-only')
  if (businessOnly && (flags.has('--build-only') || flags.has('--use-prebuilt'))) {
    throw new ConfigurationError('--business-only 不能与其他准备模式一起使用')
  }
  if (flags.has('--build-only')) return prepareBuildOnly(dataRoot, offline, flags.has('--use-prebuilt'))
  const args = ['prepare', ...(offline ? ['--offline'] : []), ...(flags.has('--use-prebuilt') ? ['--use-prebuilt'] : [])]
  const usingInstalledExtensions = flags.has('--use-prebuilt') && Boolean(appliedPlatform(dataRoot))
  if ((businessOnly || !usingInstalledExtensions) && existsSync(join(businessAgentsRoot(dataRoot), 'agents'))) {
    const { preparePlatformBusinessBuilds } = await import('./business-build.mts')
    await preparePlatformBusinessBuilds(dataRoot, {
      onProgress: ({ message }) => console.error(message),
    }, { offline, verifyOnly: flags.has('--use-prebuilt'), workingTree: true })
  }
  if (businessOnly) return 0
  const { preparedNativePnpm, prepareNativePnpm } = await import('./build/build-env.mts')
  const nativePnpm = preparedNativePnpm(programRoot) ?? await prepareNativePnpm(programRoot, { ...process.env, ...(offline ? { HEP_OFFLINE: '1' } : {}) })
  const env = process.env.HEP_PNPM ? process.env : { ...process.env, HEP_PNPM: nativePnpm }
  args.push('--native-pnpm', nativePnpm)
  const result = spawnSync(process.execPath, [join(programRoot, 'packages/tooling/hep-deploy/profile/prepare.mts'), ...args], { stdio: 'inherit', env })
  if (result.error) throw new Error(`无法执行平台准备入口：${result.error.message}`)
  return reportPreparedRuntime(result.status ?? 1, flags, dataRoot)
}

async function statusDatabase(urlFile: unknown) {
  if (typeof urlFile !== 'string') return
  try { return await (await import('../../host/hep-persistence-postgres/contracts/postgres-store.ts')).inspectStore(urlFile) }
  catch { return { state: 'configuration_error' } }
}

async function statusCommand(dataRoot: string, configuration: PlatformConfiguration, autostartService: string, asJson: boolean) {
  const instanceRuntimeCheck = readInstanceRuntime(dataRoot)
  const { readBusinessHttpsStatus, businessHttpsSummary } = await import('./business-readiness.mts')
  const httpsCheck = readBusinessHttpsStatus(dataRoot)
  const state = managedSourcePlatformState(programRoot, dataRoot)
  let status = state ? 'starting' : 'stopped'
  if (state && ownsPort(state.pid, state.host, state.port)) status = await httpPhase(state.url)
  const owner = serviceOwner(dataRoot) ? 'systemd' : 'direct'
  const logSource = owner === 'systemd' ? `journalctl --user -u ${autostartService}` : state?.log
  const runtimeNodeHeapMb = state ? processHeapMb(state.pid) : undefined
  const dataExtensionGeneration = state ? launchedDataExtensionGeneration(state.pid) : undefined
  const database = await statusDatabase(configuration.HEP_DATABASE_URL_FILE?.value)
  const lastExitFile = workspaceLocalPath(state?.dataRoot ?? dataRoot, 'platform-service', 'last-exit.json')
  const lastExit = existsSync(lastExitFile) ? json(lastExitFile) : undefined
  const [instanceRuntime, businessHttps] = await Promise.all([instanceRuntimeCheck, httpsCheck])
  if (asJson) {
    console.log(JSON.stringify({ status, ...state, runtimeNodeHeapMb, dataExtensionGeneration, owner, logSource, lastExit, database, business_https: businessHttps, instance_runtime: instanceRuntime }, null, 2))
  } else console.log(formatPlatformStatus({ status, state, runtimeNodeHeapMb, logSource, database, instanceSummary: instanceRuntimeSummary(instanceRuntime) }) + '\n' + businessHttpsSummary(businessHttps))
  return 0
}

function startSettings(command: string, dataRoot: string, configuration: PlatformConfiguration, recover: boolean) {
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
  return { address, nodeHeapMb, explicitPublicUrl, explicitHeap, startArgs }
}

type Launch = ReturnType<typeof startSettings> & ReturnType<typeof parsePlatformOptions> & {
  command: string
  dataRoot: string
  service: string
  autostartService: string
  requestPath: string
  startRequestId?: string
  configuration: PlatformConfiguration
  recover: boolean
}

async function launchWithSystemd(input: Launch) {
  const { command, dataRoot, autostartService, readyTimeoutMs, overrides, flags, requestPath } = input
  // 已应用制品由所属单元在启动时校验。手动 restart 保留停旧进程前的只读预检。
  if (command === 'restart' || command === 'start' && !managedState(dataRoot) && !appliedPlatform(dataRoot)) await checkStart(input.startArgs)
  const requestId = randomUUID()
  const unlock = await lockPlatformServiceOperation(dataRoot)
  try {
    const activation = checkInstalledLaunch(command, dataRoot, input.recover)
    const existing = command === 'start' ? managedState(dataRoot) : undefined
    if (command === 'start' && !existing && !activation && hasPendingSystemdStart(autostartService)) {
      throw new Error('已有 systemd 平台启动请求，请等待就绪或使用 restart 重新启动')
    }
    if (flags.has('--save')) setEnvironment({ root: programRoot, entries: overrides })
    if (command === 'stop' || command === 'restart') {
      systemctl(['stop', autostartService])
      await stop(dataRoot)
      rmSync(requestPath, { force: true })
    }
    if (command === 'stop') {
      console.log('平台已停止（systemd）')
      return 0
    }
    if (existing) return reportRunningSystemd(existing, input)
    const scratch = workspaceScratchDirectory(dataRoot, 'work')
    mkdirSync(join(scratch, 'operation-platform-start'), { recursive: true, mode: 0o700 })
    writePlatformServiceRecord(dataRoot, requestPath, { id: requestId, activation, overrides: flags.has('--save') ? [] : overrides })
    // 前台启动也会持有服务锁。这里只在锁内提交 systemd 请求，释放后再等就绪。
    try { systemctl(['reset-failed', autostartService]); systemctl(['start', autostartService, '--no-block']) }
    catch (error) { rmSync(requestPath, { force: true }); throw error }
  } finally { unlock() }
  const state = await waitForService(dataRoot, readyTimeoutMs, readyTimeoutMs !== undefined, requestId)
  console.log(`平台已启动（systemd）：${state.publicUrl ?? state.url}\nPID：${state.pid}\n日志：journalctl --user -u ${autostartService}`)
  return 0
}

async function reportRunningSystemd(state: State, { address, nodeHeapMb, explicitHeap, readyTimeoutMs, dataRoot }: Launch) {
  if (state.url !== address!.url || (state.publicUrl ?? state.url) !== address!.publicUrl
    || explicitHeap && state.nodeHeapMb !== nodeHeapMb) throw new Error('平台运行设置已变化；请用 restart 应用，原进程已保留')
  await existingHttpPhase(state, readyTimeoutMs, true, () => ownsPort(state.pid, state.host, state.port))
  await reportBusinessDiagnostics(dataRoot, 'images')
  console.log(`平台已启动：${state.publicUrl ?? state.url}\nPID：${state.pid}`)
  return 0
}

async function reportRunningDirect(existing: State, { address, nodeHeapMb, explicitHeap, readyTimeoutMs }: Launch) {
  if (existing.url !== address!.url) throw new Error(`平台已使用 ${existing.url} 启动；请用 restart 修改地址`)
  if ((existing.publicUrl ?? existing.url) !== address!.publicUrl) throw new Error('平台公开入口已变化；请用 restart 应用地址')
  if (explicitHeap && existing.nodeHeapMb !== nodeHeapMb) throw new Error('Node.js 堆上限需要重启生效；请用 restart --max-old-space-size 修改，原平台进程已保留')
  const phase = await existingHttpPhase(existing, readyTimeoutMs, false, () => ownsPort(existing.pid, existing.host, existing.port))
  const readyState = platformReadyState(existing, phase)
  if (readyState.phase === 'starting' || readyState.phase === 'initializing' && phase === 'running') recordPlatformReadiness(readyState, phase)
  printReady(readyState, phase)
  if (phase === 'running') await reportBusinessDiagnostics(readyState.dataRoot, 'all')
  return 0
}

async function prepareRestart(input: Launch) {
  try {
    const checked = await checkStart(input.startArgs)
    console.log(preflightSummary(checked.checked, input.dataRoot, programRoot))
    return checked
  } catch (error) {
    const message = `${error instanceof Error ? error.message : String(error)}；原平台进程已保留`
    if (error instanceof ReadyTimeoutError) throw new ReadyTimeoutError(message)
    throw new Error(message)
  }
}

async function launchDirect(input: Launch) {
  const { command, dataRoot, recover, flags, overrides, requestPath } = input
  const unlock = await lockPlatformServiceOperation(dataRoot)
  try {
    const activation = checkInstalledLaunch(command, dataRoot, recover)
    const request = recover ? consumeSystemdStart(requestPath, activation) : undefined
    const configuration = request?.configuration
    if (request) input = { ...input, startRequestId: request.id }
    if (configuration) input = { ...input, ...startSettings(command, dataRoot, configuration, recover), configuration }
    if (flags.has('--save')) setEnvironment({ root: programRoot, entries: overrides })
    const startup = command === 'restart' ? await prepareRestart(input) : undefined
    if (command === 'restart') await stop(dataRoot)
    if (command === 'stop') {
      await stop(dataRoot)
      rmSync(requestPath, { force: true })
      console.log('平台已停止')
      return 0
    }
    const existing = managedSourcePlatformState(programRoot, dataRoot)
    if (existing) return await reportRunningDirect(existing, input)
    // systemd 恢复由管理进程并行校验已应用制品和锁定工具。
    const launch = startup ?? (recover ? { environment: platformRuntimeEnvironment() } : await checkStart(input.startArgs))
    return await startDirectProcess(input, launch, unlock)
  } finally { unlock() }
}

function spawnPlatformProcess(input: Launch, environment: NodeJS.ProcessEnv, log: string, foreground: boolean) {
  const fd = foreground ? undefined : openSync(log, 'a', 0o600)
  const configuration = input.configuration
  const platformValues = Object.fromEntries(Object.entries(configuration).flatMap(([key, entry]) => entry.value === undefined ? [] : [[key, String(entry.value)]]))
  try {
    return spawn(process.execPath, managerStartArgs(input.startArgs), { detached: true, stdio: foreground ? 'inherit' : ['ignore', fd!, fd!], env: {
      ...environment, ...platformValues, ...nativeModelEnvironment(configuration, environment),
      HEP_DATA_ROOT: input.dataRoot, HARNESS_ASSET_ROOT: input.dataRoot,
      NODE_OPTIONS: platformNodeOptions(process.env.NODE_OPTIONS, input.nodeHeapMb),
    } })
  } finally { if (fd !== undefined) closeSync(fd) }
}

function trackPlatformProcess(child: ReturnType<typeof spawn>, dataRoot: string, autostartService: string, log: string, logOffset: number) {
  let failure: Error | undefined, launched: State | undefined
  child.on('error', error => { failure = error })
  const exited = new Promise<number>(resolveExit => child.on('exit', (code, signal) => {
    const exit = { at: new Date().toISOString(), pid: child.pid, code, signal, owner: insideService(autostartService) ? 'systemd' : 'direct' }
    const owner = (launched && sourceBootstrapHandoff(launched, false)?.dataRoot) ?? dataRoot
    try { writePlatformServiceRecord(owner, workspaceLocalPath(owner, 'platform-service', 'last-exit.json'), exit) }
    catch (error) { console.error(`无法记录平台子进程退出：${(error as Error).message}`) }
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
  function started(state: State) { launched = state }
  async function checkProcess(state: State) {
    if (failure || processBirth(state.pid) !== state.birth) await failStart()
  }
  return { exited, failStart, started, checkProcess }
}

async function startDirectProcess(input: Launch, launch: { environment: NodeJS.ProcessEnv; checked?: string }, unlock: () => void) {
  const { dataRoot, service, flags, address, explicitPublicUrl, nodeHeapMb, autostartService } = input
  if (launch.checked) console.log(preflightSummary(launch.checked, dataRoot, programRoot))
  rmSync(platformEntryProjectionPath(dataRoot), { force: true })
  const log = join(service, 'platform.log')
  const logOffset = existsSync(log) ? statSync(log).size : 0
  const foreground = flags.has('--foreground')
  const diagnostics = new AbortController()
  let child: ReturnType<typeof spawn> | undefined
  let state: State | undefined
  const forward = (signal: NodeJS.Signals) => {
    diagnostics.abort()
    if (!state || processBirth(state.pid) !== state.birth) return
    try { process.kill(-state.pid, signal) }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error }
  }
  const sigint = () => forward('SIGINT'), sigterm = () => forward('SIGTERM')
  // 先接管信号，再在同一同步阶段派生和登记独立进程组。
  process.on('SIGINT', sigint); process.on('SIGTERM', sigterm)
  try {
    const beforeSpawn = performance.now()
    child = spawnPlatformProcess(input, launch.environment, log, foreground)
    const tracked = trackPlatformProcess(child, dataRoot, autostartService, log, logOffset)
    if (!child.pid) throw new Error('无法执行平台 Node.js 启动入口')
    const birth = processBirth(child.pid)
    if (!birth) return await tracked.failStart()
    if (input.recover) console.error('平台恢复派生：' + JSON.stringify({
      pid: child.pid, birth, launcherMs: Math.round(beforeSpawn), spawnMs: Math.round(performance.now() - beforeSpawn),
    }))
    const bootstrapTarget = dataRoot === sourceBootstrapServicePath(programRoot) ? sourceDataRoot(programRoot) : undefined
    const launched: State = { pid: child.pid, birth, programRoot, dataRoot, ...address!, publicUrlExplicit: explicitPublicUrl, log,
      phase: bootstrapTarget ? 'initializing' : 'starting', detached: true, nodeHeapMb, bootstrapTarget, startRequestId: input.startRequestId }
    state = launched
    tracked.started(launched)
    try { writePlatformServiceRecord(dataRoot, join(service, 'state.json'), launched) }
    catch (error) {
      // 新进程未完成登记，后续入口无法管理它。只终止本次已核对身份的进程组。
      try { await stopPlatformProcess(launched, 'SIGKILL') }
      catch (cleanupError) { throw new AggregateError([error, cleanupError], '平台进程未能登记，且无法确认退出', { cause: error }) }
      throw error
    }
    const phase = await waitForDirectHttp(launched, input.readyTimeoutMs, foreground, () => ownsPort(launched.pid, launched.host, launched.port),
      () => tracked.checkProcess(launched), logOffset, defaultReadyTimeoutMs)
    const readyState = platformReadyState(launched, phase)
    recordPlatformReadiness(readyState, phase)
    printReady(readyState)
    unlock()
    if (readyState.phase === 'running') {
      if (foreground) void tracked.exited.then(() => diagnostics.abort())
      await reportBusinessDiagnostics(readyState.dataRoot, 'entries', diagnostics.signal)
    }
    if (foreground) return await tracked.exited
    return 0
  } finally {
    diagnostics.abort()
    child?.unref()
    process.off('SIGINT', sigint)
    process.off('SIGTERM', sigterm)
  }
}

async function autostartCommand(dataRoot: string, rest: string[]) {
  const [command = 'status', ...flags] = rest
  if (flags.length > 1 || flags.some(flag => flag !== '--json')) throw new Error('自启动仅支持一次 --json')
  if (command === 'status') return manageAutostart(command, dataRoot, flags.includes('--json'))
  const unlock = await lockPlatformServiceOperation(dataRoot)
  try {
    assertNoPendingPlatformSwitch(programRoot)
    return await manageAutostart(command, dataRoot, flags.includes('--json'))
  } finally { unlock() }
}

function selectCommandRoot(configuration: PlatformConfiguration, command: string, flags: Set<string>) {
  const inherited = process.env.HARNESS_ASSET_ROOT
  const requested = selectedDataRoot(configuration, command)
  const dataRoot = sourcePlatformServiceDataRoot(programRoot, requested, command, flags)
  if (inherited && resolve(inherited) !== resolve(dataRoot)) delete process.env.HARNESS_MANAGER_DSH_HOME
  Object.assign(process.env, { HARNESS_PROGRAM_ROOT: programRoot, HARNESS_ASSET_ROOT: dataRoot, HEP_DATA_ROOT: dataRoot })
  return { dataRoot, requested }
}

async function dispatchLaunch(input: Launch) {
  if (input.flags.has('--dry-run')) {
    const { checked } = await checkStart(input.startArgs)
    console.log(JSON.stringify({ ...JSON.parse(checked), node_heap_mb: input.nodeHeapMb }, null, 2))
    return 0
  }
  if (!input.recover && serviceOwner(input.dataRoot) && !insideService(input.autostartService)) return launchWithSystemd(input)
  return launchDirect(input)
}

function unusedBootstrapStop(command: string, requested: string, dataRoot: string) {
  return command === 'stop' && requested === sourceDataRoot(programRoot)
    && !managedSourcePlatformState(programRoot, dataRoot) && pendingSourceBootstrap(programRoot)
}

function checkInstalledLaunch(command: string, dataRoot: string, recover: boolean) {
  if (!hasPlatformInstallation(programRoot)) return
  if (command === 'stop') return assertNoPendingPlatformSwitch(programRoot)
  if (!['start', 'restart', 'prepare'].includes(command)) return
  requireInstalledPlatformGeneration(programRoot, dataRoot)
  if (command === 'start' || command === 'restart') {
    requireInstalledPostgresConfiguration(programRoot)
    const authorized = command === 'start' ? { systemd: recover && insidePlatformAutostartService(dataRoot), parent: process.ppid } : undefined
    return assertPlatformLaunchReady({ programRoot, dataRoot }, authorized)
  }
}

export async function main(args = process.argv.slice(2)): Promise<number> {
  const [command, ...rest] = args
  const help = ['-h', '--help']
  if (!command || help.includes(command)
    || ['prepare', 'start', 'stop', 'restart', 'status', 'autostart'].includes(command) && rest.some(arg => help.includes(arg))) {
    showPlatformHelp()
    return 0
  }
  const options = parsePlatformOptions(command, rest)
  const { flags, overrides, readyTimeoutMs } = options
  const initial = launchConfiguration(command, overrides)
  const { requested, dataRoot } = selectCommandRoot(initial, command, flags)
  const recover = flags.has('--recover')
  checkInstalledLaunch(command, dataRoot, recover)
  if (['start', 'restart', 'stop', 'autostart'].includes(command)) assertNoRetiredAutostart(dataRoot, programRoot)
  if (unusedBootstrapStop(command, requested, dataRoot)) { console.log('平台已停止'); return 0 }
  const autostartService = workspaceAutostartService(dataRoot)
  const service = workspaceLocalPath(dataRoot, 'platform-service')
  const requestPath = systemdStartRequestPath(dataRoot)
  if (recover && (!insideService(autostartService) || !flags.has('--foreground'))) {
    throw new ConfigurationError('--recover 仅供平台 systemd 服务恢复已应用制品')
  }
  if (recover && process.env.HEP_PROGRAM_LOCAL !== workspaceLocalPath(programRoot)) {
    throw new ConfigurationError('systemd 平台恢复路径与程序根不一致；请重新执行 dsh-platform autostart enable')
  }
  const configuration = initial
  if (command === 'autostart') return autostartCommand(dataRoot, rest)
  if (readyTimeoutMs !== undefined) validateReadyTimeout(readyTimeoutMs)
  if (command === 'prepare') return prepareCommand(dataRoot, flags)
  if (command === 'status') return statusCommand(dataRoot, configuration, autostartService, flags.has('--json'))
  const launch = startSettings(command, dataRoot, configuration, recover)
  return dispatchLaunch({ ...options, ...launch, command, dataRoot, service, requestPath, autostartService, configuration, recover })
}
