import { workspaceIdentity } from '@harness-engineering-platform/hep-context/workspace'
import { appendAuditEvent } from './audit.ts'
import { assertInstanceAuthority, lockInstanceRoutes, type InstanceScope, type InstanceStore } from './instance-database.ts'
import { sql, withReadStore } from './postgres-store.ts'

export type RetiredInstance = {
  name: string
  instanceId: string
  agent: string
  source: string
  fixedSource: string
  commit: string
  generation?: string
}
type Artifact = { id: string; rel_path: string; sha256: string; bytes: string }
type Run = { id: string; run_key: string; status: string }
type Instance = { id: string; name: string; instance_id: string; deleted: boolean }
export type RetiredBusinessData = {
  instances: Instance[]
  runs: Run[]
  decisions: string[]
  artifacts: Artifact[]
  feedback: string[]
  operations: string[]
  invocations: string[]
}

const terminalRunStates = new Set(['completed', 'failed', 'cancelled', 'canceled', 'aborted', 'skipped'])
const purgeTables = [
  'instances', 'instance_events', 'business_sessions', 'restrictions', 'feedback_records', 'native_schedule_occurrences',
  'native_schedule_messages', 'native_schedule_registrations', 'instance_operations', 'external_invocations',
  'runs', 'run_cases', 'run_case_artifacts', 'evaluation_run_files', 'decision_runs', 'decisions', 'artifacts',
] as const

async function requirePurgePermissions(db: InstanceStore) {
  const { rows } = await sql<{ name: string }>`select name from unnest(${purgeTables.map(name => 'hep.' + name)}::text[]) as name
    where to_regclass(name) is null or not has_table_privilege(current_user, to_regclass(name), 'DELETE')`.execute(db)
  if (rows.length) throw Error('数据库缺少经核实的清除权限或存储合同：' + rows.map(row => row.name).join('、'))
}

async function retiredInstanceRows(db: InstanceStore, workspace: InstanceScope, targets: readonly RetiredInstance[]) {
  const names = targets.map(target => target.name)
  const ids = targets.map(target => target.instanceId)
  const { rows } = await sql<Instance>`select id, name, payload->>'instance_id' as instance_id, deleted_at is not null as deleted
    from hep.instances where workspace_id = ${workspace.id}
    and (payload->>'instance_id' = any(${ids}::text[]) or (name = any(${names}::text[]) and deleted_at is null))
    order by id`.execute(db)
  for (const row of rows) {
    if (!targets.some(target => target.name === row.name && target.instanceId === row.instance_id)) {
      throw Error(`同名实例身份已变化：${row.name}`)
    }
  }
  return rows
}

function targetRows(targets: readonly RetiredInstance[]) {
  return sql`jsonb_to_recordset(${JSON.stringify(targets.map(target => ({ ...target, fixed_source: target.fixedSource })))}::jsonb)
    as target(name text, agent text, source text, fixed_source text, commit text, generation text)`
}

async function retiredRunsAndFeedback(db: InstanceStore, workspace: InstanceScope, targets: readonly RetiredInstance[]) {
  const set = targetRows(targets)
  const { rows: runs } = await sql<Run>`select r.id, r.run_key, r.status from hep.runs r
    where r.workspace_id = ${workspace.id} and exists (select 1 from ${set}
      where target.agent = r.agent_id and r.manifest->>'source_id' in (target.source, target.fixed_source)
        and (r.harness_commit is null or r.harness_commit in (target.commit, 'git:' || target.commit)))
    order by r.id`.execute(db)
  if (runs.some(run => !/^run-[0-9a-f-]{36}$/.test(run.run_key) || !terminalRunStates.has(run.status))) {
    throw Error('旧版存在未结束或身份未确认的评测，暂不能清除')
  }
  const { rows: feedback } = await sql<{ id: string }>`select f.id from hep.feedback_records f
    where f.workspace_id = ${workspace.id} and exists (select 1 from ${set}
      where target.agent = f.agent_id and (
        f.source_id in (target.source, target.fixed_source)
        or (f.instance_id = target.name and f.runtime_generation = target.generation)))
    order by f.id`.execute(db)
  return { runs, feedback: feedback.map(row => row.id) }
}

