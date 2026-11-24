import { createRequire } from 'node:module'
import type { ControlEvent, InstanceBinding } from '../plugin/src/business-control/contracts.ts'
import { isPermissionAuditEvent } from '../plugin/src/business-control/contracts.ts'
import { legacyEventKey } from './audit.mts'
import { useBusinessAuthority } from './business-control.mts'
import type { createStore } from './store.mts'

const { sql } = createRequire(new URL('../plugin/package.json', import.meta.url))('kysely') as typeof import('../plugin/node_modules/kysely/dist/index.js')
const idPattern = /^[A-Za-z0-9_:-]{1,128}$/

function conflict(): never {
  throw Object.assign(new Error('业务运行审计与已登记的事件或实例身份冲突'), { code: 'replica_audit_conflict' })
}

function reference(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 500
}

type AuditStore = ReturnType<typeof createStore>

function auditInputEvents(workspaceId: string, binding: InstanceBinding, events: readonly ControlEvent[]) {
  const records = events.map(event => {
    if (typeof event.id !== 'string' || !idPattern.test(event.id) || typeof event.at !== 'string' || !Number.isFinite(Date.parse(event.at))
      || !reference(event.subjectId) || !reference(event.sessionId)
      || [event.requestId, event.operationId].some(value => value !== undefined && !reference(value))
      || !Number.isSafeInteger(event.restrictionVersion) || event.restrictionVersion < 0) conflict()
    return { id: legacyEventKey(workspaceId, event.id), at: new Date(event.at).toISOString(), actor: event.subjectId,
      action: event.action, request_id: event.requestId ?? null, outcome: event.outcome, detail: {
        workspaceId, agentId: binding.agentId, instanceId: binding.instanceId, runtimeGeneration: binding.runtimeGeneration,
        sessionId: event.sessionId, operationId: event.operationId ?? null, restrictionVersion: event.restrictionVersion,
        ...(event.authorization ? { authorization: { source: event.authorization.source, decision: event.authorization.decision } } : {}),
      } }
  })
  return sql`jsonb_to_recordset(${JSON.stringify(records)}::jsonb)
    as x(id text, at timestamptz, actor text, action text, request_id text, outcome text, detail jsonb)`
}

function mismatchedAuditEvents(db: AuditStore, workspaceId: string, binding: InstanceBinding, rows: ReturnType<typeof auditInputEvents>) {
  return sql<{ id: string }>`select x.id from ${rows} left join hep.audit_events a on a.id = x.id
    where a.id is null or row(a.at, a.actor, a.action, a.request_id, a.outcome)
      is distinct from row(x.at, x.actor, x.action, x.request_id, x.outcome)
    or (
      (a.object_kind = 'business-permission' and a.object_id = ${binding.instanceId} and a.detail = x.detail)
      or (a.object_kind = 'business-control' and a.detail->>'workspaceId' = ${workspaceId}
        and a.detail->'legacy'->>'sessionId' = x.detail->>'sessionId'
        and coalesce(a.detail->'legacy'->'operationId', 'null'::jsonb) = x.detail->'operationId'
        and a.detail->'legacy'->'restrictionVersion' = x.detail->'restrictionVersion'
        and ((a.detail->'legacy' ? 'authorization' and a.detail->'legacy'->'authorization' @> (x.detail->'authorization'))
          or (not (a.detail->'legacy' ? 'authorization') and not (x.detail ? 'authorization')))
        and a.detail->'legacy'->'scope' @> jsonb_build_object('instanceId', ${binding.instanceId}::text,
          'agentId', ${binding.agentId}::text, 'runtimeGeneration', ${binding.runtimeGeneration}::text))
    ) is not true`.execute(db)
}

async function activeAuditAuthority(db: AuditStore, workspaceId: string, lock = false) {
  const { rows } = await sql`select 1 from hep.domain_imports
    where workspace_id = ${workspaceId} and domain = 'audit' and activated_at is not null ${lock ? sql`for share` : sql``}`.execute(db)
  return rows.length > 0
}

async function currentRuntimeBinding(db: AuditStore, workspaceId: string, binding: InstanceBinding, lock = false) {
  const { rows } = await sql`select id from hep.instances where workspace_id = ${workspaceId}
    and name = ${binding.instanceId} and agent_id = ${binding.agentId} and deleted_at is null
    and payload->'business_control'->>'runtime_generation' = ${binding.runtimeGeneration}
    and payload->'business_control'->>'source_digest' = ${binding.sourceDigest} ${lock ? sql`for share` : sql``}`.execute(db)
  return rows.length > 0
}

/** 使用签认可见的同一等值规则核对当前留存事件，无写入。 */
export function verifyReplicaPermissionAudit(root: string, file: string, binding: InstanceBinding, events: readonly ControlEvent[]) {
  return useBusinessAuthority(root, file, async (db, workspace) => {
    if (!await activeAuditAuthority(db, workspace.id)) return null
    if (!await currentRuntimeBinding(db, workspace.id, binding)) conflict()
    if (!events.length) return 0
    const { rows } = await mismatchedAuditEvents(db, workspace.id, binding, auditInputEvents(workspace.id, binding, events))
    return events.length - rows.length
  })
}

export async function appendReplicaPermissionAudit(root: string, file: string, binding: InstanceBinding, events: readonly ControlEvent[]) {
  const selected = events.filter(isPermissionAuditEvent)
  if (!selected.length) return
  return useBusinessAuthority(root, file, (db, workspace) => db.transaction().execute(async transaction => {
    if (!await activeAuditAuthority(transaction, workspace.id, true)) return
    if (!await currentRuntimeBinding(transaction, workspace.id, binding, true)) conflict()
    const rows = auditInputEvents(workspace.id, binding, selected)
    await sql`insert into hep.audit_events (id, at, actor, action, object_kind, object_id, request_id, outcome, detail)
      select id, at, actor, action, 'business-permission', ${binding.instanceId}, request_id, outcome, detail from ${rows}
      order by id on conflict (id) do nothing`.execute(transaction)
    const { rows: [mismatch] } = await mismatchedAuditEvents(transaction, workspace.id, binding, rows)
    if (mismatch) conflict()
    return selected.map(event => event.id)
  }))
}
