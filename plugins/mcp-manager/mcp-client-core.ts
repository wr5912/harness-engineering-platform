import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { setTimeout as delay } from 'node:timers/promises'
import { UriTemplate } from '@modelcontextprotocol/client'
import { runtimeModule, runtimePackageManifest } from '../../runtime/adapters/dsh-web/src/resolve-runtime.ts'
import { assertConnectionReady, connectionIssue } from './connection.ts'
import { DiscoveryBudget } from './limits.ts'
import { listCatalog, traceMcpCatalog, validateUrl, withClient } from '../../platform/plugin/src/mcp/client-http.ts'
import { discover } from './discovery.ts'
import { inspectOpenApiTemplate, isOpenApiResourceSource, resolveGroupResourceAddress, resourceAddressIdentity, type OpenApiResourceOptions } from './resource-address.ts'
export { assertConnectionReady } from './connection.ts'

const containerRuntime = '/opt/dsh/apps/cli/package.json'
const clientManifest = runtimePackageManifest('@deepseek-ai/dsh-mcp-client', existsSync(containerRuntime) ? containerRuntime : undefined)
// 原生 Schema 的 CommonJS 入口会同步装载 cosmokit，先完成这一组再并行装载 DSH 插件。
const { default: z } = await runtimeModule<typeof import('@deepseek-ai/schemastery')>('@deepseek-ai/schemastery', clientManifest)
const [{ createScope, scopeParentOf }, McpClient, { validateJsonSchemaValue }] = await Promise.all([
  runtimeModule<typeof import('@deepseek-ai/dsh-scope')>('@deepseek-ai/dsh-scope', clientManifest),
  runtimeModule<typeof import('@deepseek-ai/dsh-mcp-client')>('@deepseek-ai/dsh-mcp-client', clientManifest),
  runtimeModule<typeof import('@deepseek-ai/dsh-tools')>('@deepseek-ai/dsh-tools', clientManifest),
])

export const name = 'mcp-session-manager'
export const inject = ['agents', 'tools']

const key = z.string().required().pattern(/^[A-Za-z0-9_-]{1,32}$/)
const toolPolicy = z.object({
  mode: z.union([z.const('all'), z.const('selected')]).default('all'),
  names: z.array(z.string()).default([]),
})
const serverSchema = z.object({
  id: key,
  serverName: z.string(),
  description: z.string(),
  enabled: z.boolean().default(true),
  specUrl: z.string(),
  insecureSkipVerify: z.boolean().default(true),
  apiKey: z.string(),
  authType: z.string(),
  authHeader: z.string(),
  loginUrl: z.string(),
  loginUsername: z.string(),
  loginPassword: z.string(),
  loginTokenPath: z.string(),
  url: z.string(),
  headers: z.array(z.object({ name: z.string(), value: z.string() })).default([]),
  managementUrl: z.string(),
  tools: toolPolicy,
})
const groupSchema = z.object({
  id: key,
  members: z.array(z.object({ serverId: key, names: z.array(z.string()).default([]),
    resourceUris: z.array(z.string()).default([]), resourceTemplates: z.array(z.string()).default([]) })).default([]),
})
export const Config = z.object({
  servers: z.array(serverSchema).default([]).volatile(),
  groups: z.array(groupSchema).default([]).volatile(),
  sharedToken: z.string().default('').volatile(),
})


export interface OpenApiBackend {
  validateSpecUrl(value: string): string
  validateAuthHeader(value: string): string
  loadOpenApi(server: any): Promise<any>
  callOpenApiTool(source: any, name: string, args: any): Promise<any>
  readOpenApiResource(source: any, uri: string, args?: Record<string, unknown>, options?: OpenApiResourceOptions): Promise<any>
}

const namePattern = /^[A-Za-z0-9_-]{1,32}$/
const headerNamePattern = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/
const MAX_BODY = 64 * 1024
const MAX_RESPONSE = 1024 * 1024

function serverFingerprint(server: any): string {
  // platformClient 是装载时注入的本地组合执行器，不是可编辑连接身份。
  const { platformClient, publicationRevision, ...connection } = server
  if (connection.platformComposition) {
    // 公开目录改变不会使按原版本绑定、仍在同一来源范围内的调用失效。
    delete connection.publishedTools
    delete connection.draftBindingError
    if (connection.tools?.mode === 'all') connection.tools = { mode: 'all' }
  }
  if (connection.platformConnection) {
    // 托管连接固定服务身份；平台入口、上游地址和凭据由每次请求动态解析。
    delete connection.url
    if (connection.platformSource) connection.platformSource = { kind: connection.platformSource.kind }
  }
  return createHash('sha256').update(JSON.stringify(connection)).digest('hex')
}


export function validatedConfiguration(config: any) {
  const value = config.readConfiguration?.() ?? {
    servers: config.servers.get(), groups: config.groups.get(), sharedToken: config.sharedToken.get(),
  }
  const servers = structuredClone(value.servers) as any[]
  const groups = structuredClone(value.groups) as any[]
  const sharedToken = value.sharedToken as string
  if (sharedToken && !/^[0-9a-f]{64}$/.test(sharedToken)) throw new Error('统一 Token 格式无效；请在工具分组页重新生成')
  const ids = new Set<string>()
  const names = new Set<string>()
  for (const server of servers) {
    const serverName = server.serverName || server.id
    if (!namePattern.test(server.id) || !namePattern.test(serverName)
      || ids.has(server.id) || names.has(serverName)) throw new Error('MCP 服务器 ID 或名称重复/无效')
    ids.add(server.id)
    names.add(serverName)
    if (server.platformComposition === true) {
      if (!config.platformClient) throw new Error('已发布编排服务未装载')
      server.platformClient = config.platformClient
      continue
    }
    if (server.specUrl) {
      if (!config.openapi) throw new Error(`${server.id}: 业务 Runtime 仅接受 MCP 服务链接；请先在平台 MCP 管理中接入 OpenAPI，再配置发布后的 MCP URL`)
      config.openapi.validateSpecUrl(server.specUrl)
      if (server.url || server.managementUrl || server.headers?.length) throw new Error(`${server.id}: OpenAPI 与现成 MCP 连接不能混用`)
      if (server.authType === 'login') {
        if (server.loginUrl) config.openapi.validateSpecUrl(server.loginUrl)
        if (server.loginTokenPath && !server.loginTokenPath.split('.').every((part: string) => /^[A-Za-z_][\w-]*$/.test(part))) throw new Error(`${server.id}: 凭据字段路径无效`)
      } else if (server.authType === 'credential') {
        config.openapi.validateAuthHeader(server.authHeader ?? 'Authorization')
      } else if (server.authType) throw new Error(`${server.id}: 不支持的授权方式`)
      continue
    }
    if (server.url) validateUrl(server.url)
    if (server.managementUrl) validateUrl(server.managementUrl)
    if (server.enabled && !server.url) throw new Error(`${server.id}: 缺少 MCP URL`)
    const headerNames = new Set<string>()
    for (const header of server.headers ?? []) {
      const name = header.name?.toLowerCase()
      if (!headerNamePattern.test(header.name) || /[\r\n]/.test(header.value) || headerNames.has(name)) {
        throw new Error(`${server.id}: 请求 Header 无效或重复`)
      }
      headerNames.add(name)
    }
    if (server.tools.mode === 'selected' && new Set(server.tools.names).size !== server.tools.names.length) {
      throw new Error(`${server.id}: 工具名重复`)
    }
  }
  const groupIds = new Set<string>()
  for (const group of groups) {
    if (!namePattern.test(group.id) || groupIds.has(group.id)) throw new Error('MCP 分组 ID 重复/无效')
    groupIds.add(group.id)
    for (const member of group.members) {
      const selections = [member.names ?? [], member.resourceUris ?? [], member.resourceTemplates ?? []]
      if (!ids.has(member.serverId)) throw new Error(`${group.id}: 分组成员 ${member.serverId} 引用了不存在的 MCP 服务器`)
      if (!selections.some(items => items.length)) throw new Error(`${group.id}: 分组成员 ${member.serverId} 未选择工具或资源`)
      for (const [index, items] of selections.entries()) {
        const field = ['names', 'resourceUris', 'resourceTemplates'][index]
        if (items.some((item: unknown) => typeof item !== 'string' || !item)) {
          throw new Error(`${group.id}: 分组成员 ${member.serverId} 的 ${field} 包含空值或非字符串`)
        }
        if (new Set(items).size !== items.length) throw new Error(`${group.id}: 分组成员 ${member.serverId} 的 ${field} 存在重复选择`)
      }
    }
  }
  return { servers, groups, sharedToken }
}

