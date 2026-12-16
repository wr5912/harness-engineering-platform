import { createHash } from 'node:crypto'
import { hostname } from 'node:os'
import { isDeepStrictEqual } from 'node:util'
import { workspaceIdentity } from '@harness-engineering-platform/hep-context/workspace'
import { appendAuditEvent } from './audit.ts'
import { backupDigest, readCutoverTarget, reject } from './cutover-evidence.ts'
import { externalArchiveRows, readLegacyExternalAccess, type ExternalArchiveRow } from './external-access-archive.ts'
import { importExternalAudit, readLegacyExternalAudit, stagedExternalAuditMatches } from './external-audit.ts'
import { needsExternalImport, type ExternalImportFlags } from './external-backfill.ts'
import { insertExternalManagement, readLegacyExternalManagement } from './external-management-archive.ts'
import { assertInstanceAuthority, lockInstanceRoutes, useInstanceDatabase } from './instance-database.ts'
import { legacyInstances } from './instance-import-source.ts'
import { createStore, readDatabaseUrl, sql } from './postgres-store.ts'

type Issue = { kind: 'session' | 'restriction' | 'staged-receipt'; id: string; reason: string }
type InstanceIdentity = { agent: string; generation?: string }
type HistoricalRow = { kind: 'session' | 'restriction'; id: string; instance: string; value: unknown }
type ArchivedRow = HistoricalRow | ExternalArchiveRow
type ManagedSession = { instanceId: string; sessionId: string; subjectId: string; createdAt: string }
type ManagedRestriction = { id: string; active: boolean; scope: { instanceId?: string } }

export type ReadManagedBusinessControl = (dataRoot: string) => {
  digest: string
  classify(workspace: Workspace, activeInstances: ReadonlyMap<string, InstanceIdentity>): {
    restrictionVersion: number
    sessions: ManagedSession[]
    restrictions: ManagedRestriction[]
    historical: HistoricalRow[]
    issues: Issue[]
  }
}

export function legacyBusinessInstanceBindings(dataRoot: string) {
  const { records, issues } = legacyInstances(dataRoot)
  return { issues, bindings: new Map(records.filter(row => row.status !== 'deleted').map(row => {
    const control = row.payload.business_control as { runtime_generation?: string } | undefined
    return [row.name, { agent: row.agentId, generation: control?.runtime_generation }]
  })) }
}

function readBusinessControlSources(dataRoot: string, readManaged: ReadManagedBusinessControl) {
  const { digest: managedDigest, classify } = readManaged(dataRoot)
  const external = readLegacyExternalAccess(dataRoot), management = readLegacyExternalManagement(dataRoot)
  const audit = readLegacyExternalAudit(dataRoot)
  const accessDigest = external.digest
    ? createHash('sha256').update('hep:business-control:external:v1\0').update(managedDigest, 'hex').update(external.digest, 'hex').digest('hex')
    : managedDigest
  const managementDigest = management.digest
    ? createHash('sha256').update('hep:business-control:external-management:v1\0').update(accessDigest, 'hex').update(management.digest, 'hex').digest('hex')
    : accessDigest
  const digest = audit.digest
    ? createHash('sha256').update('hep:business-control:external-audit:v1\0').update(managementDigest, 'hex').update(audit.digest, 'hex').digest('hex')
    : managementDigest
  return { classify, digest, managedDigest, accessDigest, managementDigest, external, management, audit }
}

function inspectBusinessControl(dataRoot: string, activeInstances: ReadonlyMap<string, InstanceIdentity>, readManaged: ReadManagedBusinessControl) {
  const workspace = workspaceIdentity(dataRoot)
  const { classify, digest, managedDigest, accessDigest, managementDigest, external, management, audit } = readBusinessControlSources(dataRoot, readManaged)
  const { restrictionVersion, sessions, restrictions, historical, issues } = classify(workspace, activeInstances)
  const archived = [...historical, ...externalArchiveRows(external)]
  const rowCount = sessions.length + restrictions.length + archived.length + management.registrations.length + management.receipts.length + audit.records.length
  return { workspace, digest, managedDigest, accessDigest, managementDigest,
    restrictionVersion, sessions, restrictions, archived, external, management, audit, rowCount, issues }
}

