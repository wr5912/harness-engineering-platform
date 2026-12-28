import { randomUUID } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { appendAuditEvent } from './audit.ts'
import { lockInstanceRoutes, useInstanceDatabase, type InstancePayload, type InstanceScope, type InstanceStore,
  type RegisteredInstance } from './instance-database.ts'
import { isInstanceName, registrationRecord } from './instance-import-source.ts'
import { sql } from './postgres-store.ts'

export type InstanceLifecycleStatus = 'creating' | 'running' | 'stopped'
export type InstanceProjections = {
  routes: {
    project(payload?: InstancePayload): InstancePayload | null
    invalidate(dataRoot: string): void
    publish(dataRoot: string, payloads: InstancePayload[]): number
  }
  businessAuthority: {
    available(dataRoot: string): boolean
    invalidate(dataRoot: string): void
    refresh(dataRoot: string, urlFile: string): Promise<unknown>
  }
}

export function projectInstanceGateway(db: InstanceStore, workspace: InstanceScope, publish: InstanceProjections['routes']['publish']) {
  return db.transaction().execute(async transaction => {
    await lockInstanceRoutes(transaction, workspace)
    const { rows } = await sql<{ payload: InstancePayload }>`select payload from hep.instances
      where workspace_id = ${workspace.id} and deleted_at is null and payload ? 'business_control' order by name`.execute(transaction)
    return publish(workspace.root, rows.map(row => row.payload))
  })
}

export function refreshInstanceGatewayProjection(dataRoot: string, urlFile: string, routes: InstanceProjections['routes']) {
  return useInstanceDatabase(dataRoot, urlFile, (db, workspace) => projectInstanceGateway(db, workspace, routes.publish))
}

async function lockBusinessSessionProjection(db: InstanceStore, workspace: InstanceScope, generationChanged: boolean,
  authority: InstanceProjections['businessAuthority']) {
  if (!generationChanged && authority.available(workspace.root)) return false
  const locked = await sql`update hep.business_control_epochs e set restriction_version = e.restriction_version
    from hep.domain_imports d where e.workspace_id = ${workspace.id} and d.workspace_id = e.workspace_id
    and d.domain = 'business-control' and d.activated_at is not null returning e.workspace_id`.execute(db)
  return locked.rows.length > 0
}

function runtimeGeneration(payload: InstancePayload) {
  return (payload.business_control as { runtime_generation?: string } | undefined)?.runtime_generation ?? null
}

