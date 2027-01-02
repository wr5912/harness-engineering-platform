import { createHash, randomUUID } from 'node:crypto'
import { sql, type createStore } from './postgres-store.ts'

export interface ExternalAuditRecord {
  id: string; at: string; instanceId: string; requestId?: string; subjectId?: string; operation: string
  stage: 'management' | 'not_dispatched' | 'dispatching' | 'responded' | 'accepted' | 'unknown' | 'connection_closed'
  result: 'allow' | 'deny' | 'error' | 'unknown'; reason?: string; bindingDigest?: string; policyDigest?: string
  sessionId?: string; upstreamSessionId?: string; status?: number
}

type Store = ReturnType<typeof createStore>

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

export function writeExternalAudit(db: Store, workspace: string, fields: Omit<ExternalAuditRecord, 'id' | 'at'>) {
  return insertExternalAudit(db, workspace, { ...fields, id: randomUUID(), at: new Date().toISOString() })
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
