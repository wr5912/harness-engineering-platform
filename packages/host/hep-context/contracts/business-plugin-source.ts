import { lstatSync, readFileSync } from 'node:fs'
import { join, relative } from 'node:path'
import manifest from '../resources/directory-layout.json' with { type: 'json' }
import { resolveWorkspaceLocation } from './paths.ts'
import { parseStrictJson } from './strict-json.ts'

export const businessPluginRepositoryId = 'dsh-business-plugins'

export function businessPluginRepositoryPath(root: string) {
  return join(root, manifest.splitWorkspace.pluginRepositories.businessPlugins)
}

/** 源码接入登记与发布来源锁分别核对。 */
export function declaredBusinessPluginSource(data: string, workspace: string) {
  const file = join(data, 'config/repositories.json')
  const info = lstatSync(file, { throwIfNoEntry: false })
  if (!info) return
  if (!info.isFile() || resolveWorkspaceLocation(file) !== file || info.size > 1024 * 1024) {
    throw new Error('仓库登记须为实体 JSON 文件')
  }
  const registry = parseStrictJson(readFileSync(file, 'utf8'), 'config/repositories.json')
  if (registry.schemaVersion !== 1 || !Array.isArray(registry.repositories)) throw new Error('仓库登记格式无效')
  const [entry, duplicate] = registry.repositories.filter(value => value?.id === businessPluginRepositoryId)
  if (!entry) return
  const target = businessPluginRepositoryPath(workspace)
  const main = entry.ref === 'main' && entry.base_ref === undefined && entry.base_commit === undefined
  if (duplicate || entry.path !== relative(data, target) || typeof entry.url !== 'string' || !entry.url
    || typeof entry.ref !== 'string' || !entry.ref || !main && (typeof entry.base_ref !== 'string' || !entry.base_ref
      || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u.test(entry.base_commit ?? ''))) {
    throw new Error('业务插件仓登记须使用目录合同和已核对的 Git 来源')
  }
  return { target, url: entry.url as string, branch: entry.ref as string, baseBranch: main ? 'main' : entry.base_ref as string }
}