export async function saveInstance(dataRoot: string, urlFile: string, payload: InstancePayload, projections: InstanceProjections,
  expectedGeneration?: string, { insertOnly = false }: { insertOnly?: boolean } = {}) {
  const name = typeof payload.name === 'string' ? payload.name : ''
  const result = await useInstanceDatabase(dataRoot, urlFile, (db, workspace) => db.transaction().execute(async transaction => {
    const row = registrationRecord(payload, name, workspace)
    await lockInstanceRoutes(transaction, workspace)
    const previous = (await sql<{ payload: InstancePayload }>`select payload from hep.instances
      where workspace_id = ${workspace.id} and name = ${row.name} and deleted_at is null`.execute(transaction)).rows[0]?.payload
    if (insertOnly && previous !== undefined) throw new Error('同名实例已经登记')
    const routeChanged = JSON.stringify(projections.routes.project(previous)) !== JSON.stringify(projections.routes.project(payload))
    const businessProjection = previous !== undefined && await lockBusinessSessionProjection(transaction, workspace,
      runtimeGeneration(previous) !== runtimeGeneration(payload), projections.businessAuthority)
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
          and ${!insertOnly}
          and (${expectedGeneration ?? null}::text is null or instance.payload->>'sdk_operation_id' = ${expectedGeneration ?? null})
      returning id`.execute(transaction)
    if (!updated.rows.length) throw new Error('实例登记已切换来源或运行代次')
    const id = updated.rows[0].id
    await sql`insert into hep.instance_events (id, instance_id, kind, payload)
      values (${randomUUID()}, ${id}, 'registration_saved', jsonb_build_object('status', ${row.status}::text))`.execute(transaction)
    if (!previous) await appendAuditEvent(transaction, workspace.id, { actor: 'instance-registry', action: 'create',
      objectKind: 'instance', objectId: id, outcome: 'registered', detail: { name: row.name } })
    if (routeChanged) projections.routes.invalidate(dataRoot)
    if (businessProjection) projections.businessAuthority.invalidate(dataRoot)
    return { id, routeChanged, businessProjection }
  }))
  await refreshAfterMutation(dataRoot, urlFile, projections, result.routeChanged, result.businessProjection)
  return { id: result.id }
}

const sdkRebindStatuses = new Set(['stopped', 'failed', 'completed'])
const sdkProviderKinds = new Set(['authentication', 'identityTrust', 'riskAssessment', 'accessAuthorization'])

function sdkRebindRecord(value: unknown): InstancePayload {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('SDK 改绑登记必须为 JSON 对象')
  return value as InstancePayload
}

function sdkBindingPayload(payload: InstancePayload) {
  const { business_control, sdk_operation_id, ...instance } = payload
  const { provider_bindings, sdk_provider_binding_revision, runtime_generation, ...control } = sdkRebindRecord(business_control)
  return { instance, control, provider_bindings, sdk_provider_binding_revision }
}

function checkedSdkReplacement(name: string, expected: unknown, replacement: unknown, workspace: InstanceScope) {
  const previous = sdkRebindRecord(expected), next = sdkRebindRecord(replacement)
  const before = sdkBindingPayload(previous), after = sdkBindingPayload(next)
  const { profile, status, workspace_id, instance_id } = previous
  if (profile !== 'sdk' || workspace_id !== workspace.id || typeof instance_id !== 'string'
    || !/^[a-zA-Z0-9][a-zA-Z0-9-]{0,99}$/.test(instance_id) || typeof status !== 'string' || !sdkRebindStatuses.has(status)
    || before.control.access_mode !== 'authenticated' || before.control.identity_mode !== 'published'
    || typeof before.control.sdk_machine_subject_id !== 'string' || !before.control.sdk_machine_subject_id) {
    throw new Error('仅可改绑已停止的受控 SDK 实例')
  }
  registrationRecord(previous, name, workspace)
  if (Object.hasOwn(next, 'sdk_operation_id') || Object.hasOwn(sdkRebindRecord(next.business_control), 'runtime_generation')
    || !isDeepStrictEqual(before.instance, after.instance) || !isDeepStrictEqual(before.control, after.control)) {
    throw new Error('SDK 改绑只能替换提供方绑定并清除旧运行代次')
  }
  const bindings = sdkRebindRecord(after.provider_bindings)
  const revision = after.sdk_provider_binding_revision
  if (typeof bindings.authentication !== 'string' || typeof bindings.identityTrust !== 'string'
    || Object.entries(bindings).some(([kind, id]) => !sdkProviderKinds.has(kind) || typeof id !== 'string' || !isInstanceName(id))
    || typeof revision !== 'string' || !/^sha256:[a-f0-9]{64}$/.test(revision)) throw new Error('SDK 改绑的提供方或配置摘要无效')
  return { previous, next, status, revision }
}

export async function replaceSdkInstance(dataRoot: string, urlFile: string, name: string, expected: unknown, replacement: unknown) {
  return useInstanceDatabase(dataRoot, urlFile, (db, workspace) => db.transaction().execute(async transaction => {
    const { previous, next, status, revision } = checkedSdkReplacement(name, expected, replacement, workspace)
    await lockInstanceRoutes(transaction, workspace)
    const { rows } = await sql<{ id: string }>`update hep.instances set payload = ${JSON.stringify(next)}::jsonb, updated_at = now()
      where workspace_id = ${workspace.id} and name = ${name} and deleted_at is null
        and mode = 'sdk' and payload = ${JSON.stringify(previous)}::jsonb returning id`.execute(transaction)
    const id = rows[0]?.id
    if (!id) throw new Error('SDK 实例登记已变化或已删除，请重新预览')
    await sql`insert into hep.instance_events (id, instance_id, kind, payload)
      values (${randomUUID()}, ${id}, 'registration_saved', jsonb_build_object('status', ${status}::text,
        'provider_binding_revision', ${revision}::text))`.execute(transaction)
    await appendAuditEvent(transaction, workspace.id, { actor: 'instance-registry', action: 'provider-rebind',
      objectKind: 'instance', objectId: id, outcome: 'registered', detail: { name, providerBindingRevision: revision } })
    return { id }
  }))
}

export async function confirmInstanceLifecycle(dataRoot: string, urlFile: string, name: string, status: InstanceLifecycleStatus,
  projections: InstanceProjections, generation?: string) {
  if (!isInstanceName(name) || !['creating', 'running', 'stopped'].includes(status) || (status === 'creating' && !generation)) {
    throw new Error('无效的实例生命周期回执')
  }
  const routeChanged = await useInstanceDatabase(dataRoot, urlFile, (db, workspace) => db.transaction().execute(async transaction => {
    await lockInstanceRoutes(transaction, workspace)
    const previous = (await sql<RegisteredInstance>`select id, payload from hep.instances where
      workspace_id = ${workspace.id} and name = ${name} and deleted_at is null
      and (${generation ?? null}::text is null or payload->'business_control'->>'runtime_generation' = ${generation ?? null})
      for update`.execute(transaction)).rows[0]
    if (!previous) throw new Error('实例登记已变化，无法确认本次生命周期操作')
    const lifecycle = { status, route_ready: status === 'running' }
    const changed = JSON.stringify(projections.routes.project(previous.payload))
      !== JSON.stringify(projections.routes.project({ ...previous.payload, ...lifecycle }))
    await sql`update hep.instances set status = ${status}::hep.instance_status, updated_at = now(),
      payload = payload || ${JSON.stringify(lifecycle)}::jsonb where id = ${previous.id}`.execute(transaction)
    await sql`insert into hep.instance_events (id, instance_id, kind, payload)
      values (${randomUUID()}, ${previous.id}, 'lifecycle_confirmed', ${JSON.stringify({ status })}::jsonb)`.execute(transaction)
    const action = { creating: 'withdraw-route', running: 'start', stopped: 'stop' }[status]
    await appendAuditEvent(transaction, workspace.id, { actor: 'instance-registry', action,
      objectKind: 'instance', objectId: previous.id, outcome: 'confirmed', detail: { name, status } })
    if (changed) projections.routes.invalidate(dataRoot)
    return changed
  }))
  if (routeChanged) await refreshAfterMutation(dataRoot, urlFile, projections)
}

export async function recordEvaluationAssetLoad(dataRoot: string, urlFile: string, name: string, instanceId: string,
  receipt: InstancePayload, generation?: string) {
  if (!isInstanceName(name) || typeof instanceId !== 'string' || !/^[a-f0-9]{32}$/.test(instanceId)
    || typeof receipt?.source_id !== 'string') throw new Error('评测实例资产回执无效')
  return useInstanceDatabase(dataRoot, urlFile, (db, workspace) => db.transaction().execute(async transaction => {
    const { rows } = await sql<{ id: string }>`update hep.instances set updated_at = now(),
      payload = payload || jsonb_build_object('asset_load', ${JSON.stringify(receipt)}::jsonb)
      where workspace_id = ${workspace.id} and name = ${name} and deleted_at is null and status = 'running'
        and payload->>'purpose' = 'eval' and payload->>'instance_id' = ${instanceId}
        and payload->>'source_id' = ${receipt.source_id}
        and (payload->'business_control'->>'runtime_generation') is not distinct from ${generation ?? null}::text
      returning id`.execute(transaction)
    const id = rows[0]?.id
    if (!id) throw new Error('评测实例登记或运行代次已变化，未写入资产回执')
    await sql`insert into hep.instance_events (id, instance_id, kind, payload)
      values (${randomUUID()}, ${id}, 'asset_load_recorded', jsonb_build_object('source_id', ${receipt.source_id}::text))`.execute(transaction)
  }))
}

async function refreshAfterMutation(dataRoot: string, urlFile: string, projections: InstanceProjections,
  routeChanged = true, businessProjection = false) {
  const tasks: Array<{ name: string; work: Promise<unknown> }> = []
  if (routeChanged) tasks.push({ name: '网关路由', work: refreshInstanceGatewayProjection(dataRoot, urlFile, projections.routes) })
  if (businessProjection) tasks.push({ name: '业务会话',
    work: projections.businessAuthority.refresh(dataRoot, urlFile) })
  const results = await Promise.allSettled(tasks.map(task => task.work))
  const failed = results.flatMap((result, i) => result.status === 'rejected' ? [{ name: tasks[i].name, cause: result.reason }] : [])
  if (failed.length) throw new AggregateError(failed.map(item => item.cause),
    `实例登记事务已提交，${failed.map(item => item.name).join('、')}投影仍不可用，请核对实例登记后重新生成投影`)
}

async function removeInstanceRegistration(transaction: InstanceStore, workspace: InstanceScope, name: string, alreadyCommitted: boolean) {
  if (alreadyCommitted) {
    const { rows } = await sql`select 1 from hep.instances where workspace_id = ${workspace.id} and name = ${name}
      and deleted_at is null limit 1`.execute(transaction)
    if (rows.length) throw new Error('同名实例已重新登记，保留待删除回执')
    return []
  }
  const { rows } = await sql<RegisteredInstance>`update hep.instances set status = 'deleted', deleted_at = now(), updated_at = now()
    where workspace_id = ${workspace.id} and name = ${name} and deleted_at is null returning id, payload`.execute(transaction)
  return rows
}

export async function deleteInstanceRegistration(dataRoot: string, urlFile: string, name: string, projections: InstanceProjections, { alreadyCommitted = false } = {}) {
  if (!isInstanceName(name)) throw new Error('实例名无效')
  const result = await useInstanceDatabase(dataRoot, urlFile, (db, workspace) => db.transaction().execute(async transaction => {
    await lockInstanceRoutes(transaction, workspace)
    const businessProjection = await lockBusinessSessionProjection(transaction, workspace, true, projections.businessAuthority)
    const removed = await removeInstanceRegistration(transaction, workspace, name, alreadyCommitted)
    for (const { id } of removed) {
      await sql`insert into hep.instance_events (id, instance_id, kind)
        values (${randomUUID()}, ${id}, 'registration_deleted')`.execute(transaction)
      await appendAuditEvent(transaction, workspace.id, { actor: 'instance-registry', action: 'delete',
        objectKind: 'instance', objectId: id, outcome: 'removed', detail: { name } })
    }
    const routeChanged = removed.some(row => projections.routes.project(row.payload) !== null)
    if (routeChanged) projections.routes.invalidate(dataRoot)
    if (businessProjection) projections.businessAuthority.invalidate(dataRoot)
    return { deleted: removed.length === 1, routeChanged: routeChanged || alreadyCommitted, businessProjection }
  }))
  await refreshAfterMutation(dataRoot, urlFile, projections, result.routeChanged, result.businessProjection)
  return { deleted: result.deleted }
}