export function snapshot(config: any) {
  const { servers, groups, sharedToken } = validatedConfiguration(config)
  return { servers: servers.map(server => {
    const expected = serverFingerprint(server)
    const groupTransport = config.platformTransportForServer?.(server)
    const platformFetch = groupTransport?.fetch ?? config.platformFetchForServer?.(server)
    let publication: Promise<any> | undefined
    const assertCurrent = () => {
      const current = config.servers.get().find((item: any) => item.id === server.id)
      if (!current || current.enabled === false || serverFingerprint(current) !== expected) throw new Error('MCP 当前连接或工具范围已变化')
    }
    return { ...server, ...(server.specUrl ? { platformOpenApi: config.openapi } : {}), ...(platformFetch ? { platformFetch } : {}), ...(groupTransport ? { platformGroup: true } : {}),
      platformToolResources: true, platformAssertCurrent: assertCurrent,
      platformMcpObserver: config.platformMcpObserver, platformMcpLocalTransport: config.platformMcpLocalTransport,
      platformRetainedTools: config.platformRetainedTools, platformAssertToolContract: config.platformAssertToolContract,
      platformPublishedCatalog: config.platformPublishedCatalog && !server.platformComposition && !server.platformSource && !groupTransport
        ? (active: any) => publication ??= config.platformPublishedCatalog(active) : undefined,
      platformRequestHeaders: config.platformExecute?.requestHeaders,
      platformExecute: config.platformExecute ? (operation: any, dispatch: (signal: AbortSignal) => Promise<any>, signal?: AbortSignal) =>
        config.platformExecute(operation, (controlledSignal: AbortSignal) => { assertCurrent(); return dispatch(controlledSignal) }, signal) : undefined }
  }), groups, sharedToken }
}

/** 平台数据仓库保存前复用与实际装载相同的配置校验。 */
export function validateConfiguration(value: { servers: any[]; groups: any[]; sharedToken: string }, openapi?: OpenApiBackend): void {
  validatedConfiguration({ readConfiguration: () => value, platformClient: {}, openapi })
}

function resolvedUrl(server: any): string | undefined {
  return server.url ? validateUrl(server.url) : undefined
}

export function serverName(server: any): string { return server.serverName || server.id }

// 与锁定 DSH mcp-client 的 publicToolName 合同一致；真实可见性另由注册表确认。
function publicToolName(name: string, rawName: string): string {
  const joined = `mcp__${name}__${rawName}`
  const normalized = joined.replace(/[^A-Za-z0-9_-]/g, '_')
  if (normalized === joined && normalized.length <= 64) return normalized
  const hash = createHash('sha256').update(`${name}\0${rawName}`).digest('hex').slice(0, 12)
  return `${normalized.slice(0, 51)}_${hash}`
}

async function serverTools(server: any): Promise<any[]> {
  const retained = await retainedServerTools(server)
  if (retained?.unavailable && retained.tools.length) return retained.tools
  try {
    const live = await liveServerTools(server)
    if (!retained?.drift.length) return live
    const affected = new Set(retained.drift)
    return [...live.filter(tool => !affected.has(tool.name)), ...retained.tools.filter((tool: any) => affected.has(tool.name))]
  } catch (error) {
    if (server.platformSignal?.aborted && server.platformSignal.reason?.name !== 'TimeoutError') throw error
    const fallback = await retainedServerTools(server, server.platformSignal?.aborted ? server.platformSignal.reason : error)
    if (fallback?.tools.length) return fallback.tools
    throw error
  }
}

async function publishedCatalog(server: any, unavailable: string[]) {
  if (!server.platformPublishedCatalog) return
  const catalog = await server.platformPublishedCatalog(server)
  if (catalog.issue) unavailable.push(`${server.id}: ${catalog.issue}`)
  return catalog
}

async function publishedTools(server: any, unavailable: string[]): Promise<any[]> {
  return (await publishedCatalog(server, unavailable))?.tools ?? serverTools(server)
}

async function retainedServerTools(server: any, error?: unknown) {
  try { return await server.platformRetainedTools?.(server, error) }
  catch { return undefined }
}

async function liveServerTools(server: any): Promise<any[]> {
  if (server.platformLocalGroup) return server.platformLocalGroup.tools(server.platformSignal, server.platformCatalogIssues)
  if (server.specUrl) {
    const source = await server.platformOpenApi.loadOpenApi(server)
    return server.platformToolResources ? source.businessTools : source.tools
  }
  const items = await traceMcpCatalog(server, selected => discover(selected, 'native:tools',
    active => withClient(active, client => listCatalog(client, 'tools', active.platformSignal, meta => {
      if (!server.platformConnection && !server.platformGroup) return
      const issues = (meta[GROUP_DISCOVERY_META_KEY] as { unavailable?: unknown })?.unavailable
      if (Array.isArray(issues)) server.platformCatalogIssues?.push(...issues.filter(isCatalogIssue))
    }))))
  return sourceCatalog(server, items)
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
  // MCP 标准字段之外的 OpenAPI 类型信息通过 _meta 传递，避免 SDK 解析时丢失。
  return items.map(item => ({ ...item, _meta: { ...item._meta, [OPENAPI_SOURCE_META_KEY]: {
    ...(item.inputSchema ? { inputSchema: item.inputSchema } : {}),
    ...(item.httpOperation ? { httpOperation: item.httpOperation } : {}),
  } } }))
}

async function callManagedTool(server: any, name: string, args: any, meta?: Record<string, unknown>): Promise<any> {
  if (server.enabled === false) throw new Error('MCP 服务器已停用')
  if (server.tools?.mode === 'selected' && !server.tools.names.includes(name)) throw new Error('工具不属于当前 MCP 范围')
  server.platformSignal?.throwIfAborted()
  await server.platformAssertToolContract?.(server.id, name)
  server.platformSignal?.throwIfAborted()
  if (server.platformLocalGroup) return server.platformLocalGroup.call(name, args, meta, server.platformSignal)
  if (server.specUrl) return server.platformOpenApi.callOpenApiTool(await server.platformOpenApi.loadOpenApi(server), name, args)
  return withClient(server, async client => {
    if (server.platformComposition || ((server.platformGroup || server.platformConnection === 'group') && fixedCompositionRequest(meta))) {
      // 组合入口以一次版本解析核对工具名和版本，避免调用前再用当前目录筛选。
      server.platformAssertCurrent?.()
      return client.callTool({ name, arguments: args, _meta: meta }, { signal: server.platformSignal,
        timeout: server.platformComposition ? 36 * 60_000 : server.platformTimeoutMs ?? 36 * 60_000 })
    }
    const tool = (await listCatalog(client, 'tools', server.platformSignal)).find((item: any) => item.name === name)
    if (!tool) throw new Error('工具不属于当前 MCP 范围')
    const dispatch = (signal?: AbortSignal) => client.callTool({ name, arguments: args, ...(meta ? { _meta: meta } : {}) }, {
      signal: signal ?? server.platformSignal, timeout: server.platformTimeoutMs ?? 60_000,
    })
    if (server.platformGroup) {
      // 平台分组的叶子派发已经完成业务授权；外层连接不代表实际来源。
      server.platformAssertCurrent?.()
      return dispatch()
    }
    return server.platformExecute ? server.platformExecute({ serverId: server.id, operationId: name,
      kind: 'write', target: resolvedUrl(server), method: 'tools/call', args,
      schemaDigest: createHash('sha256').update(JSON.stringify(tool.inputSchema)).digest('hex'),
    }, dispatch, server.platformSignal) : dispatch()
  })
}

