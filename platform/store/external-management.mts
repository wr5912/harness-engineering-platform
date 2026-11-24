import { createRequire } from 'node:module'
import type { ExternalSavePlan } from '../plugin/src/instances/external/registry.ts'
import type { ExternalRecord } from '../plugin/src/instances/external/types.ts'
import { appendAuditEvent } from './audit.mts'
import { useExternalBusinessAuthority } from './business-control.mts'
import { readExternalAudit, writeExternalAudit, type ExternalAuditQuery } from './external-audit.mts'
import type { ExternalRuntimeRegistration, ManagementReceipt } from './external-management-legacy.mts'
import type { createStore } from './store.mts'

const { sql } = createRequire(new URL('../plugin/package.json', import.meta.url))('kysely') as typeof import('../plugin/node_modules/kysely/dist/index.js')
type Store = ReturnType<typeof createStore>
export type ExternalManagementOperation = 'verify' | 'enable' | 'disable' | 'remove'
type ManagementRequest = Pick<ManagementReceipt, 'id' | 'digest'>
type Guard = ExternalSavePlan['kind']
type SaveIntent = ManagementReceipt & {
  expectedRevision: number | null; plan: ExternalSavePlan; guard: Guard; status: 'pending' | 'conflict' | 'superseded'
}
export type ExternalSaveGuard = Pick<SaveIntent, 'instanceId' | 'guard'> & { agentId: string | null }

function useManagement<T>(root: string, url: string, action: (db: Store, workspace: string) => Promise<T>) {
  return useExternalBusinessAuthority(root, url, async (db, workspace) => {
    const { rows: [receipt] } = await sql<{ external_management_imported: boolean; external_audit_imported: boolean }>`select external_management_imported, external_audit_imported
      from hep.domain_imports where workspace_id = ${workspace.id} and domain = 'business-control'`.execute(db)
    if (!receipt?.external_management_imported) {
      throw Object.assign(new Error('外接管理状态和回执尚未迁移'), { code: 'external_management_migration_required' })
    }
    if (!receipt.external_audit_imported) {
      throw Object.assign(new Error('外接审计归档尚未迁移'), { code: 'external_audit_migration_required' })
    }
    return action(db, workspace.id)
  })
}

async function registrations(db: Store, workspace: string, instanceId?: string) {
  const { rows } = await sql<{ payload: ExternalRuntimeRegistration }>`select payload from hep.external_registrations
    where workspace_id = ${workspace} and (${instanceId ?? null}::text is null or instance_id = ${instanceId ?? null})
    order by instance_id`.execute(db)
  return rows.map(row => row.payload)
}

async function receipt(db: Store, workspace: string, requestId: string) {
  const { rows: [row] } = await sql<ManagementReceipt>`select request_id as id, input_digest as digest, instance_id as "instanceId"
    from hep.external_management_receipts where workspace_id = ${workspace} and request_id = ${requestId}`.execute(db)
  return row
}

function managementLock(db: Store, workspace: string, shared = false) {
  const lock = 'hep:external-management:' + workspace
  return shared ? sql`select pg_advisory_xact_lock_shared(hashtextextended(${lock},0))`.execute(db)
    : sql`select pg_advisory_xact_lock(hashtextextended(${lock},0))`.execute(db)
}

async function guards(db: Store, workspace: string, instanceId?: string): Promise<ExternalSaveGuard[]> {
  return (await sql<ExternalSaveGuard>`select instance_id as "instanceId", guard,
      case when plan->'agent'->'before' = 'null'::jsonb then plan->'agent'->'after'->>'id' end as "agentId"
    from hep.external_save_intents where workspace_id = ${workspace} and status in ('pending', 'conflict')
      and (${instanceId ?? null}::text is null or instance_id = ${instanceId ?? null})
    order by instance_id`.execute(db)).rows
}

export function readExternalManagement<T>(root: string, url: string, project: (rows: ExternalRuntimeRegistration[], pending: ExternalSaveGuard[]) => T, instanceId?: string) {
  return useManagement(root, url, (db, workspace) => db.transaction().execute(async transaction => {
    await managementLock(transaction, workspace, true)
    return project(await registrations(transaction, workspace, instanceId), await guards(transaction, workspace, instanceId))
  }))
}

async function intent(db: Store, workspace: string, id: string) {
  const { rows: [row] } = await sql<SaveIntent>`select request_id as id, input_digest as digest, instance_id as "instanceId",
      expected_revision as "expectedRevision", plan, guard, status
    from hep.external_save_intents where workspace_id = ${workspace} and request_id = ${id}`.execute(db)
  return row
}

function rejectRequestConflict(): never {
  throw Object.assign(new Error('外接管理请求标识已用于其他操作'), { code: 'external-management-conflict' })
}

function requestAck<T extends ManagementReceipt>(prior: T | undefined, request: ManagementRequest): T | undefined {
  if (prior && prior.digest !== request.digest) rejectRequestConflict()
  return prior
}

const guardPriority: Guard[] = ['metadata', 'policy', 'binding', 'new']
function recoverGuard(previous: Guard | undefined, next: Guard): Guard {
  return previous && guardPriority.indexOf(previous) > guardPriority.indexOf(next) ? previous : next
}

