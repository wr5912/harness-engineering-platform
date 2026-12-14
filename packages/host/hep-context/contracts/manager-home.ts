import { existsSync, readFileSync, statSync } from 'node:fs'
import { basename, isAbsolute, join, resolve } from 'node:path'
import { workspaceLocator, workspaceLocalPath } from './paths.ts'

export function managerHomeSource(dataRoot: string, environment = process.env): string {
  let selected = !environment.HARNESS_ASSET_ROOT || resolve(environment.HARNESS_ASSET_ROOT) === resolve(dataRoot)
    ? environment.HARNESS_MANAGER_DSH_HOME : undefined
  const locator = workspaceLocator(environment)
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
    const path = resolve(selected), source = resolve(path, '../../..')
    return path === workspaceLocalPath(source, 'home') && basename(source) === 'platform-manager-dsh-home'
      && existsSync(join(source, '.git')) ? source : path
  }
  return workspaceLocalPath(dataRoot, 'platform-home')
}

export function managerHome(dataRoot: string, environment = process.env): string {
  const source = managerHomeSource(dataRoot, environment)
  return basename(source) === 'platform-manager-dsh-home' && existsSync(join(source, '.git'))
    ? workspaceLocalPath(source, 'home') : source
}
