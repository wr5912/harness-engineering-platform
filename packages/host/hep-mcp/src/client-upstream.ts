import { createHash } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import type { SdkPublishedRead } from '@harness-engineering-platform/hep-business-control/contract'
import { listCatalog, traceMcpCatalog, validateUrl, withClient } from '@harness-engineering-platform/hep-mcp/client-http'
import { discover } from '@harness-engineering-platform/hep-mcp/discovery'
import { COMPOSITION_SERVICE_ID } from '../contracts/connections.ts'
import { DiscoveryBudget } from '../contracts/limits.ts'
import type { Target } from './group-publication.ts'

export const GROUP_DISCOVERY_META_KEY = 'io.deepseek.dsh/mcp-group-discovery'
export function isCatalogIssue(issue: unknown): issue is string {
  return typeof issue === 'string' && /^[A-Za-z0-9_-]{1,32}: stage=(transport|initialize|catalog|specification|publication) state=[a-z_]{1,32}( observed_at=[\dT:.Z+-]{1,32})?$/.test(issue)
}
export function fixedCompositionRequest(meta?: Record<string, unknown>): boolean {
  const binding = meta?.harness as { compositionId?: unknown; versionId?: unknown } | undefined
  return typeof binding?.compositionId === 'string' && typeof binding.versionId === 'string'
}

export function resolvedUrl(server: any): string | undefined {
  return server.url ? validateUrl(server.url) : undefined
}

export function serverName(server: any): string { return server.serverName || server.id }

export function publicToolName(name: string, rawName: string): string {
  const joined = `mcp__${name}__${rawName}`
  const normalized = joined.replace(/[^A-Za-z0-9_-]/g, '_')
  if (normalized === joined && normalized.length <= 64) return normalized
  const hash = createHash('sha256').update(`${name}\0${rawName}`).digest('hex').slice(0, 12)
  return `${normalized.slice(0, 51)}_${hash}`
}

export function isCompositionPublicationSource(server: { id: string; platformComposition?: boolean }): boolean {
  return server.id === COMPOSITION_SERVICE_ID || server.platformComposition === true
}

export type ToolListing = { tools: any[]; resourceCapable: boolean }

async function serverTools(server: any): Promise<any[]> {
  return (await serverToolListing(server)).tools
}

export async function serverToolListing(server: any): Promise<ToolListing> {
  const retained = await retainedServerTools(server)
  if (retained?.unavailable && retained.tools.length) return { tools: retained.tools, resourceCapable: false }
  try {
    const live = await liveServerToolListing(server)
    if (!retained?.drift.length) return live
    const affected = new Set(retained.drift)
    return { ...live, tools: [...live.tools.filter(tool => !affected.has(tool.name)), ...retained.tools.filter((tool: any) => affected.has(tool.name))] }
  } catch (error) {
    if (server.platformSignal?.aborted && server.platformSignal.reason?.name !== 'TimeoutError') throw error
    const fallback = await retainedServerTools(server, server.platformSignal?.aborted ? server.platformSignal.reason : error)
    if (fallback?.tools.length) return { tools: fallback.tools, resourceCapable: false }
    throw error
  }
}

export async function publishedCatalog(server: any, unavailable: string[]) {
  if (!server.platformPublishedCatalog) return
  const catalog = await server.platformPublishedCatalog(server)
  if (catalog.issue) unavailable.push(`${server.id}: ${catalog.issue}`)
  return catalog
}

export async function publishedTools(server: any, unavailable: string[]): Promise<any[]> {
  return (await publishedCatalog(server, unavailable))?.tools ?? serverTools(server)
}

async function retainedServerTools(server: any, error?: unknown) {
  try { return await server.platformRetainedTools?.(server, error) }
  catch { return undefined }
}

async function liveServerToolListing(server: any): Promise<ToolListing> {
  if (server.platformLocalGroup) {
    return server.platformLocalGroup.listTools(server.platformSignal, server.platformCatalogIssues)
  }
  if (server.specUrl) {
    const source = await server.platformOpenApi.loadOpenApi(server)
    return { tools: server.platformToolResources ? source.businessTools : source.tools, resourceCapable: true }
  }
  const listing = await traceMcpCatalog(server, selected => discover(selected, 'native:tools', active => withClient(active, async client => {
    const resourceCapable = Boolean(client.getServerCapabilities?.()?.resources)
    const tools = await listCatalog(client, 'tools', active.platformSignal, meta => {
      if (!server.platformConnection && !server.platformGroup) return
      const issues = (meta[GROUP_DISCOVERY_META_KEY] as { unavailable?: unknown })?.unavailable
      if (Array.isArray(issues)) server.platformCatalogIssues?.push(...issues.filter(isCatalogIssue))
    })
    return { tools, resourceCapable }
  })))
  return { ...listing, tools: sourceCatalog(server, listing.tools) }
}

