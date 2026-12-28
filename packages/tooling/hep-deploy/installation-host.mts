import { existsSync, lstatSync, mkdirSync, readFileSync, readlinkSync, rmSync, symlinkSync } from 'node:fs'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import { homedir } from 'node:os'
import { spawnSync } from 'node:child_process'
import { managedState, systemdUserEnvironment } from './platform-lifecycle.mts'
import { userHome, workspaceLocator } from '../../host/hep-context/contracts/paths.ts'
import { platformAddressArgs } from '../../host/hep-context/contracts/platform-entry.ts'
import { atomicWrite } from '../../host/hep-assets/contracts/asset-files.ts'
import { containedBy, type InstallationLocation } from './installation-files.mts'
import { run } from './fsutil.mts'
import { deploymentFirewall, reconcileDeploymentFirewall, type FirewallRule } from './firewall.mts'

const systemdQuoted = (value: string) => value.replaceAll('\\', '\\\\').replaceAll('"', '\\"').replaceAll('%', '%%').replaceAll('\n', '\\n')
const systemdPath = (value: string) => value.replaceAll('\\', '\\\\').replaceAll('%', '%%')
  .replace(/\s/g, character => `\\x${character.charCodeAt(0).toString(16).padStart(2, '0')}`)

type PlatformState = ReturnType<typeof managedState>
interface UnitState { path: string; service: string; content: string; enabled: boolean; active: boolean }
interface GlobalLink { path: string; target: string }
export interface HostState {
  platform?: PlatformState
  unit?: UnitState
  locator?: { path: string; content: string }
  links: GlobalLink[]
  firewall: FirewallRule[]
}

export function installationEnvironment(location: InstallationLocation): NodeJS.ProcessEnv {
  return { ...process.env, HEP_ROOT: location.prefix, HEP_PROGRAM_ROOT: location.prefix, HARNESS_PROGRAM_ROOT: location.prefix,
    HEP_DATA_ROOT: location.dataRoot, HARNESS_ASSET_ROOT: location.dataRoot, HARNESS_MANAGER_DSH_HOME: location.home }
}

export function platformCommand(location: InstallationLocation, ...args: string[]) {
  return run(join(location.prefix, 'packages/tooling/hep-deploy/platform-support/dsh-platform'), args, { cwd: location.prefix, env: installationEnvironment(location), timeout: args[0] === 'start' ? 180_000 : 120_000 })
}

function discoverUnit(location: InstallationLocation): UnitState | undefined {
  const userUnits = join(homedir(), '.config/systemd/user')
  const candidates = [`hep-platform-${location.workspaceId}.service`, 'harness-engineering-platform.service']
  if (!candidates.some(service => existsSync(join(userUnits, service)))) return undefined
  const status = JSON.parse(platformCommand(location, 'autostart', 'status', '--json'))
  if (status.unitOwned && candidates.includes(status.service) && status.unitPath === join(userUnits, status.service)) {
    return { service: status.service, path: status.unitPath, active: status.active === 'active', enabled: status.enabled === 'enabled',
      content: readFileSync(status.unitPath, 'utf8') }
  }
}

export function discoverLocator(location: InstallationLocation): HostState['locator'] {
  const path = workspaceLocator()
  if (existsSync(path) && lstatSync(path).isFile()) {
    const content = readFileSync(path, 'utf8'), value = JSON.parse(content)
    if (typeof value.assetRoot === 'string' && resolve(value.assetRoot) === location.dataRoot) return { path, content }
  }
}

function discoverLinks(location: InstallationLocation) {
  // 当前安装将 CLI 留在程序目录。旧安装只有明确指向其实际资产的链接归当前安装。
  const directories = [join(homedir(), '.local/bin'), '/usr/local/bin', ...(process.env.PATH ?? '').split(':').filter(isAbsolute)]
  const links: GlobalLink[] = []
  for (const directory of new Set(directories.map(path => resolve(path)))) {
    if (location.roots.some(root => containedBy(root.path, directory))) continue
    const path = join(directory, 'dsh')
    try {
      if (!lstatSync(path).isSymbolicLink()) continue
      const target = readlinkSync(path)
      if (location.roots.some(root => containedBy(root.path, resolve(directory, target)))) links.push({ path, target })
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    }
  }
  return links
}

export function discoverHost(location: InstallationLocation): HostState {
  return { platform: managedState(location.dataRoot, location.prefix), unit: discoverUnit(location), locator: discoverLocator(location),
    links: discoverLinks(location), firewall: deploymentFirewall(location.dataRoot) }
}

export function stopHost(location: InstallationLocation, host: HostState) {
  if (host.platform || host.unit?.active) platformCommand(location, 'stop')
}

export function startHost(location: InstallationLocation, host: HostState) {
  if (!host.platform && !host.unit?.active) return false
  platformCommand(location, 'start', ...(host.platform ? platformAddressArgs(host.platform) : []))
  return true
}