function summarizeBusinessControl(value: ReturnType<typeof inspectBusinessControl>) {
  return { workspace_id: value.workspace.id, source_digest: value.digest, restriction_version: value.restrictionVersion,
    sessions: value.sessions.length, restrictions: value.restrictions.length,
    archived_sessions: value.archived.filter(row => row.kind === 'session').length,
    archived_restrictions: value.archived.filter(row => row.kind === 'restriction').length,
    external_sessions: value.external.sessions.length, external_invocations: value.external.invocations.length,
    external_registrations: value.management.registrations.length, external_management_receipts: value.management.receipts.length,
    external_audit_records: value.audit.records.length, issues: value.issues }
}

function planBusinessControlImport(readManaged: ReadManagedBusinessControl, dataRoot: string) {
  const instances = legacyBusinessInstanceBindings(dataRoot)
  return { ...summarizeBusinessControl(inspectBusinessControl(dataRoot, instances.bindings, readManaged)), instance_authority: 'filesystem', instance_issues: instances.issues }
}

type ControlStore = ReturnType<typeof createStore>
type Workspace = ReturnType<typeof workspaceIdentity>
type ActiveBinding = { id: string; name: string; agent: string; generation?: string }
type BusinessControlImport = ReturnType<typeof inspectBusinessControl>
type BusinessControlReceipt = ExternalImportFlags & {
  source_digest: string; row_count: number; activated_at: Date | null
  staged_upgrade_source_digest: string | null; staged_upgrade_row_count: number | null
}
export type BusinessCutover = { archive: string; program: string; instanceBindingDigest: string }

async function insertBusinessArchive(db: ControlStore, workspaceId: string, rows: ArchivedRow[]) {
  for (const row of rows) {
    await sql`insert into hep.business_control_archive (workspace_id, row_kind, legacy_id, legacy_instance_name, payload)
      values (${workspaceId}, ${row.kind}, ${row.id}, ${row.instance}, ${JSON.stringify(row.value)}::jsonb)`.execute(db)
  }
}

async function currentBindings(db: ControlStore, workspace: Workspace) {
  const { rows } = await sql<ActiveBinding>`
    select id, name, agent_id as agent, payload->'business_control'->>'runtime_generation' as generation from hep.instances
    where workspace_id = ${workspace.id} and deleted_at is null for share`.execute(db)
  return new Map(rows.map(row => [row.name, row]))
}

function digestBindings(bindings: ReadonlyMap<string, ActiveBinding>) {
  const identities = [...bindings.keys()].sort().map(name => {
    const { id, agent, generation } = bindings.get(name)!
    return [name, id, agent, generation ?? null]
  })
  return createHash('sha256').update('hep:business-control:instance-bindings:v1\0')
    .update(JSON.stringify(identities)).digest('hex')
}

async function businessControlReceipt(db: ControlStore, workspace: Workspace) {
  const { rows: [receipt] } = await sql<BusinessControlReceipt>`select d.row_count, d.activated_at, d.source_digest,
    d.external_access_imported, d.external_management_imported, d.external_audit_imported,
    d.staged_upgrade_source_digest, d.staged_upgrade_row_count from hep.domain_imports d join hep.workspaces w on w.id=d.workspace_id
    where w.id = ${workspace.id} and w.root = ${workspace.root} and w.host = ${hostname()}
    and d.domain = 'business-control'`.execute(db)
  return receipt
}

