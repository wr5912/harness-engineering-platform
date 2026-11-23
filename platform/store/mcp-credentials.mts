import { createHash } from 'node:crypto'
import { createRequire } from 'node:module'
import { hostname } from 'node:os'
import { isDeepStrictEqual } from 'node:util'
import { workspaceIdentity } from '../plugin/src/workspace.ts'
import { decode, encode, McpConfigStore, sourceTokenDigests, type McpConfiguration } from '../plugin/src/mcp/store.ts'
import { mcpRegistryEnabled, readMcpAuthorityProjection, writeMcpAuthorityProjection, type McpCredentialProjection } from './mcp-credentials-projection.mts'
import { planMcpSchemaMigration } from '../deploy/mcp-schema-migration.mts'
import { createStore, readDatabaseUrl } from './store.mts'

const { sql } = createRequire(new URL('../plugin/package.json', import.meta.url))('kysely') as typeof import('../plugin/node_modules/kysely/dist/index.js')
const serviceId = /^[A-Za-z0-9_-]{1,64}$/
type Store = ReturnType<typeof createStore>
type Workspace = ReturnType<typeof workspaceIdentity>
type Source = ReturnType<typeof legacySource>
type Receipt = { source_digest: string; row_count: number; activated_at: Date | null }
type PrivateConfiguration = { auth: unknown; headers?: unknown }

function legacySource(dataRoot: string) {
  const workspace = workspaceIdentity(dataRoot)
  const plan = planMcpSchemaMigration(workspace.root)
  const value = encode(decode(plan.canonical))
  if (new Set(value.servers.map(item => item.id)).size !== value.servers.length || value.servers.some(item => !serviceId.test(item.id))) {
    throw new Error('MCP 服务 ID 无效或重复')
  }
  return { workspace, revision: plan.sourceDigest, value }
}

export function planMcpRegistryImport(dataRoot: string) {
  const { workspace, revision, value } = legacySource(dataRoot)
  return { workspace_id: workspace.id, source_digest: revision, groups: value.groups.length,
    services: value.servers.map(item => ({ id: item.id, enabled: item.enabled !== false,
      kind: item.specUrl ? 'openapi' : 'mcp', auth_kind: item.auth.type, credential_configured: item.auth.type !== 'none' || Boolean(item.headers?.length) })),
    publication_configured: Boolean(value.publicationAuth.bearerToken) }
}

function key(workspace: Workspace, id: string) {
  return workspace.id + ':' + id
}

async function useStore<T>(file: string, action: (db: Store) => Promise<T>) {
  const db = createStore(readDatabaseUrl(file))
  try { return await action(db) } finally { await db.destroy() }
}

async function assertOwner(db: Store, workspace: Workspace) {
  const actual = (await sql<{ root: string; host: string }>`select root, host from hep.workspaces where id = ${workspace.id}`.execute(db)).rows[0]
  if (actual?.root !== workspace.root || actual.host !== hostname()) throw new Error('MCP 数据工作区与 PostgreSQL 归属不一致')
}

async function lockRegistry(db: Store, workspace: Workspace) {
  await sql`select pg_advisory_xact_lock(hashtextextended(${key(workspace, 'mcp-registry')}, 0))`.execute(db)
}

async function receipt(db: Store, workspace: Workspace) {
  return (await sql<Receipt>`select source_digest, row_count, activated_at from hep.domain_imports
    where workspace_id = ${workspace.id} and domain = 'mcp'`.execute(db)).rows[0]
}

async function saveCredential(db: Store, id: string, kind: string, value: string) {
  await sql`insert into hep.mcp_credentials (service_id, kind, value) values (${id}, ${kind}, ${value})
    on conflict (service_id, kind) do update set value = excluded.value`.execute(db)
}

async function bankConfiguration(db: Store, workspace: Workspace, config: ReturnType<typeof encode>,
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

function stable(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stable)
  if (!value || typeof value !== 'object') return value
  return Object.fromEntries(Object.entries(value).sort(([a], [b]) => a.localeCompare(b)).map(([key, entry]) => [key, stable(entry)]))
}

function privateConfiguration(raw: string): PrivateConfiguration {
  try {
    const value = JSON.parse(raw)
    if (!value || typeof value !== 'object' || Array.isArray(value) || !Object.hasOwn(value, 'auth')
      || Object.keys(value).some(key => key !== 'auth' && key !== 'headers')) throw new Error()
    return value
  } catch {
    throw new Error('PostgreSQL MCP 凭据记录格式无效')
  }
}