async function exclusivelyOwnedEvidence(db: InstanceStore, workspace: InstanceScope, runs: string[]) {
  const { rows: artifacts } = await sql<Artifact>`select a.id, a.rel_path, a.sha256, a.bytes::text as bytes
    from hep.artifacts a where a.owner_kind = 'evaluation_workspace' and a.owner_id = ${workspace.id}
    and exists (select 1 from hep.evaluation_run_files f where f.artifact_id = a.id and f.run_id = any(${runs}::text[]))
    and not exists (select 1 from hep.evaluation_run_files f where f.artifact_id = a.id and f.run_id <> all(${runs}::text[]))
    and not exists (select 1 from hep.run_case_artifacts f where f.artifact_id = a.id and f.run_id <> all(${runs}::text[]))
    and not exists (select 1 from hep.mcp_services service where service.contract_artifact_id = a.id)
    order by a.id`.execute(db)
  const { rows: decisions } = await sql<{ id: string }>`select d.id from hep.decisions d where d.workspace_id = ${workspace.id}
    and exists (select 1 from hep.decision_runs dr where dr.decision_id = d.id and dr.run_id = any(${runs}::text[]))
    and not exists (select 1 from hep.decision_runs dr where dr.decision_id = d.id and dr.run_id <> all(${runs}::text[]))
    order by d.id`.execute(db)
  return { artifacts, decisions: decisions.map(row => row.id) }
}

async function inspect(db: InstanceStore, workspace: InstanceScope, targets: readonly RetiredInstance[]): Promise<RetiredBusinessData> {
  await assertInstanceAuthority(db, workspace)
  const instances = await retiredInstanceRows(db, workspace, targets)
  const { runs, feedback } = await retiredRunsAndFeedback(db, workspace, targets)
  const evidence = await exclusivelyOwnedEvidence(db, workspace, runs.map(run => run.id))
  const receipts = await retiredReceipts(db, workspace, targets, instances.map(row => row.id))
  return { instances, runs, ...evidence, feedback, ...receipts }
}

async function retiredReceipts(db: InstanceStore, workspace: InstanceScope, targets: readonly RetiredInstance[], instances: string[]) {
  const names = targets.map(target => target.name)
  const scope = targetRows(targets)
  const { rows: operations } = await sql<{ id: string; state: string; owned: boolean }>`
    select o.operation_id::text as id, o.state, exists (select 1 from ${scope}
      where o.name = target.name and (
        o.result->'instance'->>'source_id' = target.source
        or o.result->'instance'->'business_control'->>'runtime_generation' = target.generation)) as owned
    from hep.instance_operations o where o.workspace_id = ${workspace.id}
      and o.name = any(${names}::text[]) order by id`.execute(db)
  if (operations.some(op => op.state !== 'responded')) throw Error('存在待确认的实例操作回执')
  const { rows: invocations } = await sql<{ id: string; state: string }>`
    select distinct i.request_id as id, i.state from hep.external_invocations i
      join hep.business_sessions s on i.native_session_id = s.session_id
    where i.workspace_id = ${workspace.id} and i.instance_id = any(${names}::text[])
      and s.instance_id = any(${instances}::text[]) order by id`.execute(db)
  if (invocations.some(op => op.state !== 'responded')) throw Error('存在待确认的外部调用回执')
  return { operations: operations.filter(op => op.owned).map(op => op.id), invocations: invocations.map(op => op.id) }
}

export function inspectRetiredBusinessData(root: string, file: string, targets: readonly RetiredInstance[]) {
  const workspace = workspaceIdentity(root)
  return withReadStore(file, async db => {
    await requirePurgePermissions(db)
    const result = await inspect(db, workspace, targets)
    if (targets.some(target => !result.instances.some(row => row.instance_id === target.instanceId && !row.deleted))) {
      throw Error('PostgreSQL 权威登记与待清除实例不一致')
    }
    return result
  })
}

