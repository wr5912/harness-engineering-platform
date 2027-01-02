import { createHash, randomUUID } from 'node:crypto'
import { hostname } from 'node:os'
import { workspaceIdentity } from '../../hep-context/contracts/workspace.ts'
import { createStore, readDatabaseUrl, sql } from './postgres-store.ts'
import { auditClockFormat, backupActivationKey } from './cutover-evidence.ts'

export { auditClockFormat, backupActivationKey } from './cutover-evidence.ts'

type AuditStore = ReturnType<typeof createStore>
type AuditEvent = {
  actor: string
  action: string
  objectKind: string
  objectId: string
  outcome: string
  requestId?: string
  detail?: Record<string, string | number | boolean | readonly string[] | null>
}
export function appendAuditEvent(db: AuditStore, workspaceId: string, event: AuditEvent) {
  const detail = JSON.stringify({ ...event.detail, workspaceId })
  return sql`insert into hep.audit_events (id, actor, action, object_kind, object_id, request_id, outcome, detail)
    values (${randomUUID()}, ${event.actor}, ${event.action}, ${event.objectKind}, ${event.objectId}, ${event.requestId ?? null},
      ${event.outcome}, ${detail}::jsonb)`.execute(db)
}

async function auditTarget<T>(workspace: ReturnType<typeof workspaceIdentity>, connection: string,
  operation: (db: AuditStore, workspace: string, registered: boolean) => Promise<T>) {
  const db = createStore(connection)
  try {
    return await db.transaction().execute(async transaction => {
      const owner = (await sql<{ root: string; host: string }>`select root, host from hep.workspaces
        where id = ${workspace.id}`.execute(transaction)).rows[0]
      if (owner && (owner.root !== workspace.root || owner.host !== hostname())) throw new Error('审计工作区与当前宿主或数据根不一致')
      return await operation(transaction, workspace.id, owner !== undefined)
    })
  } finally { await db.destroy() }
}

function workspaceAudit<T>(root: string, urlFile: string,
  operation: (db: AuditStore, workspace: string, registered: boolean) => Promise<T>) {
  return auditTarget(workspaceIdentity(root), readDatabaseUrl(urlFile), operation)
}

export function recordWorkspaceAudit(root: string, urlFile: string, event: AuditEvent) {
  return workspaceAudit(root, urlFile, (db, workspace) => appendAuditEvent(db, workspace, event))
}

export async function recordWorkspaceBackup<T extends { sha256: string }>(root: string, urlFile: string, backup: (connection: string) => T) {
  const connection = readDatabaseUrl(urlFile)
  const installation = workspaceIdentity(root)
  const host = hostname()
  const detail = await auditTarget(installation, connection, async (db, workspace) => {
    const { rows: [clock] } = await sql<{ started_at: string; has_imports: boolean }>`select
      to_char(clock_timestamp() at time zone 'UTC', ${auditClockFormat}) as started_at,
      to_regclass('hep.domain_imports') is not null as has_imports`.execute(db)
    const { rows: active } = clock.has_imports
      ? await sql<{ domain: string; source_digest: string; activated_at: string }>`select domain, source_digest,
          to_char(activated_at at time zone 'UTC', ${auditClockFormat}) as activated_at
          from hep.domain_imports where workspace_id = ${workspace} and activated_at is not null`.execute(db)
      : { rows: [] }
    return { started_at: clock.started_at, active_domains: active.map(backupActivationKey),
      backup_data_root: installation.root, backup_host: host }
  })
  const archive = backup(connection)
  const current = workspaceIdentity(root)
  if (current.id !== installation.id || current.root !== installation.root || hostname() !== host) {
    throw new Error('备份期间安装工作区发生变化，未登记成功备份回执')
  }
  return auditTarget(installation, connection, async (db, workspace) => {
    await appendAuditEvent(db, workspace, { actor: 'local-operator', action: 'backup', objectKind: 'postgres-archive',
      objectId: archive.sha256, outcome: 'succeeded', detail })
    return archive
  })
}

export function listWorkspaceAudit(root: string, urlFile: string, limit = 100) {
  if (!Number.isInteger(limit) || limit < 1 || limit > 1000) throw new Error('审计读取数量必须在 1–1000 之间')
  return workspaceAudit(root, urlFile, async (db, workspace, registered) => {
    const { rows } = await sql`select id, at, actor, action, object_kind, object_id, request_id, outcome
      from hep.audit_events
      where ${auditScope(workspace, registered)}
      order by at desc, id desc limit ${limit}`.execute(db)
    return rows
  })
}

function auditScope(workspace: string, registered: boolean) {
  return sql`detail->>'workspaceId' = ${workspace}
    or (${registered} and object_kind = 'mcp_service' and action in ('mcp_contract_accepted', 'compatible_catalog_update')
      and jsonb_typeof(detail) = 'object' and not (detail ? 'workspaceId')
      and split_part(object_id, ':', 1) = ${workspace} and object_id ~ '^[^:]+:[A-Za-z0-9_-]{1,64}$')`
}

export function permissionAuditEventKey(workspace: string, event: string) {
  return createHash('sha256').update(workspace + '\0' + event).digest('hex')
}

export function reconcileAudit(root: string, urlFile: string) {
  return workspaceAudit(root, urlFile, async (db, workspace, registered) => {
    const { rows: [summary] } = await sql<{ active: boolean; database_count: number }>`select
      exists(select 1 from hep.domain_imports where workspace_id = ${workspace}
        and domain = 'audit' and activated_at is not null) as active,
      count(*)::int as database_count from hep.audit_events where ${auditScope(workspace, registered)}`.execute(db)
    return { workspace_id: workspace, ...summary, issues: [] }
  })
}