export async function readManagedResource(server: any, uri: string, args?: Record<string, unknown>): Promise<any> {
  if (server.enabled === false) throw new Error('MCP 服务器已停用')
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

export function send(res: any, status: number, body: unknown): void {
  res.statusCode = status
  res.setHeader('content-type', 'application/json; charset=utf-8')
  res.setHeader('cache-control', 'no-store')
  res.end(JSON.stringify(body))
}

async function bodyOf(req: any): Promise<any> {
  let size = 0
  const chunks: Buffer[] = []
  for await (const chunk of req) {
    size += chunk.length
    if (size > MAX_BODY) throw new Error('请求超过 64 KiB')
    chunks.push(chunk)
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8'))
}

export type Target = { kind: 'agent'; server: any } | { kind: 'group'; group: any; servers: any[] }
export type GroupTarget = Extract<Target, { kind: 'group' }>
export type GroupVersion = 1 | 2

export const GROUP_TARGET_META_KEY = 'io.deepseek.dsh/mcp-group-target'
export const GROUP_DISCOVERY_META_KEY = 'io.deepseek.dsh/mcp-group-discovery'
function isCatalogIssue(issue: unknown): issue is string {
  return typeof issue === 'string' && /^[A-Za-z0-9_-]{1,32}: stage=(transport|initialize|catalog|specification|publication) state=[a-z_]{1,32}( observed_at=[\dT:.Z+-]{1,32})?$/.test(issue)
}
export const GROUP_TOOL_META_KEY = 'io.deepseek.dsh/mcp-group-tool'

function fixedCompositionRequest(meta?: Record<string, unknown>): boolean {
  const binding = meta?.harness as { compositionId?: unknown; versionId?: unknown } | undefined
  return typeof binding?.compositionId === 'string' && typeof binding.versionId === 'string'
}

function compositionDiscoveryServer(server: any): boolean {
  return Boolean(server.platformComposition || server.platformLocalGroup || server.platformGroup || server.platformConnection === 'group')
}

function discoveredCompositionBinding(server: any, tool: any) {
  const origin = tool?._meta?.[GROUP_TOOL_META_KEY]
  if (!server.platformComposition && !(compositionDiscoveryServer(server) && origin?.serverId === 'platform-compositions' && origin.kind === 'tool')) return
  const binding = tool?._meta?.harness
  if (!fixedCompositionRequest({ harness: binding })) return
  const { compositionId, versionId, contractDigest, expectedImplementationDigest, draft } = binding
  return { harness: { compositionId, versionId, ...(contractDigest ? { contractDigest } : {}),
    ...(expectedImplementationDigest ? { expectedImplementationDigest } : {}), ...(draft === true ? { draft } : {}) } }
}

/** 与既有业务 MCP 桥使用同一身份合同，凭据轮换不改变目标摘要。 */
export function groupTargetDigest(target: GroupTarget, version: GroupVersion = 1): string {
  if (version === 2 && new Set(target.group.members.map((member: any) => member.serverId)).size !== target.group.members.length) {
    throw new Error('MCP v2 分组服务 ID 重复')
  }
  const members = target.group.members.map((member: any) => {
    const server = target.servers.find(item => item.id === member.serverId)
    let endpoint = server?.platformSource?.endpoint || server?.specUrl || server?.url || ''
    if (endpoint) {
      const url = new URL(endpoint); url.username = ''; url.password = ''
      for (const key of [...url.searchParams.keys()]) if (/token|secret|password|credential|authorization|api[-_]?key/i.test(key)) url.searchParams.delete(key)
      url.searchParams.sort(); endpoint = url.href
    }
    if (version === 2) return { serverId: member.serverId, enabled: server?.enabled,
      kind: server?.platformSource?.kind || (server?.specUrl ? 'openapi' : 'mcp'), tools: server?.tools,
      names: [...member.names].sort(), resourceUris: [...(member.resourceUris ?? [])].map(resourceAddressIdentity).sort(),
      resourceTemplates: [...(member.resourceTemplates ?? [])].map(resourceAddressIdentity).sort() }
    // v1 保持原有字段、排序与序列化次序，旧绑定按原合同核对。
    return { serverId: member.serverId, serverName: server && serverName(server), enabled: server?.enabled,
      kind: server?.platformSource?.kind || (server?.specUrl ? 'openapi' : 'mcp'), endpoint, names: [...member.names].sort(),
      resourceUris: [...(member.resourceUris ?? [])].sort(), resourceTemplates: [...(member.resourceTemplates ?? [])].sort() }
  }).sort((a: any, b: any) => a.serverId.localeCompare(b.serverId))
  return createHash('sha256').update(JSON.stringify(version === 1 ? { id: target.group.id, members }
    : { id: target.group.id, version, naming: 'group-boundary-v1', members })).digest('hex')
}

function v2ToolName(serverId: string, rawName: string): string {
  return `${serverId.replaceAll('_', '_0')}__${rawName}`
}

function resourceToolName(serverId: string, kind: 'r' | 't', item: any): string {
  const type = kind === 'r' ? 'resource' : 'template'
  const uri = kind === 'r' ? item.uri : item.uriTemplate
  const label = String(item.name || type).replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 32)
  const hash = createHash('sha256').update(`${kind}\0${uri}`).digest('hex').slice(0, 12)
  return v2ToolName(serverId, `${type}_${label}_${hash}`)
}

function discoveryMetadata(server: any, kind: 'tools' | 'r' | 't', items: any[], groups: string[] = []): any[] {
  return items.map(item => ({ ...item, groupToolName: item.name,
    groupPublicNames: Object.fromEntries(groups.map(id => [id, publicToolName(id, item.name)])) }))
}

const groupResourceBindings = new Map<string, { digest: string; resources: any[] }>()

/** 发布名只属于分组；来源身份保存在映射和元数据中，不从公开名称反向拆解。 */
async function groupToolBindings(target: GroupTarget, signal?: AbortSignal, unavailable: string[] = [], requestedName?: string): Promise<any[]> {
  const digest = createHash('sha256').update(JSON.stringify([groupTargetDigest(target, 2), target.group.members,
    target.servers.map(server => [server.id, server.specUrl, server.url, server.platformSource?.endpoint])])).digest('hex')
  const cached = groupResourceBindings.get(target.group.id)
  const localCatalog = target.servers.some(server => server.platformPublishedCatalog)
  const previous = !localCatalog && cached?.digest === digest ? cached : undefined
  // 调用只刷新其来源；其他已选名称仍占位，冲突判断不依赖对方在线。
  const requestedServers = requestedName === undefined ? undefined : new Set<string>([
    ...target.group.members.filter(member => member.names.some(name => name === requestedName || v2ToolName(member.serverId, name) === requestedName)).map(member => member.serverId),
    ...(previous?.resources.filter(resource => resource.item.name === requestedName
      || resourceToolName(resource.server.id, resource.kind, resource.item) === requestedName).map(resource => resource.server.id) ?? []),
  ])
  const catalogs = Promise.all(target.group.members.map(async (member: any) => {
    const server = target.servers.find(item => item.id === member.serverId && item.enabled)
    if (!server) return []
    if (server.draftBindingError) unavailable.push(`${server.id}: stage=discovery operation=draft-binding state=unavailable; ${server.draftBindingError}`)
    const selected = member.names.filter((name: string) => server.tools?.mode !== 'selected' || server.tools.names.includes(name))
    let tools: any[] = []
    if (selected.length && (!requestedServers || requestedServers.has(server.id) || server.platformPublishedCatalog)) try {
      tools = await publishedTools({ ...server, platformSignal: signal ?? server.platformSignal }, unavailable)
    }
    catch (error) { if (signal?.aborted) throw error; unavailable.push(server.id) }
    // 暂时离线或失效的已选名称仍占用身份，防止同名工具悄然换成其他来源。
    return selected.flatMap((name: string) => {
      const matches = tools.filter(tool => tool.name === name)
      return (matches.length ? matches : [undefined]).map(tool => ({ server, sourceName: name, tool,
        name, kind: 'tool', aliases: [v2ToolName(server.id, name)] }))
    })
  }))
  const scopedResources = previous && requestedServers?.size
  const resourceIssues: string[] = []
  // 混合目录中的资源发现可以降级，为已发布工具进入首轮会话留出时间。
  const limitResourceDiscovery = requestedName === undefined && target.group.members.some(member => member.names.length)
  // DSH 可沿用已发现的工具目录；网关冷启动时先重建资源名称映射，核对冲突后才调用。
  const [toolCatalogs, resources] = await Promise.all([catalogs, resourceToolsFor(scopedResources ? { ...target,
    group: { ...target.group, members: target.group.members.filter(member => requestedServers.has(member.serverId)) } } : target,
  signal, resourceIssues, limitResourceDiscovery)])
  const bindings = toolCatalogs.flat()
  unavailable.push(...resourceIssues)
  const resourceDiscoveryFailed = target.group.members.some(member => resourceIssues.includes(member.serverId))
  if (!previous && requestedName !== undefined && resourceDiscoveryFailed) {
    throw new Error('MCP 分组资源名称尚未发现：来源资源目录读取失败，本次未调用工具')
  }
  // 保留已发现的资源身份，短暂离线不能把它的名称交给另一个来源。
  if (previous) for (const resource of previous.resources) {
    if (!resources.some(item => item.uri === resource.uri)) resources.push({ ...resource, tool: undefined })
  }
  if (!localCatalog && !scopedResources) groupResourceBindings.set(target.group.id, { digest, resources })
  for (const resource of resources) {
    const { server, kind, item, tool } = resource
    const equivalent = (server.specUrl || server.platformSource?.kind === 'openapi') && bindings.find(binding => binding.server.id === server.id && binding.sourceName === item.name
      && (binding.tool?.httpOperation?.method === item.httpOperation?.method && binding.tool?.httpOperation?.path === item.httpOperation?.path))
    const alias = resourceToolName(server.id, kind, item)
    if (equivalent) {
      equivalent.aliases.push(alias)
      equivalent.aliasResources = { ...equivalent.aliasResources, [alias]: { ...resource, kind: kind === 'r' ? 'resource' : 'template' } }
      continue
    }
    bindings.push({ ...resource, name: item.name, sourceName: item.name, kind: kind === 'r' ? 'resource' : 'template', aliases: [alias] })
  }
  const counts = new Map<string, any[]>()
  for (const binding of bindings) {
    const matches = counts.get(binding.name) ?? []
    matches.push(binding); counts.set(binding.name, matches)
  }
  for (const [name, matches] of counts) {
    const aliases = bindings.filter(binding => binding.name !== name && binding.aliases.includes(name))
    if (matches.length + aliases.length < 2) continue
    unavailable.push(`工具名冲突：${name}（${[...matches, ...aliases].map(item => `${item.server.id}/${item.kind}/${item.sourceName}`).join('、')}）；请调整分组选择`)
    for (const binding of matches) binding.conflict = true
  }
  for (const binding of bindings) if (binding.tool) {
    const sourceUri = binding.item && (binding.item.uri ?? binding.item.uriTemplate)
    binding.tool = { ...binding.tool, name: binding.name, _meta: { ...binding.tool._meta, [GROUP_TOOL_META_KEY]: {
      serverId: binding.server.id, kind: binding.kind, sourceName: binding.sourceName, ...(sourceUri ? { sourceUri } : {}) } } }
  }
  return bindings
}

export async function toolsFor(target: Target, version: GroupVersion = 1, signal?: AbortSignal, unavailable: string[] = []): Promise<any[]> {
  if (target.kind === 'agent') {
    const tools = await publishedTools({ ...target.server, platformSignal: signal ?? target.server.platformSignal }, unavailable)
    return tools.filter((tool: any) => !target.server.tools || target.server.tools.mode === 'all'
      || target.server.tools.names.includes(tool.name))
  }
  if (version === 2) return (await groupToolBindings(target, signal, unavailable))
    .filter(binding => !binding.conflict && binding.tool).map(binding => binding.tool)
  const result: any[] = []
  const catalogs = await Promise.all(target.group.members.filter(member => member.names.length).map(async member => {
    const server = target.servers.find(item => item.id === member.serverId && item.enabled)
    if (!server) return { member, server, tools: [] as any[] }
    const tools = await publishedTools({ ...server, platformSignal: signal ?? server.platformSignal }, unavailable)
    return { member, server, tools }
  }))
  for (const { member, server, tools } of catalogs) {
    for (const tool of tools) {
      if (member.names.includes(tool.name)) {
        const name = `mcp__${serverName(server)}__${tool.name}`
        result.push({ ...tool, name, _meta: { ...tool._meta,
          [GROUP_TOOL_META_KEY]: { serverId: server.id, kind: 'tool', sourceName: tool.name } } })
      }
    }
  }
  return result
}

function toolOwner(target: Target, name: string, version: GroupVersion = 1): { server: any; rawName: string } | undefined {
  if (target.kind === 'agent') {
    if (target.server.tools.mode === 'selected' && !target.server.tools.names.includes(name)) return
    return { server: target.server, rawName: name }
  }
  for (const member of target.group.members) {
    const server = target.servers.find(item => item.id === member.serverId && item.enabled)
    if (!server) continue
    const prefix = version === 1 ? `mcp__${serverName(server)}__` : `${server.id.replaceAll('_', '_0')}__`
    if (name.startsWith(prefix) && member.names.includes(name.slice(prefix.length))) {
      if (version === 2 && server.tools?.mode === 'selected' && !server.tools.names.includes(name.slice(prefix.length))) continue
      return { server, rawName: name.slice(prefix.length) }
    }
  }
}

function groupResourceUri(groupId: string, serverId: string, kind: 'r' | 't', sourceUri: string): string {
  return `mcp-group:/${groupId}/${serverId}/${kind}/${Buffer.from(sourceUri, 'utf8').toString('base64url')}`
}

function sourceTemplate(value: string): { template: any; variableNames: string[]; requiredNames: string[] } {
  const expressions = value.match(/\{[^{}]*\}/g) ?? []
  if (!expressions.length || value.replace(/\{[^{}]*\}/g, '').includes('{') || value.replace(/\{[^{}]*\}/g, '').includes('}')
    || expressions.some(expression => !/^\{[+#./?&]?[A-Za-z0-9_.-]+(?:,[A-Za-z0-9_.-]+)*\}$/.test(expression))) {
    throw new Error('不支持的 Resource URI 模板')
  }
  const template = new UriTemplate(value)
  const variableNames = template.variableNames as string[]
  if (new Set(variableNames).size !== variableNames.length) throw new Error('Resource URI 模板变量重复')
  const requiredNames = expressions.filter(expression => !['?', '&'].includes(expression[1]))
    .flatMap(expression => expression.slice(1, -1).replace(/^[+#./]/, '').split(','))
  return { template, variableNames, requiredNames }
}

export async function resourceCatalog(server: any, kind: 'r' | 't', unavailable?: string[]): Promise<any[]> {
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

async function discoverServer(server: any, groups: string[] = []): Promise<any> {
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

function openApiTemplateBindings(server: any, selected: string[], source: any, unavailable: string[]) {
  const catalog = source.resourceTemplates
  const candidates = new Set<string>(catalog.map(item => item.uriTemplate))
  const bindings = new Map<string, { sourceUri: string; item: any; exact: boolean; omittedQueryNames?: string[] }[]>()
  for (const saved of selected) {
    const exact = resolveGroupResourceAddress(server, saved, candidates)
    const drift = exact ? null : inspectOpenApiTemplate(saved, catalog)
    const compatible = drift?.state === 'compatible' ? drift : null
    if (!exact && !compatible) {
      unavailable.push(`${server.id}: ${saved}（已选资源当前不可用）`)
      continue
    }
    const current = compatible ? compatible.item.uriTemplate : exact!
    const matches = catalog.filter(item => item.uriTemplate === current)
    if (matches.length !== 1) {
      unavailable.push(`${server.id}: ${saved}（来源资源模板重复）`)
      continue
    }
    const item = matches[0]
    const sourceUri = compatible ? compatible.publishedUri : current
    const entries = bindings.get(current) ?? []
    if (!entries.some(entry => entry.sourceUri === sourceUri)) {
      const required = compatible && item.inputSchema.required?.filter(name => compatible.names.includes(name))
      entries.push({ sourceUri, exact: Boolean(exact), omittedQueryNames: compatible?.added.map(parameter => parameter.name), item: !compatible ? item : {
        ...item, uriTemplate: sourceUri,
        inputSchema: {
          ...item.inputSchema,
          properties: Object.fromEntries(compatible.names.map(name => [name, item.inputSchema.properties[name]])),
          required: required?.length ? required : undefined,
        },
      } })
    }
    bindings.set(current, entries)
  }
  return [...bindings].flatMap(([current, entries]) => {
    const preferred = entries.length === 1 ? entries[0] : entries.find(entry => entry.exact)
    if (entries.length > 1) unavailable.push(`${server.id}: ${current}（多个已选模板指向同一资源）`)
    return preferred ? [{ ...preferred, source, current }] : []
  })
}

async function selectedResources(target: GroupTarget, kind: 'r' | 't', signal?: AbortSignal, unavailable: string[] = [],
  discoverySignal = signal, execution = false): Promise<any[]> {
  const result: any[] = []
  const uris = new Set<string>()
  const catalogs = await Promise.all(target.group.members.map(async member => {
    const selected = kind === 'r' ? member.resourceUris ?? [] : member.resourceTemplates ?? []
    const server = target.servers.find(item => item.id === member.serverId && item.enabled)
    if (!server || !selected.length) return { member, server, selected, catalog: [] as any[] }
    let catalog: any[]
    try {
      const active = { ...server, platformSignal: discoverySignal ?? server.platformSignal }
      if (kind === 't' && server.specUrl && !server.platformSource) {
        const published = !execution && await publishedCatalog(active, unavailable)
        const source = published || await server.platformOpenApi.loadOpenApi(active)
        if (published && !published.resourceTemplates.length) return { server, selected: [], catalog: [] }
        return { server, selected, catalog: source.resourceTemplates, source }
      }
      catalog = await resourceCatalog(active, kind, execution ? undefined : unavailable)
      if (!execution && active.platformPublishedCatalog && !catalog.length) return { server, selected: [], catalog }
    }
    catch (error) {
      if (execution || signal?.aborted) throw error
      return { member, server, selected, catalog: [] as any[], failed: true }
    }
    return { member, server, selected, catalog }
  }))
  for (const { server, selected, catalog, failed, source } of catalogs) {
    if (!server) continue
    if (failed) unavailable.push(server.id)
    const candidates = new Set<string>(catalog.map(item => kind === 'r' ? item.uri : item.uriTemplate))
    const resolved = new Set<string>()
    if (!source) for (const uri of selected) {
      const current = resolveGroupResourceAddress(server, uri, candidates)
      if (current) resolved.add(current)
      else unavailable.push(`${server.id}: ${uri}（已选资源当前不可用）`)
    }
    const entries = source ? openApiTemplateBindings(server, selected, source, unavailable)
      : catalog.map(item => ({ item, source: undefined, current: undefined, exact: true }))
    for (const entry of entries) {
      const { item, current } = entry
      const sourceUri = kind === 'r' ? item.uri : item.uriTemplate
      if (!source && !resolved.has(sourceUri)) continue
      const identity = resourceAddressIdentity(sourceUri)
      const stable = isOpenApiResourceSource(server) && (!entry.exact || resolveGroupResourceAddress(server, identity, candidates) === sourceUri)
      const uri = groupResourceUri(target.group.id, server.id, kind, stable ? identity : sourceUri)
      if (uris.has(uri)) throw new Error('MCP 分组 Resource URI 重复')
      uris.add(uri)
      let parsed: ReturnType<typeof sourceTemplate> | undefined
      if (kind === 't') {
        try { parsed = sourceTemplate(sourceUri) }
        catch { unavailable.push(`${server.id}: ${sourceUri}（不支持的资源模板）`); continue }
      }
      result.push({ server, kind, item, uri, parsed, source, current, omittedQueryNames: 'omittedQueryNames' in entry ? entry.omittedQueryNames : undefined })
    }
  }
  return result
}

export async function resourcesFor(target: GroupTarget, kind: 'r' | 't', signal?: AbortSignal, unavailable: string[] = []): Promise<any[]> {
  return (await selectedResources(target, kind, signal, unavailable)).map(({ item, uri, parsed }) => kind === 'r'
    ? { ...item, uri } : { ...item, uriTemplate: `${uri}{?${parsed.variableNames.join(',')}}` })
}

async function resourceToolsFor(target: GroupTarget, signal?: AbortSignal, unavailable: string[] = [], limited = false): Promise<any[]> {
  const discoverySignal = limited ? AbortSignal.any([...(signal ? [signal] : []), AbortSignal.timeout(2500)]) : signal
  const selected = (await Promise.all((['r', 't'] as const).map(kind => selectedResources(target, kind, signal, unavailable, discoverySignal)))).flat()
  return selected.map(binding => {
    const { server, kind, item, parsed } = binding
    const inputSchema = kind === 'r' ? { type: 'object', properties: {}, additionalProperties: false }
      : item.inputSchema ?? { type: 'object', properties: Object.fromEntries(parsed.variableNames.map((name: string) =>
        [name, { oneOf: [{ type: 'string' }, { type: 'array', items: { type: 'string' } }] }])),
        required: parsed.requiredNames, additionalProperties: false }
    return { ...binding, tool: { name: item.name,
      ...(item.title ? { title: item.title } : {}), description: [item.description || item.title || item.name,
        `读取资源：${kind === 'r' ? item.uri : item.uriTemplate}`].filter(Boolean).join('\n'), inputSchema,
      annotations: { readOnlyHint: true } } }
  })
}

export async function callSelectedTool(target: Target, version: GroupVersion, name: string, args: any, meta?: Record<string, unknown>, signal?: AbortSignal,
  assertCurrent?: () => void): Promise<any> {
  const fixed = fixedCompositionRequest(meta)
  let owner = target.kind === 'group' && version === 2 ? undefined : toolOwner(target, name, version)
  if (target.kind === 'group' && version === 2) {
    const unavailable: string[] = []
    const bindings = await groupToolBindings(target, signal, unavailable, name)
    const matches = bindings.filter(binding => binding.name === name || binding.aliases.includes(name))
    if (matches.length > 1 || matches.some(binding => binding.conflict)) throw new Error('MCP 分组工具名冲突，请调整分组选择并重新发现')
    const binding = matches[0]?.aliasResources?.[name] ?? matches[0]
    if (!binding || (!binding.tool && !(binding.kind === 'tool' && binding.server.platformComposition))) {
      const unavailableSource = binding && unavailable.find(issue => isCatalogIssue(issue) && issue.startsWith(`${binding.server.id}: `))
      if (unavailableSource) throw new Error(`MCP 来源目录暂不可用（${unavailableSource}，本次未发起上游操作）`)
      throw new Error('工具不属于当前 MCP 范围或来源当前不可用')
    }
    if (fixed && binding.kind !== 'tool') throw new Error('固定组合工具不属于当前 MCP 来源')
    owner = { server: binding.server, rawName: binding.sourceName }
    if (binding.kind !== 'tool') {
      const { tool, uri, parsed, server } = binding
      const violations = validateJsonSchemaValue(tool.inputSchema, args, '')
      if (violations.length) throw new Error(`资源工具参数无效：${violations.join('; ')}`)
      const query = Object.entries(args).map(([key, value]) => `${key}=${(Array.isArray(value) ? value : [value]).map(item => encodeURIComponent(String(item))).join(',')}`).join('&')
      const response = binding.source?.operations ? await readBoundOpenApiTemplate(binding, uri, args, assertCurrent)
        : await readGroupResource(target, parsed && query && !server.specUrl ? `${uri}?${query}` : uri, signal, assertCurrent,
          server.specUrl ? args : undefined)
      // DSH 将嵌入资源显示为占位符；正文通过 text 交给模型，原始内容保留在 structuredContent。
      return { content: response.contents.map((item: any) => ({ type: 'text', text: typeof item.text === 'string' ? item.text
        : `资源 ${item.uri} 返回二进制内容（${item.mimeType || '未知类型'}），请通过资源读取接口获取。` })),
        structuredContent: response }
    }
  }
  if (!owner) throw new Error('工具不属于当前 MCP 范围')
  if (fixed && target.kind === 'group' && !owner.server.platformComposition) throw new Error('固定组合工具不属于当前 MCP 来源')
  assertCurrent?.()
  return callManagedTool({ ...owner.server, platformSignal: signal ?? owner.server.platformSignal }, owner.rawName, args, meta)
}

function parseProxyResourceUri(uri: string): { groupId: string; serverId: string; kind: 'r' | 't'; sourceUri: string; query?: string } {
  const match = /^mcp-group:\/([A-Za-z0-9_-]{1,32})\/([A-Za-z0-9_-]{1,32})\/([rt])\/([A-Za-z0-9_-]+)(?:\?([^#]*))?$/.exec(uri)
  if (!match || match[3] === 'r' && match[5] !== undefined) throw new Error('Resource URI 不属于当前 MCP 分组')
  const encoded = match[4], decoded = Buffer.from(encoded, 'base64url')
  if (decoded.toString('base64url') !== encoded) throw new Error('Resource URI 编码无效')
  const sourceUri = new TextDecoder('utf-8', { fatal: true }).decode(decoded)
  if (!sourceUri) throw new Error('Resource URI 编码无效')
  return { groupId: match[1], serverId: match[2], kind: match[3] as 'r' | 't', sourceUri, query: match[5] }
}

function templateValues(query: string | undefined, variableNames: string[]): Record<string, string | string[]> {
  const result: Record<string, string | string[]> = Object.create(null)
  if (query === undefined || !query) return result
  for (const pair of query.split('&')) {
    const match = /^([A-Za-z0-9_.-]+)=(.*)$/.exec(pair)
    if (!match || !variableNames.includes(match[1]) || Object.hasOwn(result, match[1]) || /%(?![0-9A-Fa-f]{2})|\+/.test(match[2])) {
      throw new Error('Resource URI 模板参数无效或重复')
    }
    try {
      result[match[1]] = match[2].includes(',')
        ? match[2].split(',').map(value => decodeURIComponent(value)) : decodeURIComponent(match[2])
    } catch { throw new Error('Resource URI 模板参数编码无效') }
  }
  return result
}

async function readBoundOpenApiTemplate(binding: any, uri: string, args: Record<string, unknown>, assertCurrent?: () => void,
  uriArguments = false) {
  assertCurrent?.()
  binding.server.platformAssertCurrent?.()
  const response = await binding.server.platformOpenApi.readOpenApiResource(binding.source, binding.current, args,
    { omittedQueryNames: binding.omittedQueryNames, uriArguments })
  return { ...response, contents: response.contents?.map((item: any) => ({ ...item, uri })) ?? [] }
}

export async function readGroupResource(target: GroupTarget, uri: string, signal?: AbortSignal, assertCurrent?: () => void,
  args?: Record<string, unknown>): Promise<any> {
  const proxy = parseProxyResourceUri(uri)
  const member = target.group.members.find((item: any) => item.serverId === proxy.serverId)
  const selected = proxy.kind === 'r' ? member?.resourceUris ?? [] : member?.resourceTemplates ?? []
  const server = target.servers.find(item => item.id === proxy.serverId && item.enabled)
  if (proxy.groupId !== target.group.id || !server || !selected.length) throw new Error('Resource URI 不属于当前 MCP 分组')
  if (proxy.kind === 't' && server.specUrl && !server.platformSource) {
    const bindings = await selectedResources({ ...target, group: { ...target.group, members: [member] } }, 't', signal, [], signal, true)
    const published = new Set<string>(bindings.map(binding => binding.item.uriTemplate))
    const matched = resolveGroupResourceAddress(server, proxy.sourceUri, published)
    const binding = bindings.find(binding => binding.item.uriTemplate === matched)
    if (!binding) throw new Error('Resource URI 不属于当前 MCP 分组或已不可用')
    if (args !== undefined) {
      const violations = validateJsonSchemaValue(binding.item.inputSchema, args, '')
      if (violations.length) throw new Error(`资源工具参数已变化：${violations.join('; ')}`)
      return readBoundOpenApiTemplate(binding, uri, args, assertCurrent)
    }
    const values = templateValues(proxy.query, binding.parsed.variableNames)
    if (binding.parsed.requiredNames.some((name: string) => !Object.hasOwn(values, name))) throw new Error('Resource URI 模板缺少路径参数')
    const wireValues = Object.fromEntries(Object.entries(values)
      .map(([name, value]) => [name, Array.isArray(value) ? value.join(',') : value]))
    return readBoundOpenApiTemplate(binding, uri, wireValues, assertCurrent, true)
  }
  const catalog = await resourceCatalog({ ...server, platformSignal: signal ?? server.platformSignal }, proxy.kind)
  const candidates = new Set<string>(catalog.map(item => proxy.kind === 'r' ? item.uri : item.uriTemplate))
  const currentUri = resolveGroupResourceAddress(server, proxy.sourceUri, candidates)
  if (!currentUri || !selected.some(value => resolveGroupResourceAddress(server, value, candidates) === currentUri)) {
    throw new Error('Resource URI 不属于当前 MCP 分组或已不可用')
  }
  const sources = catalog.filter(item =>
    (proxy.kind === 'r' ? item.uri : item.uriTemplate) === currentUri)
  if (sources.length !== 1) throw new Error(sources.length ? '来源 Resource URI 重复' : '已选 Resource 在来源中不可用')
  let upstreamUri = currentUri
  if (proxy.kind === 't' && args === undefined) {
    const { template, variableNames, requiredNames } = sourceTemplate(currentUri)
    const values = templateValues(proxy.query, variableNames)
    if (requiredNames.some(name => !Object.hasOwn(values, name))) throw new Error('Resource URI 模板缺少路径参数')
    upstreamUri = template.expand(values)
  }
  assertCurrent?.()
  server.platformAssertCurrent?.()
  const response = await readManagedResource({ ...server, platformSignal: signal ?? server.platformSignal }, upstreamUri, args)
  return { ...response, contents: response.contents?.map((item: any) => ({ ...item, uri })) ?? [] }
}

export function assertGroupTarget(target: GroupTarget, currentTarget: (() => Target | undefined) | undefined,
  version: GroupVersion, request?: any): void {
  const digest = groupTargetDigest(target, version)
  const expected = request?.params?._meta?.[GROUP_TARGET_META_KEY]?.digest
  const current = currentTarget?.()
  if (expected !== undefined && expected !== digest || currentTarget && (!current || current.kind !== 'group'
    || groupTargetDigest(current, version) !== digest)) throw new Error('MCP 分组目标已变化')
}

async function upstream(server: any, method: string, path: string, data?: unknown): Promise<any> {
  if (!server.managementUrl) throw new Error(`${server.id}: 未设置 OpenAPI 管理地址`)
  const root = validateUrl(server.managementUrl)
  const target = new URL(path, root.endsWith('/') ? root : `${root}/`)
  const dispatch = (signal?: AbortSignal) => (server.platformFetch ?? fetch)(target, {
    method,
    headers: data === undefined ? {} : { 'content-type': 'application/json' },
    body: data === undefined ? undefined : JSON.stringify(data),
    signal: signal ?? server.platformSignal ?? AbortSignal.timeout(20_000),
    redirect: 'error',
  })
  const response = server.platformExecute && path.endsWith('/invoke')
    ? await server.platformExecute({ serverId: server.id, operationId: path.split('/').at(-2),
      kind: 'write', target: target.href, method, args: data }, dispatch, server.platformSignal)
    : await dispatch()
  if (Number(response.headers.get('content-length')) > MAX_RESPONSE) throw new Error('上游响应超过 1 MiB')
  const text = await response.text()
  if (Buffer.byteLength(text) > MAX_RESPONSE) throw new Error('上游响应超过 1 MiB')
  let parsed: any
  try { parsed = text ? JSON.parse(text) : {} } catch { throw new Error('上游返回非 JSON') }
  if (!response.ok) throw new Error(`上游 HTTP ${response.status}: ${JSON.stringify(parsed).slice(0, 500)}`)
  return parsed
}

async function manage(server: any, request: any): Promise<any> {
  assertConnectionReady(server)
  const { action, sourceId, toolName } = request
  const source = typeof sourceId === 'string' && /^[0-9a-fA-F-]{36}$/.test(sourceId) ? sourceId : undefined
  const tool = typeof toolName === 'string' && /^[A-Za-z0-9_.-]{1,160}$/.test(toolName) ? toolName : undefined
  const prefix = '/api/v1/mcp-resources'
  if (action === 'sources') return upstream(server, 'GET', prefix)
  if (action === 'create' && typeof request.name === 'string' && typeof request.specUrl === 'string') {
    return upstream(server, 'POST', prefix, { name: request.name, spec_url: validateUrl(request.specUrl) })
  }
  if (!source) throw new Error('OpenAPI 来源 ID 无效')
  if (action === 'refresh') return upstream(server, 'POST', `${prefix}/${source}/refresh`)
  if (action === 'toggle' && typeof request.enabled === 'boolean') {
    return upstream(server, 'PATCH', `${prefix}/${source}`, { enabled: request.enabled })
  }
  if (action === 'components') return upstream(server, 'GET', `${prefix}/${source}/components`)
  if (action === 'logs') return upstream(server, 'GET', `${prefix}/${source}/logs`)
  if ((action === 'preview' || action === 'invoke') && tool) {
    return upstream(server, 'POST', `${prefix}/${source}/tools/${tool}/${action}`, { arguments: request.arguments ?? {} })
  }
  throw new Error('不支持的 OpenAPI 管理操作')
}

export type GroupTransportRegistration = (ctx: any, config: any,
  currentGroup: (id: string, current?: ReturnType<typeof validatedConfiguration>) => GroupTarget | undefined) => void

type MountedServers = Map<string, { scope: any; signature: string }>

function transientDiscoveryFailure(error: unknown): boolean {
  const visited = new Set<unknown>()
  for (let cause: any = error; cause && !visited.has(cause); cause = cause.cause) {
    visited.add(cause)
    if (cause.name === 'TimeoutError' || [408, 502, 503, 504].includes(cause.status)
      || /^(?:TIMEOUT|ETIMEDOUT|ECONNRESET|ECONNREFUSED|EPIPE|UND_ERR_(?:CONNECT_TIMEOUT|HEADERS_TIMEOUT|BODY_TIMEOUT|SOCKET))$/.test(cause.code)) return true
  }
  return false
}

async function discoverMountedTools(server: any, lifetime: AbortSignal, issues: string[] = []) {
  const signal = server.platformSignal ? AbortSignal.any([lifetime, server.platformSignal]) : lifetime
  const timeoutMs = Number.isSafeInteger(server.platformTimeoutMs) && server.platformTimeoutMs > 0
    ? Math.min(server.platformTimeoutMs, 10_000) : 10_000
  const discover = async (timeout: AbortSignal) => {
    signal.throwIfAborted()
    server.platformAssertCurrent?.()
    const tools = await publishedTools({ ...server, platformSignal: AbortSignal.any([signal, timeout]), platformCatalogIssues: issues }, issues)
    signal.throwIfAborted()
    server.platformAssertCurrent?.()
    return tools
  }
  const timeout = AbortSignal.timeout(timeoutMs)
  try { return await discover(timeout) }
  catch (error) {
    signal.throwIfAborted()
    if (!timeout.aborted && !transientDiscoveryFailure(error)) throw error
    // 同一角色范围内仅重试失败的目录，保留原来的已授权来源和工具选择。
    await delay(250, undefined, { signal })
    return discover(AbortSignal.timeout(Math.min(timeoutMs, 4000)))
  }
}

async function disposeMountedServers(servers: MountedServers) {
  const mounted = [...servers.values()]
  servers.clear()
  await Promise.all(mounted.map(item => item.scope.dispose()))
}

export function apply(ctx: any, config: any, registerTransport?: GroupTransportRegistration): void {
  const errorResponse = config.errorResponse ?? ((error: unknown) => ({ error: error instanceof Error ? error.message : String(error) }))
  const publicPath = (path: string) => ctx.webServer.publicPath?.(path) ?? path
  const withToolContext = (execution: any, task: () => Promise<any>) => config.withToolContext ? config.withToolContext(execution, task) : task()
  const mounted = new Map<object, { version: string; ready: Promise<MountedServers>; users: number;
    controller: AbortController; unavailable: Set<string>; compositionReady?: Promise<void>; retry?: Promise<void> }>()
  const registeredTools = new Map<string, number>()
  const registeredResourceServers = new Map<string, number>()
  const warn = (message: string, error: unknown) => {
    const reasons: string[] = []
    const seen = new Set<unknown>()
    for (let cause: any = error; cause && !seen.has(cause); cause = cause.cause) {
      seen.add(cause)
      const reason = cause instanceof Error ? `${(cause as any).code ? `${(cause as any).code}: ` : ''}${cause.message}` : String(cause)
      if (!reasons.includes(reason)) reasons.push(reason)
    }
    ctx.logger?.warn(`${message}：${reasons.join('；')}；智能体继续运行，修复后可在 MCP 管理重试`)
  }
  const currentGroup = (id: string, current = snapshot(config)): Extract<Target, { kind: 'group' }> | undefined => {
    const group = current.groups.find(item => item.id === id)
    return group ? { kind: 'group', group, servers: current.servers } : undefined
  }
  const selectedServers = (servers: any[]) => (config.mountServers ? config.mountServers(servers) : servers).map((server: any) => {
    if (!server.localGroup) return server
    const run = async (operation: (target: GroupTarget, assertTarget: () => void) => Promise<any>, meta?: Record<string, unknown>) => {
      const target = currentGroup(server.id)
      if (!target) throw new Error('MCP 分组已移除')
      const assertTarget = () => assertGroupTarget(target, () => currentGroup(server.id), 2, { params: { _meta: meta } })
      assertTarget()
      const result = await operation(target, assertTarget)
      assertTarget()
      return result
    }
    return { ...server, platformLocalGroup: {
      tools: (signal?: AbortSignal, issues?: string[]) => run(target => toolsFor(target, 2, signal, issues)),
      call: (name: string, args: any, meta?: Record<string, unknown>, signal?: AbortSignal) =>
        run((target, assertTarget) => callSelectedTool(target, 2, name, args, meta, signal, assertTarget), meta),
      resources: (kind: 'r' | 't', signal?: AbortSignal) => run(target => resourcesFor(target, kind, signal)),
      read: (uri: string, signal?: AbortSignal) => run((target, assertTarget) => readGroupResource(target, uri, signal, assertTarget)),
    } }
  })
  const groupConnection = (id: string) => {
    if (currentGroup(id)) {
      if (!registerTransport) throw new Error('本地 MCP 分组没有发布地址，请配置平台发布的 MCP URL')
      const server = { id, enabled: true,
        url: config.groupUrl ? config.groupUrl(id) : new URL(publicPath(`/mcp/groups/${id}/v2`), ctx.webServer.getOrigin()).href,
        headers: [{ name: 'Authorization', value: `Bearer ${config.sharedToken.get()}` }], tools: { mode: 'all', names: [] } }
      return { ...server, platformFetch: config.platformFetchForServer?.(server) }
    }
    const server = snapshot(config).servers.find(item => item.id === id && item.enabled !== false)
    if (!server?.url) throw new Error('MCP 分组或远端连接不存在')
    return server
  }
  ctx.provide('mcpSessionManager', {
    groupUrl: (id: string) => config.businessGroupUrl ? config.businessGroupUrl(id) : groupConnection(id).url,
    groupFetch: (id: string, sessionId?: string) => config.businessGroupFetch ? config.businessGroupFetch(id, sessionId)
      : async (input: any, init: any = {}) => {
        const server = groupConnection(id)
        if (new URL(input instanceof Request ? input.url : String(input)).href !== new URL(server.url).href) throw new Error('MCP 当前连接地址已变化')
        const headers = new Headers(input instanceof Request ? input.headers : undefined)
        new Headers(init.headers).forEach((value, name) => headers.set(name, value))
        for (const header of server.headers ?? []) headers.set(header.name, header.value)
        return (server.platformFetch ?? fetch)(input, { ...init, headers })
      },
    currentGroup(id: string, version: GroupVersion = 1) {
      try {
        const target = currentGroup(id)
        return target ? { id, version, token: config.sharedToken.get(), targetDigest: groupTargetDigest(target, version) } : undefined
      } catch (error) { warn(`MCP 分组 ${id} 当前不可用`, error); return undefined }
    }, resolveTool(serverId: string, rawName: string) {
      try {
        const server = snapshot(config).servers.find(item => item.id === serverId && item.enabled !== false)
        if (!server || server.tools?.mode === 'selected' && !server.tools.names.includes(rawName)) return undefined
        const name = publicToolName(serverName(server), rawName)
        return (registeredTools.get(`${serverId}\0${name}`) ?? 0) > 0 ? name : undefined
      } catch (error) { warn(`MCP 工具 ${serverId}/${rawName} 当前不可用`, error); return undefined }
  }, async listGroupTools(id: string, version: GroupVersion = 2, signal?: AbortSignal) {
    const target = currentGroup(id)
    if (!target) {
      const server = groupConnection(id)
      type Listed = Awaited<ReturnType<import('@modelcontextprotocol/client').Client['listTools']>>
      const listed = await withClient<Listed>({ ...server, platformSignal: signal }, client => client.listTools(undefined, { signal }))
      return { ...listed, tools: listed.tools.filter((tool: any) => server.tools.mode === 'all' || server.tools.names.includes(tool.name)) }
    }
    const unavailable: string[] = []
    const tools = await toolsFor(target, version, signal, unavailable)
    assertGroupTarget(target, () => currentGroup(id), version)
    const digest = groupTargetDigest(target, version)
    return { tools, _meta: { [GROUP_TARGET_META_KEY]: version === 1 ? { digest } : { digest, version },
      ...(unavailable.length ? { [GROUP_DISCOVERY_META_KEY]: { unavailable } } : {}) } }
  }, async callGroupTool(id: string, version: GroupVersion, name: string, args: any,
    meta: Record<string, unknown> | undefined, exec: any) {
    const dispatch = async () => {
      const target = currentGroup(id)
      if (!target) return callManagedTool({ ...groupConnection(id), platformSignal: exec?.signal }, name, args, meta)
      const request = { params: { _meta: meta } }
      assertGroupTarget(target, () => currentGroup(id), version, request)
      const response = await callSelectedTool(target, version, name, args, meta, exec?.signal,
        () => assertGroupTarget(target, () => currentGroup(id), version, request))
      assertGroupTarget(target, () => currentGroup(id), version, request)
      return response
    }
    return withToolContext(exec, dispatch)
  } })

  registerTransport?.(ctx, config, currentGroup)

  // 业务只消费 MCP 会话服务，管理 HTTP 路由由显式装配传输的入口提供。
  if (registerTransport) ctx.effect(() => ctx.webServer.register({ kind: 'exact', path: '/api/mcp-manager', handler: async (req: any, res: any) => {
    const rejected = ctx.connection.requestRejection(req)
    if (rejected) return send(res, rejected, { error: 'unauthorized' })
    if (config.withManagement) {
      const admission = ctx.connection.admit(req)
      if ('rejection' in admission || admission.peer.principal.kind !== 'owner') return send(res, 403, { error: 'management owner required' })
    }
    const controller = new AbortController(), signal = controller.signal
    const abort = () => { if (!res.writableFinished) controller.abort() }
    req.once('aborted', abort); res.once('close', abort)
    try {
      const current = snapshot(config)
      if (req.aborted || res.destroyed) controller.abort()
      if (req.method === 'GET') return send(res, 200, {
        servers: current.servers.map(server => ({ id: server.id, enabled: server.enabled,
          addressConfigured: Boolean(server.specUrl || resolvedUrl(server)), managementConfigured: Boolean(server.managementUrl), configurationIssue: connectionIssue(server) })),
        groupPaths: current.groups.map(group => ({ id: group.id, path: publicPath(`/mcp/groups/${group.id}`),
          v2Path: publicPath(`/mcp/groups/${group.id}/v2`) })),
        tokenConfigured: Boolean(current.sharedToken),
      })
      if (req.method !== 'POST') return send(res, 405, { error: 'method not allowed' })
      const request = await bodyOf(req)
      const server = current.servers.find(item => item.id === request.serverId) ?? (request.groupId ? (() => {
        if (!current.groups.some(group => group.id === request.groupId)) return undefined
        if (!config.groupUrl) throw new Error('当前环境未配置分组调试入口')
        if (!current.sharedToken) throw new Error('请先保存分组访问令牌')
        return { id: request.groupId, enabled: true, url: config.groupUrl(request.groupId),
          headers: [{ name: 'Authorization', value: `Bearer ${current.sharedToken}` }], tools: { mode: 'all', names: [] } }
      })() : undefined)
      if (server) {
        server.platformSignal = signal
        server.platformFetch ??= config.platformFetchForServer?.(server)
      }
      if (Boolean(request.serverId) === Boolean(request.groupId)) return send(res, 400, { error: '请选择一个服务器或已保存分组' })
      if (!server) return send(res, 404, { error: request.groupId ? '已保存分组不存在，请重新选择' : 'MCP server not found' })
      if (request.groupId && !['test', 'callTool', 'resources', 'resourceTemplates', 'readResource'].includes(request.action)) return send(res, 400, { error: '分组调试不提供来源管理操作' })
      if (request.action === 'callTool') {
        if (typeof request.toolName !== 'string' || !request.arguments || typeof request.arguments !== 'object' || Array.isArray(request.arguments)) return send(res, 400, { error: '工具名称或参数无效' })
        return send(res, 200, await callManagedTool(server, request.toolName, request.arguments))
      }
      if (request.action === 'test') {
        return send(res, 200, await discoverServer(server, current.groups.filter(group =>
          group.members.some((member: any) => member.serverId === server.id)).map(group => group.id)))
      }
      if (request.action === 'resources' || request.action === 'resourceTemplates' || request.action === 'readResource') {
        if (request.action === 'readResource') {
          let uri = request.uri
          if (request.uriTemplate) {
            const templates = await resourceCatalog(server, 't')
            if (!templates.some(item => item.uriTemplate === request.uriTemplate)) throw new Error('资源模板不属于当前调试目标，请重新发现')
            if (!request.arguments || typeof request.arguments !== 'object' || Array.isArray(request.arguments)) throw new Error('模板参数须为 JSON 对象')
            const parsed = sourceTemplate(request.uriTemplate)
            if (parsed.requiredNames.some(name => request.arguments[name] === undefined || request.arguments[name] === '')) throw new Error('缺少模板必填参数')
            uri = parsed.template.expand(request.arguments)
          }
          if (typeof uri !== 'string' || !uri) throw new Error('请填写资源 URI')
          return send(res, 200, await readManagedResource(server, uri))
        }
        const kind = request.action === 'resources' ? 'r' : 't'
        return send(res, 200, { [request.action]: discoveryMetadata(server, kind, await resourceCatalog(server, kind)) })
      }
      return send(res, 200, await manage(server, request))
    } catch (error) { if (!signal.aborted && !res.destroyed) send(res, 400, errorResponse(error)) }
    finally { req.removeListener('aborted', abort); res.removeListener('close', abort) }
  } }), 'mcp-manager.admin')

  const loadServers = async (selected: any[], preset: object, scopes: MountedServers, unavailable: Set<string>, signal: AbortSignal) => {
    if (selected.length > 1) {
      // 每个连接独立完成发现与注册；慢或失效来源不延迟健康工具的可见性。
      const results = await Promise.allSettled(selected.map(server => loadServers([server], preset, scopes, unavailable, signal)))
      const failed = results.find(result => result.status === 'rejected') as PromiseRejectedResult | undefined
      if (failed) throw failed.reason
      return
    }
    const enabled = selected.filter(server => server.enabled && (server.platformLocalGroup
      || !connectionIssue(server) && (server.platformComposition || server.specUrl || resolvedUrl(server))))
    // 并发发现有界执行；单个上游失败时，其余工具仍可装载。
    const catalogIssues = enabled.map((): string[] => [])
    const discoveries = await Promise.allSettled(enabled.map((server, index) => discoverMountedTools(server, signal, catalogIssues[index])))
    signal.throwIfAborted()
    for (const [index, server] of enabled.entries()) {
      const result = discoveries[index]
      if (result.status === 'rejected') {
        if (server.platformSignal?.aborted) throw result.reason
        warn(`MCP 服务 ${server.id} 工具发现失败，本次 Session 不装载该服务`, result.reason)
        unavailable.add(server.id)
        continue
      }
      const issues = [...new Set(catalogIssues[index].filter(isCatalogIssue))]
      if (issues.length) {
        unavailable.add(server.id)
        ctx.logger?.warn(`MCP 服务 ${server.id} 的平台发布目录状态：${issues.join('；')}`)
      } else unavailable.delete(server.id)
      const discoveredTools = result.value.filter((item: any) => server.tools.mode === 'all' || server.tools.names.includes(item.name))
      const signature = JSON.stringify(discoveredTools)
      const existing = scopes.get(server.id)
      if (existing?.signature === signature) {
        continue
      }
      if (existing) {
        scopes.delete(server.id)
        await existing.scope.dispose()
      }
      signal.throwIfAborted()
      const scope = createScope(ctx, preset)
      scopes.set(server.id, { scope, signature })
      try {
        server.platformAssertCurrent?.()
        {
          const currentServer = () => {
            const current = snapshot(config)
            const latest = selectedServers(current.servers).find((item: any) => item.id === server.id && item.enabled !== false)
            if (!latest) throw new Error('MCP 服务器已停用或移除')
            return latest
          }
          scope.ctx.inject(['mcpResources'], (inner: any) => {
            inner.mcpResources.register(server.id, { request: (request: any, execution: any) => withToolContext(execution, async () => {
              const active = { ...currentServer(), platformSignal: execution.signal }
              active.platformAssertCurrent?.()
              let result: any
              if (request.method === 'resources/list') result = { resources: await resourceCatalog(active, 'r') }
              else if (request.method === 'resources/templates/list') result = { resourceTemplates: await resourceCatalog(active, 't') }
              else if (request.method === 'resources/read' && typeof request.uri === 'string') result = await readManagedResource(active, request.uri)
              else throw new Error('不支持的 MCP Resource 操作')
              active.platformAssertCurrent?.()
              return result
            }) })
            inner.effect(() => {
              const count = (registeredResourceServers.get(server.id) ?? 0) + 1
              registeredResourceServers.set(server.id, count)
              if (count === 1) config.onManagedResourceServer?.(server.id, true)
              return () => {
                const remaining = (registeredResourceServers.get(server.id) ?? 1) - 1
                if (remaining) registeredResourceServers.set(server.id, remaining)
                else { registeredResourceServers.delete(server.id); config.onManagedResourceServer?.(server.id, false) }
              }
            }, 'mcp-manager.group-resources')
          })
          // 直接复用原生工具桥；避免进程内 HTTP loopback 丢失每次调用的业务主体。
          for (const tool of discoveredTools) {
            const publicName = publicToolName(serverName(server), tool.name)
            let fixed = discoveredCompositionBinding(server, tool)
            scope.ctx.effect(() => {
              const unregister = scope.ctx.tools.register(McpClient.createMcpToolDefinition(scope.ctx, {
              name: publicName, rawName: tool.name,
              description: tool.description ?? '', inputSchema: tool.inputSchema, outputSchema: tool.outputSchema,
              call: (args: any, execution: any) => withToolContext(execution, async () => {
                const active = { ...currentServer(), platformSignal: execution.signal }
                const binding = fixed?.harness
                const reply = await callManagedTool(active, tool.name, args, fixed)
                if (!binding?.contractDigest || binding.draft || !reply.isError
                  || reply.structuredContent?.error?.code !== 'composition_implementation_changed') return reply
                // 平台明确拒绝启动时，只刷新同一个发布版本和合同的实现摘要。
                const tools = await discoverMountedTools(active, signal).catch(() => [])
                const refreshed = discoveredCompositionBinding(active, tools.find(item => item.name === tool.name))
                const update = refreshed?.harness
                if (!update || update.compositionId !== binding.compositionId || update.versionId !== binding.versionId
                  || update.contractDigest !== binding.contractDigest || update.draft || !update.expectedImplementationDigest
                  || update.expectedImplementationDigest === binding.expectedImplementationDigest) return reply
                fixed = refreshed
                return callManagedTool(active, tool.name, args, refreshed)
              }),
              }))
              const registration = `${server.id}\0${publicName}`
              const count = registeredTools.get(registration) ?? 0
              registeredTools.set(registration, count + 1)
              if (count === 0) config.onManagedTool?.(publicName, true)
              return () => {
                const remaining = (registeredTools.get(registration) ?? 1) - 1
                if (remaining) registeredTools.set(registration, remaining)
                else { registeredTools.delete(registration); config.onManagedTool?.(publicName, false) }
                return unregister()
              }
            })
          }
        }
      } catch (error) {
        scopes.delete(server.id)
        await scope.dispose()
        unavailable.add(server.id)
        warn(`MCP 服务 ${server.id} 工具注册失败，本次 Session 不装载该服务`, error)
      }
    }
  }

  // 配置是可修复的扩展能力状态，不是插件或原生 Session 的启动前置条件。
  try { snapshot(config) } catch (error) { warn('MCP 配置不可用', error) }
  if (config.autoMountServers !== false) ctx.on('agent/created', async ({ agent, signal }: any) => {
    const preset = scopeParentOf(agent)
    if (!preset) return
    let current: ReturnType<typeof snapshot>
    try {
      current = snapshot(config)
      current.servers = selectedServers(current.servers)
    } catch (error) { warn('MCP 配置不可用，本次 Session 不装载 MCP 工具', error); return }
    const version = JSON.stringify([current.servers, current.groups, current.sharedToken])
    let entry = mounted.get(preset)
    const reused = entry?.version === version
    if (!reused) {
      const previous = entry
      const unavailable = new Set<string>()
      const controller = new AbortController()
      const scopes: MountedServers = new Map()
      const previousDisposed = (async () => {
        if (previous) {
          previous.controller.abort()
          await previous.retry?.catch(() => {})
          await previous.ready.then(disposeMountedServers, () => {})
        }
      })()
      const compositions = current.servers.filter(server => server.enabled && compositionDiscoveryServer(server))
      const others = current.servers.filter(server => !compositionDiscoveryServer(server))
      const load = (servers: any[]) => previousDisposed.then(() => loadServers(servers, preset, scopes, unavailable, controller.signal))
      const compositionReady = compositions.length ? load(compositions) : undefined
      const ready = Promise.allSettled([compositionReady, load(others)]).then(async results => {
        const failed = results.find(result => result.status === 'rejected')
        if (!failed) return scopes
        await disposeMountedServers(scopes)
        throw failed.reason
      })
      entry = { version, users: 0, ready, unavailable, controller, compositionReady }
      mounted.set(preset, entry)
    }
    const active = entry!
    const release = async () => {
      active.users--
      if (active.users === 0) {
        if (mounted.get(preset) === active) mounted.delete(preset)
        active.controller.abort()
        await active.retry?.catch(() => {})
        await active.ready.then(disposeMountedServers, () => {})
      }
    }
    active.users++
    agent.ctx.effect(() => release, 'mcp-manager.agent')
    // 普通外部发现继续后台执行；平台组合决定首请求可选的业务入口。
    void (async () => {
      try {
        await active.ready
        if (active.users === 0) return
        const refresh = current.servers.filter(server => active.unavailable.has(server.id) || compositionDiscoveryServer(server))
        if (reused && refresh.length) {
          // 平台分组配置稳定时，编排发布仍可改变工具定义和绑定。
          await active.retry
          if (active.users === 0 || mounted.get(preset) !== active) return
          active.retry ??= (async () => {
            const scopes = await active.ready
            await loadServers(refresh, preset, scopes, active.unavailable, active.controller.signal)
          })().finally(() => { active.retry = undefined })
          await active.retry
        }
      }
      catch (error) {
        if (!active.controller.signal.aborted) warn('MCP 工具装载未完成', error)
      }
    })()
    if (active.compositionReady) {
      const timer = new AbortController()
      try {
        await Promise.race([active.compositionReady.catch(() => {}), delay(5000, undefined, {
          signal: AbortSignal.any([active.controller.signal, timer.signal, ...(signal ? [signal] : [])]),
        }).catch(() => {})])
      } finally { timer.abort() }
    }
  }, { prepend: true })
}
