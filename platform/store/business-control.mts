import { createHash } from 'node:crypto'
import { lstatSync, readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { hostname } from 'node:os'
import { join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { workspaceIdentity, workspaceLocalPath } from '../plugin/src/workspace.ts'
import type { InstanceBinding, Restriction, SessionBinding } from '../plugin/src/business-control/contracts.ts'
import { assertInstanceAuthority, legacyBusinessInstanceBindings, useInstanceDatabase } from './instances.mts'
import { createStore, readDatabaseUrl } from './store.mts'
import { appendAuditEvent } from './audit.mts'
import { readLegacyExternalAccess } from './external-legacy.mts'
import { readLegacyExternalManagement } from './external-management-legacy.mts'
import { importExternalAudit, readLegacyExternalAudit, stagedExternalAuditMatches } from './external-audit.mts'
import { invalidateBusinessAuthorityProjection, readBusinessAuthorityProjection, writeBusinessAuthorityProjection } from '../plugin/src/business-control/authority.ts'

const { sql } = createRequire(new URL('../plugin/package.json', import.meta.url))('kysely') as typeof import('../plugin/node_modules/kysely/dist/index.js')
type Issue = { kind: 'session' | 'restriction'; id: string; reason: string }
type InstanceIdentity = { agent: string; generation?: string }
type HistoricalRow = { kind: Issue['kind']; id: string; instance: string; value: SessionBinding | Restriction }
type ArchivedRow = HistoricalRow | {
  kind: 'external-session' | 'external-invocation'; id: string; instance: string; value: unknown
}

function table(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

function readLegacyBusinessControl(dataRoot: string) {
  const path = workspaceLocalPath(dataRoot, 'business-control', 'state.json')
  let bytes: Buffer | undefined
  try {
    if (!lstatSync(path).isFile()) throw new Error('业务控制状态必须是普通文件')
    bytes = readFileSync(path)
  } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error }
  const state = bytes ? JSON.parse(bytes.toString('utf8')) : {
    schemaVersion: 1, restrictionVersion: 0, sessions: {}, restrictions: {},
  }
  if (state.schemaVersion !== 1 || !Number.isSafeInteger(state.restrictionVersion) || state.restrictionVersion < 0
    || !table(state.sessions) || !table(state.restrictions)
    || state.instances !== undefined && !table(state.instances)) throw new Error('业务控制状态格式或限制版本无效')
  return { state, digest: createHash('sha256').update(bytes ?? '').digest('hex') }
}

function readBusinessControlSources(dataRoot: string) {
  const { state, digest: managedDigest } = readLegacyBusinessControl(dataRoot)
  const external = readLegacyExternalAccess(dataRoot), management = readLegacyExternalManagement(dataRoot)
  const audit = readLegacyExternalAudit(dataRoot)
  const accessDigest = external.digest
    ? createHash('sha256').update('hep:business-control:external:v1\0').update(managedDigest, 'hex').update(external.digest, 'hex').digest('hex')
    : managedDigest
  const managementDigest = management.digest
    ? createHash('sha256').update('hep:business-control:external-management:v1\0').update(accessDigest, 'hex').update(management.digest, 'hex').digest('hex')
    : accessDigest
  const digest = audit.digest
    ? createHash('sha256').update('hep:business-control:external-audit:v1\0').update(managementDigest, 'hex').update(audit.digest, 'hex').digest('hex')
    : managementDigest
  return { state, digest, external, management, audit }
}

function externalArchiveRows(source: ReturnType<typeof readLegacyExternalAccess>): ArchivedRow[] {
  return [
    ...source.sessions.map(value => ({ kind: 'external-session' as const, id: value.id, instance: value.instanceId, value })),
    ...source.invocations.map(value => ({ kind: 'external-invocation' as const, id: value.id, instance: value.instanceId, value })),
  ]
}

function inspectBusinessControl(dataRoot: string, activeInstances: ReadonlyMap<string, InstanceIdentity>) {
  const workspace = workspaceIdentity(dataRoot)
  const { state, digest, external, management, audit } = readBusinessControlSources(dataRoot)
  const issues: Issue[] = []
  const sessions: SessionBinding[] = []
  const restrictions: Restriction[] = []
  const historical: HistoricalRow[] = []
  const recorded = (instance: string, agent: string) => {
    const binding = state.instances?.[instance]
    return !!binding && binding.instanceId === instance && binding.agentId === agent && binding.workspaceId === workspace.id
  }
  for (const [id, value] of Object.entries(state.sessions)) {
    const session = value as SessionBinding
    const current = activeInstances.get(session?.instanceId)
    if (!table(session) || id !== session.sessionId || !session.subjectId || typeof session.subjectId !== 'string'
      || session.subject?.id !== session.subjectId || !Number.isFinite(Date.parse(session.createdAt))
      || !session.agentId || !session.runtimeGeneration) {
      issues.push({ kind: 'session', id, reason: '会话身份、归属或时间无效' })
    } else if (session.workspaceId === workspace.id && current?.agent === session.agentId && current.generation === session.runtimeGeneration) {
      sessions.push(session)
    } else if (session.workspaceId === workspace.id && recorded(session.instanceId, session.agentId)) {
      historical.push({ kind: 'session', id, instance: session.instanceId, value: session })
    } else issues.push({ kind: 'session', id, reason: '旧会话缺少可核对的本工作区实例登记' })
  }
  for (const [id, value] of Object.entries(state.restrictions)) {
    const restriction = value as Restriction
    if (!table(restriction) || id !== restriction.id || typeof restriction.active !== 'boolean'
      || !Array.isArray(restriction.deniedActions) || restriction.deniedActions.some(action => typeof action !== 'string')
      || typeof restriction.reason !== 'string' || !table(restriction.scope)) {
      issues.push({ kind: 'restriction', id, reason: '限制条目或作用域无效' })
    } else {
      const scope = restriction.scope
      const owned = [workspace.id, workspace.root, ...workspace.legacyRoots].includes(scope.workspaceId)
      const current = scope.instanceId && activeInstances.get(scope.instanceId)
      if (owned && (!scope.instanceId || current && current.agent === scope.agentId
        && (!scope.runtimeGeneration || current.generation === scope.runtimeGeneration))) {
        restrictions.push(restriction)
      } else if (owned && scope.instanceId && recorded(scope.instanceId, scope.agentId)) {
        historical.push({ kind: 'restriction', id, instance: scope.instanceId, value: restriction })
      } else issues.push({ kind: 'restriction', id, reason: '限制作用域缺少可核对的本工作区实例登记' })
    }
  }
  const archived = [...historical, ...externalArchiveRows(external)]
  const rowCount = sessions.length + restrictions.length + archived.length + management.registrations.length + management.receipts.length + audit.records.length
  return { workspace, digest, restrictionVersion: state.restrictionVersion as number, sessions, restrictions, archived, external, management, audit, rowCount, issues }
}

function summarizeBusinessControl(value: ReturnType<typeof inspectBusinessControl>) {
  return { workspace_id: value.workspace.id, source_digest: value.digest, restriction_version: value.restrictionVersion,
    sessions: value.sessions.length, restrictions: value.restrictions.length,
    archived_sessions: value.archived.filter(row => row.kind === 'session').length,
    archived_restrictions: value.archived.filter(row => row.kind === 'restriction').length,
    external_sessions: value.external.sessions.length, external_invocations: value.external.invocations.length,
    external_registrations: value.management.registrations.length, external_management_receipts: value.management.receipts.length,
    external_audit_records: value.audit.records.length, issues: value.issues }
}

export function planBusinessControlImport(dataRoot: string) {
  const instances = legacyBusinessInstanceBindings(dataRoot)
  return { ...summarizeBusinessControl(inspectBusinessControl(dataRoot, instances.bindings)), instance_authority: 'filesystem', instance_issues: instances.issues }
}

type ControlStore = ReturnType<typeof createStore>
type Workspace = ReturnType<typeof workspaceIdentity>
type ActiveBinding = { id: string; name: string; agent: string; generation?: string }

async function insertExternalManagement(db: ControlStore, workspaceId: string, source: ReturnType<typeof readLegacyExternalManagement>) {
  for (const row of source.registrations) {
    await sql`insert into hep.external_registrations (workspace_id, instance_id, revision, payload)
      values (${workspaceId}, ${row.id}, ${row.revision}, ${JSON.stringify(row)}::jsonb)`.execute(db)
  }
  for (const row of source.receipts) {
    await sql`insert into hep.external_management_receipts (workspace_id, request_id, input_digest, instance_id)
      values (${workspaceId}, ${row.id}, ${row.digest}, ${row.instanceId})`.execute(db)
  }
}

async function currentBindings(db: ControlStore, workspace: Workspace) {
  const { rows } = await sql<ActiveBinding>`
    select id, name, agent_id as agent, payload->'business_control'->>'runtime_generation' as generation from hep.instances
    where workspace_id = ${workspace.id} and deleted_at is null for share`.execute(db)
  return new Map(rows.map(row => [row.name, row]))
}

export function planBusinessControlPostgresImport(dataRoot: string, urlFile: string) {
  return useInstanceDatabase(dataRoot, urlFile, async (db, workspace) => {
    const input = inspectBusinessControl(dataRoot, await currentBindings(db, workspace))
    return { ...summarizeBusinessControl(input), instance_authority: 'postgres', instance_issues: [] }
  })
}

export async function importBusinessControl(dataRoot: string, urlFile: string, expectedDigest: string) {
  const workspace = workspaceIdentity(dataRoot)
  const db = createStore(readDatabaseUrl(urlFile))
  try {
    return await db.transaction().execute(async transaction => {
      const lock = 'hep:import:business-control:' + workspace.id
      await sql`select pg_advisory_xact_lock(hashtextextended(${lock},0))`.execute(transaction)
      await assertInstanceAuthority(transaction, workspace)
      const bindings = await currentBindings(transaction, workspace)
      const input = inspectBusinessControl(dataRoot, bindings)
      if (input.issues.length || input.digest !== expectedDigest) throw new Error('业务控制对账有未解决的条目，或来源快照已变化')
      const existing = (await sql<{ source_digest: string }>`select source_digest from hep.domain_imports
        where workspace_id = ${workspace.id} and domain = 'business-control'`.execute(transaction)).rows[0]
      if (existing) {
        if (existing.source_digest !== expectedDigest) throw new Error('业务控制域已有不同来源的导入回执')
        return { status: 'unchanged', ...summarizeBusinessControl(input) }
      }
      for (const session of input.sessions) {
        await sql`insert into hep.business_sessions (instance_id, session_id, owner, created_at, payload)
          values (${bindings.get(session.instanceId)!.id}, ${session.sessionId}, ${session.subjectId},
            ${session.createdAt}::timestamptz, ${JSON.stringify(session)}::jsonb)`.execute(transaction)
      }
      for (const restriction of input.restrictions) {
        const instance = restriction.scope.instanceId ? bindings.get(restriction.scope.instanceId)!.id : null
        await sql`insert into hep.restrictions (id, instance_id, workspace_id, kind, scope, resolved_at, payload)
          values (${restriction.id}, ${instance}, ${workspace.id}, 'denied-actions',
            ${JSON.stringify(restriction.scope)}::jsonb, ${restriction.active ? null : new Date().toISOString()}::timestamptz,
            ${JSON.stringify(restriction)}::jsonb)`.execute(transaction)
      }
      for (const row of input.archived) {
        await sql`insert into hep.business_control_archive (workspace_id, row_kind, legacy_id, legacy_instance_name, payload)
          values (${workspace.id}, ${row.kind}, ${row.id}, ${row.instance}, ${JSON.stringify(row.value)}::jsonb)`.execute(transaction)
      }
      await insertExternalManagement(transaction, workspace.id, input.management)
      await importExternalAudit(transaction, workspace.id, input.audit.records)
      await sql`insert into hep.business_control_epochs (workspace_id, restriction_version)
        values (${workspace.id}, ${input.restrictionVersion})`.execute(transaction)
      if (readBusinessControlSources(dataRoot).digest !== expectedDigest) throw new Error('导入期间业务控制状态发生变化，事务已取消')
      await sql`insert into hep.domain_imports (workspace_id, domain, source_digest, row_count, external_access_imported, external_management_imported, external_audit_imported)
        values (${workspace.id}, 'business-control', ${expectedDigest}, ${input.rowCount}, true, true, true)`.execute(transaction)
      await appendAuditEvent(transaction, workspace.id, { actor: 'local-operator', action: 'migrate',
        objectKind: 'business-control-domain', objectId: expectedDigest, outcome: 'imported' })
      return { status: 'imported', ...summarizeBusinessControl(input) }
    })
  } finally { await db.destroy() }
}

export interface BusinessAuthoritySnapshot {
  restrictionVersion: number
  sessions: SessionBinding[]
  restrictions: Restriction[]
}

export async function useBusinessAuthority<T>(dataRoot: string, urlFile: string,
  operation: (db: ControlStore, workspace: Workspace) => Promise<T>): Promise<T> {
  const db = createStore(readDatabaseUrl(urlFile))
  const workspace = workspaceIdentity(dataRoot)
  try {
    const scoped = await sql`select 1 from hep.workspaces w join hep.domain_imports d on d.workspace_id = w.id
      where w.id = ${workspace.id} and w.root = ${workspace.root} and w.host = ${hostname()}
      and d.domain = 'business-control' and d.activated_at is not null`.execute(db)
    if (!scoped.rows.length) throw new Error('当前工作区的业务控制 PostgreSQL 权威尚未激活')
    return await operation(db, workspace)
  } finally { await db.destroy() }
}

export function useExternalBusinessAuthority<T>(dataRoot: string, urlFile: string,
  operation: (db: ControlStore, workspace: Workspace) => Promise<T>): Promise<T> {
  return useBusinessAuthority(dataRoot, urlFile, async (db, workspace) => {
    const { rows: [receipt] } = await sql<{ external_access_imported: boolean }>`select external_access_imported
      from hep.domain_imports where workspace_id = ${workspace.id} and domain = 'business-control'`.execute(db)
    if (!receipt?.external_access_imported) {
      throw Object.assign(new Error('外接会话数据尚未随业务控制域迁移'), { code: 'external_migration_required' })
    }
    return operation(db, workspace)
  })
}

type ExternalImportFlags = { external_access_imported: boolean; external_management_imported: boolean; external_audit_imported: boolean }

function externalBackfillSnapshot(dataRoot: string, flags: ExternalImportFlags) {
  const access = flags.external_access_imported ? undefined : readLegacyExternalAccess(dataRoot)
  const management = flags.external_management_imported ? undefined : readLegacyExternalManagement(dataRoot)
  const audit = flags.external_audit_imported ? undefined : readLegacyExternalAudit(dataRoot)
  const digest = createHash('sha256').update(JSON.stringify(['hep:external-backfill:v1',
    access ? access.digest ?? 'absent' : 'imported', management ? management.digest ?? 'absent' : 'imported',
    audit ? audit.digest ?? 'absent' : 'imported'])).digest('hex')
  return { access, management, audit, digest }
}

async function reconcileExternalArchive(db: ControlStore, workspaceId: string, expected: ArchivedRow[]) {
  for (const row of expected) {
    await sql`insert into hep.business_control_archive (workspace_id, row_kind, legacy_id, legacy_instance_name, payload)
      values (${workspaceId}, ${row.kind}, ${row.id}, ${row.instance}, ${JSON.stringify(row.value)}::jsonb)
      on conflict (workspace_id, row_kind, legacy_id) do nothing`.execute(db)
  }
  const { rows: [result] } = await sql<{ differences: boolean }>`
    with legacy as (select * from jsonb_to_recordset(${JSON.stringify(expected)}::jsonb)
      as x(kind text, id text, instance text, value jsonb)),
    archived as (select row_kind as kind, legacy_id as id, legacy_instance_name as instance, payload as value
      from hep.business_control_archive where workspace_id = ${workspaceId}
      and row_kind in ('external-session', 'external-invocation'))
    select exists(select 1 from legacy full join archived using (kind, id)
      where legacy.instance is distinct from archived.instance or legacy.value is distinct from archived.value) as differences`.execute(db)
  if (result?.differences !== false) throw new Error('已有外接会话归档与冻结来源不一致，补录已取消')
}

export function backfillExternalBusinessControl(dataRoot: string, urlFile: string, expectedDigest?: string) {
  return useBusinessAuthority(dataRoot, urlFile, (db, workspace) => db.transaction().execute(async transaction => {
    if (expectedDigest !== undefined) {
      const lock = 'hep:import:business-control:' + workspace.id
      await sql`select pg_advisory_xact_lock(hashtextextended(${lock},0))`.execute(transaction)
    }
    const { rows: [flags] } = await sql<ExternalImportFlags>`select external_access_imported, external_management_imported, external_audit_imported
      from hep.domain_imports where workspace_id = ${workspace.id} and domain = 'business-control' and activated_at is not null`.execute(transaction)
    if (!flags) throw new Error('当前工作区的业务控制 PostgreSQL 权威尚未激活')
    if (flags.external_access_imported && flags.external_management_imported && flags.external_audit_imported) return { status: 'unchanged', workspace_id: workspace.id }
    const source = externalBackfillSnapshot(dataRoot, flags)
    const report = { workspace_id: workspace.id, source_digest: source.digest, ...flags,
      external_sessions: source.access?.sessions.length ?? 0, external_invocations: source.access?.invocations.length ?? 0,
      external_registrations: source.management?.registrations.length ?? 0, external_management_receipts: source.management?.receipts.length ?? 0,
      external_audit_records: source.audit?.records.length ?? 0 }
    if (expectedDigest === undefined) return { status: 'planned', ...report }
    if (source.digest !== expectedDigest) throw new Error('外接补录来源已变化，请重新对账')
    if (source.access) await reconcileExternalArchive(transaction, workspace.id, externalArchiveRows(source.access))
    if (source.management) await insertExternalManagement(transaction, workspace.id, source.management)
    if (source.audit) await importExternalAudit(transaction, workspace.id, source.audit.records)
    if (externalBackfillSnapshot(dataRoot, flags).digest !== expectedDigest) throw new Error('补录期间外接状态发生变化，事务已取消')
    await sql`update hep.domain_imports set external_access_imported = true, external_management_imported = true, external_audit_imported = true
      where workspace_id = ${workspace.id} and domain = 'business-control'`.execute(transaction)
    await appendAuditEvent(transaction, workspace.id, { actor: 'local-operator', action: 'backfill',
      objectKind: 'external-business-control', objectId: expectedDigest, outcome: 'imported' })
    return { status: 'imported', ...report, external_access_imported: true, external_management_imported: true, external_audit_imported: true }
  }))
}

export async function activateBusinessControl(dataRoot: string, urlFile: string, expectedDigest: string) {
  const workspace = workspaceIdentity(dataRoot)
  const db = createStore(readDatabaseUrl(urlFile))
  if (readBusinessControlSources(dataRoot).digest !== expectedDigest) throw new Error('业务控制旧状态已变化，请重新对账')
  try {
    return await db.transaction().execute(async transaction => {
      const lock = 'hep:import:business-control:' + workspace.id
      await sql`select pg_advisory_xact_lock(hashtextextended(${lock},0))`.execute(transaction)
      const receipt = (await sql<{ row_count: number; activated_at: Date | null; source_digest: string }>`select row_count, activated_at, source_digest
        from hep.domain_imports d join hep.workspaces w on w.id=d.workspace_id
        where w.id = ${workspace.id} and w.root = ${workspace.root} and w.host = ${hostname()}
        and d.domain = 'business-control'`.execute(transaction)).rows[0]
      if (!receipt || receipt.source_digest !== expectedDigest) throw new Error('未找到符合当前来源的业务控制迁移回执')
      if (!receipt.activated_at) {
        await assertInstanceAuthority(transaction, workspace)
        const bindings = await currentBindings(transaction, workspace)
        const input = inspectBusinessControl(dataRoot, bindings)
        const matches = await stagedBusinessControlMatches(transaction, workspace, input)
        const auditMatches = await stagedExternalAuditMatches(transaction, workspace.id, input.audit.records)
        if (!matches || !auditMatches || input.issues.length || input.rowCount !== receipt.row_count
          || readBusinessControlSources(dataRoot).digest !== expectedDigest) {
          throw new Error('业务控制记录数量或来源在激活前发生变化')
        }
        await sql`update hep.domain_imports set activated_at = now()
          where workspace_id = ${workspace.id} and domain = 'business-control'`.execute(transaction)
      }
      return { status: 'activated', workspace_id: workspace.id, row_count: receipt.row_count, source_digest: expectedDigest }
    })
  } finally { await db.destroy() }
}

async function stagedBusinessControlMatches(db: ControlStore, workspace: Workspace, input: ReturnType<typeof inspectBusinessControl>) {
  const expected = [
    ...input.sessions.map(payload => ({ kind: 'session', id: payload.sessionId, payload })),
    ...input.restrictions.map(payload => ({ kind: 'restriction', id: payload.id, payload })),
    ...input.archived.map(row => ({ kind: 'archived-' + row.kind, id: row.id, payload: row.value })),
    ...input.management.registrations.map(value => ({ kind: 'external-registration', id: value.id, payload: { revision: value.revision, value } })),
    ...input.management.receipts.map(value => ({ kind: 'external-management-receipt', id: value.id, payload: value })),
  ]
  const { rows } = await sql<{ differences: boolean }>`
    with legacy as (select * from jsonb_to_recordset(${JSON.stringify(expected)}::jsonb) as x(kind text, id text, payload jsonb)),
    staged as (
      select 'session' as kind, s.session_id as id, s.payload from hep.business_sessions s
      join hep.instances i on i.id = s.instance_id where i.workspace_id = ${workspace.id}
      union all select 'restriction', id, payload from hep.restrictions where workspace_id = ${workspace.id}
      union all select 'archived-' || row_kind, legacy_id, payload from hep.business_control_archive where workspace_id = ${workspace.id}
      union all select 'external-registration', instance_id, jsonb_build_object('revision', revision, 'value', payload)
        from hep.external_registrations where workspace_id = ${workspace.id}
      union all select 'external-management-receipt', request_id, jsonb_build_object('id', request_id, 'digest', input_digest, 'instanceId', instance_id)
        from hep.external_management_receipts where workspace_id = ${workspace.id}
    )
    select exists(select 1 from legacy full join staged using (kind, id)
      where legacy.payload is distinct from staged.payload) as differences`.execute(db)
  return rows[0]?.differences === false
}

export function loadBusinessAuthority(dataRoot: string, urlFile: string, project = false): Promise<BusinessAuthoritySnapshot> {
  return useBusinessAuthority(dataRoot, urlFile, (db, workspace) => db.transaction()
    .setIsolationLevel('repeatable read').execute(async transaction => {
      const epoch = (await sql<{ version: string }>`select restriction_version as version from hep.business_control_epochs
        where workspace_id = ${workspace.id} for share`.execute(transaction)).rows[0]
      const restrictionVersion = Number(epoch?.version)
      if (!Number.isSafeInteger(restrictionVersion) || restrictionVersion < 0) throw new Error('业务控制限制版本无效')
      const sessions = await sql<{ payload: SessionBinding }>`select s.payload from hep.business_sessions s
        join hep.instances i on i.id = s.instance_id and i.deleted_at is null
        where i.workspace_id = ${workspace.id} and s.payload->>'runtimeGeneration' = i.payload->'business_control'->>'runtime_generation'
        order by s.session_id`.execute(transaction)
      const restrictions = await sql<{ payload: Restriction }>`select payload from hep.restrictions
        where workspace_id = ${workspace.id} order by id`.execute(transaction)
      const snapshot = { restrictionVersion, sessions: sessions.rows.map(row => row.payload), restrictions: restrictions.rows.map(row => row.payload) }
      if (project) writeBusinessAuthorityProjection(dataRoot, snapshot)
      return snapshot
    }))
}

export async function refreshBusinessProjection(dataRoot: string, urlFile: string) {
  const snapshot = await loadBusinessAuthority(dataRoot, urlFile, true)
  return { status: 'projected', sessions: snapshot.sessions.length, restrictions: snapshot.restrictions.length }
}

export async function reconcileBusinessAuthority(dataRoot: string, urlFile: string) {
  const snapshot = await loadBusinessAuthority(dataRoot, urlFile)
  const cached = readBusinessAuthorityProjection(dataRoot)
  const issues: string[] = []
  if (!cached || !isDeepStrictEqual(snapshot, cached)) issues.push('业务控制投影缺失或未反映当前 PostgreSQL 记录')
  return { authority: 'postgres', sessions: snapshot.sessions.length, restrictions: snapshot.restrictions.length, issues }
}

export function persistBusinessRestriction(dataRoot: string, urlFile: string, value: Restriction, previous?: Restriction) {
  return useBusinessAuthority(dataRoot, urlFile, (db, workspace) => db.transaction().execute(async transaction => {
    const epoch = await sql`select restriction_version from hep.business_control_epochs
      where workspace_id = ${workspace.id} for update`.execute(transaction)
    if (!epoch.rows.length) throw new Error('工作区缺少业务控制版本')
    const stored = (await sql<{ id: string }>`select id from hep.restrictions where workspace_id = ${workspace.id}
      and id = ${value.id} and payload = ${JSON.stringify(previous ?? null)}::jsonb`.execute(transaction)).rows[0]
    if (Boolean(previous) !== Boolean(stored)) throw new Error('访问限制已变化，请重新读取')
    const scope = value.scope
    if (![workspace.id, workspace.root, ...workspace.legacyRoots].includes(scope.workspaceId)) throw new Error('访问限制不属于当前工作区')
    let instance: string | null = null
    if (scope.instanceId) {
      const row = (await sql<{ id: string }>`select id from hep.instances where workspace_id = ${workspace.id}
        and name = ${scope.instanceId} and agent_id = ${scope.agentId} and deleted_at is null
        and (${scope.runtimeGeneration ?? null}::text is null or payload->'business_control'->>'runtime_generation' = ${scope.runtimeGeneration ?? null})
        for share`.execute(transaction)).rows[0]
      if (!row) throw new Error('访问限制所属实例或代次已变化')
      instance = row.id
    }
    const payload = JSON.stringify(value), active = value.active
    if (stored) {
      await sql`update hep.restrictions set resolved_at = case when ${active} then null else now() end,
        payload = ${payload}::jsonb where id = ${value.id} and workspace_id = ${workspace.id}`.execute(transaction)
    } else {
      await sql`insert into hep.restrictions (id, workspace_id, instance_id, kind, scope, resolved_at, payload)
        values (${value.id}, ${workspace.id}, ${instance}, 'denied-actions', ${JSON.stringify(scope)}::jsonb,
          case when ${active} then null else now() end, ${payload}::jsonb)`.execute(transaction)
    }
    const updated = await sql<{ version: string }>`update hep.business_control_epochs set restriction_version = restriction_version + 1
      where workspace_id = ${workspace.id} returning restriction_version as version`.execute(transaction)
    await appendAuditEvent(transaction, workspace.id, { actor: 'platform-management', action: active ? 'restrict' : 'release',
      objectKind: 'business-restriction', objectId: value.id, outcome: 'succeeded' })
    invalidateBusinessAuthorityProjection(dataRoot)
    return Number(updated.rows[0]?.version)
  }))
}

export function persistBusinessSessions(dataRoot: string, urlFile: string, binding: InstanceBinding, sessions: SessionBinding[]) {
  return useBusinessAuthority(dataRoot, urlFile, (db, workspace) => db.transaction().execute(async transaction => {
    if (binding.workspaceId !== workspace.id) throw new Error('会话观察不属于当前工作区')
    const row = (await sql<{ id: string }>`select id from hep.instances where workspace_id=${workspace.id} and name=${binding.instanceId}
      and agent_id=${binding.agentId} and deleted_at is null
      and payload->'business_control'->>'runtime_generation' = ${binding.runtimeGeneration}
      and payload->'business_control'->>'source_digest' = ${binding.sourceDigest} for share`.execute(transaction)).rows[0]
    if (!row) throw new Error('已无法核对业务实例运行代次')
    const valid = sessions.filter(item => item.workspaceId === workspace.id && item.instanceId === binding.instanceId
      && item.runtimeGeneration === binding.runtimeGeneration && item.sourceDigest === binding.sourceDigest)
    await sql`insert into hep.business_sessions as existing (instance_id, session_id, owner, created_at, payload)
      select ${row.id}, x.session_id, x.owner, x.created_at, x.payload
      from jsonb_to_recordset(${JSON.stringify(valid.map(item => ({
        session_id: item.sessionId, owner: item.subjectId, created_at: item.createdAt, payload: item,
      })))}::jsonb) as x(session_id text, owner text, created_at timestamptz, payload jsonb)
      on conflict (instance_id, session_id) do update set payload = excluded.payload
      where existing.owner = excluded.owner and existing.created_at = excluded.created_at`.execute(transaction)
  }))
}
