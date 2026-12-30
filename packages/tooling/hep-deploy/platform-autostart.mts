import { spawnSync } from 'node:child_process'
import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { workspaceIdentity } from '../../host/hep-context/contracts/workspace.ts'
import { managerHome } from '../../host/hep-context/contracts/manager-home.ts'
import { ensurePlatformEnvironment, platformEnvPath } from '../../host/hep-context/contracts/environment.ts'
import { hasPlatformInstallation, requireInstalledPlatformGeneration } from '../../host/hep-context/contracts/installed-workspace-identity.ts'
import { defaultAssetRoot, defaultProgramRoot, userHome, workspaceLocalPath } from '../../host/hep-context/contracts/paths.ts'
import { writeMigrationFile } from '../../host/hep-context/contracts/migration-file.ts'
import { systemdUserEnvironment } from '../../host/hep-context/contracts/runtime-environment.ts'
import { buildPlatformUpdateExecutable } from './platform-update-executable.mts'
import { acquireUpdateLock } from './platform-update-lock.mts'
import { foregroundReadyTimeoutMs } from './platform-readiness.mts'

const programRoot = defaultProgramRoot()
const autostartMarker = '# Managed by harness-engineering-platform dsh-platform autostart.'

function systemdQuote(value: string) {
  return `"${value.replaceAll('\\', '\\\\').replaceAll('"', '\\"').replaceAll('%', '%%').replaceAll('\n', '\\n')}"`
}
function systemdPath(value: string) {
  return value.replaceAll('\\', '\\\\').replaceAll('%', '%%').replaceAll(/\s/g, character => `\\x${character.charCodeAt(0).toString(16).padStart(2, '0')}`)
}
export function renderAutostartUnit(root = programRoot, dataRoot = defaultAssetRoot(),
  runtimePath = [dirname(process.execPath), process.env.PATH].filter(Boolean).join(':'), installedBoot?: string, sourcePnpm?: string) {
  const start = installedBoot
    ? [process.execPath, installedBoot, root, dataRoot].map(systemdQuote).join(' ')
    : systemdQuote(join(root, 'packages/tooling/hep-deploy/platform-support/dsh-platform')) + ' start --foreground --recover'
  return [autostartMarker, '[Unit]', 'Description=Harness Engineering Platform', '', '[Service]', 'Type=simple',
    `WorkingDirectory=${systemdPath(root)}`, `Environment=${systemdQuote(`HARNESS_PROGRAM_ROOT=${root}`)}`,
    `Environment=${systemdQuote(`HARNESS_ASSET_ROOT=${dataRoot}`)}`, `Environment=${systemdQuote(`PATH=${runtimePath}`)}`,
    `Environment=${systemdQuote(`HEP_AUTOSTART_STATE_ROOT=${workspaceLocalPath(root)}`)}`,
    ...(sourcePnpm ? [`Environment=${systemdQuote(`HEP_PNPM=${sourcePnpm}`)}`] : []),
    `Environment=${systemdQuote(`HARNESS_MANAGER_DSH_HOME=${managerHome(dataRoot)}`)}`,
    `EnvironmentFile=-${systemdPath(platformEnvPath(root))}`,
    `ExecStart=${start}`, 'Restart=always', 'RestartPreventExitStatus=78', 'RestartSec=500ms',
    `TimeoutStartSec=${foregroundReadyTimeoutMs / 60_000}min`, 'TimeoutStopSec=45s', 'KillMode=control-group', '', '[Install]', 'WantedBy=default.target', ''].join('\n')
}
function commandEnvironment(command: string, args: string[]) {
  return command === 'systemctl' && args.includes('--user') ? systemdUserEnvironment() : process.env
}
function commandResult(command: string, args: string[], timeout?: number) {
  const result = spawnSync(command, args, { encoding: 'utf8', env: commandEnvironment(command, args), timeout })
  if (result.error) throw new Error(`无法执行 ${command}：${result.error.message}`)
  const output = `${result.stdout ?? ''}${result.stderr ?? ''}`.trim()
  if (result.status !== 0) throw new Error(output || `${command} 退出码 ${result.status ?? '未知'}`)
  return output
}
export function systemctl(args: string[], timeout?: number) { return commandResult('systemctl', ['--user', ...args], timeout) }

