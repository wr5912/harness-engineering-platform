import { closeSync, constants, existsSync, lstatSync, mkdirSync, mkdtempSync, openSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

export function isHepLabRoot(root: string): boolean {
  return existsSync(join(root, 'tools/hep-lab')) &&
    (existsSync(join(root, '.hep/sources.json')) || existsSync(join(root, '.hep-lab/sources.json')))
}

export function isHepLabLocalFile(path: string): boolean {
  return /^(?:\.tmp|\.local|\.pytest_cache|\.hep-lab|hep-lab\.yaml|\.hep\/(?:state|cache|toolchain|operations|evidence|releases|workspace\.lock\.previous\.yaml))(?:\/|$)/.test(path)
}

function expand(value: string, home: string) {
  return value === '~' ? home : value.startsWith('~/') ? join(home, value.slice(2)) : value
}

export function userHome(environment = process.env): string {
  return environment.HOME || homedir()
}

export function expandUserPath(value: string, environment = process.env): string {
  return expand(value, userHome(environment))
}

export function defaultUserDataRoot(environment = process.env): string {
  return join(userHome(environment), 'harness-engineering-platform-data')
}

export function defaultProgramRoot(environment = process.env): string {
  const selected = environment.HEP_ROOT || environment.HARNESS_PROGRAM_ROOT
  if (selected) return resolve(expand(selected, userHome(environment)))
  if (typeof import.meta.url === 'string') return resolve(fileURLToPath(new URL('../../../../', import.meta.url)))
  throw new Error('缺少程序根，请设置 HEP_ROOT')
}

export function resolveWorkspaceLocation(path: string): string {
  const missing: string[] = []
  let current = resolve(path)
  while (true) {
    try { return join(realpathSync(current), ...missing) }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
      const parent = dirname(current)
      if (parent === current) throw error
      missing.unshift(basename(current))
      current = parent
    }
  }
}

export function platformServiceRoot(program?: string, environment = process.env): string {
  const configured = environment.HARNESS_PLATFORM_SERVICE_ROOT
  return configured ? resolveWorkspaceLocation(expandUserPath(configured, environment))
    : program ?? resolveWorkspaceLocation(defaultProgramRoot(environment))
}

export function sourceCatalogPath(dataRoot: string): string {
  const current = join(dataRoot, 'config/sources.json')
  if (existsSync(current) || existsSync(join(dataRoot, 'workspace.json'))) return current
  return join(dataRoot, 'packages/runtime/hep-business-runtime/adapter/sources.json')
}

export function workspaceLocator(environment = process.env): string {
  return join(environment.XDG_CONFIG_HOME || join(userHome(environment), '.config'),
    'harness-engineering-platform/workspace.json')
}

export function defaultAssetRoot(environment = process.env): string {
  const home = userHome(environment)
  const selected = environment.HEP_DATA_ROOT || environment.HARNESS_ASSET_ROOT
  if (selected) return resolve(expand(selected, home))
  const locator = workspaceLocator(environment)
  if (!existsSync(locator)) return defaultUserDataRoot(environment)
  let value
  try { value = JSON.parse(readFileSync(locator, 'utf8')) }
  catch { throw new Error(`无法读取部署定位文件：${locator}`) }
  if (typeof value?.assetRoot !== 'string' || !isAbsolute(value.assetRoot)) throw new Error('部署定位文件必须包含绝对 assetRoot')
  return resolve(value.assetRoot)
}

export const retiredAgentRegistryPath = 'registry/agents'

export function workspaceLocalRelativePath(...parts: string[]): string {
  return join('.hep', 'state', ...parts)
}

export const managedWebBasePathEnv = 'DSH_HEP_WEB_BASE_PATH'

export function isSitePath(value: unknown): value is string {
  return typeof value === 'string' && /^\/(?:[A-Za-z0-9_-]+\/)+$/.test(value)
}

export function workspaceLocalPath(dataRoot: string, ...parts: string[]): string {
  return join(resolve(dataRoot), workspaceLocalRelativePath(...parts))
}

/** 业务编译和部署共用标准 Runtime 的依赖目录。 */
export function standardNodeModulesRoot(programRoot: string, arch: 'amd64' | 'arm64' = process.arch === 'arm64' ? 'arm64' : 'amd64'): string {
  const installed = join(programRoot, '.hep/toolchain/installed/standard-node/node_modules')
  return existsSync(installed) ? installed : workspaceLocalPath(programRoot, 'deploy-platform-assets', arch, 'standard-node/node_modules')
}

export const localBusinessPaths = {
  machineState: 'credentials/agent-access/state.json',
  machineRecords: 'business-control/agent-access/records',
  externalRecords: 'business-control/external-instances/records',
} as const

function ownedDirectory(root: string, parts: string[]) {
  let directory = realpathSync(root)
  for (const part of parts) {
    directory = join(directory, part)
    try { mkdirSync(directory, { mode: 0o700 }) }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error }
    if (!lstatSync(directory).isDirectory() || realpathSync(directory) !== directory) throw new Error(`存储位置须为实体目录：${directory}`)
  }
  return directory
}

