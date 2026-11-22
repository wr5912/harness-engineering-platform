import { randomUUID } from 'node:crypto'
import { link, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { hostname } from 'node:os'
import { dirname, join } from 'node:path'
import { compareCatalog, contractDigest, type ContractCatalog, type ContractError, type ContractObservation, type ContractService, type ContractStatus } from '../mcp/contracts.mts'
import { workspaceLocalPath } from '../paths.mts'
import { workspaceIdentity } from '../plugin/src/workspace.ts'
import { createStore, databaseUrlFile, readDatabaseUrl } from './store.mts'

const { sql } = createRequire(new URL('../plugin/package.json', import.meta.url))('kysely') as typeof import('../plugin/node_modules/kysely/dist/index.js')
const serviceId = /^[A-Za-z0-9_-]{1,64}$/
const digestPattern = /^[a-f0-9]{64}$/
type ContractRow = {
  observed_at: Date | null
  status: ContractStatus['state']
  lkg_tools_digest: string | null
  drifted_tools: string[]
  protocol_version: string | null
}

function artifactPath(digest: string): string {
  if (!digestPattern.test(digest)) throw new Error('MCP 目录摘要无效')
  return join('mcp-contracts', digest + '.json')
}

async function readCatalog(root: string, digest: string): Promise<ContractCatalog> {
  const value = JSON.parse(await readFile(workspaceLocalPath(root, 'artifacts', artifactPath(digest)), 'utf8'))
  if (contractDigest(value) !== digest) throw new Error('MCP 上次可用目录校验失败')
  return value
}

async function saveCatalog(root: string, catalog: ContractCatalog, digest: string) {
  const relative = artifactPath(digest)
  const target = workspaceLocalPath(root, 'artifacts', relative)
  const encoded = JSON.stringify(catalog)
  const temp = target + '.' + randomUUID()
  await mkdir(dirname(target), { recursive: true, mode: 0o700 })
  try {
    await writeFile(temp, encoded, { mode: 0o600, flag: 'wx' })
    try { await link(temp, target) }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
      await readCatalog(root, digest)
    }
  } finally { await rm(temp, { force: true }) }
  return { relative, bytes: Buffer.byteLength(encoded) }
}

function statusOf(row: ContractRow | undefined): ContractStatus | undefined {
  return row?.observed_at ? { at: row.observed_at.toISOString(), state: row.status, drift: row.drifted_tools,
    ...(row.lkg_tools_digest ? { lkgDigest: row.lkg_tools_digest } : {}),
    ...(row.protocol_version ? { protocolVersion: row.protocol_version } : {}) } : undefined
}

function displayUrl(value: string): string {
  const url = new URL(value)
  return url.origin + url.pathname
}