async function readBusinessCutover(db: ControlStore, workspace: Workspace, digest: string,
  phase: 'apply' | 'activate', active: boolean, cutover?: BusinessCutover) {
  const { rows: [approval] } = await sql<{ sha256: string; audit_id: string; binding_digest: string }>`select
    detail->>'backup_sha256' as sha256, detail->>'backup_audit_id' as audit_id,
    detail->>'instance_binding_digest' as binding_digest from hep.audit_events
    where detail->>'workspaceId' = ${workspace.id} and actor = 'local-operator'
      and object_kind = 'business-control-domain' and object_id = ${digest} and detail ? 'backup_audit_id'
      and ((action = 'migrate' and outcome in ('imported', 'adopted'))
        or (action = 'upgrade-staged-import' and outcome = 'staged'))
    order by at, id limit 1`.execute(db)
  if (!cutover) {
    if (approval && phase === 'activate' && !active) {
      reject('cutover_backup_missing', '正式导入的业务控制域需要使用原备份和实例绑定摘要激活')
    }
    return
  }
  if (!approval && (phase === 'activate' || active)) {
    reject('cutover_apply_required', '未找到正式导入证据，请先对账并应用。已激活的旧版本使用对账或刷新投影')
  }
  const sha256 = backupDigest(cutover.archive)
  if (approval && approval.sha256 !== sha256) reject('cutover_backup_changed', '业务控制域导入和激活需要使用同一份备份')
  if (approval && approval.binding_digest !== cutover.instanceBindingDigest) {
    reject('cutover_instance_binding_changed', '业务控制域导入和激活需要使用同一实例绑定摘要')
  }
  const target = await readCutoverTarget(db, workspace, 'business-control', cutover.program, sha256,
    { replay: active, backupAuditId: approval?.audit_id })
  return { approved: Boolean(approval), detail: { backup_sha256: sha256, backup_audit_id: target.backup_audit_id,
    instance_binding_digest: cutover.instanceBindingDigest } }
}

function assertBindingDigest(bindings: ReadonlyMap<string, ActiveBinding>, cutover?: BusinessCutover) {
  if (cutover && digestBindings(bindings) !== cutover.instanceBindingDigest) {
    reject('cutover_instance_binding_changed', '当前实例绑定或运行代次已变化，请重新预览并核对业务控制域')
  }
}

function assertBusinessSource(readManaged: ReadManagedBusinessControl, dataRoot: string, workspace: Workspace, expectedDigest: string, failure: string) {
  const current = workspaceIdentity(dataRoot)
  if (current.id !== workspace.id || current.root !== workspace.root
    || !isDeepStrictEqual(current.legacyRoots, workspace.legacyRoots) || readBusinessControlSources(dataRoot, readManaged).digest !== expectedDigest) {
    throw new Error(failure)
  }
}

function priorExternalSources(input: BusinessControlImport, receipt: BusinessControlReceipt) {
  const { source_digest: digest } = receipt
  if (receipt.external_audit_imported || receipt.external_management_imported && !receipt.external_access_imported) return
  if (receipt.external_management_imported) {
    if (digest === input.managementDigest) return { access: true, management: true }
    return
  }
  if (digest === input.accessDigest && (receipt.external_access_imported || digest !== input.managedDigest)) {
    return { access: true, management: false }
  }
  if (!receipt.external_access_imported && digest === input.managedDigest) return { access: false, management: false }
}

async function reconcileStagedUpgrade(db: ControlStore, workspace: Workspace, input: BusinessControlImport, receipt: BusinessControlReceipt) {
  const imported = priorExternalSources(input, receipt)
  if (!imported) throw new Error('旧暂存回执与原始来源摘要不一致，请保留数据库和旧文件并从备份核对')
  const missingArchive = imported.access ? [] : externalArchiveRows(input.external)
  const missingManagement = imported.management ? 0 : input.management.registrations.length + input.management.receipts.length
  const originalCount = input.rowCount - missingArchive.length - missingManagement - input.audit.records.length
  if (originalCount !== receipt.row_count || !await stagedBusinessControlMatches(db, workspace, input, imported)
    || !await stagedExternalAuditMatches(db, workspace.id, [])) {
    throw new Error('旧暂存回执与现有 PostgreSQL 记录不一致，请保留数据库和旧文件并从备份核对')
  }
  await assertStagedExternalState(db, workspace, input.restrictionVersion)
  return { imported, missingArchive }
}

