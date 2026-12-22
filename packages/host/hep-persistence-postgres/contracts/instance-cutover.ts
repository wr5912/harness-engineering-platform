import { randomUUID } from 'node:crypto'
import { hostname } from 'node:os'
import { instanceStateRoot, workspaceLocalPath } from '@harness-engineering-platform/hep-context/paths'
import { workspaceIdentity } from '@harness-engineering-platform/hep-context/workspace'
import { appendAuditEvent } from './audit.ts'
import { backupDigest, readCutoverTarget, reject } from './cutover-evidence.ts'
import { assertInstanceAuthority, type InstancePayload, type InstanceScope, type InstanceStore } from './instance-database.ts'
import { legacyInstances, type LegacyRecord } from './instance-import-source.ts'
import { InstanceOperationError, readLegacyInstanceOperationHistory } from './instance-operation-history.ts'
import { adoptInstanceOperationHistory, planInstanceOperationHistory } from './instance-operations.ts'
import { projectInstanceGateway, type InstanceProjections } from './instance-mutations.ts'
import { createStore, readDatabaseUrl, sql } from './postgres-store.ts'

export type InstanceCutover = { archive: string; program: string }
type InstanceImportReceipt = { source_digest: string; row_count: number; activated_at: Date | null }

export async function previewInstanceOperationRecovery(dataRoot: string, urlFile: string) {
  const workspace = workspaceIdentity(dataRoot)
  const db = createStore(readDatabaseUrl(urlFile))
  try {
    return await db.transaction().setAccessMode('read only').setIsolationLevel('repeatable read').execute(async transaction => {
      await assertInstanceAuthority(transaction, workspace)
      const plan = await planInstanceOperationHistory(transaction, workspace.id, readLegacyInstanceOperationHistory(dataRoot))
      return { status: 'planned', workspace_id: workspace.id, ...plan }
    })
  } finally { await db.destroy() }
}

export async function recoverInstanceOperations(dataRoot: string, urlFile: string, expectedDigest: string, cutover: InstanceCutover) {
  const workspace = workspaceIdentity(dataRoot)
  const backup = backupDigest(cutover.archive)
  const db = createStore(readDatabaseUrl(urlFile))
  try {
    return await db.transaction().execute(async transaction => {
      await assertInstanceAuthority(transaction, workspace)
      const target = await readCutoverTarget(transaction, workspace, 'instances', cutover.program, backup, { replay: true })
      const history = readLegacyInstanceOperationHistory(dataRoot)
      const adopted = await adoptInstanceOperationHistory(transaction, workspace.id, history, expectedDigest)
      const current = await planInstanceOperationHistory(transaction, workspace.id, readLegacyInstanceOperationHistory(dataRoot))
      if (history.length !== current.legacy_count || current.missing.length || current.conflicts.length
        || (history.length && current.legacy_sha256 !== adopted.current)) {
        reject('operation_cutover_conflict', '对账期间旧实例操作回执发生变化，事务已取消')
      }
      const detail = { imported: adopted.imported, previous_legacy_sha256: adopted.previous, legacy_sha256: adopted.current,
        backup_sha256: backup, backup_audit_id: target.backup_audit_id }
      if (adopted.changed) await appendAuditEvent(transaction, workspace.id, {
        actor: 'local-operator', action: 'migrate', objectKind: 'instance-operation-history', objectId: expectedDigest,
        outcome: 'adopted', detail,
      })
      return { status: adopted.changed ? 'reconciled' : 'unchanged', workspace_id: workspace.id, ...detail }
    })
  } finally { await db.destroy() }
}

function checkedInstanceSources(dataRoot: string, workspace: InstanceScope, expectedDigest: string, failure: string) {
  const source = legacyInstances(dataRoot)
  if (source.workspace.id !== workspace.id || source.workspace.root !== workspace.root
    || source.issues.length || source.digest !== expectedDigest) throw new Error(failure)
  return source
}

async function instanceCutoverApproval(db: InstanceStore, workspace: InstanceScope, digest: string) {
  const { rows: [approval] } = await sql<{ sha256: string; audit_id: string }>`select
    detail->>'backup_sha256' as sha256, detail->>'backup_audit_id' as audit_id
    from hep.audit_events where detail->>'workspaceId' = ${workspace.id}
      and actor = 'local-operator' and action = 'migrate' and object_kind = 'instance-domain'
      and object_id = ${digest} and outcome in ('imported', 'adopted') and detail ? 'backup_audit_id'
    order by at, id limit 1`.execute(db)
  return approval
}