export function createMcpContractStore(dataRoot: string, urlFile = databaseUrlFile()) {
  if (!urlFile) return undefined
  const workspace = workspaceIdentity(dataRoot)
  async function use<T>(run: (db: ReturnType<typeof createStore>) => Promise<T>): Promise<T> {
    const db = createStore(readDatabaseUrl(urlFile!))
    try { return await run(db) } finally { await db.destroy() }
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
    async status(ids: string[]) {
      if (!ids.length) return new Map<string, ContractStatus>()
      return use(async db => {
        const { rows } = await sql<(ContractRow & { service_key: string })>`
          select service_key, observed_at, status, lkg_tools_digest, drifted_tools, protocol_version
          from hep.mcp_services where workspace_id = ${workspace.id} and service_key = any(${ids}::text[])`.execute(db)
        return new Map(rows.flatMap(row => {
          const status = statusOf(row)
          return status ? [[row.service_key, status] as const] : []
        }))
      })
    },
    async retainedCatalog(serverId: string, digest: string) {
      if (!serviceId.test(serverId) || !digestPattern.test(digest)) return
      return use(async db => {
        const { rows } = await sql`select service.id from hep.mcp_services service join hep.workspaces workspace on workspace.id = service.workspace_id
          where service.workspace_id = ${workspace.id} and workspace.root = ${workspace.root} and workspace.host = ${hostname()}
            and service.service_key = ${serverId} and service.lkg_tools_digest = ${digest}`.execute(db)
        if (rows.length) return readCatalog(workspace.root, digest)
      })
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
        const row = (await sql<ContractRow>`select observed_at, status, lkg_tools_digest, drifted_tools, protocol_version
          from hep.mcp_services where id = ${id} for update`.execute(transaction)).rows[0]!
        if (row.observed_at && row.observed_at.toISOString() >= observation.at) return statusOf(row)!
        const candidate = 'catalog' in observation ? observation.catalog : undefined
        const previous = candidate && row.lkg_tools_digest ? await readCatalog(workspace.root, row.lkg_tools_digest) : undefined
        const comparison = candidate ? compareCatalog(previous, candidate) : undefined
        const lkgDigest = comparison ? contractDigest(comparison.lkg) : row.lkg_tools_digest
        const state = 'error' in observation ? observation.error : comparison?.drift.length ? 'spec_drift' : 'ready'
        const drift = comparison?.drift ?? row.drifted_tools
        const version = candidate?.protocolVersion ?? row.protocol_version
        let artifactId: string | undefined
        if (comparison && lkgDigest !== row.lkg_tools_digest) {
          const { relative, bytes } = await saveCatalog(workspace.root, comparison.lkg, lkgDigest!)
          artifactId = workspace.id + ':mcp:' + lkgDigest
          await sql`insert into hep.artifacts (id, sha256, rel_path, bytes, retention_class, owner_kind, owner_id)
            values (${artifactId}, ${lkgDigest}, ${relative}, ${bytes}, 'permanent', 'mcp_contract', ${id})
            on conflict (id) do nothing`.execute(transaction)
          if (row.lkg_tools_digest) {
            const detail = JSON.stringify({ previous: row.lkg_tools_digest, current: lkgDigest })
            await sql`insert into hep.audit_events (id, actor, action, object_kind, object_id, outcome, detail)
              values (${randomUUID()}, 'mcp-contract-probe', 'compatible_catalog_update', 'mcp_service', ${id}, 'applied', ${detail}::jsonb)`.execute(transaction)
          }
        }
        const stage = 'stage' in observation ? observation.stage : service.kind === 'openapi' ? 'specification' : 'catalog'
        const candidateDigest = candidate ? contractDigest(candidate) : null
        await sql`insert into hep.contract_probes (id, service_id, at, stage, outcome, protocol_version, spec_digest, tools_digest, latency_ms, error_class)
          values (${randomUUID()}, ${id}, ${observation.at}, ${stage}, ${state}, ${version}, ${service.kind === 'openapi' ? candidateDigest : null},
            ${candidateDigest}, ${observation.latencyMs}, ${state === 'ready' ? null : state}::hep.probe_error_class)`.execute(transaction)
        await sql`update hep.mcp_services set kind = ${service.kind}, base_url = ${url}, spec_ref = ${JSON.stringify({ url })}::jsonb,
          auth_kind = ${service.authKind}, observed_at = ${observation.at}, protocol_version = ${version}, status = ${state},
          drifted_tools = ${drift}::text[], lkg_tools_digest = ${lkgDigest}, lkg_spec_digest = ${service.kind === 'openapi' ? lkgDigest : null},
          contract_artifact_id = coalesce(${artifactId ?? null}, contract_artifact_id) where id = ${id}`.execute(transaction)
        return statusOf({ observed_at: new Date(observation.at), status: state, drifted_tools: drift,
          lkg_tools_digest: lkgDigest, protocol_version: version })!
      }))
    },
  }
}

export type McpContractStore = NonNullable<ReturnType<typeof createMcpContractStore>>
