import { hostname } from 'node:os'
import { workspaceIdentity } from '@harness-engineering-platform/hep-context/workspace'
import type { InstancePayload } from './instance-database.ts'
import type { InstanceProjections } from './instance-mutations.ts'
import { sql, withReadStore } from './postgres-store.ts'

type RouteReconciliation = Pick<InstanceProjections['routes'], 'project'> & {
  read(dataRoot: string): InstancePayload[]
  path(dataRoot: string): string
}

export function reconcileInstanceRegistrations(dataRoot: string, urlFile: string, routes: RouteReconciliation) {
  const workspace = workspaceIdentity(dataRoot)
  return withReadStore(urlFile, async db => {
    const { rows: [configuration] } = await sql<{ root: string; host: string; source_digest: string; activated_at: Date | null }>`
      select w.root, w.host, d.source_digest, d.activated_at from hep.workspaces w
      join hep.domain_imports d on d.workspace_id = w.id where w.id = ${workspace.id} and d.domain = 'instances'`.execute(db)
    const issues: { path: string; reason: string }[] = []
    const report = { workspace_id: workspace.id, source_digest: configuration?.source_digest ?? null,
      database_count: null as number | null, authority: 'unconfigured', issues }
    if (!configuration?.activated_at) return report
    if (configuration.root !== workspace.root || configuration.host !== hostname()) {
      issues.push({ path: 'hep.workspaces', reason: '数据库登记的工作区根或主机与本次检查不一致' })
      return { ...report, authority: 'unverified' }
    }
    const { rows } = await sql<{ name: string; status: string; payload: InstancePayload; pending: boolean }>`
      select name, status::text, payload, status in ('creating', 'starting', 'stopping', 'deleting')
        and updated_at < now() - interval '10 minutes' as pending
      from hep.instances where workspace_id = ${workspace.id} and deleted_at is null order by name`.execute(db)
    for (const item of rows.filter(row => row.pending)) {
      issues.push({ path: item.name, reason: `生命周期停留在 ${item.status} 超过 10 分钟，请核对容器实况` })
    }
    const expected = rows.map(({ payload }) => routes.project(payload)).filter(route => route !== null)
    if (JSON.stringify(expected) !== JSON.stringify(routes.read(dataRoot))) {
      issues.push({ path: routes.path(dataRoot), reason: '路由投影与当前 PostgreSQL 登记不同' })
    }
    return { ...report, database_count: rows.length, authority: 'postgres' }
  })
}