async function registeredConfiguration(db: Store, workspace: Workspace): Promise<McpCredentialProjection> {
  const { rows } = await sql<{ id: string; registration: Record<string, unknown>; value: string | null; publication_digest: string | null }>`
    select service.service_key as id, service.registration, credential.value, publication.value as publication_digest
    from hep.mcp_services service
    left join hep.mcp_credentials credential on credential.service_id = service.id and credential.kind = 'connection'
    left join hep.mcp_credentials publication on publication.service_id = service.id and publication.kind = 'publication-digest'
    where service.workspace_id = ${workspace.id} and service.registration is not null order by service.position, service.service_key
  `.execute(db)
  const publication = (await sql<{ value: string }>`select value from hep.mcp_credentials
    where service_id = ${key(workspace, '$publication')} and kind = 'bearer'`.execute(db)).rows[0]
  if (!publication || rows.some(row => row.value === null)) throw new Error('MCP 登记缺少对应的 PostgreSQL 凭据记录')
  const canonical = { schemaVersion: 2, groups: [], publicationAuth: { bearerToken: publication.value },
    servers: rows.map(row => ({ ...row.registration, ...privateConfiguration(row.value!) })) }
  const { servers, sharedToken } = decode(canonical)
  const publicationDigests = Object.fromEntries(rows.flatMap(row => row.publication_digest === null ? [] : [[row.id, row.publication_digest]]))
  const digests = sourceTokenDigests(publicationDigests, sharedToken, servers)
  const versioned = digests ? { ...canonical, sourceTokenDigests: digests } : canonical
  const revision = createHash('sha256').update(JSON.stringify(stable(versioned))).digest('hex')
  return { servers, sharedToken, revision, ...(digests ? { sourceTokenDigests: digests } : {}) }
}

function ensureLegacyUnchanged(source: Source, expected: string) {
  if (source.revision !== expected || legacySource(source.workspace.root).revision !== expected) {
    throw new Error('MCP 导入来源已变化，请重新预览')
  }
}

function verifyLegacyImport(source: Source, data: McpCredentialProjection) {
  const normalized = decode(source.value)
  if (!isDeepStrictEqual(stable(normalized.servers), stable(data.servers)) || normalized.sharedToken !== data.sharedToken) {
    throw new Error('PostgreSQL MCP 服务登记或凭据与旧配置不一致')
  }
}

export async function importMcpRegistry(root: string, file: string, expected: string) {
  const source = legacySource(root)
  const { workspace, value } = source
  ensureLegacyUnchanged(source, expected)
  return useStore(file, db => db.transaction().execute(async transaction => {
    await lockRegistry(transaction, workspace)
    await sql`insert into hep.workspaces (id, root, host) values (${workspace.id}, ${workspace.root}, ${hostname()})
      on conflict (id) do nothing`.execute(transaction)
    await assertOwner(transaction, workspace)
    const previous = await receipt(transaction, workspace)
    if (previous && previous.source_digest !== expected) throw new Error('MCP 域已有不同来源的导入回执')
    if (!previous) {
      await bankConfiguration(transaction, workspace, value)
      verifyLegacyImport(source, await registeredConfiguration(transaction, workspace))
      ensureLegacyUnchanged(source, expected)
      await sql`insert into hep.domain_imports (workspace_id, domain, source_digest, row_count)
        values (${workspace.id}, 'mcp', ${expected}, ${value.servers.length})`.execute(transaction)
    }
    return { status: previous ? 'unchanged' : 'imported', workspace_id: workspace.id, source_digest: expected, services: value.servers.length }
  }))
}

export async function activateMcpRegistry(root: string, file: string, expected: string) {
  const source = legacySource(root)
  const { workspace } = source
  ensureLegacyUnchanged(source, expected)
  return useStore(file, db => db.transaction().execute(async transaction => {
    await lockRegistry(transaction, workspace)
    await assertOwner(transaction, workspace)
    const previous = await receipt(transaction, workspace)
    if (!previous || previous.source_digest !== expected || previous.row_count !== source.value.servers.length) {
      throw new Error('MCP 迁移回执缺失或与预览不一致')
    }
    const data = await registeredConfiguration(transaction, workspace)
    verifyLegacyImport(source, data)
    ensureLegacyUnchanged(source, expected)
    await sql`update hep.domain_imports set activated_at = coalesce(activated_at, now())
      where workspace_id = ${workspace.id} and domain = 'mcp'`.execute(transaction)
    return { status: 'activated', workspace_id: workspace.id, services: data.servers.length }
  }))
}

