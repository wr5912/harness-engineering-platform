import { createHash } from 'node:crypto'
import type { SdkPublishedRead } from '@harness-engineering-platform/hep-business-control/contract'
import { validateUrl } from '@harness-engineering-platform/hep-mcp/client-http'
import type { OpenApiResourceOptions } from '../contracts/resource-address.ts'
import type { GroupTarget } from './group-publication.ts'

export interface OpenApiBackend {
  validateSpecUrl(value: string): string
  validateAuthHeader(value: string): string
  loadOpenApi(server: any): Promise<any>
  callOpenApiTool(source: any, name: string, args: any,
    authorizeRead?: (operation: SdkPublishedRead['operation']) => Promise<void>): Promise<any>
  inspectOpenApiReadOperation?(source: any, name: string, args: Record<string, unknown>): SdkPublishedRead['operation'] | undefined
  inspectOpenApiReadContract?(source: any, name: string): { schemaDigest: string; urlTemplate: string } | undefined
  readOpenApiResource(source: any, uri: string, args?: Record<string, unknown>, options?: OpenApiResourceOptions): Promise<any>
}

export type McpGroup = {
  id: string
  members: { serverId: string; names: string[]; resourceUris?: string[]; resourceTemplates?: string[] }[]
}

type McpConfiguration = { servers: any[]; groups: McpGroup[]; sharedToken: string }
const namePattern = /^[A-Za-z0-9_-]{1,32}$/
const headerNamePattern = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/
const selectionFields = ['names', 'resourceUris', 'resourceTemplates'] as const

function validateOpenApiConnection(server: any, openapi: OpenApiBackend | undefined) {
  if (!openapi) throw new Error(`${server.id}: 业务 Runtime 仅接受 MCP 服务链接；请先在平台 MCP 管理中接入 OpenAPI，再配置发布后的 MCP URL`)
  openapi.validateSpecUrl(server.specUrl)
  if (server.url || server.managementUrl || server.headers?.length) throw new Error(`${server.id}: OpenAPI 与现成 MCP 连接不能混用`)
  if (server.authType === 'login') {
    if (server.loginUrl) openapi.validateSpecUrl(server.loginUrl)
    if (server.loginTokenPath && !server.loginTokenPath.split('.').every((part: string) => /^[A-Za-z_][\w-]*$/.test(part))) {
      throw new Error(`${server.id}: 凭据字段路径无效`)
    }
  } else if (server.authType === 'credential') {
    openapi.validateAuthHeader(server.authHeader ?? 'Authorization')
  } else if (server.authType) throw new Error(`${server.id}: 不支持的授权方式`)
}

function validateMcpConnection(server: any) {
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

function validateServers(servers: any[], config: { platformClient?: unknown; openapi?: OpenApiBackend }) {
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
    } else if (server.specUrl) validateOpenApiConnection(server, config.openapi)
    else validateMcpConnection(server)
  }
  return ids
}

function validateGroupMember(groupId: string, member: any, serverIds: Set<string>) {
  const selections = selectionFields.map(field => member[field] ?? [])
  if (!serverIds.has(member.serverId)) throw new Error(`${groupId}: 分组成员 ${member.serverId} 引用了不存在的 MCP 服务器`)
  if (!selections.some(items => items.length)) throw new Error(`${groupId}: 分组成员 ${member.serverId} 未选择工具或资源`)
  for (const [index, items] of selections.entries()) {
    const field = selectionFields[index]
    if (items.some((item: unknown) => typeof item !== 'string' || !item)) {
      throw new Error(`${groupId}: 分组成员 ${member.serverId} 的 ${field} 包含空值或非字符串`)
    }
    if (new Set(items).size !== items.length) throw new Error(`${groupId}: 分组成员 ${member.serverId} 的 ${field} 存在重复选择`)
  }
}

