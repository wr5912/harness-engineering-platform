import { randomUUID } from 'node:crypto'
import { constants } from 'node:fs'
import { link, lstat, mkdir, open, rm, writeFile } from 'node:fs/promises'
import { hostname } from 'node:os'
import { dirname, join } from 'node:path'
import { workspaceLocalPath } from '../../hep-context/contracts/paths.ts'
import { workspaceIdentity } from '../../hep-context/contracts/workspace.ts'
import { McpContractConflict, type ContractCatalog, type ContractError, type ContractObservation, type ContractService, type ContractStatus, type McpCatalogPolicy } from './mcp-contracts.ts'
import type { UseReadStore } from './postgres-store.ts'
import type { PostgresStore } from './raw-store.ts'

type ContractStoreDependencies = Pick<PostgresStore, 'sql' | 'createStore' | 'readDatabaseUrl'>
  & Pick<typeof import('./audit.ts'), 'appendAuditEvent'> & { policy: McpCatalogPolicy }
type CatalogDigest = McpCatalogPolicy['contractDigest']

const serviceId = /^[A-Za-z0-9_-]{1,64}$/
const digestPattern = /^[a-f0-9]{64}$/
type Workspace = ReturnType<typeof workspaceIdentity>
type ContractRow = {
  observed_at: Date | null
  status: ContractStatus['state']
  lkg_tools_digest: string | null
  drifted_tools: string[]
  protocol_version: string | null
  pending_digest?: string | null
  stage?: ContractStatus['stage']
  change?: ContractStatus['change']
}

function artifactRelative(digest: string, workspaceId?: string): string {
  if (!digestPattern.test(digest)) throw new Error('MCP 目录摘要无效')
  return join('mcp-contracts', workspaceId ?? '', digest + '.json')
}

async function createCatalogDirectory(directory: string) {
  try { await mkdir(directory, { mode: 0o700 }) }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
  }
}

async function artifactFile(workspace: Workspace, relative: string, create = false) {
  const local = workspaceLocalPath(workspace.root)
  const artifacts = join(local, 'artifacts')
  const target = join(artifacts, relative)
  const directories = new Set([dirname(local), local, artifacts, join(artifacts, 'mcp-contracts'), dirname(target)])
  for (const directory of directories) {
    if (create) await createCatalogDirectory(directory)
    if (!(await lstat(directory)).isDirectory()) throw new Error('MCP 目录制品路径含非目录或符号链接')
  }
  return target
}

async function readCatalogFile(workspace: Workspace, relative: string, digest: string, contractDigest: CatalogDigest): Promise<ContractCatalog> {
  const path = await artifactFile(workspace, relative)
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    if (!(await file.stat()).isFile()) throw new Error('MCP 目录制品必须是普通文件')
    const value = JSON.parse(await file.readFile('utf8'))
    if (contractDigest(value) !== digest) throw new Error('MCP 上次可用目录校验失败')
    return value
  } finally { await file.close() }
}

async function readCatalog(workspace: Workspace, digest: string, contractDigest: CatalogDigest): Promise<ContractCatalog> {
  try { return await readCatalogFile(workspace, artifactRelative(digest, workspace.id), digest, contractDigest) }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    return readCatalogFile(workspace, artifactRelative(digest), digest, contractDigest)
  }
}

async function saveCatalog(workspace: Workspace, catalog: ContractCatalog, digest: string, contractDigest: CatalogDigest) {
  const relative = artifactRelative(digest, workspace.id)
  const target = await artifactFile(workspace, relative, true)
  const encoded = JSON.stringify(catalog)
  const temp = target + '.' + randomUUID()
  try {
    await writeFile(temp, encoded, { mode: 0o600, flag: 'wx' })
    try { await link(temp, target) }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
      await readCatalogFile(workspace, relative, digest, contractDigest)
    }
  } finally { await rm(temp, { force: true }) }
  return { relative, bytes: Buffer.byteLength(encoded) }
}

function statusOf(row: ContractRow | undefined): ContractStatus | undefined {
  return row?.observed_at ? { at: row.observed_at.toISOString(), state: row.status, drift: row.drifted_tools,
    ...((row.status === 'spec_drift' || row.status === 'ready') && row.change && row.change.current === (row.status === 'spec_drift' ? row.pending_digest : row.lkg_tools_digest) ? { change: row.change } : {}),
    ...(row.stage ? { stage: row.stage } : {}),
    ...(row.lkg_tools_digest ? { lkgDigest: row.lkg_tools_digest } : {}),
    ...(row.status === 'spec_drift' && row.pending_digest ? { pendingDigest: row.pending_digest } : {}),
    ...(row.protocol_version ? { protocolVersion: row.protocol_version } : {}) } : undefined
}

