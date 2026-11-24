import { createHash } from 'node:crypto'
import { lstatSync, readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { hostname } from 'node:os'
import { join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { workspaceIdentity, workspaceLocalPath } from '../plugin/src/workspace.ts'
import type { InstanceBinding, Restriction, SessionBinding } from '../plugin/src/business-control/contracts.ts'
import { assertInstanceAuthority, legacyBusinessInstanceBindings, lockInstanceRoutes, useInstanceDatabase } from './instances.mts'
import { createStore, readDatabaseUrl } from './store.mts'
import { appendAuditEvent } from './audit.mts'
import { backupDigest, readCutoverTarget, reject } from './cutover-evidence.mts'
import { readLegacyExternalAccess } from './external-legacy.mts'
import { readLegacyExternalManagement } from './external-management-legacy.mts'
import { importExternalAudit, readLegacyExternalAudit, stagedExternalAuditMatches } from './external-audit.mts'
import { invalidateBusinessAuthorityProjection, readBusinessAuthorityProjection, writeBusinessAuthorityProjection } from '../plugin/src/business-control/authority.ts'

const { sql } = createRequire(new URL('../plugin/package.json', import.meta.url))('kysely') as typeof import('../plugin/node_modules/kysely/dist/index.js')
type Issue = { kind: 'session' | 'restriction' | 'staged-receipt'; id: string; reason: string }
type InstanceIdentity = { agent: string; generation?: string }
type HistoricalRow = { kind: 'session' | 'restriction'; id: string; instance: string; value: SessionBinding | Restriction }
type ArchivedRow = HistoricalRow | {
  kind: 'external-session' | 'external-invocation'; id: string; instance: string; value: unknown
}

function table(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

function readLegacyBusinessControl(dataRoot: string) {
  const path = workspaceLocalPath(dataRoot, 'business-control', 'state.json')
  let bytes: Buffer | undefined
  try {
    if (!lstatSync(path).isFile()) throw new Error('业务控制状态必须是普通文件')
    bytes = readFileSync(path)
  } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error }
  const state = bytes ? JSON.parse(bytes.toString('utf8')) : {
    schemaVersion: 1, restrictionVersion: 0, sessions: {}, restrictions: {},
  }
  if (state.schemaVersion !== 1 || !Number.isSafeInteger(state.restrictionVersion) || state.restrictionVersion < 0
    || !table(state.sessions) || !table(state.restrictions)
    || state.instances !== undefined && !table(state.instances)) throw new Error('业务控制状态格式或限制版本无效')
  return { state, digest: createHash('sha256').update(bytes ?? '').digest('hex') }
}

function readBusinessControlSources(dataRoot: string) {
  const { state, digest: managedDigest } = readLegacyBusinessControl(dataRoot)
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
  return { state, digest, managedDigest, accessDigest, managementDigest, external, management, audit }
}

function externalArchiveRows(source: ReturnType<typeof readLegacyExternalAccess>): ArchivedRow[] {
  return [
    ...source.sessions.map(value => ({ kind: 'external-session' as const, id: value.id, instance: value.instanceId, value })),
    ...source.invocations.map(value => ({ kind: 'external-invocation' as const, id: value.id, instance: value.instanceId, value })),
  ]
}

function inspectBusinessControl(dataRoot: string, activeInstances: ReadonlyMap<string, InstanceIdentity>) {
  const workspace = workspaceIdentity(dataRoot)
  const { state, digest, managedDigest, accessDigest, managementDigest, external, management, audit } = readBusinessControlSources(dataRoot)
  const issues: Issue[] = []
  const sessions: SessionBinding[] = []
  const restrictions: Restriction[] = []
  const historical: HistoricalRow[] = []
  const recorded = (instance: string, agent: string) => {
    const binding = state.instances?.[instance]
    return !!binding && binding.instanceId === instance && binding.agentId === agent && binding.workspaceId === workspace.id
  }
  for (const [id, value] of Object.entries(state.sessions)) {
    const session = value as SessionBinding
    const current = activeInstances.get(session?.instanceId)
    if (!table(session) || id !== session.sessionId || !session.subjectId || typeof session.subjectId !== 'string'
      || session.subject?.id !== session.subjectId || !Number.isFinite(Date.parse(session.createdAt))
      || !session.agentId || !session.runtimeGeneration) {
      issues.push({ kind: 'session', id, reason: '会话身份、归属或时间无效' })
    } else if (session.workspaceId === workspace.id && current?.agent === session.agentId && current.generation === session.runtimeGeneration) {
      sessions.push(session)
    } else if (session.workspaceId === workspace.id && recorded(session.instanceId, session.agentId)) {
      historical.push({ kind: 'session', id, instance: session.instanceId, value: session })
    } else issues.push({ kind: 'session', id, reason: '旧会话缺少可核对的本工作区实例登记' })
  }
  for (const [id, value] of Object.entries(state.restrictions)) {
    const restriction = value as Restriction
    if (!table(restriction) || id !== restriction.id || typeof restriction.active !== 'boolean'
      || !Array.isArray(restriction.deniedActions) || restriction.deniedActions.some(action => typeof action !== 'string')
      || typeof restriction.reason !== 'string' || !table(restriction.scope)) {
      issues.push({ kind: 'restriction', id, reason: '限制条目或作用域无效' })
    } else {
      const scope = restriction.scope
      const owned = [workspace.id, workspace.root, ...workspace.legacyRoots].includes(scope.workspaceId)
      const current = scope.instanceId && activeInstances.get(scope.instanceId)
      if (owned && (!scope.instanceId || current && current.agent === scope.agentId
        && (!scope.runtimeGeneration || current.generation === scope.runtimeGeneration))) {
        restrictions.push(restriction)
      } else if (owned && scope.instanceId && recorded(scope.instanceId, scope.agentId)) {
        historical.push({ kind: 'restriction', id, instance: scope.instanceId, value: restriction })
      } else issues.push({ kind: 'restriction', id, reason: '限制作用域缺少可核对的本工作区实例登记' })
    }
  }
  const archived = [...historical, ...externalArchiveRows(external)]
  const rowCount = sessions.length + restrictions.length + archived.length + management.registrations.length + management.receipts.length + audit.records.length
  return { workspace, digest, managedDigest, accessDigest, managementDigest,
    restrictionVersion: state.restrictionVersion as number, sessions, restrictions, archived, external, management, audit, rowCount, issues }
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

export function planBusinessControlImport(dataRoot: string) {
  const instances = legacyBusinessInstanceBindings(dataRoot)
  return { ...summarizeBusinessControl(inspectBusinessControl(dataRoot, instances.bindings)), instance_authority: 'filesystem', instance_issues: instances.issues }
}

type ControlStore = ReturnType<typeof createStore>
type Workspace = ReturnType<typeof workspaceIdentity>
type ActiveBinding = { id: string; name: string; agent: string; generation?: string }
type BusinessControlImport = ReturnType<typeof inspectBusinessControl>
type BusinessControlReceipt = ExternalImportFlags & {
  source_digest: string; row_count: number; activated_at: Date | null
  staged_upgrade_source_digest: string | null; staged_upgrade_row_count: number | null
}
type BusinessCutover = { archive: string; program: string; instanceBindingDigest: string }

async function insertExternalManagement(db: ControlStore, workspaceId: string, source: ReturnType<typeof readLegacyExternalManagement>) {
  for (const row of source.registrations) {
    await sql`insert into hep.external_registrations (workspace_id, instance_id, revision, payload)
      values (${workspaceId}, ${row.id}, ${row.revision}, ${JSON.stringify(row)}::jsonb)`.execute(db)
  }
  for (const row of source.receipts) {
    await sql`insert into hep.external_management_receipts (workspace_id, request_id, input_digest, instance_id)
      values (${workspaceId}, ${row.id}, ${row.digest}, ${row.instanceId})`.execute(db)
  }
}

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

function needsExternalImport(receipt: ExternalImportFlags) {
  return !receipt.external_access_imported || !receipt.external_management_imported || !receipt.external_audit_imported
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
    { replay: active, backupAuditId: approval?.audit_id, requireInstallation: true })
  return { approved: Boolean(approval), detail: { backup_sha256: sha256, backup_audit_id: target.backup_audit_id,
    instance_binding_digest: cutover.instanceBindingDigest } }
}

function assertBindingDigest(bindings: ReadonlyMap<string, ActiveBinding>, cutover?: BusinessCutover) {
  if (cutover && digestBindings(bindings) !== cutover.instanceBindingDigest) {
    reject('cutover_instance_binding_changed', '当前实例绑定或运行代次已变化，请重新预览并核对业务控制域')
  }
}

function assertBusinessSource(dataRoot: string, workspace: Workspace, expectedDigest: string, failure: string) {
  const current = workspaceIdentity(dataRoot)
  if (current.id !== workspace.id || current.root !== workspace.root
    || !isDeepStrictEqual(current.legacyRoots, workspace.legacyRoots) || readBusinessControlSources(dataRoot).digest !== expectedDigest) {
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

export function planBusinessControlPostgresImport(dataRoot: string, urlFile: string) {
  return useInstanceDatabase(dataRoot, urlFile, (db, workspace) => db.transaction().setIsolationLevel('repeatable read').execute(async transaction => {
    const bindings = await currentBindings(transaction, workspace)
    const input = inspectBusinessControl(dataRoot, bindings)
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

export async function importBusinessControl(dataRoot: string, urlFile: string, expectedDigest: string, cutover?: BusinessCutover) {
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
      const input = inspectBusinessControl(dataRoot, bindings)
      if (input.issues.length || input.digest !== expectedDigest) throw new Error('业务控制对账有未解决的条目，或来源快照已变化')
      const approval = cutover && await readBusinessCutover(transaction, workspace, expectedDigest, 'apply', false, cutover)
      const result = existing ? await reuseBusinessImport(transaction, workspace, input, existing, approval)
        : await stageBusinessImport(transaction, workspace, input, bindings, approval)
      assertBusinessSource(dataRoot, workspace, expectedDigest, '导入期间业务控制状态发生变化，事务已取消')
      return result
    })
  } finally { await db.destroy() }
}

export interface BusinessAuthoritySnapshot {
  restrictionVersion: number
  sessions: SessionBinding[]
  restrictions: Restriction[]
}

export async function useBusinessAuthority<T>(dataRoot: string, urlFile: string,
  operation: (db: ControlStore, workspace: Workspace) => Promise<T>): Promise<T> {
  const db = createStore(readDatabaseUrl(urlFile))
  const workspace = workspaceIdentity(dataRoot)
  try {
    const scoped = await sql`select 1 from hep.workspaces w join hep.domain_imports d on d.workspace_id = w.id
      where w.id = ${workspace.id} and w.root = ${workspace.root} and w.host = ${hostname()}
      and d.domain = 'business-control' and d.activated_at is not null`.execute(db)
    if (!scoped.rows.length) throw new Error('当前工作区的业务控制 PostgreSQL 权威尚未激活')
    return await operation(db, workspace)
  } finally { await db.destroy() }
}

export function useExternalBusinessAuthority<T>(dataRoot: string, urlFile: string,
  operation: (db: ControlStore, workspace: Workspace) => Promise<T>): Promise<T> {
  return useBusinessAuthority(dataRoot, urlFile, async (db, workspace) => {
    const { rows: [receipt] } = await sql<{ external_access_imported: boolean }>`select external_access_imported
      from hep.domain_imports where workspace_id = ${workspace.id} and domain = 'business-control'`.execute(db)
    if (!receipt?.external_access_imported) {
      throw Object.assign(new Error('外接会话数据尚未随业务控制域迁移'), { code: 'external_migration_required' })
    }
    return operation(db, workspace)
  })
}

type ExternalImportFlags = { external_access_imported: boolean; external_management_imported: boolean; external_audit_imported: boolean }

async function readExternalImportFlags(db: ControlStore, workspaceId: string): Promise<ExternalImportFlags> {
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

async function reconcileExternalArchive(db: ControlStore, workspaceId: string, expected: ArchivedRow[]) {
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

export async function activateBusinessControl(dataRoot: string, urlFile: string, expectedDigest: string, cutover?: BusinessCutover) {
  const workspace = workspaceIdentity(dataRoot)
  if (!cutover) assertBusinessSource(dataRoot, workspace, expectedDigest, '业务控制旧状态已变化，请重新对账')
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
        const input = inspectBusinessControl(dataRoot, bindings)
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
        assertBusinessSource(dataRoot, workspace, expectedDigest, '业务控制记录数量或来源在激活前发生变化')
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

function withBusinessAuthoritySnapshot<T>(dataRoot: string, urlFile: string,
  read: (snapshot: BusinessAuthoritySnapshot, db: ControlStore, workspace: Workspace) => T | Promise<T>): Promise<T> {
  return useBusinessAuthority(dataRoot, urlFile, (db, workspace) => db.transaction()
    .setIsolationLevel('repeatable read').execute(async transaction => {
      const epoch = (await sql<{ version: string }>`select restriction_version as version from hep.business_control_epochs
        where workspace_id = ${workspace.id} for share`.execute(transaction)).rows[0]
      const restrictionVersion = Number(epoch?.version)
      if (!Number.isSafeInteger(restrictionVersion) || restrictionVersion < 0) throw new Error('业务控制限制版本无效')
      const sessions = await sql<{ payload: SessionBinding }>`select s.payload from hep.business_sessions s
        join hep.instances i on i.id = s.instance_id and i.deleted_at is null
        where i.workspace_id = ${workspace.id} and s.payload->>'runtimeGeneration' = i.payload->'business_control'->>'runtime_generation'
        order by s.session_id`.execute(transaction)
      const restrictions = await sql<{ payload: Restriction }>`select payload from hep.restrictions
        where workspace_id = ${workspace.id} order by id`.execute(transaction)
      const snapshot = { restrictionVersion, sessions: sessions.rows.map(row => row.payload), restrictions: restrictions.rows.map(row => row.payload) }
      return read(snapshot, transaction, workspace)
    }))
}

export function loadBusinessAuthority(dataRoot: string, urlFile: string, project = false): Promise<BusinessAuthoritySnapshot> {
  return withBusinessAuthoritySnapshot(dataRoot, urlFile, snapshot => {
    if (project) writeBusinessAuthorityProjection(dataRoot, snapshot)
    return snapshot
  })
}

export async function refreshBusinessProjection(dataRoot: string, urlFile: string) {
  const snapshot = await loadBusinessAuthority(dataRoot, urlFile, true)
  return { status: 'projected', sessions: snapshot.sessions.length, restrictions: snapshot.restrictions.length }
}

export async function reconcileBusinessAuthority(dataRoot: string, urlFile: string) {
  return withBusinessAuthoritySnapshot(dataRoot, urlFile, async (snapshot, db, workspace) => {
    const flags = await readExternalImportFlags(db, workspace.id)
    const { rows: [saveIntents] } = await sql<{ pending: number; conflict: number }>`select
      (count(*) filter (where status = 'pending'))::integer as pending,
      (count(*) filter (where status = 'conflict'))::integer as conflict
      from hep.external_save_intents
      where workspace_id = ${workspace.id} and status in ('pending', 'conflict')`.execute(db)
    const external = { access_imported: flags.external_access_imported, management_imported: flags.external_management_imported,
      audit_imported: flags.external_audit_imported, save_intents: saveIntents }
    const issues: string[] = []
    if (!isDeepStrictEqual(snapshot, readBusinessAuthorityProjection(dataRoot))) issues.push('业务控制投影缺失或未反映当前 PostgreSQL 记录')
    if (!external.access_imported) issues.push('外接会话及调用记录尚未迁入 PostgreSQL')
    if (!external.management_imported) issues.push('外接管理状态及回执尚未迁入 PostgreSQL')
    if (!external.audit_imported) issues.push('外接审计记录尚未迁入 PostgreSQL')
    if (saveIntents.pending) issues.push('外接登记有未结算保存，请在管理页核对原请求')
    if (saveIntents.conflict) issues.push('外接登记有保存冲突，请先核对现有登记和访问策略')
    return { authority: 'postgres' as const, sessions: snapshot.sessions.length, restrictions: snapshot.restrictions.length, external, issues }
  })
}

export function persistBusinessRestriction(dataRoot: string, urlFile: string, value: Restriction, previous?: Restriction) {
  return useBusinessAuthority(dataRoot, urlFile, (db, workspace) => db.transaction().execute(async transaction => {
    const epoch = await sql`select restriction_version from hep.business_control_epochs
      where workspace_id = ${workspace.id} for update`.execute(transaction)
    if (!epoch.rows.length) throw new Error('工作区缺少业务控制版本')
    const stored = (await sql<{ id: string }>`select id from hep.restrictions where workspace_id = ${workspace.id}
      and id = ${value.id} and payload = ${JSON.stringify(previous ?? null)}::jsonb`.execute(transaction)).rows[0]
    if (Boolean(previous) !== Boolean(stored)) throw new Error('访问限制已变化，请重新读取')
    const scope = value.scope
    if (![workspace.id, workspace.root, ...workspace.legacyRoots].includes(scope.workspaceId)) throw new Error('访问限制不属于当前工作区')
    let instance: string | null = null
    if (scope.instanceId) {
      const row = (await sql<{ id: string }>`select id from hep.instances where workspace_id = ${workspace.id}
        and name = ${scope.instanceId} and agent_id = ${scope.agentId} and deleted_at is null
        and (${scope.runtimeGeneration ?? null}::text is null or payload->'business_control'->>'runtime_generation' = ${scope.runtimeGeneration ?? null})
        for share`.execute(transaction)).rows[0]
      if (!row) throw new Error('访问限制所属实例或代次已变化')
      instance = row.id
    }
    const payload = JSON.stringify(value), active = value.active
    if (stored) {
      await sql`update hep.restrictions set resolved_at = case when ${active} then null else now() end,
        payload = ${payload}::jsonb where id = ${value.id} and workspace_id = ${workspace.id}`.execute(transaction)
    } else {
      await sql`insert into hep.restrictions (id, workspace_id, instance_id, kind, scope, resolved_at, payload)
        values (${value.id}, ${workspace.id}, ${instance}, 'denied-actions', ${JSON.stringify(scope)}::jsonb,
          case when ${active} then null else now() end, ${payload}::jsonb)`.execute(transaction)
    }
    const updated = await sql<{ version: string }>`update hep.business_control_epochs set restriction_version = restriction_version + 1
      where workspace_id = ${workspace.id} returning restriction_version as version`.execute(transaction)
    await appendAuditEvent(transaction, workspace.id, { actor: 'platform-management', action: active ? 'restrict' : 'release',
      objectKind: 'business-restriction', objectId: value.id, outcome: 'succeeded' })
    invalidateBusinessAuthorityProjection(dataRoot)
    return Number(updated.rows[0]?.version)
  }))
}

export function persistBusinessSessions(dataRoot: string, urlFile: string, binding: InstanceBinding, sessions: SessionBinding[]) {
  return useBusinessAuthority(dataRoot, urlFile, (db, workspace) => db.transaction().execute(async transaction => {
    if (binding.workspaceId !== workspace.id) throw new Error('会话观察不属于当前工作区')
    const row = (await sql<{ id: string }>`select id from hep.instances where workspace_id=${workspace.id} and name=${binding.instanceId}
      and agent_id=${binding.agentId} and deleted_at is null
      and payload->'business_control'->>'runtime_generation' = ${binding.runtimeGeneration}
      and payload->'business_control'->>'source_digest' = ${binding.sourceDigest} for share`.execute(transaction)).rows[0]
    if (!row) throw new Error('已无法核对业务实例运行代次')
    const valid = sessions.filter(item => item.workspaceId === workspace.id && item.instanceId === binding.instanceId
      && item.runtimeGeneration === binding.runtimeGeneration && item.sourceDigest === binding.sourceDigest)
    await sql`insert into hep.business_sessions as existing (instance_id, session_id, owner, created_at, payload)
      select ${row.id}, x.session_id, x.owner, x.created_at, x.payload
      from jsonb_to_recordset(${JSON.stringify(valid.map(item => ({
        session_id: item.sessionId, owner: item.subjectId, created_at: item.createdAt, payload: item,
      })))}::jsonb) as x(session_id text, owner text, created_at timestamptz, payload jsonb)
      on conflict (instance_id, session_id) do update set payload = excluded.payload
      where existing.owner = excluded.owner and existing.created_at = excluded.created_at`.execute(transaction)
  }))
}
