import { createHash, randomUUID } from 'node:crypto'
import { existsSync, lstatSync, readFileSync, readdirSync } from 'node:fs'
import { createRequire } from 'node:module'
import { hostname } from 'node:os'
import { join, resolve } from 'node:path'
import { DEFAULT_INSTANCE_START, DEFAULT_INSTANCE_END } from '../env/schema.mts'
import { instanceStateRoot } from '../paths.mts'
import { workspaceIdentity } from '../plugin/src/workspace.ts'
import { createStore, readDatabaseUrl } from './store.mts'
import { withReadStore, type UseReadStore } from './read-pool.mts'
import { invalidateGatewayProjection, projectedRegistration, writeGatewayProjection } from './gateway-projection.mts'
import { invalidateBusinessAuthorityProjection, readBusinessAuthorityProjection } from '../plugin/src/business-control/authority.ts'
import { gatewayProjectionPath, readGatewayProjection } from '../plugin/src/business-control/route-projection.ts'
import { appendAuditEvent } from './audit.mts'
import { backupDigest, readCutoverTarget, reject } from './cutover-evidence.mts'

const { sql } = createRequire(new URL('../plugin/package.json', import.meta.url))('kysely') as typeof import('../plugin/node_modules/kysely/dist/index.js')
const namePattern = /^[a-z0-9]+(?:-[a-z0-9]+)*$/
const instanceStatuses = new Set(['creating', 'starting', 'running', 'stopping', 'stopped', 'deleting', 'deleted', 'failed', 'unknown'])
export type InstancePayload = Record<string, unknown>
type LegacyRecord = {
  name: string
  agentId: string
  harnessCommit: string | null
  imageRef: string | null
  status: string
  mode: 'managed' | 'explicit' | 'sdk'
  port: number | null
  payload: InstancePayload
}

function nonempty(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value : null
}

function registrationRecord(payload: InstancePayload, name: string, workspace: ReturnType<typeof workspaceIdentity>): LegacyRecord {
  const recordedRoot = nonempty(payload?.asset_root)
  if (!namePattern.test(name) || payload?.name !== name || (payload.workspace_id && payload.workspace_id !== workspace.id)
    || (!recordedRoot || ![workspace.root, ...workspace.legacyRoots].includes(resolve(recordedRoot)))) {
    throw new Error('实例名称或工作区归属与现场文件不一致')
  }
  const agentId = nonempty(payload.agent_id)
  if (!agentId || !namePattern.test(agentId)) throw new Error('实例缺少有效的 agent_id')
  const sdk = payload.profile === 'sdk'
  const port = payload.port ?? null
  if ((sdk && port !== null) || (!sdk && (typeof port !== 'number' || !Number.isInteger(port) || port < 1 || port > 65535))) {
    throw new Error('实例登记的监听端口无效')
  }
  const explicit = typeof port === 'number' && (port < DEFAULT_INSTANCE_START || port > DEFAULT_INSTANCE_END)
  const status = nonempty(payload.status)
  const commit = nonempty(payload.source_ref)?.match(/^(?:git:|[^@]+@)?([a-f0-9]{40})$/)?.[1] ?? null
  return {
    name, agentId, harnessCommit: commit, imageRef: nonempty(payload.image_id) ?? nonempty(payload.image_tag),
    mode: sdk ? 'sdk' : explicit ? 'explicit' : 'managed', port: port as number | null,
    status: status && instanceStatuses.has(status) ? status : 'unknown', payload,
  }
}

function legacyInstances(dataRoot: string) {
  const workspace = workspaceIdentity(dataRoot)
  const root = instanceStateRoot(workspace.root)
  const records: LegacyRecord[] = []
  const issues: { path: string; reason: string }[] = []
  const ports = new Map<number, string>()
  const hash = createHash('sha256').update(workspace.id + '\0')
  for (const name of existsSync(root) ? readdirSync(root).sort() : []) {
    const directory = join(root, name)
    if (!namePattern.test(name)) continue
    const directoryInfo = lstatSync(directory, { throwIfNoEntry: false })
    if (directoryInfo?.isSymbolicLink()) {
      issues.push({ path: directory, reason: '实例目录是符号链接' })
      continue
    }
    if (!directoryInfo?.isDirectory()) continue
    const path = join(directory, 'instance.json')
    try {
      const file = lstatSync(path, { throwIfNoEntry: false })
      if (!file) continue
      if (!file.isFile()) throw new Error('实例登记须为普通文件')
      const content = readFileSync(path)
      const row = registrationRecord(JSON.parse(content.toString('utf8')), name, workspace)
      const port = row.status === 'deleted' ? null : row.port
      const existing = port === null ? undefined : ports.get(port)
      if (existing) throw new Error('端口与实例 ' + existing + ' 重复')
      if (port !== null) ports.set(port, name)
      records.push(row)
      hash.update(name + '\0').update(createHash('sha256').update(content).digest()).update('\0')
    } catch (error) {
      issues.push({ path, reason: error instanceof SyntaxError ? '实例 JSON 无效' : (error as Error).message })
    }
  }
  return { workspace, records, issues, digest: hash.digest('hex') }
}