export async function refreshMcpRegistry(root: string, file: string) {
  const workspace = workspaceIdentity(root)
  return useStore(file, db => db.transaction().execute(async transaction => {
    await lockRegistry(transaction, workspace)
    await assertOwner(transaction, workspace)
    if (!(await receipt(transaction, workspace))?.activated_at) throw new Error('MCP 数据库尚未完成迁移与激活')
    const data = await registeredConfiguration(transaction, workspace)
    writeMcpAuthorityProjection(root, data)
    return { status: 'projected', workspace_id: workspace.id, services: data.servers.length, revision: data.revision }
  }))
}

export async function refreshMcpProjections(root: string, file: string, program: string) {
  const result = await refreshMcpRegistry(root, file)
  if (mcpRegistryEnabled(program)) new McpConfigStore(root, () => {}, program).prepareRuntimeCatalog()
  return result
}

export async function saveMcpRegistry(root: string, file: string, expectedRevision: string, value: McpConfiguration) {
  const workspace = workspaceIdentity(root)
  const canonical = encode(value)
  const sourceTokens = sourceTokenDigests(value.sourceTokenDigests, value.sharedToken, value.servers)
  const ids = canonical.servers.map(service => service.id)
  if (new Set(ids).size !== ids.length || ids.some(id => !serviceId.test(id))) throw new Error('MCP 服务 ID 无效或重复')
  let committing = false
  try {
    return await useStore(file, db => db.transaction().execute(async transaction => {
      await lockRegistry(transaction, workspace)
      await assertOwner(transaction, workspace)
      if (!(await receipt(transaction, workspace))?.activated_at) throw new Error('MCP 数据库尚未完成迁移与激活')
      const current = await registeredConfiguration(transaction, workspace)
      if (current.revision !== expectedRevision) throw new Error('PostgreSQL MCP 登记已变化，请刷新投影后重试')
      if (isDeepStrictEqual(stable(current.servers), stable(value.servers)) && current.sharedToken === value.sharedToken
        && isDeepStrictEqual(stable(current.sourceTokenDigests), stable(sourceTokens))) return current
      await bankConfiguration(transaction, workspace, canonical, sourceTokens, current.sourceTokenDigests)
      const removed = await sql<{ id: string }>`update hep.mcp_services set registration = null, position = null
        where workspace_id = ${workspace.id} and registration is not null and not (service_key = any(${ids}::text[])) returning id`.execute(transaction)
      const removedIds = removed.rows.map(row => row.id)
      if (removedIds.length) await sql`delete from hep.mcp_credentials where service_id = any(${removedIds}::text[])`.execute(transaction)
      const next = await registeredConfiguration(transaction, workspace)
      committing = true
      return next
    }))
  } catch (error) {
    if (!committing) throw error
    throw Object.assign(new Error('MCP 数据库提交结果待核对，请刷新 PostgreSQL 投影'), { code: 'mcp_commit_unknown', cause: error })
  }
}

export async function reconcileMcpRegistry(root: string, file: string) {
  const workspace = workspaceIdentity(root)
  return useStore(file, db => db.transaction().execute(async transaction => {
    await lockRegistry(transaction, workspace)
    await assertOwner(transaction, workspace)
    const active = Boolean((await receipt(transaction, workspace))?.activated_at)
    const issues: string[] = []
    if (!active) return { workspace_id: workspace.id, active, services: 0, issues: ['MCP 登记尚未激活'] }
    const data = await registeredConfiguration(transaction, workspace)
    try {
      const actual = readMcpAuthorityProjection(root)
      if (!isDeepStrictEqual(stable(actual), stable(data))) issues.push('MCP 登记投影与 PostgreSQL 不符')
    } catch { issues.push('MCP 登记投影缺失或无效') }
    return { workspace_id: workspace.id, active, services: data.servers.length, issues }
  }))
}
