import { existsSync, lstatSync, readFileSync, realpathSync } from 'node:fs'
import { basename, isAbsolute, join, resolve } from 'node:path'
import { workspaceLocator } from './paths.ts'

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
    const root = basename(base) === 'manager-workspace' ? resolve(base, '..') : base
    selected = join(root, 'platform-manager-dsh-home')
  }
  const path = resolve(selected)
  if (!isAbsolute(selected) || !lstatSync(path, { throwIfNoEntry: false })?.isDirectory() || realpathSync(path) !== path) {
    throw new Error(`缺少已登记的实体管理助手 HOME：${path}`)
  }
  return path
}

export function managerHome(dataRoot: string, environment = process.env): string {
  return managerHomeSource(dataRoot, environment)
}
