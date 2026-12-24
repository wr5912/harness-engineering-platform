import { hostname } from 'node:os'
import { workspaceIdentity } from '@harness-engineering-platform/hep-context/workspace'
import { isInstanceName } from './instance-import-source.ts'
import { sql, withReadStore, type createStore, type UseReadStore } from './postgres-store.ts'

export { isInstanceName } from './instance-import-source.ts'
export type InstancePayload = Record<string, unknown>
export type RegisteredInstance = { id: string; payload: InstancePayload }
export type InstanceStore = ReturnType<typeof createStore>
export type InstanceScope = ReturnType<typeof workspaceIdentity>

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