export function probe(command: string, args: string[], timeout?: number) {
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
  if (!lstatSync(path, { throwIfNoEntry: false })?.isFile() || realpathSync(path) !== path) return false
  const unit = readFileSync(path, 'utf8')
  return unit.includes(autostartMarker)
    && unit.includes(`Environment=${systemdQuote(`HARNESS_PROGRAM_ROOT=${root}`)}`)
    && unit.includes(`Environment=${systemdQuote(`HARNESS_ASSET_ROOT=${resolve(dataRoot)}`)}`)
}

export function assertNoRetiredAutostart(dataRoot: string, root = programRoot) {
  const retired = 'harness-engineering-platform.service'
  if (ownsAutostartUnit(retired, dataRoot, root)) {
    throw new Error(`此前的 systemd 单元仍绑定当前程序和数据根：${retired}。请先按旧站点流程退役该单元。`)
  }
}
function ensureLinger() {
  if (typeof process.getuid !== 'function') throw new Error('当前系统不支持 Linux 用户自启动')
  const uid = String(process.getuid())
  const state = probe('loginctl', ['show-user', uid, '-p', 'Linger'])
  if (state.available && state.status === 0 && state.output === 'Linger=yes') return
  commandResult('loginctl', ['enable-linger', uid])
}
function autostartStatus(dataRoot: string, asJson: boolean) {
  const autostartService = workspaceAutostartService(dataRoot)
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

async function prepareAutostartUnit(dataRoot: string, installed: boolean) {
  if (installed) {
    const boot = workspaceLocalPath(programRoot, 'platform-update-boot.mjs')
    writeMigrationFile(programRoot, boot, buildPlatformUpdateExecutable('platform-update-boot'), 0o600)
    return renderAutostartUnit(programRoot, dataRoot, undefined, boot)
  }
  // 源码准备的发行入口可能叫 pnpm.mjs，需要通过 systemd 单元交接。
  const { preparedNativePnpmAsync } = await import('./build/build-env.mts')
  const sourcePnpm = await preparedNativePnpmAsync(programRoot, process.env)
  return renderAutostartUnit(programRoot, dataRoot, undefined, undefined, sourcePnpm)
}

export async function manageAutostart(subcommand: string, dataRoot: string, asJson: boolean) {
  if (process.platform !== 'linux') throw new Error('自启动当前只支持 Linux systemd；AMD64 与 ARM64 使用同一套入口')
  const autostartService = workspaceAutostartService(dataRoot)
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
    const unit = await prepareAutostartUnit(dataRoot, installed)
    ensurePlatformEnvironment(programRoot)
    ensureLinger(); systemctl(['show-environment']); mkdirSync(directory, { recursive: true, mode: 0o700 })
    writeMigrationFile(userHome(), unitPath, unit)
    try { systemctl(['daemon-reload']); systemctl(['enable', autostartService]) }
    catch (error) {
      restoreAutostartUnit(unitPath, existing)
      throw error
    }
  } finally { guard?.release() }
  console.log(`平台自启动已启用：${unitPath}\n数据根：${resolve(dataRoot)}\n当前进程不会被重启`); return 0
}

export function serviceOwner(dataRoot: string, root = programRoot): boolean {
  return ownsAutostartUnit(workspaceAutostartService(dataRoot), dataRoot, root)
}
export function insideService(autostartService: string, pid: number | 'self' = 'self'): boolean {
  try { return readFileSync(`/proc/${pid}/cgroup`, 'utf8').split('\n').some(line => line.endsWith('/' + autostartService)) }
  catch { return false }
}
export function insidePlatformAutostartService(dataRoot: string) {
  return insideService(workspaceAutostartService(dataRoot))
}