const OPENAPI_SOURCE_META_KEY = 'io.harness-platform/openapi-source'
function sourceCatalog(server: any, items: any[]): any[] {
  if (server.platformSource?.kind !== 'openapi') return items
  return items.map(item => {
    const metadata = item._meta?.[OPENAPI_SOURCE_META_KEY]
    return metadata ? { ...item, ...(metadata.inputSchema ? { inputSchema: metadata.inputSchema } : {}),
      ...(metadata.httpOperation ? { httpOperation: metadata.httpOperation } : {}) } : item
  })
}
export function sourceWireCatalog(target: Target, items: any[]): any[] {
  if (target.kind !== 'agent' || !target.server.specUrl) return items
  return items.map(item => ({ ...item, _meta: { ...item._meta, [OPENAPI_SOURCE_META_KEY]: {
    ...(item.inputSchema ? { inputSchema: item.inputSchema } : {}),
    ...(item.httpOperation ? { httpOperation: item.httpOperation } : {}),
  } } }))
}

export type PublishedToolContract = { inputSchema: unknown; httpOperation?: unknown }

export function publishedToolSchemaDigest(tool: PublishedToolContract): string {
  return createHash('sha256').update(JSON.stringify(tool.inputSchema)).digest('hex')
}

export function assertPublishedTool(tool: PublishedToolContract | undefined, expected: PublishedToolContract): void {
  if (!tool || !isDeepStrictEqual(structuredClone(tool.inputSchema), structuredClone(expected.inputSchema))
    || !isDeepStrictEqual(tool.httpOperation, expected.httpOperation)) throw new Error('业务 MCP 工具合同已变化，请重新发现工具')
}

export async function callManagedTool(server: any, name: string, args: any, meta?: Record<string, unknown>, expected?: PublishedToolContract,
  authorizeDispatch?: (operation?: SdkPublishedRead['operation']) => Promise<void>): Promise<any> {
  if (server.enabled === false) throw new Error('MCP 服务器已停用')
  if (server.tools?.mode === 'selected' && !server.tools.names.includes(name)) throw new Error('工具不属于当前 MCP 范围')
  server.platformSignal?.throwIfAborted()
  await server.platformAssertToolContract?.(server.id, name)
  server.platformSignal?.throwIfAborted()
  if (server.platformLocalGroup) return server.platformLocalGroup.call(name, args, meta, server.platformSignal)
  if (server.specUrl) {
    const source = await server.platformOpenApi.loadOpenApi(server)
    if (expected) assertPublishedTool(source.businessTools.find((tool: any) => tool.name === name), expected)
    return server.platformOpenApi.callOpenApiTool(source, name, args, authorizeDispatch)
  }
  return withClient(server, async client => {
    const dispatch = async (signal = server.platformSignal, timeout = server.platformTimeoutMs ?? 60_000) => {
      if (authorizeDispatch) {
        await authorizeDispatch()
        server.platformAssertCurrent?.()
      }
      signal?.throwIfAborted()
      return client.callTool({ name, arguments: args, ...(meta ? { _meta: meta } : {}) }, { signal, timeout })
    }
    if (server.platformComposition || ((server.platformGroup || server.platformConnection === 'group') && fixedCompositionRequest(meta))) {
      server.platformAssertCurrent?.()
      return dispatch(server.platformSignal, server.platformComposition ? 36 * 60_000 : server.platformTimeoutMs ?? 36 * 60_000)
    }
    const listed = await listCatalog(client, 'tools', server.platformSignal)
    const tool = listed.find((item: any) => item.name === name)
    if (!tool) throw new Error('工具不属于当前 MCP 范围')
    if (expected) {
      const matches = sourceCatalog(server, listed).filter(item => item.name === name)
      assertPublishedTool(matches.length === 1 ? matches[0] : undefined, expected)
    }
    if (server.platformGroup) {
      server.platformAssertCurrent?.()
      return dispatch()
    }
    return server.platformExecute ? server.platformExecute({ serverId: server.id, operationId: name,
      kind: 'write', target: resolvedUrl(server), method: 'tools/call', args,
      schemaDigest: publishedToolSchemaDigest(expected ?? tool),
    }, dispatch, server.platformSignal) : dispatch()
  })
}