export function reserveExternalSave(root: string, url: string, request: ManagementRequest,
  planFor: (rows: ExternalRuntimeRegistration[], pending: ExternalSaveGuard[]) => ExternalSavePlan) {
  return useManagement(root, url, (db, workspace) => db.transaction().execute(async transaction => {
    await managementLock(transaction, workspace)
    const completed = requestAck(await receipt(transaction, workspace, request.id), request)
    if (completed) return completed
    const previous = requestAck(await intent(transaction, workspace, request.id), request)
    if (previous) return previous

    const rows = await registrations(transaction, workspace)
    const plan = planFor(rows, await guards(transaction, workspace))
    const instanceId = plan.instance.after.id
    const { rows: [other] } = await sql<Pick<SaveIntent, 'id' | 'guard' | 'status'>>`select request_id as id, guard, status
      from hep.external_save_intents where workspace_id = ${workspace} and instance_id = ${instanceId}
        and status in ('pending', 'conflict')`.execute(transaction)
    if (other?.status === 'pending') throw Object.assign(new Error('该实例存在其他未完成的保存请求'), { code: 'external-other-save-pending' })
    if (other) await sql`update hep.external_save_intents set status = 'superseded'
      where workspace_id = ${workspace} and request_id = ${other.id}`.execute(transaction)
    const expectedRevision = rows.find(row => row.id === instanceId)?.revision ?? null
    const guard = recoverGuard(other?.guard, plan.kind)
    await sql`insert into hep.external_save_intents (workspace_id, request_id, input_digest, instance_id, expected_revision, plan, guard)
      values (${workspace}, ${request.id}, ${request.digest}, ${instanceId}, ${expectedRevision}, ${JSON.stringify(plan)}::jsonb, ${guard})`.execute(transaction)
    return { ...request, instanceId }
  }))
}

async function recordManagement(db: Store, workspace: string, operation: ExternalManagementOperation | 'save',
  request: ManagementRequest, next: ExternalRuntimeRegistration) {
  await sql`insert into hep.external_registrations (workspace_id, instance_id, revision, payload)
    values (${workspace}, ${next.id}, ${next.revision}, ${JSON.stringify(next)}::jsonb)
    on conflict (workspace_id, instance_id) do update set revision = excluded.revision, payload = excluded.payload`.execute(db)
  await sql`insert into hep.external_management_receipts (workspace_id, request_id, input_digest, instance_id)
    values (${workspace}, ${request.id}, ${request.digest}, ${next.id})`.execute(db)
  await appendAuditEvent(db, workspace, { actor: 'platform-owner', action: operation, objectKind: 'external-instance-management',
    objectId: next.id, requestId: request.id, outcome: 'allow', detail: { bindingDigest: next.bindingDigest } })
  return next.id
}

export function settleExternalSave(root: string, url: string, requestId: string,
  apply: (plan: ExternalSavePlan, runtime: ExternalRuntimeRegistration | undefined, guard: Guard) => ExternalRuntimeRegistration) {
  return useManagement(root, url, (db, workspace) => db.transaction().execute(async transaction => {
    await managementLock(transaction, workspace)
    const completed = await receipt(transaction, workspace, requestId)
    if (completed) return { id: completed.instanceId }

    const pending = await intent(transaction, workspace, requestId)
    if (!pending) return {}
    if (pending.status !== 'pending') return { conflict: true }
    const [runtime] = await registrations(transaction, workspace, pending.instanceId)
    let next: ExternalRuntimeRegistration | undefined
    try {
      if (!runtime?.removed && (runtime?.revision ?? null) === pending.expectedRevision) next = apply(pending.plan, runtime, pending.guard)
    } catch (error) {
      if ((error as { code?: string })?.code !== 'external_save_conflict') throw error
    }
    if (!next) {
      await sql`update hep.external_save_intents set status = 'conflict'
        where workspace_id = ${workspace} and request_id = ${requestId}`.execute(transaction)
      return { conflict: true }
    }
    const id = await recordManagement(transaction, workspace, 'save', pending, next)
    await sql`delete from hep.external_save_intents where workspace_id = ${workspace} and request_id = ${requestId}`.execute(transaction)
    return { id }
  }))
}

export function readExternalRegistrations(root: string, url: string, instanceId?: string) {
  return useManagement(root, url, (db, workspace) => registrations(db, workspace, instanceId))
}

export function readExternalManagementReceipt(root: string, url: string, requestId: string) {
  return useManagement(root, url, (db, workspace) => receipt(db, workspace, requestId))
}

export function readExternalAuditRecords(root: string, url: string, query: ExternalAuditQuery) {
  return useManagement(root, url, (db, workspace) => readExternalAudit(db, workspace, query))
}

export function writeExternalAuditRecord(root: string, url: string, record: Omit<ExternalRecord, 'id' | 'at'>) {
  return useManagement(root, url, (db, workspace) => writeExternalAudit(db, workspace, record))
}

export function persistExternalManagement(root: string, url: string, operation: ExternalManagementOperation,
  request: ManagementRequest, change: (rows: ExternalRuntimeRegistration[], pending: ExternalSaveGuard[]) => ExternalRuntimeRegistration) {
  return useManagement(root, url, (db, workspace) => db.transaction().execute(async transaction => {
    await managementLock(transaction, workspace)
    const existing = requestAck(await receipt(transaction, workspace, request.id), request)
    if (existing) return existing.instanceId
    if (await intent(transaction, workspace, request.id)) rejectRequestConflict()
    const next = change(await registrations(transaction, workspace), await guards(transaction, workspace))
    return recordManagement(transaction, workspace, operation, request, next)
  }))
}
