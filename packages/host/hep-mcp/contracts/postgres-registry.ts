import { createHash } from 'node:crypto'
import { pathToFileURL } from 'node:url'
import { isDeepStrictEqual } from 'node:util'
import { programPackageEntry } from '@harness-engineering-platform/hep-context/program-io'
import type { McpRegistryConfiguration, McpRegistryRow } from '@harness-engineering-platform/hep-persistence-postgres/mcp-registry'
import { decode, encode, sourceTokenDigests } from './configuration-codec.ts'
import { isRecord, type McpConfiguration, type McpCredentialProjection } from './configuration-shape.ts'
import { readMcpAuthorityProjection, writeMcpAuthorityProjection } from './credential-projection.ts'

// 已发布投影的 revision 使用 localeCompare 排序，比较和生成须沿用同一规则。
function stable(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stable)
  if (!isRecord(value)) return value
  return Object.fromEntries(Object.entries(value).sort(([a], [b]) => a.localeCompare(b)).map(([key, entry]) => [key, stable(entry)]))
}

function privateConfiguration(raw: string | null): { auth: unknown; headers?: unknown } {
  if (raw === null) throw new Error('MCP 登记缺少对应的 PostgreSQL 凭据记录')
  try {
    const value = JSON.parse(raw)
    if (!isRecord(value) || !Object.hasOwn(value, 'auth') || Object.keys(value).some(key => key !== 'auth' && key !== 'headers')) throw new Error()
    return { auth: value.auth, ...(Object.hasOwn(value, 'headers') ? { headers: value.headers } : {}) }
  } catch {
    throw new Error('PostgreSQL MCP 凭据记录格式无效')
  }
}

export function validateMcpRegistryServerIds(servers: readonly { id: string }[]) {
  const ids = servers.map(server => server.id)
  if (new Set(ids).size !== ids.length || ids.some(id => !/^[A-Za-z0-9_-]{1,64}$/.test(id))) throw new Error('MCP 服务 ID 无效或重复')
}

export function projectMcpRegistry(rows: McpRegistryRow[], bearerToken: string): McpCredentialProjection {
  const canonical = { schemaVersion: 2, groups: [], publicationAuth: { bearerToken },
    servers: rows.map(row => ({ ...row.registration, ...privateConfiguration(row.value) })) }
  const { servers, sharedToken } = decode(canonical)
  const publicationDigests = Object.fromEntries(rows.flatMap(row => row.publication_digest === null ? [] : [[row.id, row.publication_digest]]))
  const digests = sourceTokenDigests(publicationDigests, sharedToken, servers)
  const versioned = digests ? { ...canonical, sourceTokenDigests: digests } : canonical
  const revision = createHash('sha256').update(JSON.stringify(stable(versioned))).digest('hex')
  return { servers, sharedToken, revision, ...(digests ? { sourceTokenDigests: digests } : {}) }
}

export function verifyLegacyMcpRegistry(config: McpRegistryConfiguration, projected: McpCredentialProjection) {
  const normalized = decode(config)
  if (!isDeepStrictEqual(stable(normalized.servers), stable(projected.servers)) || normalized.sharedToken !== projected.sharedToken
    || projected.sourceTokenDigests !== undefined) throw new Error('PostgreSQL MCP 服务登记或凭据与旧配置不一致')
}

async function registry() {
  const { createMcpRegistry } = await import('@harness-engineering-platform/hep-persistence-postgres/mcp-registry')
  return createMcpRegistry(projectMcpRegistry)
}

export async function saveMcpRegistry(root: string, file: string, expectedRevision: string, value: McpConfiguration) {
  return (await registry()).saveMcpRegistry(root, file, expectedRevision, () => {
    const configuration = encode(value)
    const sourceTokens = sourceTokenDigests(value.sourceTokenDigests, value.sharedToken, value.servers)
    validateMcpRegistryServerIds(configuration.servers)
    return { configuration, sourceTokens, matches: current =>
      isDeepStrictEqual(stable(current.servers), stable(value.servers)) && current.sharedToken === value.sharedToken
      && isDeepStrictEqual(stable(current.sourceTokenDigests), stable(sourceTokens)) }
  })
}

export async function refreshMcpRegistry(root: string, file: string) {
  return (await registry()).refreshMcpRegistry(root, file, data => writeMcpAuthorityProjection(root, data))
}

export async function reconcileMcpRegistry(root: string, file: string) {
  return (await registry()).reconcileMcpRegistry(root, file, data =>
    isDeepStrictEqual(stable(readMcpAuthorityProjection(root)), stable(data)) ? undefined : 'MCP 登记投影与 PostgreSQL 不符')
}

export async function loadMcpRegistryWriter(programRoot: string): Promise<typeof saveMcpRegistry> {
  const { file } = programPackageEntry(programRoot, {
    owner: 'packages/host/hep-mcp', specifier: './postgres-registry', target: './contracts/postgres-registry.ts',
    historical: 'packages/tooling/hep-deploy/platform-support/store/mcp-credentials.mts', label: 'MCP 登记',
  })
  const module = await import(pathToFileURL(file).href)
  if (typeof module.saveMcpRegistry !== 'function') throw new Error('MCP 登记缺少写入操作')
  return module.saveMcpRegistry
}
