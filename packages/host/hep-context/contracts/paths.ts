import { existsSync, readFileSync, realpathSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, isAbsolute, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

export function isHepLabRoot(root: string): boolean {
  return existsSync(join(root, 'tools/hep-lab')) &&
    (existsSync(join(root, '.hep/sources.json')) || existsSync(join(root, '.hep-lab/sources.json')))
}

export function isHepLabLocalFile(path: string): boolean {
  return /^(?:\.tmp|\.local|\.pytest_cache|\.hep-lab|hep-lab\.yaml|\.agents\/skills|\.hep\/(?:state|toolchain|operations|evidence|releases|workspace\.lock\.previous\.yaml))(?:\/|$)/.test(path)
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
  return join(dataRoot, 'runtime/adapters/dsh-container/sources.json')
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

export function workspaceLocalRelativePath(...parts: string[]): string {
  return join('.local', ...parts)
}

export function isSitePath(value: unknown): value is string {
  return typeof value === 'string' && /^\/(?:[A-Za-z0-9_-]+\/)+$/.test(value)
}

export function workspaceLocalPath(dataRoot: string, ...parts: string[]): string {
  return join(resolve(dataRoot), workspaceLocalRelativePath(...parts))
}

export function instanceStateRoot(dataRoot: string, override?: string, environment = process.env): string {
  const selected = override ?? (environment.HARNESS_INSTANCE_STATE_ROOT
    || (environment.XDG_STATE_HOME ? join(environment.XDG_STATE_HOME, 'dsh-dev') : workspaceLocalPath(dataRoot, 'instances')))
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
