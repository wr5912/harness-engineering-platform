import { createHash } from 'node:crypto'
import { appendAuditEvent } from './audit.ts'
import { useBusinessAuthority } from './business-authority-scope.ts'
import { externalArchiveRows, readLegacyExternalAccess, type ExternalArchiveRow } from './external-access-archive.ts'
import { importExternalAudit, readLegacyExternalAudit } from './external-audit.ts'
import { insertExternalManagement, readLegacyExternalManagement } from './external-management-archive.ts'
import { sql, type createStore } from './postgres-store.ts'

type Store = ReturnType<typeof createStore>

export type ExternalImportFlags = { external_access_imported: boolean; external_management_imported: boolean; external_audit_imported: boolean }

export function needsExternalImport(receipt: ExternalImportFlags) {
  return !receipt.external_access_imported || !receipt.external_management_imported || !receipt.external_audit_imported
}

export async function readExternalImportFlags(db: Store, workspaceId: string): Promise<ExternalImportFlags> {
  const { rows: [flags] } = await sql<ExternalImportFlags>`select external_access_imported, external_management_imported, external_audit_imported
    from hep.domain_imports where workspace_id = ${workspaceId} and domain = 'business-control' and activated_at is not null`.execute(db)
  if (!flags) throw new Error('当前工作区的业务控制 PostgreSQL 权威尚未激活')
  return flags
}

function externalBackfillSnapshot(dataRoot: string, flags: ExternalImportFlags) {
  const access = flags.external_access_imported ? undefined : readLegacyExternalAccess(dataRoot)
  const management = flags.external_management_imported ? undefined : readLegacyExternalManagement(dataRoot)
  const audit = flags.external_audit_imported ? undefined : readLegacyExternalAudit(dataRoot)
  const digest = createHash('sha256').update(JSON.stringify(['hep:external-backfill:v1',
    access ? access.digest ?? 'absent' : 'imported', management ? management.digest ?? 'absent' : 'imported',
    audit ? audit.digest ?? 'absent' : 'imported'])).digest('hex')
  return { access, management, audit, digest }
}

async function reconcileExternalArchive(db: Store, workspaceId: string, expected: ExternalArchiveRow[]) {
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
    const flags = await readExternalImportFlags(transaction, workspace.id)
    if (!needsExternalImport(flags)) return { status: 'unchanged', workspace_id: workspace.id }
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