async function instanceCutoverBackup(db: InstanceStore, workspace: InstanceScope, cutover: InstanceCutover,
  approval: Awaited<ReturnType<typeof instanceCutoverApproval>>, { activating, active }: { activating: boolean; active: boolean }) {
  if (!approval && (activating || active)) {
    reject('cutover_apply_required', '实例域缺少正式导入证据。请先用相同来源和备份执行 --apply，已激活的旧版本请使用对账或刷新投影')
  }
  const sha256 = backupDigest(cutover.archive)
  if (approval && approval.sha256 !== sha256) reject('cutover_backup_changed', '实例域导入和激活必须使用同一份备份')
  const target = await readCutoverTarget(db, workspace, 'instances', cutover.program, sha256,
    { replay: active, backupAuditId: approval?.audit_id })
  return { alreadyApproved: Boolean(approval), backup_sha256: sha256, backup_audit_id: target.backup_audit_id }
}

async function adoptStagedInstanceImport(db: InstanceStore, dataRoot: string, source: ReturnType<typeof legacyInstances>,
  previous: InstanceImportReceipt, binding: Awaited<ReturnType<typeof instanceCutoverBackup>>) {
  const { workspace, records, digest } = source
  if (!previous.activated_at
    && (previous.row_count !== records.length || (await stagedInstanceDifferences(db, workspace, records)).rows.length)) {
    throw new Error('暂存与复核登记不一致，无法复用导入回执')
  }
  checkedInstanceSources(dataRoot, workspace, digest, '导入期间实例登记发生变化，事务已取消')
  const { alreadyApproved, ...backup } = binding
  if (!alreadyApproved) await appendAuditEvent(db, workspace.id, { actor: 'local-operator', action: 'migrate',
    objectKind: 'instance-domain', objectId: digest, outcome: 'adopted', detail: { count: records.length, ...backup } })
}

export async function importInstances(dataRoot: string, urlFile: string, expectedDigest: string, cutover?: InstanceCutover) {
  const workspace = workspaceIdentity(dataRoot)
  const db = createStore(readDatabaseUrl(urlFile))
  try {
    return await db.transaction().execute(async transaction => {
      const lock = 'hep:import:instances:' + workspace.id
      await sql`select pg_advisory_xact_lock(hashtextextended(${lock},0))`.execute(transaction)
      const source = checkedInstanceSources(dataRoot, workspace, expectedDigest, '实例对账报告包含错误或已变化，请重新预览')
      const { records, digest } = source
      const previous = (await sql<InstanceImportReceipt>`
        select source_digest, row_count, activated_at from hep.domain_imports where workspace_id = ${workspace.id} and domain = 'instances'`.execute(transaction)).rows[0]
      if (previous && previous.source_digest !== digest) throw new Error('该实例域已有来源不同的导入回执')
      const binding = cutover && await instanceCutoverBackup(transaction, workspace, cutover,
        await instanceCutoverApproval(transaction, workspace, digest), { activating: false, active: Boolean(previous?.activated_at) })
      const backup = binding && { backup_sha256: binding.backup_sha256, backup_audit_id: binding.backup_audit_id }
      const host = hostname()
      await sql`insert into hep.workspaces (id, root, host) values (${workspace.id}, ${workspace.root}, ${host})
        on conflict (id) do nothing`.execute(transaction)
      const identity = (await sql<{ root: string; host: string }>`select root, host from hep.workspaces where id = ${workspace.id}`.execute(transaction)).rows[0]
      if (!identity || identity.root !== workspace.root || identity.host !== host) throw new Error('数据库工作区登记与现场不一致')
      if (previous) {
        if (binding) await adoptStagedInstanceImport(transaction, dataRoot, source, previous, binding)
        return { status: 'unchanged', workspace_id: workspace.id, source_digest: digest, imported: previous.row_count, ...backup }
      }
      for (const row of records) {
        const id = randomUUID()
        const deletedAt = row.status === 'deleted' ? new Date().toISOString() : null
        await sql`insert into hep.instances
          (id, workspace_id, name, agent_id, harness_commit, image_ref, port, mode, status, deleted_at, payload)
          values (${id}, ${workspace.id}, ${row.name}, ${row.agentId}, ${row.harnessCommit}, ${row.imageRef},
                  ${row.port}, ${row.mode}, ${row.status}::hep.instance_status, ${deletedAt}, ${JSON.stringify(row.payload)}::jsonb)`.execute(transaction)
      }
      checkedInstanceSources(dataRoot, workspace, digest, '导入期间实例登记发生变化，事务已取消')
      await sql`insert into hep.domain_imports (workspace_id, domain, source_digest, row_count)
        values (${workspace.id}, 'instances', ${digest}, ${records.length})`.execute(transaction)
      await appendAuditEvent(transaction, workspace.id, { actor: 'local-operator', action: 'migrate',
        objectKind: 'instance-domain', objectId: digest, outcome: 'imported', detail: { count: records.length, ...backup } })
      return { status: 'imported', workspace_id: workspace.id, source_digest: digest, imported: records.length, ...backup }
    })
  } finally {
    await db.destroy()
  }
}