export function workspaceScratchDirectory(root: string, area: 'work' | 'cache') {
  if (area !== 'work' && area !== 'cache') throw new Error('暂存目录未在工作区合同登记')
  return ownedDirectory(root, ['.tmp', area])
}

export function mountId(fd: number) {
  const info = readFileSync('/proc/self/fdinfo/' + fd, 'utf8')
  const match = /^mnt_id:\s+(\d+)$/mu.exec(info)
  if (!match) throw new Error('无法核实目录所在挂载')
  return match[1]
}

export type MountEntry = { path: string; root: string; device: string; type: string; readOnly: boolean }
const mountPath = (value: string) => value.replace(/\\([0-7]{3})/gu, (_, octal) => String.fromCharCode(parseInt(octal, 8)))

export function readMountEntries(): MountEntry[] {
  return readFileSync('/proc/self/mountinfo', 'utf8').split('\n').filter(Boolean).map(line => {
    const fields = line.split(' ')
    return { path: mountPath(fields[4]), root: mountPath(fields[3]), device: fields[2],
      type: fields[fields.indexOf('-') + 1], readOnly: fields[5].split(',').includes('ro') }
  })
}

/** Linux 原子 rename 和 link 要求同一挂载。绑定挂载可以共享设备号。 */
export function sameDirectoryMount(left: string, right: string) {
  if (process.platform !== 'linux') return statSync(left).dev === statSync(right).dev
  const at = (path: string) => {
    const fd = openSync(path, constants.O_RDONLY | constants.O_DIRECTORY)
    try { return mountId(fd) } finally { closeSync(fd) }
  }
  return at(left) === at(right)
}

export function directoryMountSource() {
  return [mountId, sameDirectoryMount].map(helper => helper.toString()).join('\n')
}

export function createWorkspaceOperation(root: string, operation: string, destination?: string) {
  if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(operation)) throw new Error('操作暂存标识无效')
  const temporaryRoot = workspaceScratchDirectory(root, 'work')
  if (destination && !sameDirectoryMount(temporaryRoot, destination)) {
    throw new Error('发布目录与 .tmp 必须位于同一文件系统')
  }
  return mkdtempSync(join(temporaryRoot, `operation-${operation}-`))
}

export function workspaceOperationSource() {
  return [directoryMountSource(), ownedDirectory.toString(), workspaceScratchDirectory.toString(), createWorkspaceOperation.toString()].join('\n')
}

export function writeWorkspaceFile(root: string, file: string, content: string | Uint8Array, mode?: number) {
  const staging = createWorkspaceOperation(root, 'write', dirname(file))
  const temporary = join(staging, 'content')
  try {
    writeFileSync(temporary, content, { flag: 'wx', mode })
    renameSync(temporary, file)
  } finally { rmSync(staging, { recursive: true, force: true }) }
}

export function replaceWorkspaceDirectory(root: string, source: string, destination: string) {
  const current = lstatSync(destination, { throwIfNoEntry: false })
  if (current && !current.isDirectory()) throw new Error(`资源目标须为实体目录：${destination}`)
  if (!current) { renameSync(source, destination); return }
  const recovery = createWorkspaceOperation(root, 'directory-replace', dirname(destination))
  const previous = join(recovery, 'previous')
  let keepBackup = false
  try {
    renameSync(destination, previous)
    try { renameSync(source, destination) }
    catch (error) {
      try { renameSync(previous, destination) }
      catch (rollback) {
        keepBackup = true
        throw new AggregateError([error, rollback], `资源恢复失败，原目录保留于 ${previous}`)
      }
      throw error
    }
  } finally {
    if (!keepBackup) rmSync(recovery, { recursive: true, force: true })
  }
}

export function assertDurableRuntimePaths(roots: string[], paths: (string | null | undefined | false)[]) {
  const temporary = roots.map(root => join(resolveWorkspaceLocation(root), '.tmp'))
  for (const path of paths) {
    if (!path || !isAbsolute(path)) continue
    const resolved = resolveWorkspaceLocation(path)
    if (temporary.some(root => [resolve(path), resolved].some(candidate => {
      const location = relative(root, candidate)
      return location === '' || !isAbsolute(location) && location !== '..' && !location.startsWith('../')
    }))) throw new Error(`平台运行路径不能依赖 .tmp：${path}`)
  }
}

export function instanceStateRoot(dataRoot: string, override?: string, environment = process.env): string {
  const selected = override ?? (environment.HARNESS_INSTANCE_STATE_ROOT || workspaceLocalPath(dataRoot, 'instances'))
  if (selected.startsWith('~') && selected !== '~' && !selected.startsWith('~/')) {
    throw new Error('实例状态目录仅支持当前用户的 ~ 或 ~/ 路径')
  }
  return resolve(dataRoot, expand(selected, userHome(environment)))
}

export function paths(environment = process.env) {
  const root = defaultProgramRoot(environment)
  const dataRoot = defaultAssetRoot(environment)
  return {
    root,
    dataRoot,
    config: join(dataRoot, 'config'),
    local: workspaceLocalPath(dataRoot),
    artifacts: workspaceLocalPath(dataRoot, 'artifacts'),
    instances: instanceStateRoot(dataRoot, undefined, environment),
    programLocal: workspaceLocalPath(root),
    locator: workspaceLocator(environment),
  }
}
