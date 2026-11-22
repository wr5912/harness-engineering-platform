import { createHash, randomUUID } from 'node:crypto'
import { lstatSync, readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { hostname } from 'node:os'
import { workspaceIdentity } from '../plugin/src/workspace.ts'
import { workspaceLocalPath } from '../paths.mts'
import { createStore, readDatabaseUrl } from './store.mts'

const { sql } = createRequire(new URL('../plugin/package.json', import.meta.url))('kysely') as typeof import('../plugin/node_modules/kysely/dist/index.js')
type AuditStore = ReturnType<typeof createStore>
type LegacyEvent = { id: string; at: string; action: string; outcome: string; subjectId?: string; requestId?: string }
type AuditEvent = {
  actor: string
  action: string
  objectKind: string
  objectId: string
  outcome: string
  requestId?: string
  detail?: Record<string, string | number | boolean | null>
}

export function appendAuditEvent(db: AuditStore, workspaceId: string, event: AuditEvent) {
  const detail = JSON.stringify({ ...event.detail, workspaceId })
  return sql`insert into hep.audit_events (id, actor, action, object_kind, object_id, request_id, outcome, detail)
    values (${randomUUID()}, ${event.actor}, ${event.action}, ${event.objectKind}, ${event.objectId}, ${event.requestId ?? null},
      ${event.outcome}, ${detail}::jsonb)`.execute(db)
}

async function workspaceAudit<T>(root: string, urlFile: string, operation: (db: AuditStore, workspace: string) => Promise<T>) {
  const workspace = workspaceIdentity(root)
  const db = createStore(readDatabaseUrl(urlFile))
  try {
    return await db.transaction().execute(async transaction => {
      const owner = (await sql<{ root: string; host: string }>`select root, host from hep.workspaces
        where id = ${workspace.id}`.execute(transaction)).rows[0]
      if (owner && (owner.root !== workspace.root || owner.host !== hostname())) throw new Error('审计工作区与当前宿主或数据根不一致')
      return await operation(transaction, workspace.id)
    })
  } finally { await db.destroy() }
}

export function recordWorkspaceAudit(root: string, urlFile: string, event: AuditEvent) {
  return workspaceAudit(root, urlFile, (db, workspace) => appendAuditEvent(db, workspace, event))
}

export function listWorkspaceAudit(root: string, urlFile: string, limit = 100) {
  if (!Number.isInteger(limit) || limit < 1 || limit > 1000) throw new Error('审计读取数量必须在 1–1000 之间')
  return workspaceAudit(root, urlFile, async (db, workspace) => {
    const { rows } = await sql`select id, at, actor, action, object_kind, object_id, request_id, outcome
      from hep.audit_events where detail->>'workspaceId' = ${workspace}
      order by at desc, id desc limit ${limit}`.execute(db)
    return rows
  })
}

function legacyAudit(root: string) {
  const path = workspaceLocalPath(root, 'business-control', 'state.json')
  let bytes: Buffer | undefined
  try {
    if (!lstatSync(path).isFile()) throw new Error('旧审计源必须是普通文件')
    bytes = readFileSync(path)
  } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error }
  const input: unknown = bytes ? JSON.parse(bytes.toString('utf8')).events : []
  if (!Array.isArray(input)) throw new Error('旧审计源缺少事件列表')
  const known = new Set<string>(), events: LegacyEvent[] = [], issues: number[] = []
  input.forEach((event, index) => {
    if (!event || typeof event.id !== 'string' || !/^[A-Za-z0-9_:-]{1,128}$/.test(event.id) || known.has(event.id)
      || !Number.isFinite(Date.parse(event.at)) || typeof event.action !== 'string' || !event.action
      || typeof event.outcome !== 'string' || !event.outcome
      || event.subjectId !== undefined && typeof event.subjectId !== 'string'
      || event.requestId !== undefined && typeof event.requestId !== 'string') {
      issues.push(index)
      return
    }
    known.add(event.id)
    events.push(event)
  })
  return { workspace_id: workspaceIdentity(root).id, source_digest: createHash('sha256').update(bytes ?? '').digest('hex'), events, issues }
}

export function planAuditImport(root: string) {
  const { events, ...report } = legacyAudit(root)
  return { ...report, count: events.length }
}

export async function importAudit(root: string, urlFile: string, expectedDigest: string) {
  const input = legacyAudit(root)
  if (input.source_digest !== expectedDigest || input.issues.length) throw new Error('旧审计摘要已变化或事件无效，请重新预览')
  return workspaceAudit(root, urlFile, async (db, workspace) => {
    const owner = await sql`select 1 from hep.workspaces where id = ${workspace} for share`.execute(db)
    if (!owner.rows.length) throw new Error('先登记当前 PostgreSQL 工作区')
    const lock = 'hep:import:audit:' + workspace
    await sql`select pg_advisory_xact_lock(hashtextextended(${lock}, 0))`.execute(db)
    const old = (await sql<{ digest: string; count: number }>`select source_digest as digest, row_count as count
      from hep.domain_imports where workspace_id = ${workspace} and domain = 'audit'`.execute(db)).rows[0]
    if (old) {
      if (old.digest !== expectedDigest) throw new Error('审计域已有不同来源的迁移回执')
      return { status: 'unchanged', count: old.count, source_digest: expectedDigest }
    }
    for (const event of input.events) {
      const key = createHash('sha256').update(workspace + '\0' + event.id).digest('hex')
      await sql`insert into hep.audit_events (id, at, actor, action, object_kind, object_id, request_id, outcome, detail)
        values (${key}, ${event.at}::timestamptz, ${event.subjectId ?? 'legacy-coordinator'}, ${event.action}, 'business-control',
          ${event.id}, ${event.requestId ?? null}, ${event.outcome}, ${JSON.stringify({ workspaceId: workspace, legacy: event })}::jsonb)`
        .execute(db)
    }
    if (legacyAudit(root).source_digest !== expectedDigest) throw new Error('审计导入期间来源变化，事务已取消')
    await sql`insert into hep.domain_imports (workspace_id, domain, source_digest, row_count, activated_at)
      values (${workspace}, 'audit', ${expectedDigest}, ${input.events.length}, now())`.execute(db)
    return { status: 'imported', count: input.events.length, source_digest: expectedDigest }
  })
}