export function planInstanceImport(dataRoot: string) {
  const { workspace, records, issues, digest } = legacyInstances(dataRoot)
  return { workspace_id: workspace.id, source_digest: digest, instances: records.map(({ name, port, mode, status }) => ({ name, port, mode, status })), issues }
}

export function legacyBusinessInstanceBindings(dataRoot: string) {
  const { records, issues } = legacyInstances(dataRoot)
  return { issues, bindings: new Map(records.filter(row => row.status !== 'deleted').map(row => {
    const control = row.payload.business_control as { runtime_generation?: string } | undefined
    return [row.name, { agent: row.agentId, generation: control?.runtime_generation }]
  })) }
}

type InstanceCutover = { archive: string; program: string }
type InstanceImportReceipt = { source_digest: string; row_count: number; activated_at: Date | null }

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

type InstanceStore = ReturnType<typeof createStore>
type RegisteredInstance = { id: string; payload: InstancePayload }
type InstanceScope = ReturnType<typeof workspaceIdentity>

export function lockInstanceRoutes(db: InstanceStore, workspace: InstanceScope) {
  return sql`select pg_advisory_xact_lock(hashtextextended(${'hep:gateway-projection:' + workspace.id},0))`.execute(db)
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

export async function assertInstanceAuthority(db: InstanceStore, workspace: InstanceScope) {
  const scope = (await sql<{ root: string; host: string }>`
    select w.root, w.host from hep.workspaces w join hep.domain_imports d on d.workspace_id = w.id
    where w.id = ${workspace.id} and d.domain = 'instances' and d.activated_at is not null`.execute(db)).rows[0]
  if (!scope || scope.root !== workspace.root || scope.host !== hostname()) throw new Error('当前安装的 PostgreSQL 实例权威尚未激活')
}

export async function useInstanceDatabase<T>(dataRoot: string, urlFile: string,
  operation: (db: InstanceStore, workspace: InstanceScope) => Promise<T>): Promise<T> {
  const workspace = workspaceIdentity(dataRoot)
  const db = createStore(readDatabaseUrl(urlFile))
  try {
    await assertInstanceAuthority(db, workspace)
    return await operation(db, workspace)
  } finally {
    await db.destroy()
  }
}

export async function activateInstanceDatabase(dataRoot: string, urlFile: string, expectedDigest: string, cutover?: InstanceCutover) {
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
      if (previous?.activated_at === null && backup) {
        await appendAuditEvent(transaction, workspace.id, { actor: 'local-operator', action: 'migrate',
          objectKind: 'instance-domain', objectId: expectedDigest, outcome: 'activated', detail: backup })
      }
      return backup
    })
    await assertInstanceAuthority(db, workspace)
    const projected = await projectInstanceGateway(db, workspace)
    return { status: 'activated', workspace_id: workspace.id, source_digest: expectedDigest, projected, ...backup }
  } finally {
    await db.destroy()
  }
}

export async function listInstances(dataRoot: string, urlFile: string, name?: string, read: UseReadStore = withReadStore) {
  if (name !== undefined && !namePattern.test(name)) throw new Error('实例名无效')
  const workspace = workspaceIdentity(dataRoot)
  return read(urlFile, async db => {
    await assertInstanceAuthority(db, workspace)
    const matchName = name === undefined ? sql`true` : sql`name = ${name}`
    const result = await sql<RegisteredInstance>`select id, payload from hep.instances
      where workspace_id = ${workspace.id} and deleted_at is null and ${matchName} order by name`.execute(db)
    return result.rows
  })
}

export function checkInstanceDatabase(dataRoot: string, urlFile: string, read: UseReadStore = withReadStore) {
  return read(urlFile, db => assertInstanceAuthority(db, workspaceIdentity(dataRoot)))
}

export async function reconcileInstanceRegistrations(dataRoot: string, urlFile: string) {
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
      const pending = await sql<{ name: string; status: string }>`select name, status from hep.instances
        where workspace_id = ${workspace.id} and deleted_at is null
          and status in ('creating', 'starting', 'stopping', 'deleting')
          and updated_at < now() - interval '10 minutes' order by name`.execute(db)
      for (const item of pending.rows) issues.push({ path: item.name, reason: `生命周期停留在 ${item.status} 超过 10 分钟，请核对容器实况` })
      const expected = rows.map(row => projectedRegistration(row.payload)).filter(route => route !== null)
      if (JSON.stringify(expected) !== JSON.stringify(readGatewayProjection(dataRoot))) {
        issues.push({ path: gatewayProjectionPath(dataRoot), reason: '路由投影与当前 PostgreSQL 登记不同' })
      }
    } else {
      const differences = await stagedInstanceDifferences(db, workspace, records)
      for (const row of differences.rows) issues.push({ path: row.name, reason: '旧登记与数据库暂存内容不一致' })
    }
    return report
  } finally { await db.destroy() }
}

