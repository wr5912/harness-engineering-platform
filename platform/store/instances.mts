import { createHash, randomUUID } from 'node:crypto'
import { existsSync, lstatSync, readFileSync, readdirSync } from 'node:fs'
import { createRequire } from 'node:module'
import { hostname } from 'node:os'
import { join, resolve } from 'node:path'
import { DEFAULT_INSTANCE_START, DEFAULT_INSTANCE_END } from '../env/schema.mts'
import { instanceStateRoot } from '../paths.mts'
import { workspaceIdentity } from '../plugin/src/workspace.ts'
import { createStore, readDatabaseUrl } from './store.mts'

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
    if (lstatSync(directory).isSymbolicLink()) {
      issues.push({ path: directory, reason: '实例目录是符号链接' })
      continue
    }
    const path = join(directory, 'instance.json')
    if (!existsSync(path)) continue
    try {
      if (!lstatSync(path).isFile()) throw new Error('实例登记须为普通文件')
      const content = readFileSync(path)
      const row = registrationRecord(JSON.parse(content.toString('utf8')), name, workspace)
      if (row.port !== null && row.status !== 'deleted') {
        const existing = ports.get(row.port)
        if (existing) throw new Error('端口与实例 ' + existing + ' 重复')
        ports.set(row.port, name)
      }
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

export async function importInstances(dataRoot: string, urlFile: string, expectedDigest: string) {
  const { workspace, records, issues, digest } = legacyInstances(dataRoot)
  if (issues.length || digest !== expectedDigest) throw new Error('实例对账报告包含错误或已变化，请重新预览')
  const db = createStore(readDatabaseUrl(urlFile))
  try {
    return await db.transaction().execute(async transaction => {
      const lock = 'hep:import:instances:' + workspace.id
      await sql`select pg_advisory_xact_lock(hashtextextended(${lock},0))`.execute(transaction)
      const host = hostname()
      await sql`insert into hep.workspaces (id, root, host) values (${workspace.id}, ${workspace.root}, ${host})
        on conflict (id) do nothing`.execute(transaction)
      const identity = (await sql<{ root: string; host: string }>`select root, host from hep.workspaces where id = ${workspace.id}`.execute(transaction)).rows[0]
      if (!identity || identity.root !== workspace.root || identity.host !== host) throw new Error('数据库工作区登记与现场不一致')
      const previous = (await sql<{ source_digest: string; row_count: number }>`
        select source_digest, row_count from hep.domain_imports where workspace_id = ${workspace.id} and domain = 'instances'`.execute(transaction)).rows[0]
      if (previous) {
        if (previous.source_digest !== digest) throw new Error('该实例域已有来源不同的导入回执')
        return { status: 'unchanged', workspace_id: workspace.id, source_digest: digest, imported: previous.row_count }
      }
      for (const row of records) {
        const id = randomUUID()
        const deletedAt = row.status === 'deleted' ? new Date().toISOString() : null
        await sql`insert into hep.instances
          (id, workspace_id, name, agent_id, harness_commit, image_ref, port, mode, status, deleted_at, payload)
          values (${id}, ${workspace.id}, ${row.name}, ${row.agentId}, ${row.harnessCommit}, ${row.imageRef},
                  ${row.port}, ${row.mode}, ${row.status}::hep.instance_status, ${deletedAt}, ${JSON.stringify(row.payload)}::jsonb)`.execute(transaction)
      }
      if (legacyInstances(dataRoot).digest !== digest) throw new Error('导入期间实例登记发生变化，事务已取消')
      await sql`insert into hep.domain_imports (workspace_id, domain, source_digest, row_count)
        values (${workspace.id}, 'instances', ${digest}, ${records.length})`.execute(transaction)
      return { status: 'imported', workspace_id: workspace.id, source_digest: digest, imported: records.length }
    })
  } finally {
    await db.destroy()
  }
}

type InstanceStore = ReturnType<typeof createStore>
type RegisteredInstance = { id: string; payload: InstancePayload }

async function useInstanceDatabase<T>(dataRoot: string, urlFile: string,
  operation: (db: InstanceStore, workspace: ReturnType<typeof workspaceIdentity>) => Promise<T>): Promise<T> {
  const workspace = workspaceIdentity(dataRoot)
  const db = createStore(readDatabaseUrl(urlFile))
  try {
    const scope = (await sql<{ root: string; host: string }>`
      select w.root, w.host from hep.workspaces w join hep.domain_imports d on d.workspace_id = w.id
      where w.id = ${workspace.id} and d.domain = 'instances' and d.activated_at is not null`.execute(db)).rows[0]
    if (!scope || scope.root !== workspace.root || scope.host !== hostname()) throw new Error('当前安装的 PostgreSQL 实例权威尚未激活')
    return await operation(db, workspace)
  } finally {
    await db.destroy()
  }
}

export async function activateInstanceDatabase(dataRoot: string, urlFile: string, expectedDigest: string) {
  const report = planInstanceImport(dataRoot)
  if (report.issues.length || report.source_digest !== expectedDigest) throw new Error('对账回执已变化，请重新预览')
  const workspace = workspaceIdentity(dataRoot)
  const db = createStore(readDatabaseUrl(urlFile))
  try {
    await db.transaction().execute(async transaction => {
      const lock = 'hep:import:instances:' + workspace.id
      await sql`select pg_advisory_xact_lock(hashtextextended(${lock},0))`.execute(transaction)
      const applied = await sql<{ workspace_id: string }>`update hep.domain_imports d
        set activated_at = coalesce(d.activated_at, now())
        from hep.workspaces w where w.id = d.workspace_id and w.id = ${workspace.id} and w.root = ${workspace.root}
        and w.host = ${hostname()} and d.domain = 'instances' and d.source_digest = ${expectedDigest}
        and d.row_count = ${report.instances.length} returning d.workspace_id`.execute(transaction)
      if (!applied.rows.length || planInstanceImport(dataRoot).source_digest !== expectedDigest) {
        throw new Error('数据库导入回执与现场登记不一致')
      }
    })
    return { status: 'activated', workspace_id: workspace.id, source_digest: expectedDigest }
  } finally {
    await db.destroy()
  }
}

export function listInstances(dataRoot: string, urlFile: string, name?: string) {
  if (name !== undefined && !namePattern.test(name)) throw new Error('实例名无效')
  return useInstanceDatabase(dataRoot, urlFile, async (db, workspace) => {
    const matchName = name === undefined ? sql`true` : sql`name = ${name}`
    const result = await sql<RegisteredInstance>`select id, payload from hep.instances
      where workspace_id = ${workspace.id} and deleted_at is null and ${matchName} order by name`.execute(db)
    return result.rows
  })
}

export function saveInstance(dataRoot: string, urlFile: string, payload: InstancePayload, expectedGeneration?: string) {
  const name = nonempty(payload.name) ?? ''
  return useInstanceDatabase(dataRoot, urlFile, (db, workspace) => db.transaction().execute(async transaction => {
    const row = registrationRecord(payload, name, workspace)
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
    return { id }
  }))
}

export function deleteInstanceRegistration(dataRoot: string, urlFile: string, name: string) {
  if (!namePattern.test(name)) throw new Error('实例名无效')
  return useInstanceDatabase(dataRoot, urlFile, (db, workspace) => db.transaction().execute(async transaction => {
    const removed = await sql<{ id: string }>`update hep.instances set status = 'deleted', deleted_at = now(), updated_at = now()
      where workspace_id = ${workspace.id} and name = ${name} and deleted_at is null returning id`.execute(transaction)
    for (const { id } of removed.rows) {
      await sql`insert into hep.instance_events (id, instance_id, kind)
        values (${randomUUID()}, ${id}, 'registration_deleted')`.execute(transaction)
    }
    return { deleted: removed.rows.length === 1 }
  }))
}