export async function readManagedResource(server: any, uri: string, args?: Record<string, unknown>): Promise<any> {
  if (server.enabled === false) throw new Error('MCP 服务器已停用')
  if (isCompositionPublicationSource(server)) throw new Error('组合编排服务没有资源')
  if (server.platformLocalGroup) return server.platformLocalGroup.read(uri, server.platformSignal)
  if (server.specUrl) return server.platformOpenApi.readOpenApiResource(await server.platformOpenApi.loadOpenApi(server), uri, args)
  return withClient(server, client => {
    const dispatch = (signal?: AbortSignal) => client.readResource({ uri }, { signal: signal ?? server.platformSignal })
    if (server.platformGroup) {
      server.platformAssertCurrent?.()
      return dispatch()
    }
    return server.platformExecute ? server.platformExecute({ serverId: server.id, operationId: 'resources/read',
      kind: 'resource', target: resolvedUrl(server), method: 'resources/read', args: { uri },
    }, dispatch, server.platformSignal) : dispatch()
  })
}

export function discoveryMetadata(server: any, kind: 'tools' | 'r' | 't', items: any[], groups: string[] = []): any[] {
  return items.map(item => ({ ...item, groupToolName: item.name,
    groupPublicNames: Object.fromEntries(groups.map(id => [id, publicToolName(id, item.name)])) }))
}

export async function resourceCatalog(server: any, kind: 'r' | 't', unavailable?: string[]): Promise<any[]> {
  if (isCompositionPublicationSource(server)) return []
  const catalog = unavailable && await publishedCatalog(server, unavailable)
  if (catalog) return kind === 'r' ? catalog.resources : catalog.resourceTemplates
  if (server.platformLocalGroup) return server.platformLocalGroup.resources(kind, server.platformSignal)
  if (server.specUrl) {
    const source = await server.platformOpenApi.loadOpenApi(server)
    return kind === 'r' ? source.resources : source.resourceTemplates
  }
  const items = await discover(server, `native:${kind}`, active => withClient(active, client => listCatalog(client, kind === 'r' ? 'resources' : 'resourceTemplates', active.platformSignal)))
  return sourceCatalog(server, items)
}

export async function discoverServer(server: any, groups: string[] = []): Promise<any> {
  if (server.specUrl) {
    const source = await server.platformOpenApi.loadOpenApi(server)
    return { openapiDiscovery: source.discovery, tools: discoveryMetadata(server, 'tools', source.tools, groups),
      resources: { resources: discoveryMetadata(server, 'r', source.resources, groups) },
      resourceTemplates: { resourceTemplates: discoveryMetadata(server, 't', source.resourceTemplates, groups) } }
  }
  const [tools, resources, templates] = await discover(server, 'native:all', active => withClient(active, async client => {
    const [tools, resources, templates] = await Promise.allSettled(
      (['tools', 'resources', 'resourceTemplates'] as const).map(kind => listCatalog(client, kind, active.platformSignal)))
    if ([tools, resources, templates].every(result => result.status === 'rejected')) throw new Error(`服务 ${server.id}：MCP 工具与资源发现失败：${[tools, resources, templates].map(result => result.status === 'rejected' ? String(result.reason) : '').join('；')}`)
    const budget = new DiscoveryBudget(`服务 ${server.id}`)
    for (const result of [tools, resources, templates]) if (result.status === 'fulfilled') budget.value(result.value, '完整目录')
    return [tools, resources, templates]
  }))
    return { tools: tools.status === 'fulfilled' ? discoveryMetadata(server, 'tools', tools.value, groups) : [],
      ...(tools.status === 'rejected' ? { toolsUnavailable: true, toolsError: String(tools.reason) } : {}),
      resources: { resources: resources.status === 'fulfilled' ? discoveryMetadata(server, 'r', resources.value, groups) : [],
        ...(resources.status === 'rejected' ? { unavailable: true, error: String(resources.reason) } : {}) },
      resourceTemplates: { resourceTemplates: templates.status === 'fulfilled' ? discoveryMetadata(server, 't', templates.value, groups) : [],
        ...(templates.status === 'rejected' ? { unavailable: true, error: String(templates.reason) } : {}) } }
}