function stagedInstanceDifferences(db: InstanceStore, workspace: InstanceScope, records: LegacyRecord[]) {
  const expected = JSON.stringify(records.map(row => ({ name: row.name, payload: row.payload, agent_id: row.agentId,
    harness_commit: row.harnessCommit, image_ref: row.imageRef, port: row.port, mode: row.mode, status: row.status,
    deleted: row.status === 'deleted' })))
  return sql<{ name: string }>`
    with legacy as (select * from jsonb_to_recordset(${expected}::jsonb) as x(name text, payload jsonb, agent_id text,
      harness_commit text, image_ref text, port integer, mode text, status text, deleted boolean)),
    staged as (select name, payload, agent_id, harness_commit, image_ref, port, mode::text, status::text,
      deleted_at is not null as deleted from hep.instances where workspace_id = ${workspace.id})
    select coalesce(legacy.name, staged.name) as name from legacy full join staged using (name)
    where legacy is distinct from staged order by name`.execute(db)
}

async function recordInstanceActivation(db: InstanceStore, dataRoot: string, workspace: InstanceScope,
  sourceDigest: string, backup?: { backup_sha256: string; backup_audit_id: string }) {
  const history = readLegacyInstanceOperationHistory(dataRoot)
  if (history.length) await adoptInstanceOperationHistory(db, workspace.id, history)
  if (backup) await appendAuditEvent(db, workspace.id, { actor: 'local-operator', action: 'migrate',
    objectKind: 'instance-domain', objectId: sourceDigest, outcome: 'activated', detail: backup })
}

export async function activateInstanceDatabase(dataRoot: string, urlFile: string, expectedDigest: string,
  publish: InstanceProjections['routes']['publish'], cutover?: InstanceCutover) {
  const workspace = workspaceIdentity(dataRoot)
  const db = createStore(readDatabaseUrl(urlFile))
  try {
    const backup = await db.transaction().execute(async transaction => {
      const lock = 'hep:import:instances:' + workspace.id
      await sql`select pg_advisory_xact_lock(hashtextextended(${lock},0))`.execute(transaction)
      const { records } = checkedInstanceSources(dataRoot, workspace, expectedDigest, '对账回执已变化，请重新预览')
      const previous = (await sql<{ activated_at: Date | null }>`select activated_at from hep.domain_imports
        where workspace_id = ${workspace.id} and domain = 'instances'`.execute(transaction)).rows[0]
      const approval = await instanceCutoverApproval(transaction, workspace, expectedDigest)
      if (approval && previous?.activated_at === null && !cutover) {
        reject('cutover_backup_missing', '已正式导入的实例域需要原备份才能激活')
      }
      const binding = cutover && await instanceCutoverBackup(transaction, workspace, cutover, approval,
        { activating: true, active: Boolean(previous?.activated_at) })
      const backup = binding && { backup_sha256: binding.backup_sha256, backup_audit_id: binding.backup_audit_id }
      if (previous?.activated_at === null && (await stagedInstanceDifferences(transaction, workspace, records)).rows.length) {
        throw new Error('数据库暂存内容与旧登记不一致，请重新对账')
      }
      const applied = await sql<{ workspace_id: string }>`update hep.domain_imports d
        set activated_at = coalesce(d.activated_at, now())
        from hep.workspaces w where w.id = d.workspace_id and w.id = ${workspace.id} and w.root = ${workspace.root}
        and w.host = ${hostname()} and d.domain = 'instances' and d.source_digest = ${expectedDigest}
        and d.row_count = ${records.length} returning d.workspace_id`.execute(transaction)
      if (!applied.rows.length) throw new Error('数据库导入回执与现场登记不一致')
      checkedInstanceSources(dataRoot, workspace, expectedDigest, '数据库导入回执与现场登记不一致')
      if (previous?.activated_at === null) await recordInstanceActivation(transaction, dataRoot, workspace, expectedDigest, backup)
      return backup
    })
    await assertInstanceAuthority(db, workspace)
    const projected = await projectInstanceGateway(db, workspace, publish)
    return { status: 'activated', workspace_id: workspace.id, source_digest: expectedDigest, projected, ...backup }
  } finally {
    await db.destroy()
  }
}