export function validatedConfiguration(config: any): McpConfiguration {
  const value = config.readConfiguration?.() ?? {
    servers: config.servers.get(), groups: config.groups.get(), sharedToken: config.sharedToken.get(),
  }
  const servers = structuredClone(value.servers) as any[]
  const groups = structuredClone(value.groups) as McpGroup[]
  const sharedToken = value.sharedToken as string
  if (sharedToken && !/^[0-9a-f]{64}$/.test(sharedToken)) throw new Error('统一 Token 格式无效；请在工具分组页重新生成')
  const ids = validateServers(servers, config)
  const groupIds = new Set<string>()
  for (const group of groups) {
    if (!namePattern.test(group.id) || groupIds.has(group.id)) throw new Error('MCP 分组 ID 重复/无效')
    groupIds.add(group.id)
    for (const member of group.members) validateGroupMember(group.id, member, ids)
  }
  return { servers, groups, sharedToken }
}

export function validateConfiguration(value: McpConfiguration, openapi?: OpenApiBackend): void {
  validatedConfiguration({ readConfiguration: () => value, platformClient: {}, openapi })
}

function serverFingerprint(server: any): string {
  const { platformClient, publicationRevision, ...connection } = server
  if (connection.platformComposition) {
    delete connection.publishedTools
    delete connection.publishedToolVersions
    delete connection.publishedReadTools
    delete connection.draftBindingError
    if (connection.tools?.mode === 'all') connection.tools = { mode: 'all' }
  }
  if (connection.platformConnection) {
    delete connection.url
    if (connection.platformSource) connection.platformSource = { kind: connection.platformSource.kind }
  }
  return createHash('sha256').update(JSON.stringify(connection)).digest('hex')
}

function assertCurrentServer(config: any, server: any) {
  const expected = serverFingerprint(server)
  return () => {
    const current = config.servers.get().find((item: any) => item.id === server.id)
    if (!current || current.enabled === false || serverFingerprint(current) !== expected) throw new Error('MCP 当前连接或工具范围已变化')
  }
}

function snapshotServer(config: any, server: any) {
  const assertCurrent = assertCurrentServer(config, server)
  const groupTransport = config.platformTransportForServer?.(server)
  const platformFetch = groupTransport?.fetch ?? config.platformFetchForServer?.(server)
  let publication: Promise<any> | undefined
  return { ...server, ...(server.specUrl ? { platformOpenApi: config.openapi } : {}), ...(platformFetch ? { platformFetch } : {}), ...(groupTransport ? { platformGroup: true } : {}),
    platformToolResources: true, platformAssertCurrent: assertCurrent,
    platformMcpObserver: config.platformMcpObserver, platformMcpLocalTransport: config.platformMcpLocalTransport,
    platformRetainedTools: config.platformRetainedTools, platformAssertToolContract: config.platformAssertToolContract,
    platformSdkReadExecute: config.platformSdkReadExecute,
    platformPublishedCatalog: config.platformPublishedCatalog && !server.platformComposition && !server.platformSource && !groupTransport
      ? (active: any) => publication ??= config.platformPublishedCatalog(active) : undefined,
    platformRequestHeaders: config.platformExecute?.requestHeaders,
    platformExecute: config.platformExecute ? (operation: any, dispatch: (signal: AbortSignal) => Promise<any>, signal?: AbortSignal) =>
      config.platformExecute(operation, (controlledSignal: AbortSignal) => { assertCurrent(); return dispatch(controlledSignal) }, signal) : undefined }
}

export function snapshot(config: any) {
  const { servers, groups, sharedToken } = validatedConfiguration(config)
  return { servers: servers.map(server => snapshotServer(config, server)), groups, sharedToken }
}

export function configuredGroupTarget(id: string, { groups, servers }: Pick<McpConfiguration, 'groups' | 'servers'>): GroupTarget | undefined {
  const group = groups.find(item => item.id === id)
  return group ? { kind: 'group', group, servers } : undefined
}