function purgeUnit(location: InstallationLocation, unit?: UnitState) {
  if (!unit || !existsSync(unit.path)) return
  if (readFileSync(unit.path, 'utf8') !== unit.content) throw new Error('systemd 单元在预检后已变化')
  platformCommand(location, 'autostart', 'disable')
  const env = systemdUserEnvironment()
  if (spawnSync('systemctl', ['--user', 'is-failed', unit.service], { env, timeout: 15_000 }).status === 0) {
    run('systemctl', ['--user', 'reset-failed', unit.service], { env, timeout: 15_000 })
  }
  rmSync(unit.path)
  run('systemctl', ['--user', 'daemon-reload'], { env, timeout: 15_000 })
}

export function purgeHost(location: InstallationLocation, host: HostState) {
  detachInstallationHostPaths(location, host)
  if (host.locator && existsSync(host.locator.path) && readFileSync(host.locator.path, 'utf8') === host.locator.content) {
    rmSync(host.locator.path)
  }
  reconcileDeploymentFirewall(host.firewall, false)
}

export function detachInstallationHostPaths(location: InstallationLocation, host: HostState) {
  purgeUnit(location, host.unit)
  for (const link of host.links) {
    try { if (lstatSync(link.path).isSymbolicLink() && readlinkSync(link.path) === link.target) rmSync(link.path) }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error }
  }
}

function restoreUnit(location: InstallationLocation, unit: UnitState) {
  const directory = join(homedir(), '.config/systemd/user')
  if (unit.path !== join(directory, unit.service) || ![`hep-platform-${location.workspaceId}.service`, 'harness-engineering-platform.service'].includes(unit.service)) {
    throw new Error('备份 systemd 单元不属于当前用户及工作区')
  }
  if (existsSync(unit.path) && readFileSync(unit.path, 'utf8') !== unit.content) throw new Error('存在另一个 systemd 单元，恢复未覆盖')
  const asset = `HARNESS_ASSET_ROOT=${systemdQuoted(location.dataRoot)}`
  const program = `HARNESS_PROGRAM_ROOT=${systemdQuoted(location.prefix)}`
  if (!unit.content.includes(asset) || !unit.content.includes(program)) throw new Error('备份 systemd 单元的目录与恢复目标不一致')
  atomicWrite(userHome(), unit.path, unit.content, 0o600)
  const env = systemdUserEnvironment()
  run('systemctl', ['--user', 'daemon-reload'], { env, timeout: 15_000 })
  if (unit.enabled) run('systemctl', ['--user', 'enable', unit.service], { env, timeout: 15_000 })
}

function restoreLink(location: InstallationLocation, link: GlobalLink) {
  if (!isAbsolute(link.path) || !link.path.endsWith('/dsh')
    || !location.roots.some(root => containedBy(root.path, resolve(dirname(link.path), link.target)))) throw new Error('备份 dsh 链接不属于当前安装')
  mkdirSync(dirname(link.path), { recursive: true })
  try { symlinkSync(link.target, link.path) }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST' || !lstatSync(link.path).isSymbolicLink() || readlinkSync(link.path) !== link.target) throw error
  }
}

export function restoreHost(location: InstallationLocation, host: HostState) {
  reconcileDeploymentFirewall(host.firewall, true)
  if (host.unit) restoreUnit(location, host.unit)
  if (host.locator) {
    if (host.locator.path !== workspaceLocator() || JSON.parse(host.locator.content).assetRoot !== location.dataRoot) throw new Error('备份定位文件与恢复目标不一致')
    if (existsSync(host.locator.path) && readFileSync(host.locator.path, 'utf8') !== host.locator.content) throw new Error('当前定位文件指向另一个安装，恢复未覆盖')
    atomicWrite(dirname(host.locator.path), host.locator.path, host.locator.content, 0o600)
  }
  for (const link of host.links) restoreLink(location, link)
}

/** 迁移只切换已核对归属的入口。定位及防火墙由安装事务统一处理。 */
export function relocatedInstallationHostPaths(source: InstallationLocation, target: InstallationLocation, state: HostState): HostState {
  const paths = new Map([[source.dataRoot, target.dataRoot], [source.roots[0].path, target.roots[0].path]])
  const linkTarget = (link: GlobalLink) => {
    const absolute = resolve(dirname(link.path), link.target)
    const from = [...paths.keys()].find(path => containedBy(path, absolute))
    return from && paths.get(from) !== from ? paths.get(from)! + absolute.slice(from.length) : link.target
  }
  let unit: UnitState | undefined
  if (state.unit) {
    unit = { ...state.unit, content: rewriteUnitPaths(state.unit.content, paths) }
  }
  return { unit, links: state.links.map(link => ({ ...link, target: linkTarget(link) })), firewall: [] }
}

function rewriteUnitPaths(content: string, paths: Map<string, string>) {
  const replacements = new Map([...paths].flatMap(([from, to]) => [
    [systemdQuoted(from), systemdQuoted(to)], [systemdPath(from), systemdPath(to)],
  ]))
  const choices = [...replacements.keys()].sort((a, b) => b.length - a.length)
    .map(path => path.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|')
  const pattern = new RegExp(`(?<=[="\\s:^]|^)(?:${choices})(?=/|["\\s:]|$)`, 'g')
  return content.replace(pattern, path => replacements.get(path)!)
}
