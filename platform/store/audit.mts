import { createHash, randomUUID } from 'node:crypto'
import { lstatSync, readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { hostname } from 'node:os'
import { isDeepStrictEqual } from 'node:util'
import { workspaceIdentity } from '../plugin/src/workspace.ts'
import { workspaceLocalPath } from '../paths.mts'
import { createStore, readDatabaseUrl } from './store.mts'

const { sql } = createRequire(new URL('../plugin/package.json', import.meta.url))('kysely') as typeof import('../plugin/node_modules/kysely/dist/index.js')
type AuditStore = ReturnType<typeof createStore>
type LegacyEvent = { id: string; at: string; action: string; outcome: string; subjectId?: string; requestId?: string }
type ImportedEvent = {
  id: string; at: Date; actor: string; action: string; object_kind: string; object_id: string
  request_id: string | null; outcome: string; legacy: unknown
}
type AuditEvent = {
  actor: string
  action: string
  objectKind: string
  objectId: string
  outcome: string
  requestId?: string
  detail?: Record<string, string | number | boolean | readonly string[] | null>
}
type AuditCutover = { program: string; archive: string }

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

export const auditClockFormat = 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'

export function backupActivationKey(row: { domain: string; source_digest: string; activated_at: string }) {
  return [row.domain, row.source_digest, row.activated_at].join(' ')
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
    // 旧 MCP 事件在 object_id 保存工作区和服务 ID，审计归属无需查当前服务。
    const { rows } = await sql`select id, at, actor, action, object_kind, object_id, request_id, outcome
      from hep.audit_events
      where detail->>'workspaceId' = ${workspace}
        or (${registered} and object_kind = 'mcp_service' and action in ('mcp_contract_accepted', 'compatible_catalog_update')
          and jsonb_typeof(detail) = 'object' and not (detail ? 'workspaceId')
          and split_part(object_id, ':', 1) = ${workspace} and object_id ~ '^[^:]+:[A-Za-z0-9_-]{1,64}$')
      order by at desc, id desc limit ${limit}`.execute(db)
    return rows
  })
}

function validLegacyEvent(value: unknown): value is LegacyEvent {
  if (!value || typeof value !== 'object') return false
  const event = value as Partial<LegacyEvent>
  return typeof event.id === 'string' && /^[A-Za-z0-9_:-]{1,128}$/.test(event.id)
    && typeof event.at === 'string' && Number.isFinite(Date.parse(event.at))
    && typeof event.action === 'string' && event.action.length > 0
    && typeof event.outcome === 'string' && event.outcome.length > 0
    && (event.subjectId === undefined || typeof event.subjectId === 'string')
    && (event.requestId === undefined || typeof event.requestId === 'string')
}

export function legacyEventKey(workspace: string, event: string) {
  return createHash('sha256').update(workspace + '\0' + event).digest('hex')
}

function legacyAudit(root: string) {
  const path = workspaceLocalPath(root, 'business-control', 'state.json')
  let bytes: Buffer | undefined
  try {
    const directories = [workspaceLocalPath(root), workspaceLocalPath(root, 'business-control')]
    if (!directories.every(directory => lstatSync(directory).isDirectory())) throw new Error('旧审计源目录必须位于当前工作区')
    if (!lstatSync(path).isFile()) throw new Error('旧审计源必须是普通文件')
    bytes = readFileSync(path)
  } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error }
  const input: unknown = bytes ? JSON.parse(bytes.toString('utf8')).events : []
  if (!Array.isArray(input)) throw new Error('旧审计源缺少事件列表')
  const known = new Set<string>(), events: LegacyEvent[] = [], issues: number[] = []
  input.forEach((event, index) => {
    if (!validLegacyEvent(event) || known.has(event.id)) {
      issues.push(index)
      return
    }
    known.add(event.id)
    events.push(event)
  })
  return { workspace_id: workspaceIdentity(root).id, source_digest: createHash('sha256').update(bytes ?? '').digest('hex'),
    present: bytes !== undefined, events, issues }
}

export function planAuditImport(root: string) {
  const { workspace_id, source_digest, events, issues } = legacyAudit(root)
  return { workspace_id, source_digest, issues, count: events.length }
}

function matchesImportedEvent(workspace: string, row: ImportedEvent): boolean {
  const event = row.legacy
  return validLegacyEvent(event) && row.id === legacyEventKey(workspace, event.id)
    && row.object_kind === 'business-control' && row.object_id === event.id
    && row.at.getTime() === Date.parse(event.at) && row.actor === (event.subjectId ?? 'legacy-coordinator')
    && row.action === event.action && row.outcome === event.outcome && row.request_id === (event.requestId ?? null)
}

function auditSourceCheck(root: string, workspace: string, digest: string, rows: ImportedEvent[]) {
  try {
    const source = legacyAudit(root)
    if (!source.present) return { state: 'absent' } as const
    if (source.issues.length) return { state: 'invalid' } as const
    if (source.source_digest !== digest) return { state: 'changed' } as const
    const recorded = new Map(rows.map(row => [row.id, row.legacy]))
    const differences = source.events.filter(event => !isDeepStrictEqual(event, recorded.get(legacyEventKey(workspace, event.id)))).length
    return { state: 'matched', differences } as const
  } catch {
    return { state: 'invalid' } as const
  }
}