async function assertStagedExternalState(db: ControlStore, workspace: Workspace, restrictionVersion: number) {
  const { rows: [current] } = await sql<{ restriction_version: string; dispatched: boolean }>`
    select restriction_version, exists(select 1 from hep.external_invocations where workspace_id = ${workspace.id}) as dispatched
    from hep.business_control_epochs where workspace_id = ${workspace.id}`.execute(db)
  if (!current || Number(current.restriction_version) !== restrictionVersion || current.dispatched) {
    throw new Error('旧暂存业务版本已变化或已有新的外接调用，请保留数据库和旧文件并从备份核对')
  }
}

function planBusinessControlPostgresImport(readManaged: ReadManagedBusinessControl, dataRoot: string, urlFile: string) {
  return useInstanceDatabase(dataRoot, urlFile, (db, workspace) => db.transaction().setIsolationLevel('repeatable read').execute(async transaction => {
    const bindings = await currentBindings(transaction, workspace)
    const input = inspectBusinessControl(dataRoot, bindings, readManaged)
    const bindingDigest = digestBindings(bindings)
    const receipt = await businessControlReceipt(transaction, workspace)
    const pending = receipt && !receipt.activated_at && needsExternalImport(receipt)
    if (pending && !input.issues.length) {
      try { await reconcileStagedUpgrade(transaction, workspace, input, receipt) }
      catch (error) {
        input.issues.push({ kind: 'staged-receipt', id: receipt.source_digest,
          reason: error instanceof Error ? error.message : '旧暂存回执对账失败' })
      }
    }
    return { ...summarizeBusinessControl(input), instance_authority: 'postgres', instance_binding_digest: bindingDigest, instance_issues: [],
      ...(pending ? { original_source_digest: receipt.source_digest, original_row_count: receipt.row_count } : {}) }
  }))
}

type BusinessCutoverApproval = Awaited<ReturnType<typeof readBusinessCutover>>

async function reuseBusinessImport(db: ControlStore, workspace: Workspace, input: BusinessControlImport,
  existing: BusinessControlReceipt, approval: BusinessCutoverApproval) {
  const alreadyComplete = Boolean(existing.activated_at) || !needsExternalImport(existing)
  if (alreadyComplete) {
    if ((existing.staged_upgrade_source_digest ?? existing.source_digest) !== input.digest) {
      throw new Error('业务控制域已有不同来源的导入回执')
    }
    if (approval) await verifyBusinessImportAdoption(db, workspace, input, existing, approval)
    return { status: 'unchanged', ...summarizeBusinessControl(input), ...approval?.detail }
  }
  const { imported, missingArchive } = await reconcileStagedUpgrade(db, workspace, input, existing)
  await insertBusinessArchive(db, workspace.id, missingArchive)
  if (!imported.management) await insertExternalManagement(db, workspace.id, input.management)
  await importExternalAudit(db, workspace.id, input.audit.records)
  const { rows: updated } = await sql`update hep.domain_imports set external_access_imported = true, external_management_imported = true,
    external_audit_imported = true, staged_upgrade_source_digest = ${input.digest}, staged_upgrade_row_count = ${input.rowCount}
    where workspace_id = ${workspace.id} and domain = 'business-control' and activated_at is null
    and source_digest = ${existing.source_digest} and row_count = ${existing.row_count}
    and staged_upgrade_source_digest is null returning workspace_id`.execute(db)
  if (!updated.length) throw new Error('旧暂存回执已变化，升级事务已取消')
  await appendAuditEvent(db, workspace.id, { actor: 'local-operator', action: 'upgrade-staged-import',
    objectKind: 'business-control-domain', objectId: input.digest, outcome: 'staged',
    detail: { originalSourceDigest: existing.source_digest, ...approval?.detail } })
  return { status: 'staged-upgraded', ...summarizeBusinessControl(input),
    original_source_digest: existing.source_digest, ...approval?.detail }
}

