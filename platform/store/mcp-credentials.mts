import { createHash } from 'node:crypto'
import { createRequire } from 'node:module'
import { hostname } from 'node:os'
import { isDeepStrictEqual } from 'node:util'
import { workspaceIdentity } from '../plugin/src/workspace.ts'
import { decode, encode, McpConfigStore, sourceTokenDigests, type McpConfiguration } from '../plugin/src/mcp/store.ts'
import { mcpRegistryEnabled, readMcpAuthorityProjection, writeMcpAuthorityProjection, type McpCredentialProjection } from './mcp-credentials-projection.mts'
import { planMcpSchemaMigration } from '../deploy/mcp-schema-migration.mts'
import { appendAuditEvent } from './audit.mts'
import { backupDigest, readCutoverTarget, reject } from './cutover-evidence.mts'
import { createStore, readDatabaseUrl } from './store.mts'

const { sql } = createRequire(new URL('../plugin/package.json', import.meta.url))('kysely') as typeof import('../plugin/node_modules/kysely/dist/index.js')
const serviceId = /^[A-Za-z0-9_-]{1,64}$/
type Store = ReturnType<typeof createStore>
type Workspace = ReturnType<typeof workspaceIdentity>
type Source = ReturnType<typeof legacySource>
type Receipt = { source_digest: string; row_count: number; activated_at: Date | null }
type CutoverPhase = 'apply' | 'activate'
type Cutover = { archive: string; program: string }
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

function checkedSource(workspace: Workspace, expected: string) {
  const source = legacySource(workspace.root)
  if (source.workspace.id !== workspace.id || source.workspace.root !== workspace.root || source.revision !== expected) {
    throw new Error('MCP 导入来源已变化，请重新预览')
  }
  return source
}

function verifyLegacyImport(source: Source, data: McpCredentialProjection) {
  const normalized = decode(source.value)
  if (!isDeepStrictEqual(stable(normalized.servers), stable(data.servers)) || normalized.sharedToken !== data.sharedToken
    || data.sourceTokenDigests !== undefined) throw new Error('PostgreSQL MCP 服务登记或凭据与旧配置不一致')
}

async function migrationEvidence(db: Store, workspace: Workspace, expected: string, phase: CutoverPhase, active: boolean, cutover: Cutover) {
  const { rows: [approval] } = await sql<{ sha256: string; audit_id: string }>`select
    detail->>'backup_sha256' as sha256, detail->>'backup_audit_id' as audit_id from hep.audit_events
    where detail->>'workspaceId' = ${workspace.id} and actor = 'local-operator' and action = 'migrate' and object_kind = 'mcp-domain'
      and object_id = ${expected} and outcome in ('imported', 'adopted') and detail ? 'backup_audit_id'
    order by at, id limit 1`.execute(db)
  if (!approval && (phase === 'activate' || active)) {
    reject('cutover_apply_required', 'MCP 缺少正式导入证据。请先用同一来源与备份执行 --apply，已激活的旧版本请使用对账或刷新投影')
  }
  const sha = backupDigest(cutover.archive)
  if (approval && approval.sha256 !== sha) reject('cutover_backup_changed', 'MCP 导入和激活必须使用同一份备份')
  const target = await readCutoverTarget(db, workspace, 'mcp', cutover.program, sha,
    { replay: active, backupAuditId: approval?.audit_id, requireInstallation: true })
  return { approved: Boolean(approval), detail: { backup_sha256: sha, backup_audit_id: target.backup_audit_id } }
}

async function stageMcpConfiguration(db: Store, workspace: Workspace, expected: string, previous?: Receipt) {
  const source = checkedSource(workspace, expected)
  const services = source.value.servers.length
  if (previous && previous.row_count !== services) throw new Error('MCP 暂存服务数与复核来源不符')
  if (!previous) await bankConfiguration(db, workspace, source.value)
  verifyLegacyImport(source, await registeredConfiguration(db, workspace))
  if (!previous) {
    await sql`insert into hep.domain_imports (workspace_id, domain, source_digest, row_count)
      values (${workspace.id}, 'mcp', ${expected}, ${services})`.execute(db)
  }
  return services
}

async function recordMcpPhase(db: Store, workspace: Workspace, expected: string, outcome: 'activated' | 'adopted' | 'imported',
  services: number, evidence: Awaited<ReturnType<typeof migrationEvidence>>) {
  if (outcome === 'activated') await sql`update hep.domain_imports set activated_at = now()
    where workspace_id = ${workspace.id} and domain = 'mcp'`.execute(db)
  if (outcome === 'adopted' && evidence.approved) return
  await appendAuditEvent(db, workspace.id, { actor: 'local-operator', action: 'migrate', objectKind: 'mcp-domain',
    objectId: expected, outcome, detail: { services, ...evidence.detail } })
}

export async function migrateMcpRegistry(root: string, file: string, expected: string, phase: CutoverPhase, cutover: Cutover) {
  const workspace = workspaceIdentity(root)
  return useStore(file, db => db.transaction().execute(async transaction => {
    await lockRegistry(transaction, workspace)
    const previous = await receipt(transaction, workspace)
    if (previous && previous.source_digest !== expected) throw new Error('MCP 域已有不同来源的导入回执')
    const evidence = await migrationEvidence(transaction, workspace, expected, phase, Boolean(previous?.activated_at), cutover)
    if (!previous && evidence.approved) throw new Error('MCP 正式导入缺少对应的域回执')
    // 已激活安装可以重试投影。此时旧文件可以已归档，登记也可经 PostgreSQL 正常更新。
    if (previous?.activated_at) return { status: phase === 'apply' ? 'unchanged' : 'activated',
      workspace_id: workspace.id, source_digest: expected, services: (await registeredConfiguration(transaction, workspace)).servers.length, ...evidence.detail }
    const services = await stageMcpConfiguration(transaction, workspace, expected, previous)
    const outcome = phase === 'activate' ? 'activated' : previous ? 'adopted' : 'imported'
    await recordMcpPhase(transaction, workspace, expected, outcome, services, evidence)
    checkedSource(workspace, expected)
    return { status: outcome === 'adopted' ? 'unchanged' : outcome,
      workspace_id: workspace.id, source_digest: expected, services, ...evidence.detail }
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
