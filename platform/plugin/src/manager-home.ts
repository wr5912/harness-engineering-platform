import { existsSync, readFileSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { isAbsolute, join, resolve } from 'node:path'

export function managerHome(dataRoot: string, environment = process.env): string {
  // HOME 覆盖只属于同一数据工作区；跨目录打包、安装及更新不能继承调用者的身份根。
  let selected = !environment.HARNESS_ASSET_ROOT || resolve(environment.HARNESS_ASSET_ROOT) === resolve(dataRoot)
    ? environment.HARNESS_MANAGER_DSH_HOME : undefined
  const locator = join(environment.XDG_CONFIG_HOME || join(environment.HOME || homedir(), '.config'), 'harness-engineering-platform/workspace.json')
  if (!selected && existsSync(locator)) {
    const workspace = JSON.parse(readFileSync(locator, 'utf8'))
    if (workspace.assetRoot && resolve(workspace.assetRoot) === resolve(dataRoot)) selected = workspace.managerDshHome
  }
  if (!selected) {
    const base = resolve(dataRoot, '..')
    const candidates = [join(base, 'platform-manager-dsh-home'), ...(base.endsWith('/manager-workspace') ? [resolve(base, '..', 'platform-manager-dsh-home')] : [])]
    selected = candidates.find(path => existsSync(join(path, 'profiles/harness-platform/package.json')))
  }
  if (selected) {
    if (!isAbsolute(selected) || !existsSync(selected) || !statSync(selected).isDirectory()) throw new Error('平台管理助手 HOME 必须是已存在的绝对目录')
    return resolve(selected)
  }
  return join(resolve(dataRoot), '.local/platform-home')
}