function projectInstanceGateway(db: InstanceStore, workspace: InstanceScope) {
  return db.transaction().execute(async transaction => {
    await lockInstanceRoutes(transaction, workspace)
    const { rows } = await sql<{ payload: InstancePayload }>`select payload from hep.instances
      where workspace_id = ${workspace.id} and deleted_at is null and payload ? 'business_control' order by name`.execute(transaction)
    return writeGatewayProjection(workspace.root, rows.map(row => row.payload))
  })
}

export function refreshInstanceGatewayProjection(dataRoot: string, urlFile: string) {
  return useInstanceDatabase(dataRoot, urlFile, projectInstanceGateway)
}

async function lockBusinessSessionProjection(db: InstanceStore, workspace: InstanceScope, generationChanged: boolean) {
  if (!generationChanged && readBusinessAuthorityProjection(workspace.root)) return false
  // 业务快照在 REPEATABLE READ 下持有此行的共享锁。发布新行版本可让等待中的旧快照失效，
  // 防止它在实例事务提交后将旧会话写回文件。实例变化不改变访问限制版本号。
  const locked = await sql`update hep.business_control_epochs e set restriction_version = e.restriction_version
    from hep.domain_imports d where e.workspace_id = ${workspace.id} and d.workspace_id = e.workspace_id
    and d.domain = 'business-control' and d.activated_at is not null returning e.workspace_id`.execute(db)
  return locked.rows.length > 0
}

function runtimeGeneration(payload: InstancePayload) {
  return (payload.business_control as { runtime_generation?: string } | undefined)?.runtime_generation ?? null
}

export async function saveInstance(dataRoot: string, urlFile: string, payload: InstancePayload, expectedGeneration?: string) {
  const name = nonempty(payload.name) ?? ''
  const result = await useInstanceDatabase(dataRoot, urlFile, (db, workspace) => db.transaction().execute(async transaction => {
    const row = registrationRecord(payload, name, workspace)
    await lockInstanceRoutes(transaction, workspace)
    const previous = (await sql<{ payload: InstancePayload }>`select payload from hep.instances
      where workspace_id = ${workspace.id} and name = ${row.name} and deleted_at is null`.execute(transaction)).rows[0]?.payload
    const routeChanged = JSON.stringify(projectedRegistration(previous)) !== JSON.stringify(projectedRegistration(payload))
    const businessProjection = previous !== undefined && await lockBusinessSessionProjection(transaction, workspace,
      runtimeGeneration(previous) !== runtimeGeneration(payload))
    if (expectedGeneration) {
      const matching = (await sql<{ id: string }>`select id from hep.instances where workspace_id = ${workspace.id}
        and name = ${row.name} and deleted_at is null and payload->>'sdk_operation_id' = ${expectedGeneration} for update`.execute(transaction)).rows[0]
      if (!matching || payload.sdk_operation_id !== expectedGeneration) throw new Error('实例登记已切换运行代次')
    }
    const updated = await sql<{ id: string }>`insert into hep.instances as instance
      (id, workspace_id, name, agent_id, harness_commit, image_ref, port, mode, status, payload)
      values (${randomUUID()}, ${workspace.id}, ${row.name}, ${row.agentId}, ${row.harnessCommit}, ${row.imageRef},
        ${row.port}, ${row.mode}, ${row.status}::hep.instance_status, ${JSON.stringify(row.payload)}::jsonb)
      on conflict (workspace_id, name) where deleted_at is null do update
        set harness_commit = excluded.harness_commit, image_ref = excluded.image_ref, port = excluded.port, mode = excluded.mode,
          status = excluded.status, payload = excluded.payload, updated_at = now()
        where instance.agent_id = excluded.agent_id
          and (${expectedGeneration ?? null}::text is null or instance.payload->>'sdk_operation_id' = ${expectedGeneration ?? null})
      returning id`.execute(transaction)
    if (!updated.rows.length) throw new Error('实例登记已切换来源或运行代次')
    const id = updated.rows[0].id
    await sql`insert into hep.instance_events (id, instance_id, kind, payload)
      values (${randomUUID()}, ${id}, 'registration_saved', jsonb_build_object('status', ${row.status}::text))`.execute(transaction)
    if (!previous) await appendAuditEvent(transaction, workspace.id, { actor: 'instance-registry', action: 'create',
      objectKind: 'instance', objectId: id, outcome: 'registered', detail: { name: row.name } })
    if (routeChanged) invalidateGatewayProjection(dataRoot)
    if (businessProjection) invalidateBusinessAuthorityProjection(dataRoot)
    return { id, routeChanged, businessProjection }
  }))
  await refreshAfterMutation(dataRoot, urlFile, result.routeChanged, result.businessProjection)
  return { id: result.id }
}