export function reconcileAudit(root: string, urlFile: string) {
  return workspaceAudit(root, urlFile, async (db, workspace) => {
    const issues: { code: string; reason: string; count?: number }[] = []
    const { rows: [receipt] } = await sql<{ source_digest: string; row_count: number; active: boolean }>`
      select source_digest, row_count, activated_at is not null as active from hep.domain_imports
      where workspace_id = ${workspace} and domain = 'audit'`.execute(db)
    if (!receipt) return { workspace_id: workspace, active: false, imported_count: 0, database_count: 0, issues }
    if (!receipt.active) issues.push({ code: 'audit_not_activated', reason: '审计导入回执尚未激活' })
    const { rows } = await sql<ImportedEvent>`
      select id, at, actor, action, object_kind, object_id, request_id, outcome, detail->'legacy' as legacy
      from hep.audit_events where detail->>'workspaceId' = ${workspace} and detail ? 'legacy'`.execute(db)
    if (rows.length !== receipt.row_count) issues.push({ code: 'audit_count_mismatch', reason: '已导入审计数量与回执不一致' })
    const invalid = rows.filter(row => !matchesImportedEvent(workspace, row)).length
    if (invalid) issues.push({ code: 'audit_event_mismatch', reason: '已导入审计与原始记录不一致', count: invalid })
    const legacy = auditSourceCheck(root, workspace, receipt.source_digest, rows)
    if (legacy.state === 'changed') issues.push({ code: 'audit_source_changed', reason: '仍留存的旧审计源与导入摘要不一致' })
    if (legacy.state === 'invalid') issues.push({ code: 'audit_source_invalid', reason: '仍留存的旧审计源无法校验' })
    if (legacy.state === 'matched' && legacy.differences) {
      issues.push({ code: 'audit_source_event_mismatch', reason: '数据库审计内容与旧审计源不一致', count: legacy.differences })
    }
    return { workspace_id: workspace, active: receipt.active, source_digest: receipt.source_digest,
      imported_count: receipt.row_count, database_count: rows.length, legacy_source: legacy.state, issues }
  })
}

async function auditCutoverBackup(db: AuditStore, root: string, workspace: string, expectedDigest: string,
  cutover: AuditCutover, replay: boolean) {
  const { backupDigest, readCutoverTarget, reject } = await import('./cutover-evidence.mts')
  const sha256 = backupDigest(cutover.archive)
  const { rows: [previous] } = replay ? await sql<{ sha256: string; audit_id: string }>`select
      detail->>'backup_sha256' as sha256, detail->>'backup_audit_id' as audit_id
      from hep.audit_events where detail->>'workspaceId' = ${workspace} and actor = 'local-operator'
        and action = 'cutover' and object_kind = 'audit-domain' and object_id = ${expectedDigest}
        and outcome = 'imported-and-activated' and detail ? 'backup_audit_id'
      order by at desc, id desc limit 1`.execute(db) : { rows: [] }
  if (replay && !previous) reject('cutover_audit_already_imported', '审计域已存在旧导入回执，请使用 hep data reconcile audit 核对')
  if (previous && previous.sha256 !== sha256) reject('cutover_backup_changed', '审计域重试需要原备份')
  const target = await readCutoverTarget(db, workspaceIdentity(root), 'audit', cutover.program, sha256,
    { replay, backupAuditId: previous?.audit_id, requireInstallation: true })
  return { backup_sha256: sha256, backup_audit_id: target.backup_audit_id }
}

export async function importAudit(root: string, urlFile: string, expectedDigest: string, cutover?: AuditCutover) {
  return workspaceAudit(root, urlFile, async (db, workspace) => {
    const owner = await sql`select 1 from hep.workspaces where id = ${workspace} for share`.execute(db)
    if (!owner.rows.length) throw new Error('先登记当前 PostgreSQL 工作区')
    const lock = 'hep:import:audit:' + workspace
    await sql`select pg_advisory_xact_lock(hashtextextended(${lock}, 0))`.execute(db)
    const old = (await sql<{ digest: string; count: number }>`select source_digest as digest, row_count as count
      from hep.domain_imports where workspace_id = ${workspace} and domain = 'audit'`.execute(db)).rows[0]
    if (old && old.digest !== expectedDigest) throw new Error('审计域已有不同来源的迁移回执')
    const binding = cutover && await auditCutoverBackup(db, root, workspace, expectedDigest, cutover, Boolean(old))
    const input = legacyAudit(root)
    if (input.issues.length || (input.source_digest !== expectedDigest && !(binding && old && !input.present))) {
      throw new Error('旧审计摘要已变化或事件无效，请重新预览')
    }
    if (old) return { status: 'unchanged', count: old.count, source_digest: expectedDigest, ...binding }
    for (const event of input.events) {
      const key = legacyEventKey(workspace, event.id)
      await sql`insert into hep.audit_events (id, at, actor, action, object_kind, object_id, request_id, outcome, detail)
        values (${key}, ${event.at}::timestamptz, ${event.subjectId ?? 'legacy-coordinator'}, ${event.action}, 'business-control',
          ${event.id}, ${event.requestId ?? null}, ${event.outcome}, ${JSON.stringify({ workspaceId: workspace, legacy: event })}::jsonb)`
        .execute(db)
    }
    if (legacyAudit(root).source_digest !== expectedDigest) throw new Error('审计导入期间来源变化，事务已取消')
    await sql`insert into hep.domain_imports (workspace_id, domain, source_digest, row_count, activated_at)
      values (${workspace}, 'audit', ${expectedDigest}, ${input.events.length}, now())`.execute(db)
    if (binding) await appendAuditEvent(db, workspace, { actor: 'local-operator', action: 'cutover', objectKind: 'audit-domain',
      objectId: expectedDigest, outcome: 'imported-and-activated', detail: { count: input.events.length, ...binding } })
    return { status: 'imported', count: input.events.length, source_digest: expectedDigest, ...binding }
  })
}
