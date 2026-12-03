import { randomUUID } from 'node:crypto'
import { lstatSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { hostname } from 'node:os'
import { dirname, join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { loadEnvironment, platformEnvPath } from '../../../env/config.mts'
import type { BusinessAuthoritySnapshot } from '../../../store/business-control.mts'
import { programRoot, workspaceIdentity, workspaceLocalPath } from '../workspace.ts'

function authorityPath(assetRoot: string) {
  return workspaceLocalPath(assetRoot, 'cache', 'business-control.cache.json')
}

function binding(assetRoot: string) {
  const { id, root } = workspaceIdentity(assetRoot)
  return { id, root, host: hostname() }
}

export function readBusinessAuthorityProjection(assetRoot: string): BusinessAuthoritySnapshot | undefined {
  const path = authorityPath(assetRoot)
  try {
    const stat = lstatSync(path)
    if (!stat.isFile() || stat.mode & 0o277) return
    const { schema, cache, workspace, value } = JSON.parse(readFileSync(path, 'utf8'))
    const expected = binding(assetRoot)
    if (schema !== 1 || cache !== true || workspace?.id !== expected.id || workspace?.root !== expected.root
      || workspace?.host !== expected.host || !Number.isSafeInteger(value?.restrictionVersion)
      || value.restrictionVersion < 0 || !Array.isArray(value.sessions) || !Array.isArray(value.restrictions)) return
    return value
  } catch { return }
}

export function invalidateBusinessAuthorityProjection(assetRoot: string) {
  rmSync(authorityPath(assetRoot), { force: true })
}

export function writeBusinessAuthorityProjection(assetRoot: string, value: BusinessAuthoritySnapshot) {
  const path = authorityPath(assetRoot), temporary = `${path}.${randomUUID()}.tmp`
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
  try {
    const report = { schema: 1, cache: true, generatedAt: new Date().toISOString(), workspace: binding(assetRoot), value }
    writeFileSync(temporary, JSON.stringify(report) + '\n', { mode: 0o400, flag: 'wx' })
    renameSync(temporary, path)
  } finally { rmSync(temporary, { force: true }) }
}

function businessAuthorityUrl(env: ReturnType<typeof loadEnvironment>) {
  const url = env.HEP_DATABASE_URL_FILE.value
  if (env.HEP_INSTANCE_PG_ENABLED.value !== true || typeof url !== 'string' || !url) {
    throw new Error('使用业务控制 PostgreSQL 权威前须配置实例登记与连接文件')
  }
  return url
}

export async function businessAuthorityStore() {
  const root = programRoot(), url = businessAuthorityUrl(loadEnvironment({ root }))
  const urlModule = pathToFileURL(join(root, 'platform/store/business-control.mts')).href
  return { store: await import(urlModule) as typeof import('../../../store/business-control.mts'), url }
}

export async function businessPermissionAuditStore() {
  const root = programRoot(), url = businessAuthorityUrl(loadEnvironment({ root }))
  const module = pathToFileURL(join(root, 'platform/store/business-permission-audit.mts')).href
  return { store: await import(module) as typeof import('../../../store/business-permission-audit.mts'), url }
}

export async function nativeScheduleAuthorityStore() {
  const root = programRoot(), url = businessAuthorityUrl(loadEnvironment({ root }))
  const module = pathToFileURL(join(root, 'platform/store/native-schedule.mts')).href
  return { store: await import(module) as typeof import('../../../store/native-schedule.mts'), url }
}

async function externalAuthorityLocation() {
  const root = programRoot()
  try { lstatSync(platformEnvPath(root)) } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return
    throw error
  }
  const configuration = await import(pathToFileURL(join(root, 'platform/env/config.mts')).href) as typeof import('../../../env/config.mts')
  const env = configuration.loadEnvironment({ root })
  if (env.HEP_BUSINESS_CONTROL_PG_ENABLED.value !== true) return
  return { root, url: businessAuthorityUrl(env) }
}

export async function externalInvocationAuthorityStore() {
  const location = await externalAuthorityLocation()
  if (!location) return
  const module = pathToFileURL(join(location.root, 'platform/store/external-invocations.mts')).href
  return { store: await import(module) as typeof import('../../../store/external-invocations.mts'), url: location.url }
}

export async function externalManagementAuthorityStore() {
  const location = await externalAuthorityLocation()
  if (!location) return
  const module = pathToFileURL(join(location.root, 'platform/store/external-management.mts')).href
  return { store: await import(module) as typeof import('../../../store/external-management.mts'), url: location.url }
}
