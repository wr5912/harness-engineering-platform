import { existsSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { isAbsolute, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

function expand(value: string, home: string) {
  return value === '~' ? home : value.startsWith('~/') ? join(home, value.slice(2)) : value
}

export function defaultProgramRoot(environment = process.env): string {
  const selected = environment.HEP_ROOT || environment.HARNESS_PROGRAM_ROOT
  if (selected) return resolve(expand(selected, environment.HOME || homedir()))
  if (typeof import.meta.url === 'string') return resolve(fileURLToPath(new URL('../', import.meta.url)))
  throw new Error('缺少程序根，请设置 HEP_ROOT')
}

export function workspaceLocator(environment = process.env): string {
  return join(environment.XDG_CONFIG_HOME || join(environment.HOME || homedir(), '.config'),
    'harness-engineering-platform/workspace.json')
}

export function defaultAssetRoot(environment = process.env): string {
  const home = environment.HOME || homedir()
  const selected = environment.HEP_DATA_ROOT || environment.HARNESS_ASSET_ROOT
  if (selected) return resolve(expand(selected, home))
  const locator = workspaceLocator(environment)
  if (!existsSync(locator)) return join(home, 'harness-engineering-platform-data')
  const value = JSON.parse(readFileSync(locator, 'utf8'))
  if (typeof value?.assetRoot !== 'string' || !isAbsolute(value.assetRoot)) throw new Error('部署定位文件必须包含绝对 assetRoot')
  return resolve(value.assetRoot)
}

export function workspaceLocalPath(dataRoot: string, ...parts: string[]): string {
  return join(resolve(dataRoot), '.local', ...parts)
}

export function instanceStateRoot(dataRoot: string, override?: string, environment = process.env): string {
  const selected = override ?? (environment.HARNESS_INSTANCE_STATE_ROOT
    || (environment.XDG_STATE_HOME ? join(environment.XDG_STATE_HOME, 'dsh-dev') : workspaceLocalPath(dataRoot, 'instances')))
  if (selected.startsWith('~') && selected !== '~' && !selected.startsWith('~/')) {
    throw new Error('实例状态目录仅支持当前用户的 ~ 或 ~/ 路径')
  }
  return resolve(dataRoot, expand(selected, environment.HOME || homedir()))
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

if (typeof import.meta.url === 'string' && process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    if (process.argv.slice(2).every(value => value === '--json')) console.log(JSON.stringify(paths(), null, 2))
    else throw new Error('使用 hep paths --json')
  } catch (error) {
    console.error(`hep paths: ${(error as Error).message}`)
    process.exitCode = 2
  }
}
