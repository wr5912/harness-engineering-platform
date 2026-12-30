import { hostname } from 'node:os'
import { resolve } from 'node:path'
import { DEFAULT_INSTANCE_END, DEFAULT_INSTANCE_START } from '@harness-engineering-platform/hep-context/environment-schema'
import { workspaceIdentity } from '@harness-engineering-platform/hep-context/workspace'
import { sql, withReadStore, type createStore, type UseReadStore } from './postgres-store.ts'

export type InstancePayload = Record<string, unknown>
export type RegisteredInstance = { id: string; payload: InstancePayload }
export type InstanceStore = ReturnType<typeof createStore>
export type InstanceScope = ReturnType<typeof workspaceIdentity>

export function isInstanceName(value: string): boolean {
  return /^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(value)
}

const instanceStatuses = new Set(['creating', 'starting', 'running', 'stopping', 'stopped', 'deleting', 'deleted', 'failed', 'unknown'])
export type InstanceRegistrationRecord = {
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

export function registrationRecord(payload: InstancePayload, name: string, workspace: ReturnType<typeof workspaceIdentity>): InstanceRegistrationRecord {
  const recordedRoot = nonempty(payload?.asset_root)
  if (!isInstanceName(name) || payload?.name !== name || (payload.workspace_id && payload.workspace_id !== workspace.id)
    || (!recordedRoot || resolve(recordedRoot) !== workspace.root)) {
    throw new Error('实例名称或工作区归属与当前登记不一致')
  }
  const agentId = nonempty(payload.agent_id)
  if (!agentId || !isInstanceName(agentId)) throw new Error('实例缺少有效的 agent_id')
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

export function lockInstanceRoutes(db: InstanceStore, workspace: Pick<InstanceScope, 'id'>) {
  return sql`select pg_advisory_xact_lock(hashtextextended(${'hep:gateway-projection:' + workspace.id},0))`.execute(db)
}

export async function assertInstanceAuthority(db: InstanceStore, workspace: InstanceScope) {
  const scope = (await sql<{ root: string; host: string }>`
    select w.root, w.host from hep.workspaces w join hep.domain_imports d on d.workspace_id = w.id
    where w.id = ${workspace.id} and d.domain = 'instances' and d.activated_at is not null`.execute(db)).rows[0]
  if (!scope || scope.root !== workspace.root || scope.host !== hostname()) throw new Error('当前安装的 PostgreSQL 实例权威尚未激活')
}

export async function useInstanceDatabase<T>(dataRoot: string, urlFile: string,
  operation: (db: InstanceStore, workspace: InstanceScope) => Promise<T>, read: UseReadStore = withReadStore): Promise<T> {
  const workspace = workspaceIdentity(dataRoot)
  return read(urlFile, async db => {
    await assertInstanceAuthority(db, workspace)
    return operation(db, workspace)
  })
}

export async function listInstances(dataRoot: string, urlFile: string, name?: string, read: UseReadStore = withReadStore) {
  if (name !== undefined && !isInstanceName(name)) throw new Error('实例名无效')
  return useInstanceDatabase(dataRoot, urlFile, async (db, workspace) => {
    const matchName = name === undefined ? sql`true` : sql`name = ${name}`
    const result = await sql<RegisteredInstance>`select id, payload from hep.instances
      where workspace_id = ${workspace.id} and deleted_at is null and ${matchName} order by name`.execute(db)
    return result.rows
  }, read)
}

export function hasInstances(dataRoot: string, urlFile: string, read: UseReadStore = withReadStore): Promise<boolean> {
  return useInstanceDatabase(dataRoot, urlFile, async (db, workspace) => {
    const result = await sql<{ present: boolean }>`select exists (
      select 1 from hep.instances where workspace_id = ${workspace.id} and deleted_at is null
    ) as present`.execute(db)
    return result.rows[0]!.present
  }, read)
}

export function checkInstanceDatabase(dataRoot: string, urlFile: string, read: UseReadStore = withReadStore) {
  return read(urlFile, db => assertInstanceAuthority(db, workspaceIdentity(dataRoot)))
}