async function verifyBusinessImportAdoption(db: ControlStore, workspace: Workspace, input: BusinessControlImport,
  existing: BusinessControlReceipt, approval: NonNullable<BusinessCutoverApproval>) {
  const rowCount = existing.staged_upgrade_row_count ?? existing.row_count
  await assertStagedExternalState(db, workspace, input.restrictionVersion)
  if (rowCount !== input.rowCount || !await stagedBusinessControlMatches(db, workspace, input)
    || !await stagedExternalAuditMatches(db, workspace.id, input.audit.records)) {
    throw new Error('暂存业务控制内容与当前对账不符，无法采用导入回执')
  }
  if (!approval.approved) await appendAuditEvent(db, workspace.id, { actor: 'local-operator', action: 'migrate',
    objectKind: 'business-control-domain', objectId: input.digest, outcome: 'adopted', detail: approval.detail })
}

async function stageBusinessImport(db: ControlStore, workspace: Workspace, input: BusinessControlImport,
  bindings: ReadonlyMap<string, ActiveBinding>, approval: BusinessCutoverApproval) {
  for (const session of input.sessions) {
    await sql`insert into hep.business_sessions (instance_id, session_id, owner, created_at, payload)
      values (${bindings.get(session.instanceId)!.id}, ${session.sessionId}, ${session.subjectId},
        ${session.createdAt}::timestamptz, ${JSON.stringify(session)}::jsonb)`.execute(db)
  }
  for (const restriction of input.restrictions) {
    const instance = restriction.scope.instanceId ? bindings.get(restriction.scope.instanceId)!.id : null
    await sql`insert into hep.restrictions (id, instance_id, workspace_id, kind, scope, resolved_at, payload)
      values (${restriction.id}, ${instance}, ${workspace.id}, 'denied-actions',
        ${JSON.stringify(restriction.scope)}::jsonb, ${restriction.active ? null : new Date().toISOString()}::timestamptz,
        ${JSON.stringify(restriction)}::jsonb)`.execute(db)
  }
  await insertBusinessArchive(db, workspace.id, input.archived)
  await insertExternalManagement(db, workspace.id, input.management)
  await importExternalAudit(db, workspace.id, input.audit.records)
  await sql`insert into hep.business_control_epochs (workspace_id, restriction_version)
    values (${workspace.id}, ${input.restrictionVersion})`.execute(db)
  await sql`insert into hep.domain_imports (workspace_id, domain, source_digest, row_count, external_access_imported, external_management_imported, external_audit_imported)
    values (${workspace.id}, 'business-control', ${input.digest}, ${input.rowCount}, true, true, true)`.execute(db)
  await appendAuditEvent(db, workspace.id, { actor: 'local-operator', action: 'migrate',
    objectKind: 'business-control-domain', objectId: input.digest, outcome: 'imported', detail: approval?.detail })
  return { status: 'imported', ...summarizeBusinessControl(input), ...approval?.detail }
}

