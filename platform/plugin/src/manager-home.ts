import { existsSync, lstatSync, readFileSync, realpathSync, statSync } from 'node:fs'
import { basename, isAbsolute, join, resolve } from 'node:path'
import { workspaceLocator, workspaceLocalPath } from '../../paths.mts'

function checkedFiveRepositoryHome(home: string, selected?: string) {
  if (selected && (!isAbsolute(selected) || resolve(selected) !== home)) {
    throw new Error(`管理助手 HOME 须使用对应的五仓目录：${home}`)
  }
  if (!lstatSync(home, { throwIfNoEntry: false })?.isDirectory() || realpathSync(home) !== home) {
    throw new Error(`缺少已登记的实体管理助手 HOME：${home}`)
  }
  return home
}

export function managerHome(dataRoot: string, environment = process.env): string {
  // HOME 覆盖只属于同一数据工作区；跨目录打包、安装及更新不能继承调用者的身份根。
  let selected = !environment.HARNESS_ASSET_ROOT || resolve(environment.HARNESS_ASSET_ROOT) === resolve(dataRoot)
    ? environment.HARNESS_MANAGER_DSH_HOME : undefined
  const locator = workspaceLocator(environment)
  if (!selected && existsSync(locator)) {
    const workspace = JSON.parse(readFileSync(locator, 'utf8'))
    if (workspace.assetRoot && resolve(workspace.assetRoot) === resolve(dataRoot)) selected = workspace.managerDshHome
  }
  const base = resolve(dataRoot, '..')
  if (basename(base) === 'manager-workspace' && basename(resolve(dataRoot)) === 'harness-engineering-platform-data') {
    return checkedFiveRepositoryHome(resolve(base, '..', 'platform-manager-dsh-home'), selected)
  }
  if (!selected) {
    const candidates = [join(base, 'platform-manager-dsh-home'), ...(base.endsWith('/manager-workspace') ? [resolve(base, '..', 'platform-manager-dsh-home')] : [])]
    selected = candidates.find(path => existsSync(join(path, 'profiles/harness-platform/package.json')))
  }
  if (selected) {
    if (!isAbsolute(selected) || !existsSync(selected) || !statSync(selected).isDirectory()) throw new Error('平台管理助手 HOME 必须是已存在的绝对目录')
    return resolve(selected)
  }
  return workspaceLocalPath(dataRoot, 'platform-home')
}
