import { createRequire } from 'node:module'
import type { ExternalRecord } from '../plugin/src/instances/external/types.ts'
import { appendAuditEvent } from './audit.mts'
import { useExternalBusinessAuthority } from './business-control.mts'
import { readExternalAudit, writeExternalAudit, type ExternalAuditQuery } from './external-audit.mts'
import type { ExternalRuntimeRegistration, ManagementReceipt } from './external-management-legacy.mts'
import type { createStore } from './store.mts'

const { sql } = createRequire(new URL('../plugin/package.json', import.meta.url))('kysely') as typeof import('../plugin/node_modules/kysely/dist/index.js')
type Store = ReturnType<typeof createStore>
export type ExternalManagementOperation = 'verify' | 'enable' | 'disable' | 'remove'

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
  request: Omit<ManagementReceipt, 'instanceId'>, change: (rows: ExternalRuntimeRegistration[]) => ExternalRuntimeRegistration) {
  return useManagement(root, url, (db, workspace) => db.transaction().execute(async transaction => {
    const lock = 'hep:external-management:' + workspace
    await sql`select pg_advisory_xact_lock(hashtextextended(${lock},0))`.execute(transaction)
    const existing = await receipt(transaction, workspace, request.id)
    if (existing) {
      if (existing.digest !== request.digest) throw Object.assign(new Error('外接管理请求标识已用于其他操作'), { code: 'external-management-conflict' })
      return existing.instanceId
    }
    const next = change(await registrations(transaction, workspace))
    await sql`insert into hep.external_registrations (workspace_id, instance_id, revision, payload)
      values (${workspace}, ${next.id}, ${next.revision}, ${JSON.stringify(next)}::jsonb)
      on conflict (workspace_id, instance_id) do update set revision = excluded.revision, payload = excluded.payload`.execute(transaction)
    await sql`insert into hep.external_management_receipts (workspace_id, request_id, input_digest, instance_id)
      values (${workspace}, ${request.id}, ${request.digest}, ${next.id})`.execute(transaction)
    await appendAuditEvent(transaction, workspace, { actor: 'platform-owner', action: operation, objectKind: 'external-instance-management',
      objectId: next.id, requestId: request.id, outcome: 'allow', detail: { bindingDigest: next.bindingDigest } })
    return next.id
  }))
}
