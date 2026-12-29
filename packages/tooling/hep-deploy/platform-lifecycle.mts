import { execFile, spawn, spawnSync, type ExecFileException } from 'node:child_process'
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, readlinkSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { networkInterfaces } from 'node:os'
import { delimiter, dirname, isAbsolute, join, resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { promisify } from 'node:util'
import { ownsLocalAddress, platformAddressArgs, platformBasePath, platformEntryProjectionPath, processBirth, publishPlatformEntry, validatePlatformEntryUrl, writePlatformServiceRecord } from '../../host/hep-context/contracts/platform-entry.ts'
import { appliedPlatform, businessAgentsRoot, workspaceIdentity } from '../../host/hep-context/contracts/workspace.ts'
import { managerHome } from '../../host/hep-context/contracts/manager-home.ts'
import { EnvironmentError, ensurePlatformEnvironment, loadEnvironment, platformEnvPath, setEnvironment } from '../../host/hep-context/contracts/environment.ts'
import { DEFAULT_HEAP_MB, DEFAULT_PLATFORM_PORT } from '../../host/hep-context/contracts/environment-schema.ts'
import { nativeModelEnvironment, withoutPlatformInjectedModelCredential } from '../../host/hep-context/contracts/model-credential.ts'
import { isListenIPv4, routeSourceIPv4 } from '../../host/hep-context/contracts/listen-address.ts'
import { defaultAssetRoot, defaultProgramRoot, userHome, workspaceLocalPath, workspaceScratchDirectory } from '../../host/hep-context/contracts/paths.ts'
import { writeMigrationFile } from '../../host/hep-context/contracts/migration-file.ts'
import { systemdUserEnvironment } from '../../host/hep-context/contracts/runtime-environment.ts'
import { checkSourceWorkspaceDataRoot, lockSourceWorkspaceLayout, sourceWorkspaceRoot } from './workspace-layout-lock.mts'
import { managedSourcePlatformState, pendingSourceBootstrap, platformReadyState, sourceBootstrapHandoff, sourceBootstrapServicePath,
  sourceDataRoot, sourcePlatformServiceDataRoot } from './bootstrap/source-layout.mts'

import { assertPlatformLaunchReady } from './platform-update-receipt.mts'
import { buildPlatformUpdateExecutable } from './platform-update-executable.mts'
import { acquireUpdateLock } from './platform-update-lock.mts'
import { hasPlatformInstallation, requireInstalledPlatformGeneration } from '../../host/hep-context/contracts/installed-workspace-identity.ts'
import { existingHttpPhase, foregroundReadyTimeoutMs, formatPlatformStatus, httpPhase, preflightSummary, printReady, ReadyTimeoutError, remainingReadyTime, startupDiagnostic,
  stripLauncherPrefix, waitForDirectHttp, waitForPlatformHttp, waitForPlatformModules } from './platform-readiness.mts'

import { managedState, ownsPort, stopPlatformProcess, type PlatformServiceState as State } from './platform-service-state.mts'

export { managedState, ownsPort, waitForPlatformModuleReadiness } from './platform-service-state.mts'
export { platformHealthEndpointsMissing, waitForPlatformModules } from './platform-readiness.mts'
export { systemdUserEnvironment } from '../../host/hep-context/contracts/runtime-environment.ts'

const programRoot = defaultProgramRoot()
const execute = promisify(execFile)
const legacyAutostartService = 'harness-engineering-platform.service'
const autostartMarker = '# Managed by harness-engineering-platform dsh-platform autostart.'
const defaultReadyTimeoutMs = 60_000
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
function systemdQuote(value: string) {
  return `"${value.replaceAll('\\', '\\\\').replaceAll('"', '\\"').replaceAll('%', '%%').replaceAll('\n', '\\n')}"`
}
function systemdPath(value: string) {
  return value.replaceAll('\\', '\\\\').replaceAll('%', '%%').replaceAll(/\s/g, character => `\\x${character.charCodeAt(0).toString(16).padStart(2, '0')}`)
}
export function renderAutostartUnit(root = programRoot, dataRoot = defaultAssetRoot(), runtimePath = [dirname(process.execPath), process.env.PATH].filter(Boolean).join(':'), installedBoot?: string) {
  const start = installedBoot
    ? [process.execPath, installedBoot, root, dataRoot].map(systemdQuote).join(' ')
    : systemdQuote(join(root, 'packages/tooling/hep-deploy/platform-support/dsh-platform')) + ' start --foreground --recover'
  return [autostartMarker, '[Unit]', 'Description=Harness Engineering Platform', '', '[Service]', 'Type=simple',
    `WorkingDirectory=${systemdPath(root)}`, `Environment=${systemdQuote(`HARNESS_PROGRAM_ROOT=${root}`)}`,
    `Environment=${systemdQuote(`HARNESS_ASSET_ROOT=${dataRoot}`)}`, `Environment=${systemdQuote(`PATH=${runtimePath}`)}`,
    `Environment=${systemdQuote(`HARNESS_MANAGER_DSH_HOME=${managerHome(dataRoot)}`)}`,
    `EnvironmentFile=-${systemdPath(platformEnvPath(root))}`,
    `ExecStart=${start}`, 'Restart=always', 'RestartPreventExitStatus=78', 'RestartSec=500ms',
    `TimeoutStartSec=${foregroundReadyTimeoutMs / 60_000}min`, 'TimeoutStopSec=45s', 'KillMode=control-group', '', '[Install]', 'WantedBy=default.target', ''].join('\n')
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
class ConfigurationError extends Error { exitCode = 78 }
async function runStartPreflight(args: string[]): Promise<string> {
  try {
    const { stdout } = await execute(process.execPath, managerStartArgs([...args, '--dry-run']), {
      encoding: 'utf8', timeout: defaultReadyTimeoutMs, killSignal: 'SIGKILL',
    })
    return stdout.trim()
  } catch (error) {
    const failure = error as ExecFileException & { stdout?: string; stderr?: string }
    if (failure.killed) throw new ReadyTimeoutError(`启动预检等待超过 ${defaultReadyTimeoutMs} 毫秒`)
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
    writeMigrationFile(userHome(), path, next)
    reload()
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

function restoreAutostartUnit(path: string, previous: string | undefined) {
  if (previous === undefined) rmSync(path, { force: true })
  else writeFileSync(path, previous, { mode: 0o600 })
  try { systemctl(['daemon-reload']) } catch { /* 保留原始失败。 */ }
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
  const installed = hasPlatformInstallation(programRoot)
  if (installed) requireInstalledPlatformGeneration(programRoot, dataRoot)
  const guard = installed ? acquireUpdateLock(programRoot) : undefined
  try {
    const boot = installed ? workspaceLocalPath(programRoot, 'platform-update-boot.mjs') : undefined
    if (boot) writeMigrationFile(programRoot, boot, buildPlatformUpdateExecutable('platform-update-boot'), 0o600)
    ensurePlatformEnvironment(programRoot)
    ensureLinger(); systemctl(['show-environment']); mkdirSync(directory, { recursive: true, mode: 0o700 })
    writeMigrationFile(userHome(), unitPath, renderAutostartUnit(programRoot, dataRoot, undefined, boot))
    try { systemctl(['daemon-reload']); systemctl(['enable', autostartService]) }
    catch (error) {
      restoreAutostartUnit(unitPath, existing)
      throw error
    }
  } finally { guard?.release() }
  console.log(`平台自启动已启用：${unitPath}\n数据根：${resolve(dataRoot)}\n当前进程不会被重启`); return 0
}

function releaseStaleLock(directory: string): boolean {
  const ownerPath = join(directory, 'owner.json')
  try {
    const owner = json(ownerPath)
    if (processBirth(owner.pid) === owner.birth) return false
    rmSync(directory, { recursive: true, force: true })
    return true
  } catch {
    if (existsSync(directory) && Date.now() - statSync(directory).mtimeMs > 5000 && !existsSync(ownerPath)) {
      rmSync(directory, { recursive: true, force: true })
    }
    return false
  }
}

async function lock(dataRoot: string, directory: string): Promise<() => void> {
  mkdirSync(dirname(directory), { recursive: true })
  for (let attempt = 0; attempt < 600; attempt++) {
    try {
      mkdirSync(directory)
      writePlatformServiceRecord(dataRoot, join(directory, 'owner.json'), { pid: process.pid, birth: processBirth(process.pid) })
      let released = false
      return () => {
        if (released) return
        released = true
        rmSync(directory, { recursive: true, force: true })
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
      if (releaseStaleLock(directory)) continue
    }
    await delay(100)
  }
  throw new Error('另一个启停操作仍在执行，请稍后重试')
}

export function lockPlatformServiceOperation(dataRoot: string) {
  return lock(dataRoot, workspaceLocalPath(dataRoot, 'platform-service', 'operation.lock'))
}

async function lockForLaunch(dataRoot: string, recover: boolean) {
  if (!recover) return { unlock: await lockPlatformServiceOperation(dataRoot), environment: undefined }
  const tools = await import('./build/build-env.mts')
  const runtime = nativePlatformRuntimeEnvironment(programRoot, process.env, false, tools)
  const [guard, recovery] = await Promise.allSettled([lockPlatformServiceOperation(dataRoot), runtime])
  if (guard.status === 'rejected') throw guard.reason
  if (recovery.status === 'rejected') {
    guard.value()
    throw recovery.reason
  }
  return { unlock: guard.value, environment: recovery.value }
}

export function serviceOwner(dataRoot: string): boolean {
  return ownsAutostartUnit(selectedAutostartService(dataRoot), dataRoot)
}
export function insideService(autostartService: string, pid: number | 'self' = 'self'): boolean {
  try { return readFileSync(`/proc/${pid}/cgroup`, 'utf8').split('\n').some(line => line.endsWith('/' + autostartService)) }
  catch { return false }
}
export function insidePlatformAutostartService(dataRoot: string, root: string) {
  return insideService(selectedAutostartService(dataRoot, root))
}
function acceptsHttpPhase(phase: Awaited<ReturnType<typeof httpPhase>>, full: boolean): phase is 'running' | 'initializing' {
  return phase === 'running' || !full && phase === 'initializing'
}

function checkSystemdStartup(service: string, timeout: number, logs: string) {
  // Type=simple 的 start 成功只表示进程已交给 systemd，进程可能随后进入自动重启。
  const unit = probe('systemctl', ['--user', 'show', '-p', 'ActiveState', '-p', 'SubState', '-p', 'Result', '-p', 'ExecMainStatus', service], timeout)
  if (unit.timedOut) return
  if (!unit.available || unit.status !== 0) throw new Error(`无法核对 systemd 平台启动状态；请运行 ${logs}`)
  const fields = Object.fromEntries(unit.output.split('\n').map(line => line.split('=', 2)))
  if (['failed', 'inactive'].includes(fields.ActiveState) || fields.SubState?.startsWith('auto-restart')) {
    const detail = `systemd 平台启动失败（${fields.ActiveState}/${fields.SubState}，Result=${fields.Result ?? 'unknown'}，ExecMainStatus=${fields.ExecMainStatus ?? 'unknown'}）；请运行 ${logs}`
    if (fields.Result === 'exit-code' && fields.ExecMainStatus === '78') throw new ConfigurationError(detail)
    throw new Error(detail)
  }
}

async function readyManagedService(state: State | undefined, deadline: number, full: boolean) {
  if (!state || !full && state.phase === 'starting' || !ownsPort(state.pid, state.host, state.port)) return
  const phase = await httpPhase(state.url, remainingReadyTime(deadline))
  if (acceptsHttpPhase(phase, full) && processBirth(state.pid) === state.birth) return full ? { ...state, phase } : state
}

async function waitForService(dataRoot: string, timeoutMs = defaultReadyTimeoutMs, full = false): Promise<State> {
  const autostartService = selectedAutostartService(dataRoot)
  const systemdLogs = `journalctl --user -u ${autostartService}`
  const deadline = performance.now() + timeoutMs
  while (remainingReadyTime(deadline)) {
    const state = await readyManagedService(managedState(dataRoot), deadline, full)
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
  if (!state) { rmSync(platformEntryProjectionPath(dataRoot), { force: true }); return dataRoot }
  await stopPlatformProcess(state)
  const finalRoot = sourceBootstrapHandoff(state, false)?.dataRoot ?? state.dataRoot
  rmSync(platformEntryProjectionPath(finalRoot), { force: true })
  return finalRoot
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

function recoveryConfiguration(autostartService: string, requestPath: string, foreground: boolean) {
  if (!insideService(autostartService) || !foreground) throw new ConfigurationError('--recover 仅供平台 systemd 服务恢复已应用制品')
  if (!existsSync(requestPath)) return
  const submitted: unknown = json(requestPath)
  rmSync(requestPath, { force: true })
  if (!Array.isArray(submitted) || submitted.some(value => typeof value !== 'string')) throw new Error('systemd 启动的临时配置格式无效')
  return launchConfiguration('start', submitted)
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
  const instanceRuntime = await instanceRuntimeCheck
  if (asJson) {
    console.log(JSON.stringify({ status, ...state, runtimeNodeHeapMb, dataExtensionGeneration, owner, logSource, lastExit, database, instance_runtime: instanceRuntime }, null, 2))
  } else console.log(formatPlatformStatus({ status, state, runtimeNodeHeapMb, logSource, database, instanceSummary: instanceRuntimeSummary(instanceRuntime) }))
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
  configuration: PlatformConfiguration
  recover: boolean
}

function explicitStop(dataRoot: string) {
  writeFileSync(workspaceLocalPath(dataRoot, 'platform-service', 'explicit-stop'), new Date().toISOString(), { mode: 0o600 })
}

async function launchWithSystemd(input: Launch) {
  const { command, dataRoot, service, autostartService, readyTimeoutMs, overrides, flags, requestPath } = input
  // 已应用制品由所属单元在启动时校验。手动 restart 保留停旧进程前的只读预检。
  if (command === 'restart' || command === 'start' && !managedState(dataRoot) && !appliedPlatform(dataRoot)) await checkStart(input.startArgs)
  if (command === 'stop') {
    mkdirSync(service, { recursive: true })
    explicitStop(dataRoot)
    systemctl(['stop', autostartService]); await stop(dataRoot)
    console.log('平台已停止（systemd）')
    return 0
  }
  const existing = command === 'start' ? managedState(dataRoot) : undefined
  if (existing) return reportRunningSystemd(existing, input)
  if (command === 'restart') { systemctl(['stop', autostartService]); await stop(dataRoot) }
  mkdirSync(service, { recursive: true })
  if (overrides.length && !flags.has('--save')) {
    const scratch = workspaceScratchDirectory(dataRoot, 'work')
    mkdirSync(join(scratch, 'operation-platform-start'), { recursive: true, mode: 0o700 })
    writePlatformServiceRecord(dataRoot, requestPath, overrides)
  } else rmSync(requestPath, { force: true })
  rmSync(join(service, 'explicit-stop'), { force: true })
  try { systemctl(['reset-failed', autostartService]); systemctl(['start', autostartService]) }
  catch (error) { rmSync(requestPath, { force: true }); throw error }
  const state = await waitForService(dataRoot, readyTimeoutMs, readyTimeoutMs !== undefined)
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
  const { command, dataRoot, recover } = input
  const { unlock, environment: recoveryEnvironment } = await lockForLaunch(dataRoot, recover)
  try {
    checkInstalledLaunch(command, dataRoot, recover)
    const startup = command === 'restart' ? await prepareRestart(input) : undefined
    if (command === 'restart') await stop(dataRoot)
    if (command === 'stop') {
      explicitStop(await stop(dataRoot))
      console.log('平台已停止')
      return 0
    }
    const existing = managedSourcePlatformState(programRoot, dataRoot)
    if (existing) return await reportRunningDirect(existing, input)
    // systemd 恢复直接执行已应用制品的启动校验。
    const launch = startup ?? (recoveryEnvironment ? { environment: recoveryEnvironment, checked: undefined } : await checkStart(input.startArgs))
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
    writePlatformServiceRecord(owner, workspaceLocalPath(owner, 'platform-service', 'last-exit.json'), exit)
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
  rmSync(join(service, 'explicit-stop'), { force: true })
  if (launch.checked) console.log(preflightSummary(launch.checked, dataRoot, programRoot))
  rmSync(platformEntryProjectionPath(dataRoot), { force: true })
  const log = join(service, 'platform.log')
  const logOffset = existsSync(log) ? statSync(log).size : 0
  const foreground = flags.has('--foreground')
  const child = spawnPlatformProcess(input, launch.environment, log, foreground)
  const tracked = trackPlatformProcess(child, dataRoot, autostartService, log, logOffset)
  if (!child.pid) throw new Error('无法执行平台 Node.js 启动入口')
  const birth = processBirth(child.pid)
  if (!birth) return await tracked.failStart()
  const bootstrapTarget = dataRoot === sourceBootstrapServicePath(programRoot) ? sourceDataRoot(programRoot) : undefined
  const state: State = { pid: child.pid, birth, programRoot, dataRoot, ...address!, publicUrlExplicit: explicitPublicUrl, log,
    phase: bootstrapTarget ? 'initializing' : 'starting', detached: true, nodeHeapMb, bootstrapTarget }
  tracked.started(state)
  writePlatformServiceRecord(dataRoot, join(service, 'state.json'), state)
  const forward = (signal: NodeJS.Signals) => { if (processBirth(state.pid) === state.birth) process.kill(-state.pid, signal) }
  const sigint = () => forward('SIGINT'), sigterm = () => forward('SIGTERM')
  process.on('SIGINT', sigint); process.on('SIGTERM', sigterm)
  try {
    const phase = await waitForDirectHttp(state, input.readyTimeoutMs, foreground, () => ownsPort(state.pid, state.host, state.port),
      () => tracked.checkProcess(state), logOffset, defaultReadyTimeoutMs)
    const readyState = platformReadyState(state, phase)
    recordPlatformReadiness(readyState, phase)
    printReady(readyState)
    unlock()
    if (readyState.phase === 'running') await reportBusinessDiagnostics(readyState.dataRoot, 'entries')
    if (foreground) return await tracked.exited
    child.unref()
    return 0
  } catch (error) {
    child.unref()
    throw error
  } finally { process.off('SIGINT', sigint); process.off('SIGTERM', sigterm) }
}

function autostartCommand(dataRoot: string, rest: string[]) {
  const [command = 'status', ...flags] = rest
  if (flags.length > 1 || flags.some(flag => flag !== '--json')) throw new Error('自启动仅支持一次 --json')
  return manageAutostart(command, dataRoot, flags.includes('--json'))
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
  if (input.flags.has('--save')) setEnvironment({ root: programRoot, entries: input.overrides })
  if (serviceOwner(input.dataRoot) && !insideService(input.autostartService)) return launchWithSystemd(input)
  return launchDirect(input)
}

function unusedBootstrapStop(command: string, requested: string, dataRoot: string) {
  return command === 'stop' && requested === sourceDataRoot(programRoot)
    && !managedSourcePlatformState(programRoot, dataRoot) && pendingSourceBootstrap(programRoot)
}

function checkInstalledLaunch(command: string, dataRoot: string, recover: boolean) {
  if (!['start', 'restart', 'prepare'].includes(command) || !hasPlatformInstallation(programRoot)) return
  requireInstalledPlatformGeneration(programRoot, dataRoot)
  if (command === 'start' || command === 'restart') {
    const authorized = command === 'start' ? { systemd: recover && insidePlatformAutostartService(dataRoot, programRoot), parent: process.ppid } : undefined
    assertPlatformLaunchReady({ programRoot, dataRoot }, authorized)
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
  if (unusedBootstrapStop(command, requested, dataRoot)) { console.log('平台已停止'); return 0 }
  const autostartService = selectedAutostartService(dataRoot)
  const service = workspaceLocalPath(dataRoot, 'platform-service')
  const requestPath = join(dataRoot, '.tmp/work/operation-platform-start/next-start-env.json')
  const configuration = recover ? recoveryConfiguration(autostartService, requestPath, flags.has('--foreground')) ?? initial : initial
  if (command === 'autostart') return autostartCommand(dataRoot, rest)
  if (readyTimeoutMs !== undefined) validateReadyTimeout(readyTimeoutMs)
  if (command === 'prepare') return prepareCommand(dataRoot, flags)
  if (command === 'status') return statusCommand(dataRoot, configuration, autostartService, flags.has('--json'))
  const launch = startSettings(command, dataRoot, configuration, recover)
  return dispatchLaunch({ ...options, ...launch, command, dataRoot, service, requestPath, autostartService, configuration, recover })
}