function latestChange(sql: PostgresStore['sql']) {
  return sql`(select jsonb_build_object('at', event.at, 'action', event.action,
      'previous', event.detail->>'previous', 'current', event.detail->>'current',
      'changedTools', coalesce(event.detail->'changedTools', '[]'::jsonb),
      'differences', coalesce(event.detail->'differences', '[]'::jsonb))
    from hep.audit_events event where event.object_kind = 'mcp_service' and event.object_id = service.id
      and event.detail->>'workspaceId' = service.workspace_id
      and event.action in ('mcp_contract_review', 'compatible_catalog_update', 'mcp_contract_accepted')
    order by event.at desc, (event.action = 'mcp_contract_review') desc, event.id desc limit 1)`
}

async function auditReview(transaction: ReturnType<PostgresStore['createStore']>, workspace: Workspace,
  append: ContractStoreDependencies['appendAuditEvent'], id: string, row: ContractRow, state: ContractStatus['state'],
  previous: ContractCatalog | undefined, candidate: ContractCatalog | undefined, digest: string | null, changes: McpCatalogPolicy['changes']) {
  if (!candidate || !previous || state !== 'spec_drift' || row.pending_digest === digest && row.status === state) return
  await append(transaction, workspace.id, { actor: 'mcp-contract-probe', action: 'mcp_contract_review',
    objectKind: 'mcp_service', objectId: id, outcome: 'pending',
    detail: { previous: row.lkg_tools_digest, current: digest, ...changes(previous, candidate) } })
}

function removedTools(previous: ContractCatalog, candidate: ContractCatalog) {
  const names = new Set(candidate.tools.map(tool => tool.name))
  return [...new Set([...previous.tools.map(tool => tool.name), ...previous.removed ?? []])]
    .filter(name => !names.has(name)).sort()
}

function displayUrl(value: string): string {
  const url = new URL(value)
  return url.origin + url.pathname
}

