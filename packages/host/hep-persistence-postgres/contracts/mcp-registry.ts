import { hostname } from 'node:os'
import { workspaceIdentity } from '@harness-engineering-platform/hep-context/workspace'
import { sql, withReadStore as useStore, type createStore } from './postgres-store.ts'

type Store = ReturnType<typeof createStore>
type Workspace = ReturnType<typeof workspaceIdentity>
type McpRegistryServer = {
  id: string
  auth: { type: string; [field: string]: unknown }
  headers?: unknown
  url?: string
  specUrl?: string
  [field: string]: unknown
}

export type McpRegistryConfiguration = {
  servers: readonly McpRegistryServer[]
  publicationAuth: { bearerToken: string }
}

export type McpRegistryRow = {
  id: string
  registration: Record<string, unknown>
  value: string | null
  publication_digest: string | null
}

export type McpRegistryProjection = {
  servers: readonly unknown[]
  revision: string
  sourceTokenDigests?: Record<string, string>
}

export type McpRegistryProjectionReader<P extends McpRegistryProjection> = (rows: McpRegistryRow[], bearerToken: string) => P
export type McpRegistryReceipt = { source_digest: string; row_count: number; activated_at: Date | null }

type PreparedMcpConfiguration<P extends McpRegistryProjection> = {
  configuration: McpRegistryConfiguration
  sourceTokens?: Record<string, string>
  matches: (current: P) => boolean
}

function key(workspace: Workspace, id: string) {
  return workspace.id + ':' + id
}

async function assertOwner(db: Store, workspace: Workspace) {
  const actual = (await sql<{ root: string; host: string }>`select root, host from hep.workspaces where id = ${workspace.id}`.execute(db)).rows[0]
  if (actual?.root !== workspace.root || actual.host !== hostname()) throw new Error('MCP 数据工作区与 PostgreSQL 归属不一致')
}

export async function lockRegistry(db: Store, workspace: Workspace) {
  await sql`select pg_advisory_xact_lock(hashtextextended(${key(workspace, 'mcp-registry')}, 0))`.execute(db)
}

function useOwnedRegistryTransaction<T>(file: string, workspace: Workspace, action: (transaction: Store) => Promise<T>) {
  return useStore(file, db => db.transaction().execute(async transaction => {
    await lockRegistry(transaction, workspace)
    await assertOwner(transaction, workspace)
    return action(transaction)
  }))
}

export async function receipt(db: Store, workspace: Workspace) {
  return (await sql<McpRegistryReceipt>`select source_digest, row_count, activated_at from hep.domain_imports
    where workspace_id = ${workspace.id} and domain = 'mcp'`.execute(db)).rows[0]
}

async function saveCredential(db: Store, id: string, kind: string, value: string) {
  await sql`insert into hep.mcp_credentials (service_id, kind, value) values (${id}, ${kind}, ${value})
    on conflict (service_id, kind) do update set value = excluded.value`.execute(db)
}

export async function bankConfiguration(db: Store, workspace: Workspace, config: McpRegistryConfiguration,
  sourceTokens?: Record<string, string>, previousSourceTokens?: Record<string, string>) {
  for (const [position, { auth, headers, ...server }] of config.servers.entries()) {
    const id = key(workspace, server.id)
    const kind = server.specUrl ? 'openapi' : 'mcp'
    const target = server.specUrl ?? server.url
    const url = target ? new URL(target) : undefined
    const base = url ? url.origin + url.pathname : null
    await sql`insert into hep.mcp_services (id, workspace_id, service_key, kind, base_url, auth_kind, status, registration, position)
      values (${id}, ${workspace.id}, ${server.id}, ${kind}, ${base}, ${auth.type}, 'ready', ${JSON.stringify(server)}::jsonb, ${position})
      on conflict (id) do update set kind = excluded.kind, base_url = excluded.base_url, auth_kind = excluded.auth_kind,
        registration = excluded.registration, position = excluded.position`.execute(db)
    await saveCredential(db, id, 'connection', JSON.stringify({ auth, ...(headers ? { headers } : {}) }))
    const digest = sourceTokens?.[server.id]
    if (digest && digest !== previousSourceTokens?.[server.id]) await saveCredential(db, id, 'publication-digest', digest)
    if (!digest && previousSourceTokens?.[server.id]) {
      await sql`delete from hep.mcp_credentials where service_id = ${id} and kind = 'publication-digest'`.execute(db)
    }
  }
  const publisher = key(workspace, '$publication')
  await sql`insert into hep.mcp_services (id, workspace_id, kind, auth_kind, status) values (${publisher}, ${workspace.id}, 'publication', 'bearer', 'ready')
    on conflict (id) do nothing`.execute(db)
  await saveCredential(db, publisher, 'bearer', config.publicationAuth.bearerToken)
}

