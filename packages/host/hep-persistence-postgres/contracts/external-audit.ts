import { createHash, randomUUID } from 'node:crypto'
import { lstatSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { workspaceLocalPath } from '@harness-engineering-platform/hep-context/paths'
import { sql, type createStore } from './postgres-store.ts'

export interface ExternalAuditRecord {
  id: string; at: string; instanceId: string; requestId?: string; subjectId?: string; operation: string
  stage: 'management' | 'not_dispatched' | 'dispatching' | 'responded' | 'accepted' | 'unknown' | 'connection_closed'
  result: 'allow' | 'deny' | 'error' | 'unknown'; reason?: string; bindingDigest?: string; policyDigest?: string
  sessionId?: string; upstreamSessionId?: string; status?: number
}

type Store = ReturnType<typeof createStore>
const storedTextFields = ['requestId', 'subjectId', 'reason', 'bindingDigest', 'policyDigest', 'sessionId', 'upstreamSessionId'] as const
const stages = ['management', 'not_dispatched', 'dispatching', 'responded', 'accepted', 'unknown', 'connection_closed']
const results = ['allow', 'deny', 'error', 'unknown']

function readRecord(value: unknown): ExternalAuditRecord | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return
  const row = value as Record<string, unknown>
  const { id, at, instanceId, operation, stage, result, status } = row
  if (typeof id !== 'string' || !id || typeof at !== 'string' || !Number.isFinite(Date.parse(at))
    || typeof instanceId !== 'string' || !instanceId || typeof operation !== 'string' || !operation
    || typeof stage !== 'string' || !stages.includes(stage) || typeof result !== 'string' || !results.includes(result)
    || status !== undefined && (typeof status !== 'number' || !Number.isInteger(status))) return
  const record: ExternalAuditRecord = { id, at, instanceId, operation, stage: stage as ExternalAuditRecord['stage'], result: result as ExternalAuditRecord['result'] }
  if (typeof status === 'number') record.status = status
  for (const key of storedTextFields) {
    if (row[key] === undefined) continue
    if (typeof row[key] !== 'string') return
    record[key] = row[key]
  }
  return record
}

export function readLegacyExternalAudit(root: string) {
  const parent = workspaceLocalPath(root, 'external-instances')
  const directory = join(parent, 'records')
  const records: ExternalAuditRecord[] = []
  const digest = createHash('sha256').update('hep:external-audit:v1\0')
  try {
    if (![workspaceLocalPath(root), parent, directory].every(path => lstatSync(path).isDirectory())) {
      throw new Error('外接审计归档必须位于工作区普通目录')
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    return { digest: undefined, records }
  }
  const ids = new Set<string>()
  for (const filename of readdirSync(directory).filter(name => /^\d{4}-\d{2}-\d{2}\.jsonl$/.test(name)).sort()) {
    const path = join(directory, filename)
    if (!lstatSync(path).isFile()) throw new Error('外接审计归档必须是普通文件')
    const bytes = readFileSync(path)
    digest.update(filename).update(createHash('sha256').update(bytes).digest())
    for (const [index, line] of bytes.toString('utf8').split('\n').entries()) {
      if (!line.trim()) continue
      let record: ExternalAuditRecord | undefined
      try { record = readRecord(JSON.parse(line)) } catch {}
      if (!record || ids.has(record.id)) throw new Error(`外接审计记录异常或标识重复：${filename} 第 ${index + 1} 行`)
      ids.add(record.id)
      records.push(record)
    }
  }
  return { digest: digest.digest('hex'), records }
}

function auditId(workspace: string, id: string) {
  return createHash('sha256').update(workspace + '\0external-audit\0' + id).digest('hex')
}

async function insertExternalAudit(db: Store, workspace: string, record: ExternalAuditRecord) {
  const id = auditId(workspace, record.id)
  const detail = JSON.stringify({ workspaceId: workspace, record })
  await sql`insert into hep.audit_events (id, at, actor, action, object_kind, object_id, request_id, outcome, detail)
    values (${id}, ${record.at}::timestamptz, ${record.subjectId ?? 'platform-owner'}, ${record.operation},
      'external-instance-access', ${record.instanceId}, ${record.requestId ?? null}, ${record.result}, ${detail}::jsonb)`.execute(db)
}

export async function importExternalAudit(db: Store, workspace: string, records: ExternalAuditRecord[]) {
  for (const record of records) await insertExternalAudit(db, workspace, record)
}

export function writeExternalAudit(db: Store, workspace: string, fields: Omit<ExternalAuditRecord, 'id' | 'at'>) {
  return insertExternalAudit(db, workspace, { ...fields, id: randomUUID(), at: new Date().toISOString() })
}

export async function stagedExternalAuditMatches(db: Store, workspace: string, records: ExternalAuditRecord[]) {
  const { rows: [row] } = await sql<{ differences: boolean }>`
    with legacy as (select * from jsonb_to_recordset(${JSON.stringify(records.map(record => ({ id: auditId(workspace, record.id), record })))}::jsonb)
      as x(id text, record jsonb)),
    staged as (select id, detail->'record' as record from hep.audit_events
      where detail->>'workspaceId' = ${workspace} and object_kind = 'external-instance-access')
    select exists(select 1 from legacy full join staged using (id) where legacy.record is distinct from staged.record) as differences`.execute(db)
  return row?.differences === false
}

export type ExternalAuditQuery = { instanceId?: string; requestId?: string; subjectId?: string; invocationOnly?: boolean }

export async function readExternalAudit(db: Store, workspace: string, query: ExternalAuditQuery, limit = 100) {
  const { rows } = await sql<{ record: ExternalAuditRecord }>`
    select case when object_kind = 'external-instance-access' then detail->'record' else
      jsonb_strip_nulls(jsonb_build_object('id', id, 'at', at, 'instanceId', object_id, 'requestId', request_id,
        'operation', action, 'stage', 'management', 'result', outcome, 'bindingDigest', detail->>'bindingDigest')) end as record
    from hep.audit_events where detail->>'workspaceId' = ${workspace}
      and object_kind in ('external-instance-access', 'external-instance-management')
      and (${query.instanceId ?? null}::text is null or object_id = ${query.instanceId ?? null})
      and (${query.requestId ?? null}::text is null or request_id = ${query.requestId ?? null})
      and (${query.subjectId ?? null}::text is null or actor = ${query.subjectId ?? null})
      and (not ${query.invocationOnly ?? false} or object_kind = 'external-instance-access' and detail->'record'->>'stage' <> 'management')
      and at >= now() - interval '30 days' order by at desc, id desc limit ${limit}`.execute(db)
  return rows.map(row => ({ ...row.record, at: new Date(row.record.at).toISOString() }))
}
