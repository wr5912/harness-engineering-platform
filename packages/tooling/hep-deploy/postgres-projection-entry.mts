import { lstatSync, readFileSync, realpathSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { workspaceLocalPath } from '../../host/hep-context/contracts/paths.ts'

export async function loadPostgresProjections(prefix: string, requireInstalled = false) {
  const tool = join(prefix, 'packages/tooling/hep-deploy')
  const descriptor = join(tool, 'package.json')
  const info = lstatSync(descriptor, { throwIfNoEntry: false })
  if (info && (!info.isFile() || realpathSync(descriptor) !== descriptor)) throw new Error('目标程序的部署工具声明须为实体文件')
  const manifest = info ? JSON.parse(readFileSync(descriptor, 'utf8')) : {}
  if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)
    || (manifest.exports !== undefined && (!manifest.exports || typeof manifest.exports !== 'object' || Array.isArray(manifest.exports)))) {
    throw new Error('目标程序的部署工具声明无效')
  }
  const entry = manifest.exports?.['./postgres-projections']
  const current = join(tool, 'postgres-projections.mts')
  const modern = entry !== undefined || manifest.exports?.['./postgres-installation-provider'] !== undefined
    || lstatSync(current, { throwIfNoEntry: false }) !== undefined
  if ((modern || requireInstalled) && entry !== './postgres-projections.mts') throw new Error('目标程序的 PostgreSQL 投影入口声明无效')
  const historical = join(prefix, 'packages/tooling/hep-deploy/platform-support/store/restore-authorities.mts')
  const selected = modern || requireInstalled || info || lstatSync(historical, { throwIfNoEntry: false })
    || lstatSync(workspaceLocalPath(prefix, 'installation.json'), { throwIfNoEntry: false })
  if (!selected) return import('./postgres-projections.mts')
  const source = modern ? current : historical
  if (!lstatSync(source, { throwIfNoEntry: false })?.isFile() || realpathSync(source) !== source) {
    throw new Error('目标程序缺少 PostgreSQL 投影入口实体文件')
  }
  const projections = await import(pathToFileURL(source).href) as typeof import('./postgres-projections.mts')
  if (typeof projections.refreshPostgresProjections !== 'function' || typeof projections.restoreAuthoritativePostgres !== 'function') {
    throw new Error('目标程序的 PostgreSQL 投影入口缺少刷新或恢复操作')
  }
  return projections
}
