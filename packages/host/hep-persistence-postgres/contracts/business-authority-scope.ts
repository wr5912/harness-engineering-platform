import { hostname } from 'node:os'
import { workspaceIdentity } from '@harness-engineering-platform/hep-context/workspace'
import { createStore, readDatabaseUrl, sql } from './postgres-store.ts'

type Store = ReturnType<typeof createStore>
type Workspace = ReturnType<typeof workspaceIdentity>

export async function useBusinessAuthority<T>(dataRoot: string, urlFile: string,
  operation: (db: Store, workspace: Workspace) => Promise<T>): Promise<T> {
  const db = createStore(readDatabaseUrl(urlFile))
  try {
    const workspace = workspaceIdentity(dataRoot)
    const scoped = await sql`select 1 from hep.workspaces w join hep.domain_imports d on d.workspace_id = w.id
      where w.id = ${workspace.id} and w.root = ${workspace.root} and w.host = ${hostname()}
      and d.domain = 'business-control' and d.activated_at is not null`.execute(db)
    if (!scoped.rows.length) throw new Error('当前工作区的业务控制 PostgreSQL 权威尚未激活')
    return await operation(db, workspace)
  } finally { await db.destroy() }
}

export function useExternalBusinessAuthority<T>(dataRoot: string, urlFile: string,
  operation: (db: Store, workspace: Workspace) => Promise<T>): Promise<T> {
  return useBusinessAuthority(dataRoot, urlFile, async (db, workspace) => {
    const { rows: [receipt] } = await sql<{ external_access_imported: boolean }>`select external_access_imported
      from hep.domain_imports where workspace_id = ${workspace.id} and domain = 'business-control'`.execute(db)
    if (!receipt?.external_access_imported) {
      throw Object.assign(new Error('当前工作区的外接会话 PostgreSQL 权威尚未启用'), { code: 'external_migration_required' })
    }
    return operation(db, workspace)
  })
}