export async function registeredConfiguration<P extends McpRegistryProjection>(db: Store, workspace: Workspace,
  project: McpRegistryProjectionReader<P>): Promise<P> {
  const { rows } = await sql<McpRegistryRow>`
    select service.service_key as id, service.registration, credential.value, publication.value as publication_digest
    from hep.mcp_services service
    left join hep.mcp_credentials credential on credential.service_id = service.id and credential.kind = 'connection'
    left join hep.mcp_credentials publication on publication.service_id = service.id and publication.kind = 'publication-digest'
    where service.workspace_id = ${workspace.id} and service.registration is not null order by service.position, service.service_key
  `.execute(db)
  const publication = (await sql<{ value: string }>`select value from hep.mcp_credentials
    where service_id = ${key(workspace, '$publication')} and kind = 'bearer'`.execute(db)).rows[0]
  if (!publication || rows.some(row => row.value === null)) throw new Error('MCP 登记缺少对应的 PostgreSQL 凭据记录')
  return project(rows, publication.value)
}

export function createMcpRegistry<P extends McpRegistryProjection>(project: McpRegistryProjectionReader<P>) {
  return {
    async saveMcpRegistry(root: string, file: string, expectedRevision: string, prepare: () => PreparedMcpConfiguration<P>) {
      const workspace = workspaceIdentity(root)
      const { configuration, sourceTokens, matches } = prepare()
      const ids = configuration.servers.map(service => service.id)
      let committing = false
      try {
        return await useOwnedRegistryTransaction(file, workspace, async transaction => {
          if (!(await receipt(transaction, workspace))?.activated_at) throw new Error('MCP 数据库尚未完成迁移与激活')
          const current = await registeredConfiguration(transaction, workspace, project)
          if (current.revision !== expectedRevision) throw new Error('PostgreSQL MCP 登记已变化，请刷新投影后重试')
          if (matches(current)) return current
          await bankConfiguration(transaction, workspace, configuration, sourceTokens, current.sourceTokenDigests)
          const removed = await sql<{ id: string }>`update hep.mcp_services set registration = null, position = null
        where workspace_id = ${workspace.id} and registration is not null and not (service_key = any(${ids}::text[])) returning id`.execute(transaction)
          const removedIds = removed.rows.map(row => row.id)
          if (removedIds.length) await sql`delete from hep.mcp_credentials where service_id = any(${removedIds}::text[])`.execute(transaction)
          const next = await registeredConfiguration(transaction, workspace, project)
          committing = true
          return next
        })
      } catch (error) {
        if (!committing) throw error
        throw Object.assign(new Error('MCP 数据库提交结果待核对，请刷新 PostgreSQL 投影'), { code: 'mcp_commit_unknown', cause: error })
      }
    },
    async refreshMcpRegistry(root: string, file: string, publish: (data: P) => void) {
      const workspace = workspaceIdentity(root)
      return useOwnedRegistryTransaction(file, workspace, async transaction => {
        if (!(await receipt(transaction, workspace))?.activated_at) throw new Error('MCP 数据库尚未完成迁移与激活')
        const data = await registeredConfiguration(transaction, workspace, project)
        publish(data)
        return { status: 'projected', workspace_id: workspace.id, services: data.servers.length, revision: data.revision }
      })
    },
    async reconcileMcpRegistry(root: string, file: string, inspect: (data: P) => string | undefined) {
      const workspace = workspaceIdentity(root)
      return useOwnedRegistryTransaction(file, workspace, async transaction => {
        const active = Boolean((await receipt(transaction, workspace))?.activated_at)
        const issues: string[] = []
        if (!active) return { workspace_id: workspace.id, active, services: 0, issues: ['MCP 登记尚未激活'] }
        const data = await registeredConfiguration(transaction, workspace, project)
        try {
          const issue = inspect(data)
          if (issue !== undefined) issues.push(issue)
        } catch { issues.push('MCP 登记投影缺失或无效') }
        return { workspace_id: workspace.id, active, services: data.servers.length, issues }
      })
    },
  }
}