async function importBusinessControl(readManaged: ReadManagedBusinessControl, dataRoot: string, urlFile: string, expectedDigest: string, cutover?: BusinessCutover) {
  const workspace = workspaceIdentity(dataRoot)
  const db = createStore(readDatabaseUrl(urlFile))
  try {
    return await db.transaction().execute(async transaction => {
      const lock = 'hep:import:business-control:' + workspace.id
      await sql`select pg_advisory_xact_lock(hashtextextended(${lock},0))`.execute(transaction)
      await assertInstanceAuthority(transaction, workspace)
      if (cutover) await lockInstanceRoutes(transaction, workspace)
      const existing = await businessControlReceipt(transaction, workspace)
      if (existing?.activated_at && cutover) {
        if ((existing.staged_upgrade_source_digest ?? existing.source_digest) !== expectedDigest) {
          throw new Error('业务控制域已有不同来源的导入回执')
        }
        const approval = await readBusinessCutover(transaction, workspace, expectedDigest, 'apply', true, cutover)
        return { status: 'unchanged', workspace_id: workspace.id, source_digest: expectedDigest,
          row_count: existing.staged_upgrade_row_count ?? existing.row_count, ...approval?.detail }
      }
      const bindings = await currentBindings(transaction, workspace)
      assertBindingDigest(bindings, cutover)
      const input = inspectBusinessControl(dataRoot, bindings, readManaged)
      if (input.issues.length || input.digest !== expectedDigest) throw new Error('业务控制对账有未解决的条目，或来源快照已变化')
      const approval = cutover && await readBusinessCutover(transaction, workspace, expectedDigest, 'apply', false, cutover)
      const result = existing ? await reuseBusinessImport(transaction, workspace, input, existing, approval)
        : await stageBusinessImport(transaction, workspace, input, bindings, approval)
      assertBusinessSource(readManaged, dataRoot, workspace, expectedDigest, '导入期间业务控制状态发生变化，事务已取消')
      return result
    })
  } finally { await db.destroy() }
}

async function activateBusinessControl(readManaged: ReadManagedBusinessControl, dataRoot: string, urlFile: string, expectedDigest: string, cutover?: BusinessCutover) {
  const workspace = workspaceIdentity(dataRoot)
  if (!cutover) assertBusinessSource(readManaged, dataRoot, workspace, expectedDigest, '业务控制旧状态已变化，请重新对账')
  const db = createStore(readDatabaseUrl(urlFile))
  try {
    return await db.transaction().execute(async transaction => {
      const lock = 'hep:import:business-control:' + workspace.id
      await sql`select pg_advisory_xact_lock(hashtextextended(${lock},0))`.execute(transaction)
      const receipt = await businessControlReceipt(transaction, workspace)
      if (!receipt || !receipt.activated_at && needsExternalImport(receipt)
        || (receipt.staged_upgrade_source_digest ?? receipt.source_digest) !== expectedDigest) {
        throw new Error('未找到符合当前来源的业务控制迁移回执，请先对账并应用')
      }
      const rowCount = receipt.staged_upgrade_row_count ?? receipt.row_count
      const approval = await readBusinessCutover(transaction, workspace, expectedDigest, 'activate', Boolean(receipt.activated_at), cutover)
      if (!receipt.activated_at) {
        await assertInstanceAuthority(transaction, workspace)
        if (cutover) await lockInstanceRoutes(transaction, workspace)
        const bindings = await currentBindings(transaction, workspace)
        assertBindingDigest(bindings, cutover)
        const input = inspectBusinessControl(dataRoot, bindings, readManaged)
        if (cutover || receipt.staged_upgrade_source_digest) await assertStagedExternalState(transaction, workspace, input.restrictionVersion)
        const matches = await stagedBusinessControlMatches(transaction, workspace, input)
        const auditMatches = await stagedExternalAuditMatches(transaction, workspace.id, input.audit.records)
        if (!matches || !auditMatches || input.issues.length || input.rowCount !== rowCount || input.digest !== expectedDigest) {
          throw new Error('业务控制记录数量或来源在激活前发生变化')
        }
        await sql`update hep.domain_imports set activated_at = now()
          where workspace_id = ${workspace.id} and domain = 'business-control'`.execute(transaction)
        if (approval) await appendAuditEvent(transaction, workspace.id, { actor: 'local-operator', action: 'migrate',
          objectKind: 'business-control-domain', objectId: expectedDigest, outcome: 'activated', detail: approval.detail })
        assertBusinessSource(readManaged, dataRoot, workspace, expectedDigest, '业务控制记录数量或来源在激活前发生变化')
      }
      return { status: 'activated', workspace_id: workspace.id, row_count: rowCount, source_digest: expectedDigest, ...approval?.detail }
    })
  } finally { await db.destroy() }
}