export function createMcpContractStore(dataRoot: string, urlFile: string, read: UseReadStore,
  { sql, createStore, readDatabaseUrl, appendAuditEvent, policy: { compareCatalog, contractDigest, changes } }: ContractStoreDependencies) {
  const workspace = workspaceIdentity(dataRoot)
  async function use<T>(run: (db: ReturnType<typeof createStore>) => Promise<T>): Promise<T> {
    const db = createStore(readDatabaseUrl(urlFile))
    try { return await run(db) } finally { await db.destroy() }
  }
  const pendingDigest = sql`case when service.status = 'spec_drift' then (select probe.tools_digest from hep.contract_probes probe
    where probe.service_id = service.id and probe.at = service.observed_at and probe.outcome = 'spec_drift' limit 1) end`
  const currentWorkspace = sql`service.workspace_id = ${workspace.id} and workspace.root = ${workspace.root} and workspace.host = ${hostname()}`
  async function persistCatalog(db: ReturnType<typeof createStore>, service: string, catalog: ContractCatalog, digest: string) {
    const { relative, bytes } = await saveCatalog(workspace, catalog, digest, contractDigest)
    const artifactId = workspace.id + ':mcp:' + digest
    const { rows } = await sql`insert into hep.artifacts as artifact (id, sha256, rel_path, bytes, retention_class, owner_kind, owner_id)
      values (${artifactId}, ${digest}, ${relative}, ${bytes}, 'permanent', 'mcp_contract', ${service})
      on conflict (id) do update set rel_path = excluded.rel_path, bytes = excluded.bytes
      where artifact.owner_kind = 'mcp_contract' and artifact.sha256 = excluded.sha256
        and artifact.rel_path in (${artifactRelative(digest)}, excluded.rel_path)
      returning id`.execute(db)
    if (!rows.length) throw new Error('MCP 目录制品登记与工作区不一致')
    return artifactId
  }
  return {
    async recordToolCall(serverId: string, latencyMs: number, error?: ContractError) {
      if (!serviceId.test(serverId)) return
      await use(db => sql`insert into hep.contract_probes (id, service_id, stage, outcome, latency_ms, error_class)
        select ${randomUUID()}, id, 'tool', ${error ?? 'ready'}, ${latencyMs}, ${error ?? null}::hep.probe_error_class
        from hep.mcp_services where workspace_id = ${workspace.id} and service_key = ${serverId}`.execute(db))
    },
    async pruneProbes() {
      await use(db => sql`delete from hep.contract_probes as probe using hep.mcp_services as service
        where probe.service_id = service.id and service.workspace_id = ${workspace.id}
          and probe.at < now() - interval '30 days'`.execute(db))
    },
    async status(ids: string[], includeChange = false) {
      if (!ids.length) return new Map<string, ContractStatus>()
      const { rows } = await read(urlFile, db => sql<(ContractRow & { service_key: string })>`
        select service_key, observed_at, status, lkg_tools_digest, drifted_tools, protocol_version, ${pendingDigest} as pending_digest,
          ${includeChange ? latestChange(sql) : sql`null`} as change,
          (select probe.stage from hep.contract_probes probe where probe.service_id = service.id and probe.at = service.observed_at
            and probe.stage != 'tool' limit 1) as stage
        from hep.mcp_services service join hep.workspaces workspace on workspace.id = service.workspace_id
        where ${currentWorkspace} and service_key = any(${ids}::text[])`.execute(db))
      return new Map(rows.flatMap(row => {
        const status = statusOf(row)
        return status ? [[row.service_key, status] as const] : []
      }))
    },
    async catalogs(ids: string[]) {
      if (!ids.length) return new Map<string, ContractCatalog>()
      const { rows } = await read(urlFile, db => sql<{ service_key: string; lkg_tools_digest: string }>`
        select service_key, lkg_tools_digest from hep.mcp_services service join hep.workspaces workspace on workspace.id = service.workspace_id
        where ${currentWorkspace} and service_key = any(${ids}::text[]) and lkg_tools_digest is not null`.execute(db))
      return new Map(await Promise.all(rows.map(async row =>
        [row.service_key, await readCatalog(workspace, row.lkg_tools_digest, contractDigest)] as const)))
    },
    async retainedCatalog(serverId: string, digest: string) {
      if (!serviceId.test(serverId) || !digestPattern.test(digest)) return
      const { rows } = await read(urlFile, db => sql`select service.id from hep.mcp_services service join hep.workspaces workspace on workspace.id = service.workspace_id
        where ${currentWorkspace} and service.service_key = ${serverId} and service.lkg_tools_digest = ${digest}`.execute(db))
      if (rows.length) return readCatalog(workspace, digest, contractDigest)
    },
    async accept(service: ContractService, observation: ContractObservation, expected: string, actor: string): Promise<ContractStatus> {
      if (!serviceId.test(service.id) || !digestPattern.test(expected) || !('catalog' in observation)
        || contractDigest(observation.catalog) !== expected) throw new McpContractConflict()
      const candidate = observation.catalog
      const id = workspace.id + ':' + service.id
      return use(db => db.transaction().execute(async transaction => {
        const row = (await sql<ContractRow>`select observed_at, status, lkg_tools_digest, drifted_tools, protocol_version, ${pendingDigest} as pending_digest
          from hep.mcp_services service join hep.workspaces workspace on workspace.id = service.workspace_id
          where ${currentWorkspace} and service.id = ${id} and service.kind = ${service.kind} and service.base_url = ${displayUrl(service.url)}
          for update of service`.execute(transaction)).rows[0]
        if (row?.status !== 'spec_drift' || row.pending_digest !== expected || !row.lkg_tools_digest) throw new McpContractConflict()
        const previous = await readCatalog(workspace, row.lkg_tools_digest, contractDigest)
        const removed = removedTools(previous, candidate)
        const catalog = { ...candidate, ...(removed.length ? { removed } : {}) }
        const digest = contractDigest(catalog)
        const artifact = await persistCatalog(transaction, id, catalog, digest)
        const protocol = candidate.protocolVersion ?? row.protocol_version
        const result = (await sql<ContractRow>`update hep.mcp_services set status = 'ready', observed_at = clock_timestamp(), protocol_version = ${protocol},
          lkg_tools_digest = ${digest}, lkg_spec_digest = ${service.kind === 'openapi' ? digest : null},
          contract_artifact_id = ${artifact}, drifted_tools = ${removed}::text[] where id = ${id}
          returning observed_at, status, lkg_tools_digest, drifted_tools, protocol_version`.execute(transaction)).rows[0]!
        await appendAuditEvent(transaction, workspace.id, { actor, action: 'mcp_contract_accepted', objectKind: 'mcp_service', objectId: id,
          outcome: 'applied', detail: { previous: row.lkg_tools_digest, current: digest, verified: expected,
            ...changes(previous, candidate), removedTools: removed } })
        return statusOf(result)!
      }))
    },
    async observe(service: ContractService, observation: ContractObservation): Promise<ContractStatus> {
      if (!serviceId.test(service.id)) throw new Error('MCP 服务 ID 无效')
      const id = workspace.id + ':' + service.id
      return use(db => db.transaction().execute(async transaction => {
        const host = hostname()
        await sql`insert into hep.workspaces (id, root, host) values (${workspace.id}, ${workspace.root}, ${host}) on conflict (id) do nothing`.execute(transaction)
        const owner = (await sql<{ root: string; host: string }>`select root, host from hep.workspaces where id = ${workspace.id}`.execute(transaction)).rows[0]
        if (owner?.root !== workspace.root || owner.host !== host) throw new Error('数据库工作区登记与现场不一致')
        const url = displayUrl(service.url)
        await sql`insert into hep.mcp_services (id, workspace_id, service_key, kind, base_url, spec_ref, auth_kind, status)
          values (${id}, ${workspace.id}, ${service.id}, ${service.kind}, ${url}, ${JSON.stringify({ url })}::jsonb, ${service.authKind}, 'ready')
          on conflict (id) do nothing`.execute(transaction)
        const row = (await sql<ContractRow>`select observed_at, status, lkg_tools_digest, drifted_tools, protocol_version, ${pendingDigest} as pending_digest
          from hep.mcp_services service where id = ${id} for update`.execute(transaction)).rows[0]!
        if (row.observed_at && row.observed_at.toISOString() >= observation.at) return statusOf(row)!
        const candidate = 'catalog' in observation ? observation.catalog : undefined
        let restoreArtifact = false
        const previous = candidate && row.lkg_tools_digest ? await readCatalog(workspace, row.lkg_tools_digest, contractDigest).catch(error => {
          if ((error as NodeJS.ErrnoException).code !== 'ENOENT' || contractDigest(candidate) !== row.lkg_tools_digest) throw error
          restoreArtifact = true
          return candidate
        }) : undefined
        const comparison = candidate ? compareCatalog(previous, candidate) : undefined
        const lkgDigest = comparison ? contractDigest(comparison.lkg) : row.lkg_tools_digest
        const state = 'error' in observation ? observation.error : comparison?.drift.length ? 'spec_drift' : 'ready'
        const drift = comparison ? [...new Set([...comparison.drift, ...comparison.lkg.removed ?? []])].sort() : row.drifted_tools
        const version = candidate?.protocolVersion ?? row.protocol_version
        let artifactId: string | undefined
        if (comparison && (restoreArtifact || lkgDigest !== row.lkg_tools_digest)) {
          artifactId = await persistCatalog(transaction, id, comparison.lkg, lkgDigest!)
          if (previous && row.lkg_tools_digest && lkgDigest !== row.lkg_tools_digest) {
            await appendAuditEvent(transaction, workspace.id, { actor: 'mcp-contract-probe', action: 'compatible_catalog_update',
              objectKind: 'mcp_service', objectId: id, outcome: 'applied', detail: { previous: row.lkg_tools_digest, current: lkgDigest, ...changes(previous, comparison.lkg) } })
          }
        }
        const stage = 'stage' in observation ? observation.stage : service.kind === 'openapi' ? 'specification' : 'catalog'
        const candidateDigest = candidate ? contractDigest(candidate) : null
        await auditReview(transaction, workspace, appendAuditEvent, id, row, state, previous, candidate, candidateDigest, changes)
        await sql`insert into hep.contract_probes (id, service_id, at, stage, outcome, protocol_version, spec_digest, tools_digest, latency_ms, error_class)
          values (${randomUUID()}, ${id}, ${observation.at}, ${stage}, ${state}, ${version}, ${service.kind === 'openapi' ? candidateDigest : null},
            ${candidateDigest}, ${observation.latencyMs}, ${state === 'ready' ? null : state}::hep.probe_error_class)`.execute(transaction)
        await sql`update hep.mcp_services set kind = ${service.kind}, base_url = ${url}, spec_ref = ${JSON.stringify({ url })}::jsonb,
          auth_kind = ${service.authKind}, observed_at = ${observation.at}, protocol_version = ${version}, status = ${state},
          drifted_tools = ${drift}::text[], lkg_tools_digest = ${lkgDigest}, lkg_spec_digest = ${service.kind === 'openapi' ? lkgDigest : null},
          contract_artifact_id = coalesce(${artifactId ?? null}, contract_artifact_id) where id = ${id}`.execute(transaction)
        return statusOf({ observed_at: new Date(observation.at), status: state, stage, drifted_tools: drift,
          lkg_tools_digest: lkgDigest, protocol_version: version, pending_digest: candidateDigest })!
      }))
    },
  }
}

export async function openMcpContractStore(programRoot: string, dataRoot: string, policy: McpCatalogPolicy, urlFile?: string) {
  const store = await import('@harness-engineering-platform/hep-persistence-postgres/postgres-store')
  const file = urlFile ?? store.databaseUrlFile(programRoot)
  if (!file) return undefined
  const { appendAuditEvent } = await import('@harness-engineering-platform/hep-persistence-postgres/audit')
  return createMcpContractStore(dataRoot, file, store.withReadStore, { ...store, appendAuditEvent, policy })
}

export type McpContractStore = ReturnType<typeof createMcpContractStore>
