import type { workspaceIdentity } from '@harness-engineering-platform/hep-context/workspace'
import { appendAuditEvent } from './audit.ts'
import { useBusinessAuthority } from './business-authority-scope.ts'
import { sql, type createStore } from './postgres-store.ts'

type Store = ReturnType<typeof createStore>
type Workspace = ReturnType<typeof workspaceIdentity>
type Snapshot<Session, Restriction> = { restrictionVersion: number; sessions: Session[]; restrictions: Restriction[] }

type InstanceBinding = { workspaceId: string; agentId: string; instanceId: string; runtimeGeneration: string; sourceDigest: string }
type SessionPayload = Pick<InstanceBinding, 'workspaceId' | 'instanceId' | 'runtimeGeneration' | 'sourceDigest'>
  & { sessionId: string; subjectId: string; createdAt: string }
type RestrictionPayload = {
  id: string
  scope: { workspaceId: string; agentId: string; instanceId?: string; runtimeGeneration?: string }
  active: boolean
}

export function withBusinessAuthoritySnapshot<Session, Restriction, Result>(dataRoot: string, urlFile: string,
  read: (snapshot: Snapshot<Session, Restriction>, db: Store, workspace: Workspace) => Result | Promise<Result>): Promise<Result> {
  return useBusinessAuthority(dataRoot, urlFile, (db, workspace) => db.transaction()
    .setIsolationLevel('repeatable read').execute(async transaction => {
      const epoch = (await sql<{ version: string }>`select restriction_version as version from hep.business_control_epochs
        where workspace_id = ${workspace.id} for share`.execute(transaction)).rows[0]
      const restrictionVersion = Number(epoch?.version)
      if (!Number.isSafeInteger(restrictionVersion) || restrictionVersion < 0) throw new Error('业务控制限制版本无效')
      const sessions = await sql<{ payload: Session }>`select s.payload from hep.business_sessions s
        join hep.instances i on i.id = s.instance_id and i.deleted_at is null
        where i.workspace_id = ${workspace.id} and s.payload->>'runtimeGeneration' = i.payload->'business_control'->>'runtime_generation'
        order by s.session_id`.execute(transaction)
      const restrictions = await sql<{ payload: Restriction }>`select payload from hep.restrictions
        where workspace_id = ${workspace.id} order by id`.execute(transaction)
      const snapshot = { restrictionVersion, sessions: sessions.rows.map(row => row.payload), restrictions: restrictions.rows.map(row => row.payload) }
      return read(snapshot, transaction, workspace)
    }))
}

type ExternalImportFlags = { external_access_imported: boolean; external_management_imported: boolean; external_audit_imported: boolean }

async function readExternalImportFlags(db: Store, workspaceId: string): Promise<ExternalImportFlags> {
  const { rows: [flags] } = await sql<ExternalImportFlags>`select external_access_imported, external_management_imported, external_audit_imported
    from hep.domain_imports where workspace_id = ${workspaceId} and domain = 'business-control' and activated_at is not null`.execute(db)
  if (!flags) throw new Error('当前工作区的业务控制 PostgreSQL 权威尚未激活')
  return flags
}

type ExternalReconciliation = {
  access_imported: boolean
  management_imported: boolean
  audit_imported: boolean
  save_intents: { pending: number; conflict: number }
}

export function readBusinessAuthorityReconciliation<Session, Restriction, Result>(dataRoot: string, urlFile: string,
  inspect: (snapshot: Snapshot<Session, Restriction>, external: ExternalReconciliation) => Result): Promise<Result> {
  return withBusinessAuthoritySnapshot<Session, Restriction, Result>(dataRoot, urlFile, async (snapshot, db, workspace) => {
    const flags = await readExternalImportFlags(db, workspace.id)
    const { rows: [saveIntents] } = await sql<{ pending: number; conflict: number }>`select
      (count(*) filter (where status = 'pending'))::integer as pending,
      (count(*) filter (where status = 'conflict'))::integer as conflict
      from hep.external_save_intents
      where workspace_id = ${workspace.id} and status in ('pending', 'conflict')`.execute(db)
    return inspect(snapshot, { access_imported: flags.external_access_imported, management_imported: flags.external_management_imported,
      audit_imported: flags.external_audit_imported, save_intents: saveIntents })
  })
}

export function persistBusinessRestriction(dataRoot: string, urlFile: string, value: RestrictionPayload,
  previous: RestrictionPayload | undefined, invalidate: () => void): Promise<number> {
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
    invalidate()
    return Number(updated.rows[0]?.version)
  }))
}

export function persistBusinessSessions(dataRoot: string, urlFile: string, binding: InstanceBinding,
  sessions: readonly SessionPayload[]): Promise<void> {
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