async function stagedBusinessControlMatches(db: ControlStore, workspace: Workspace, input: BusinessControlImport,
  imported = { access: true, management: true }) {
  const expected = [
    ...input.sessions.map(payload => ({ kind: 'session', id: payload.sessionId, payload })),
    ...input.restrictions.map(payload => ({ kind: 'restriction', id: payload.id, payload })),
    ...input.archived.filter(row => imported.access || !row.kind.startsWith('external-'))
      .map(row => ({ kind: 'archived-' + row.kind, id: row.id, payload: { instance: row.instance, value: row.value } })),
    ...(imported.management ? input.management.registrations.map(value =>
      ({ kind: 'external-registration', id: value.id, payload: { revision: value.revision, value } })) : []),
    ...(imported.management ? input.management.receipts.map(value => ({ kind: 'external-management-receipt', id: value.id, payload: value })) : []),
  ]
  const { rows } = await sql<{ differences: boolean }>`
    with legacy as (select * from jsonb_to_recordset(${JSON.stringify(expected)}::jsonb) as x(kind text, id text, payload jsonb)),
    staged as (
      select 'session' as kind, s.session_id as id,
        case when i.deleted_at is null and i.name = s.payload->>'instanceId'
          and i.agent_id = s.payload->>'agentId' and i.payload->'business_control'->>'runtime_generation' = s.payload->>'runtimeGeneration'
          and s.owner = s.payload->>'subjectId' and s.created_at = (s.payload->>'createdAt')::timestamptz
          then s.payload end as payload from hep.business_sessions s
      join hep.instances i on i.id = s.instance_id where i.workspace_id = ${workspace.id}
      union all select 'restriction', r.id,
        case when r.kind = 'denied-actions' and r.scope = r.payload->'scope'
          and (r.resolved_at is null) = (r.payload->>'active')::boolean
          and case when r.scope->>'instanceId' is null then r.instance_id is null
            else i.deleted_at is null and i.workspace_id = r.workspace_id and i.name = r.scope->>'instanceId'
              and i.agent_id = r.scope->>'agentId' and (r.scope->>'runtimeGeneration' is null
                or i.payload->'business_control'->>'runtime_generation' = r.scope->>'runtimeGeneration') end
          then r.payload end from hep.restrictions r left join hep.instances i on i.id = r.instance_id
        where r.workspace_id = ${workspace.id}
      union all select 'archived-' || row_kind, legacy_id, jsonb_build_object('instance', legacy_instance_name, 'value', payload)
        from hep.business_control_archive where workspace_id = ${workspace.id}
      union all select 'external-registration', instance_id, jsonb_build_object('revision', revision, 'value', payload)
        from hep.external_registrations where workspace_id = ${workspace.id}
      union all select 'external-management-receipt', request_id, jsonb_build_object('id', request_id, 'digest', input_digest, 'instanceId', instance_id)
        from hep.external_management_receipts where workspace_id = ${workspace.id}
    )
    select (select count(*) from staged) <> ${expected.length} or exists(select 1 from legacy full join staged using (kind, id)
      where legacy.payload is distinct from staged.payload) as differences`.execute(db)
  return rows[0]?.differences === false
}

export function createBusinessControlMigration(readManaged: ReadManagedBusinessControl) {
  return {
    planBusinessControlImport: (dataRoot: string) => planBusinessControlImport(readManaged, dataRoot),
    planBusinessControlPostgresImport: (dataRoot: string, urlFile: string) =>
      planBusinessControlPostgresImport(readManaged, dataRoot, urlFile),
    importBusinessControl: (dataRoot: string, urlFile: string, expectedDigest: string, cutover?: BusinessCutover) =>
      importBusinessControl(readManaged, dataRoot, urlFile, expectedDigest, cutover),
    activateBusinessControl: (dataRoot: string, urlFile: string, expectedDigest: string, cutover?: BusinessCutover) =>
      activateBusinessControl(readManaged, dataRoot, urlFile, expectedDigest, cutover),
  }
}