async function deleteRunData(db: InstanceStore, workspace: string, data: RetiredBusinessData) {
  const runs = data.runs.map(run => run.id)
  await sql`delete from hep.decision_runs where run_id = any(${runs}::text[])`.execute(db)
  await sql`delete from hep.decisions where workspace_id = ${workspace} and id = any(${data.decisions}::text[])`.execute(db)
  for (const table of ['run_case_artifacts', 'run_cases', 'evaluation_run_files'] as const) {
    await sql`delete from ${sql.table('hep.' + table)} where run_id = any(${runs}::text[])`.execute(db)
  }
  await sql`delete from hep.runs where workspace_id = ${workspace} and id = any(${runs}::text[])`.execute(db)
  await sql`delete from hep.artifacts where owner_kind = 'evaluation_workspace' and owner_id = ${workspace}
    and id = any(${data.artifacts.map(row => row.id)}::text[])`.execute(db)
}

async function deleteInstanceData(db: InstanceStore, workspace: string, data: RetiredBusinessData, targets: readonly RetiredInstance[]) {
  const instances = data.instances.map(row => row.id)
  await sql`delete from hep.instance_operations where workspace_id = ${workspace}
    and operation_id = any(${data.operations}::uuid[])`.execute(db)
  await sql`delete from hep.external_invocations where workspace_id = ${workspace}
    and request_id = any(${data.invocations}::text[])`.execute(db)
  for (const table of ['instance_events', 'business_sessions', 'restrictions'] as const) {
    await sql`delete from ${sql.table('hep.' + table)} where instance_id = any(${instances}::text[])`.execute(db)
  }
  const rows = targetRows(targets)
  for (const table of ['native_schedule_occurrences', 'native_schedule_messages', 'native_schedule_registrations'] as const) {
    await sql`delete from ${sql.table('hep.' + table)} as data where data.workspace_id = ${workspace}
      and exists (select 1 from ${rows} where target.name = data.instance_id and target.generation = data.runtime_generation)`.execute(db)
  }
  await sql`delete from hep.feedback_records where workspace_id = ${workspace} and id = any(${data.feedback}::text[])`.execute(db)
  await sql`delete from hep.instances where workspace_id = ${workspace} and id = any(${instances}::text[])`.execute(db)
}

export function sameOrRemovedRetirementRows(current: RetiredBusinessData, confirmed: RetiredBusinessData) {
  return (Object.keys(current) as Array<keyof RetiredBusinessData>).every(key => {
    const expected = new Set(confirmed[key].map(item => JSON.stringify(item)))
    return current[key].every(item => expected.has(JSON.stringify(item)))
  })
}

export async function deleteRetiredBusinessData(root: string, file: string, targets: readonly RetiredInstance[], confirmed: RetiredBusinessData,
  receipt: { actor: string; digest: string }) {
  const workspace = workspaceIdentity(root)
  await withReadStore(file, db => db.transaction().setIsolationLevel('serializable').execute(async transaction => {
    await lockInstanceRoutes(transaction, workspace)
    const current = await inspect(transaction, workspace, targets)
    if (!sameOrRemovedRetirementRows(current, confirmed)) throw Error('数据库中的清除范围在确认后发生变化')
    await deleteRunData(transaction, workspace.id, current)
    await deleteInstanceData(transaction, workspace.id, current, targets)
    if (current.instances.length || current.runs.length || current.feedback.length) {
      await appendAuditEvent(transaction, workspace.id, { action: 'purge_retired_source', actor: receipt.actor,
        objectKind: 'installation', objectId: receipt.digest, outcome: 'removed',
        detail: { instances: targets.map(target => target.instanceId), sources: targets.map(target => target.commit) } })
    }
    const remaining = await inspect(transaction, workspace, targets)
    if (Object.values(remaining).some(rows => rows.length)) throw Error('旧版 PostgreSQL 记录清除后回读失败')
  }))
}
