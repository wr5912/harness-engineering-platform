import { lstatSync } from 'node:fs'
import { pathToFileURL } from 'node:url'
import { loadEnvironment, platformEnvPath } from '@harness-engineering-platform/hep-context/environment'
import { programPackageEntry } from '@harness-engineering-platform/hep-context/program-io'
import { programRoot } from '@harness-engineering-platform/hep-context/workspace'
import { invalidateBusinessAuthorityProjection, writeBusinessAuthorityProjection, type BusinessAuthoritySnapshot } from './authority-projection.ts'
import { isPermissionAuditEvent, type ControlEvent, type InstanceBinding, type Restriction, type SessionBinding } from './contract.ts'
import type { ScheduleAdmission } from './runtime-transport.ts'

interface BusinessAuthorityStore {
  loadBusinessAuthority(dataRoot: string, urlFile: string, project?: boolean): Promise<BusinessAuthoritySnapshot>
  refreshBusinessProjection(dataRoot: string, urlFile: string): Promise<{ status: string; sessions: number; restrictions: number }>
  persistBusinessRestriction(dataRoot: string, urlFile: string, value: Restriction, previous?: Restriction): Promise<number>
  persistBusinessSessions(dataRoot: string, urlFile: string, binding: InstanceBinding, sessions: SessionBinding[]): Promise<void>
}

interface BusinessAuthorityPersistence {
  withBusinessAuthoritySnapshot<T>(dataRoot: string, urlFile: string,
    read: (snapshot: BusinessAuthoritySnapshot) => T | Promise<T>): Promise<T>
  persistBusinessRestriction(dataRoot: string, urlFile: string, value: Restriction,
    previous: Restriction | undefined, invalidate: () => void): Promise<number>
  persistBusinessSessions: BusinessAuthorityStore['persistBusinessSessions']
}

interface BusinessPermissionAuditStore {
  appendReplicaPermissionAudit(dataRoot: string, urlFile: string, binding: InstanceBinding,
    events: readonly ControlEvent[]): Promise<string[] | undefined>
}

interface NativeScheduleAuthorityStore {
  useNativeScheduleAdmission(dataRoot: string, urlFile: string, binding: InstanceBinding, sessionId: string,
    subjectId: string, restrictionVersion: number, request: ScheduleAdmission): Promise<boolean>
}

function businessAuthorityUrl(env: ReturnType<typeof loadEnvironment>) {
  const url = env.HEP_DATABASE_URL_FILE.value
  if (env.HEP_INSTANCE_PG_ENABLED.value !== true || typeof url !== 'string' || !url) {
    throw new Error('使用业务控制 PostgreSQL 权威前须配置实例登记与连接文件')
  }
  return url
}

export function createBusinessAuthorityStore(persistence: BusinessAuthorityPersistence): BusinessAuthorityStore {
  function loadBusinessAuthority(dataRoot: string, urlFile: string, project = false) {
    return persistence.withBusinessAuthoritySnapshot(dataRoot, urlFile, snapshot => {
      if (project) writeBusinessAuthorityProjection(dataRoot, snapshot)
      return snapshot
    })
  }
  return {
    loadBusinessAuthority,
    async refreshBusinessProjection(dataRoot, urlFile) {
      const snapshot = await loadBusinessAuthority(dataRoot, urlFile, true)
      return { status: 'projected', sessions: snapshot.sessions.length, restrictions: snapshot.restrictions.length }
    },
    persistBusinessRestriction(dataRoot, urlFile, value, previous) {
      return persistence.persistBusinessRestriction(dataRoot, urlFile, value, previous,
        () => invalidateBusinessAuthorityProjection(dataRoot))
    },
    persistBusinessSessions: persistence.persistBusinessSessions,
  }
}

export async function loadBusinessAuthorityStore(programRoot: string): Promise<BusinessAuthorityStore> {
  const { moduleUrl, declared } = postgresAuthorityEntry(programRoot, 'business-authority-store')
  if (!declared) return import(moduleUrl)
  const { withBusinessAuthoritySnapshot, persistBusinessRestriction, persistBusinessSessions } = await import(moduleUrl) as Partial<BusinessAuthorityPersistence>
  if (typeof withBusinessAuthoritySnapshot !== 'function' || typeof persistBusinessRestriction !== 'function' || typeof persistBusinessSessions !== 'function') {
    throw new Error('业务控制 PostgreSQL 缺少业务权威存储入口')
  }
  return createBusinessAuthorityStore({ withBusinessAuthoritySnapshot, persistBusinessRestriction, persistBusinessSessions })
}

export async function businessAuthorityStore() {
  const root = programRoot(), url = businessAuthorityUrl(loadEnvironment({ root }))
  return { store: await loadBusinessAuthorityStore(root), url }
}

type ExternalAuthority = 'external-invocations' | 'external-management'
type PostgresAuthority = ExternalAuthority | 'business-authority-store' | 'business-permission-audit' | 'native-schedule'

function postgresAuthorityEntry(root: string, name: PostgresAuthority) {
  const historical = name === 'business-authority-store' ? 'business-control' : name
  const { file, declared } = programPackageEntry(root, {
    owner: 'packages/host/hep-persistence-postgres', specifier: `./${name}`, target: `./contracts/${name}.ts`,
    historical: `packages/tooling/hep-deploy/platform-support/store/${historical}.mts`, label: '业务控制 PostgreSQL ',
  })
  return { moduleUrl: pathToFileURL(file).href, declared }
}

export async function businessPermissionAuditStore() {
  const root = programRoot(), url = businessAuthorityUrl(loadEnvironment({ root }))
  const { moduleUrl, declared } = postgresAuthorityEntry(root, 'business-permission-audit')
  if (!declared) return { store: await import(moduleUrl) as BusinessPermissionAuditStore, url }
  const { appendPermissionAuditEvents } = await import(moduleUrl) as {
    appendPermissionAuditEvents: BusinessPermissionAuditStore['appendReplicaPermissionAudit']
  }
  if (typeof appendPermissionAuditEvents !== 'function') throw new Error('业务控制 PostgreSQL 缺少权限审计入口')
  const store: BusinessPermissionAuditStore = {
    appendReplicaPermissionAudit: (data, file, binding, events) =>
      appendPermissionAuditEvents(data, file, binding, events.filter(isPermissionAuditEvent)),
  }
  return { store, url }
}

export async function nativeScheduleAuthorityStore() {
  const root = programRoot(), url = businessAuthorityUrl(loadEnvironment({ root }))
  const { moduleUrl } = postgresAuthorityEntry(root, 'native-schedule')
  const store = await import(moduleUrl) as NativeScheduleAuthorityStore
  if (typeof store.useNativeScheduleAdmission !== 'function') throw new Error('业务控制 PostgreSQL 缺少原生日程入口')
  return { store, url }
}

export function externalPostgresAuthorityEntry(root: string, name: ExternalAuthority) {
  return postgresAuthorityEntry(root, name)
}

export function externalBusinessAuthorityLocation(root: string) {
  try { lstatSync(platformEnvPath(root)) } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return
    throw error
  }
  const env = loadEnvironment({ root, requirePlatform: true })
  if (env.HEP_BUSINESS_CONTROL_PG_ENABLED.value !== true) return
  return { root, url: businessAuthorityUrl(env) }
}