type RouteReconciliation = Pick<InstanceProjections['routes'], 'project'> & {
  read(dataRoot: string): InstancePayload[]
  path(dataRoot: string): string
}

async function instanceOperationHistoryIssue(db: InstanceStore, dataRoot: string, workspace: InstanceScope) {
  try {
    const history = readLegacyInstanceOperationHistory(dataRoot)
    if (!history.length) return
    const plan = await planInstanceOperationHistory(db, workspace.id, history)
    if (plan.missing.length || plan.conflicts.length || plan.legacy_sha256 !== plan.recorded_legacy_sha256) {
      return '旧实例操作回执与 PostgreSQL 不一致，请使用 hep data migrate-domain instances --operation-history 预览对账'
    }
  } catch (error) {
    if (error instanceof InstanceOperationError) return error.message
    throw error
  }
}

async function reconcileActiveInstances(db: InstanceStore, dataRoot: string, workspace: InstanceScope,
  routes: RouteReconciliation, rows: { payload: InstancePayload }[]) {
  const issues: { path: string; reason: string }[] = []
  const historyIssue = await instanceOperationHistoryIssue(db, dataRoot, workspace)
  if (historyIssue) issues.push({ path: workspaceLocalPath(dataRoot, 'instance-operations'), reason: historyIssue })
  const pending = await sql<{ name: string; status: string }>`select name, status from hep.instances
    where workspace_id = ${workspace.id} and deleted_at is null
      and status in ('creating', 'starting', 'stopping', 'deleting')
      and updated_at < now() - interval '10 minutes' order by name`.execute(db)
  for (const item of pending.rows) issues.push({ path: item.name, reason: `生命周期停留在 ${item.status} 超过 10 分钟，请核对容器实况` })
  const expected = rows.map(row => routes.project(row.payload)).filter(route => route !== null)
  if (JSON.stringify(expected) !== JSON.stringify(routes.read(dataRoot))) {
    issues.push({ path: routes.path(dataRoot), reason: '路由投影与当前 PostgreSQL 登记不同' })
  }
  return issues
}

export async function reconcileInstanceRegistrations(dataRoot: string, urlFile: string, routes: RouteReconciliation) {
  const { workspace, records, issues, digest } = legacyInstances(dataRoot)
  const legacyPresent = records.length > 0 || issues.length > 0
  const report = { workspace_id: workspace.id, source_digest: digest, legacy_count: records.length,
    legacy_source: legacyPresent ? 'present' : 'absent', database_count: null as number | null, authority: 'filesystem', issues }
  const db = createStore(readDatabaseUrl(urlFile))
  try {
    const configuration = (await sql<{ root: string; host: string; source_digest: string; activated_at: Date | null }>`
      select w.root, w.host, d.source_digest, d.activated_at from hep.workspaces w
      join hep.domain_imports d on d.workspace_id = w.id where w.id = ${workspace.id} and d.domain = 'instances'`.execute(db)).rows[0]
    if (!configuration) return report
    if (configuration.root !== workspace.root || configuration.host !== hostname()) {
      report.authority = 'unverified'
      issues.push({ path: 'hep.workspaces', reason: '数据库登记的工作区根或主机不归属本次检查' })
      return report
    }
    const active = configuration.activated_at !== null
    report.authority = active ? 'postgres' : 'staged'
    if (active && !legacyPresent) report.source_digest = configuration.source_digest
    else if (digest !== configuration.source_digest) {
      issues.push({ path: instanceStateRoot(dataRoot), reason: '现场旧登记与已导入的来源摘要不一致' })
    }
    const { rows } = await sql<{ name: string; payload: InstancePayload }>`select name, payload from hep.instances
      where workspace_id = ${workspace.id} and (${!active} or deleted_at is null) order by name`.execute(db)
    report.database_count = rows.length
    if (active) {
      issues.push(...await reconcileActiveInstances(db, dataRoot, workspace, routes, rows))
    } else {
      const differences = await stagedInstanceDifferences(db, workspace, records)
      for (const row of differences.rows) issues.push({ path: row.name, reason: '旧登记与数据库暂存内容不一致' })
    }
    return report
  } finally { await db.destroy() }
}
