import { lstatSync, readlinkSync } from 'node:fs'
import { posix, resolve } from 'node:path'
import { pluginCatalogSourcePath } from '../../packages/host/hep-context/contracts/plugin-catalog.ts'
import type { Context, Finding } from './types.mts'

export const historicalPluginCatalog = 'packages/tooling/hep-deploy/platform-support/plugin/catalog.json'
export const pluginCatalogPackage = '@harness-engineering-platform/hep-context'
export const pluginCatalogExport = './plugin-catalog-data'
const catalogOwner = posix.dirname(posix.dirname(pluginCatalogSourcePath))
const catalogTarget = './' + posix.relative(catalogOwner, pluginCatalogSourcePath)

export function catalogLocationFindings(read: Context['read'], root?: string): Finding[] {
  const path = root && resolve(root, historicalPluginCatalog)
  const entry = path ? lstatSync(path, { throwIfNoEntry: false }) : undefined
  if (!entry && !read(historicalPluginCatalog)) return []
  const target = posix.relative(posix.dirname(historicalPluginCatalog), pluginCatalogSourcePath)
  if (path && entry?.isSymbolicLink() && readlinkSync(path) === target) return []
  return [{ path: historicalPluginCatalog, message: `旧插件目录仅可保留指向 ${pluginCatalogSourcePath} 的相对符号链接` }]
}

export function catalogExportFindings(owner?: { directory: string; manifest: { exports?: Record<string, unknown> } }): Finding[] {
  if (owner?.directory === catalogOwner && owner.manifest.exports?.[pluginCatalogExport] === catalogTarget) return []
  return [{ path: catalogOwner + '/package.json', message: `H01 插件目录须通过 ${pluginCatalogExport} 精确指向 ${catalogTarget}` }]
}