export async function confirmInstanceLifecycle(dataRoot: string, urlFile: string, name: string, status: 'running' | 'stopped',
  generation?: string) {
  if (!namePattern.test(name) || !['running', 'stopped'].includes(status)) throw new Error('无效的实例生命周期回执')
  const routeChanged = await useInstanceDatabase(dataRoot, urlFile, (db, workspace) => db.transaction().execute(async transaction => {
    await lockInstanceRoutes(transaction, workspace)
    const previous = (await sql<RegisteredInstance>`select id, payload from hep.instances where
      workspace_id = ${workspace.id} and name = ${name} and deleted_at is null
      and (${generation ?? null}::text is null or payload->'business_control'->>'runtime_generation' = ${generation ?? null})
      for update`.execute(transaction)).rows[0]
    if (!previous) throw new Error('实例登记已变化，无法确认本次生命周期操作')
    const lifecycle = { status, route_ready: status === 'running' }
    const changed = JSON.stringify(projectedRegistration(previous.payload))
      !== JSON.stringify(projectedRegistration({ ...previous.payload, ...lifecycle }))
    await sql`update hep.instances set status = ${status}::hep.instance_status, updated_at = now(),
      payload = payload || ${JSON.stringify(lifecycle)}::jsonb where id = ${previous.id}`.execute(transaction)
    await sql`insert into hep.instance_events (id, instance_id, kind, payload)
      values (${randomUUID()}, ${previous.id}, 'lifecycle_confirmed', ${JSON.stringify({ status })}::jsonb)`.execute(transaction)
    await appendAuditEvent(transaction, workspace.id, { actor: 'instance-registry', action: status === 'running' ? 'start' : 'stop',
      objectKind: 'instance', objectId: previous.id, outcome: 'confirmed', detail: { name, status } })
    if (changed) invalidateGatewayProjection(dataRoot)
    return changed
  }))
  if (routeChanged) await refreshAfterMutation(dataRoot, urlFile)
}

async function refreshAfterMutation(dataRoot: string, urlFile: string, routeChanged = true, businessProjection = false) {
  const tasks: Array<{ name: string; work: Promise<unknown> }> = []
  if (routeChanged) tasks.push({ name: '网关路由', work: refreshInstanceGatewayProjection(dataRoot, urlFile) })
  if (businessProjection) tasks.push({ name: '业务会话',
    work: import('./business-control.mts').then(module => module.refreshBusinessProjection(dataRoot, urlFile)) })
  const results = await Promise.allSettled(tasks.map(task => task.work))
  const failed = results.flatMap((result, i) => result.status === 'rejected' ? [{ name: tasks[i].name, cause: result.reason }] : [])
  if (failed.length) throw new AggregateError(failed.map(item => item.cause),
    `实例登记事务已提交，${failed.map(item => item.name).join('、')}投影仍不可用，请核对实例登记后重新生成投影`)
}

export async function deleteInstanceRegistration(dataRoot: string, urlFile: string, name: string) {
  if (!namePattern.test(name)) throw new Error('实例名无效')
  const result = await useInstanceDatabase(dataRoot, urlFile, (db, workspace) => db.transaction().execute(async transaction => {
    await lockInstanceRoutes(transaction, workspace)
    const businessProjection = await lockBusinessSessionProjection(transaction, workspace, true)
    const removed = await sql<RegisteredInstance>`update hep.instances set status = 'deleted', deleted_at = now(), updated_at = now()
      where workspace_id = ${workspace.id} and name = ${name} and deleted_at is null returning id, payload`.execute(transaction)
    for (const { id } of removed.rows) {
      await sql`insert into hep.instance_events (id, instance_id, kind)
        values (${randomUUID()}, ${id}, 'registration_deleted')`.execute(transaction)
      await appendAuditEvent(transaction, workspace.id, { actor: 'instance-registry', action: 'delete',
        objectKind: 'instance', objectId: id, outcome: 'removed', detail: { name } })
    }
    const routeChanged = removed.rows.some(row => projectedRegistration(row.payload) !== null)
    if (routeChanged) invalidateGatewayProjection(dataRoot)
    if (businessProjection) invalidateBusinessAuthorityProjection(dataRoot)
    return { deleted: removed.rows.length === 1, routeChanged, businessProjection }
  }))
  await refreshAfterMutation(dataRoot, urlFile, result.routeChanged, result.businessProjection)
  return { deleted: result.deleted }
}
