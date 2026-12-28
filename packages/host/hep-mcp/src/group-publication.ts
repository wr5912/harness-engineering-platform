import { compositionGroup } from '../contracts/composition-context.ts'
import { createHash } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import type { BusinessOperation, SdkPublishedCompositionAccess, SdkPublishedRead, SdkPublishedTool,
  SdkPublishedToolSelector } from '@harness-engineering-platform/hep-business-control/contract'
import type { McpGroup, OpenApiBackend } from '@harness-engineering-platform/hep-mcp/client-configuration'
import { configuredMcpFetch } from '@harness-engineering-platform/hep-mcp/client-http'
import { COMPOSITION_SERVICE_ID, hasGroupCompositionMember, isPublishedCompositionGroup, isReservedCompositionToolName, type PublishedCompositionReadBinding } from '../contracts/connections.ts'
import { isOpenApiResourceSource, resourceAddressIdentity } from '../contracts/resource-address.ts'
import { assertPublishedTool, callManagedTool, fixedCompositionRequest, isCatalogIssue, isCompositionPublicationSource, publishedTools,
  publishedToolSchemaDigest, resolvedUrl, serverName, type PublishedToolContract } from './client-upstream.ts'
import { callResourceTool, resourceToolsFor } from './group-resources.ts'
import { nativeMcpClient } from './native-client-runtime.ts'

const { validateJsonSchemaValue } = nativeMcpClient
const sensitiveQueryName = /token|secret|password|credential|authorization|api[-_]?key/i

function allowsNamedGroupTool(server: any, name: string, compositionGroup = false): boolean {
  const compositionSource = isCompositionPublicationSource(server)
  if ((compositionGroup || compositionSource) && isReservedCompositionToolName(name)) return false
  return !compositionSource || server.platformComposition !== true
    || server.publishedTools?.some((tool: { toolName: string }) => tool.toolName === name) === true
}

export type Target = { kind: 'agent'; server: any } | { kind: 'group'; group: McpGroup; servers: any[] }
export type GroupTarget = Extract<Target, { kind: 'group' }>
export type GroupVersion = 1 | 2
type SdkCompositionScope = SdkPublishedCompositionAccess['scope']

export const GROUP_TARGET_META_KEY = 'io.deepseek.dsh/mcp-group-target'
export const GROUP_ENDPOINT_META_KEY = 'io.deepseek.dsh/mcp-group-endpoint'
export const GROUP_TOOL_META_KEY = 'io.deepseek.dsh/mcp-group-tool'

function hasReservedGroupToolOrigin(tool: { _meta?: Record<string, unknown> } | undefined): boolean {
  const origin = tool?._meta?.[GROUP_TOOL_META_KEY] as { sourceName?: unknown } | undefined
  return isReservedCompositionToolName(origin?.sourceName)
}

export function compositionDiscoveryServer(server: any): boolean {
  return Boolean(server.platformComposition || server.platformLocalGroup || server.platformGroup || server.platformConnection === 'group')
}

export function discoveredCompositionBinding(server: any, tool: any) {
  const origin = tool?._meta?.[GROUP_TOOL_META_KEY]
  if (!server.platformComposition && !(compositionDiscoveryServer(server) && origin?.serverId === 'platform-compositions' && origin.kind === 'tool')) return
  const binding = tool?._meta?.harness
  if (!fixedCompositionRequest({ harness: binding })) return
  const { compositionId, versionId, contractDigest, expectedImplementationDigest, draft } = binding
  return { harness: { compositionId, versionId, ...(contractDigest ? { contractDigest } : {}),
    ...(expectedImplementationDigest ? { expectedImplementationDigest } : {}), ...(draft === true ? { draft } : {}) } }
}

export function groupTargetDigest(target: GroupTarget, version: GroupVersion = 1): string {
  if (version === 2 && new Set(target.group.members.map(member => member.serverId)).size !== target.group.members.length) {
    throw new Error('MCP v2 分组服务 ID 重复')
  }
  const members = target.group.members.map(member => {
    const server = target.servers.find(item => item.id === member.serverId)
    let endpoint = server?.platformSource?.endpoint || server?.specUrl || server?.url || ''
    if (endpoint) {
      const url = new URL(endpoint); url.username = ''; url.password = ''
      for (const key of [...url.searchParams.keys()]) if (sensitiveQueryName.test(key)) url.searchParams.delete(key)
      url.searchParams.sort(); endpoint = url.href
    }
    if (version === 2) return { serverId: member.serverId, enabled: server?.enabled,
      kind: server?.platformSource?.kind || (server?.specUrl ? 'openapi' : 'mcp'), tools: server?.tools,
      names: [...member.names].sort(), resourceUris: [...(member.resourceUris ?? [])].map(resourceAddressIdentity).sort(),
      resourceTemplates: [...(member.resourceTemplates ?? [])].map(resourceAddressIdentity).sort() }
    return { serverId: member.serverId, serverName: server && serverName(server), enabled: server?.enabled,
      kind: server?.platformSource?.kind || (server?.specUrl ? 'openapi' : 'mcp'), endpoint, names: [...member.names].sort(),
      resourceUris: [...(member.resourceUris ?? [])].sort(), resourceTemplates: [...(member.resourceTemplates ?? [])].sort() }
  }).sort((a: any, b: any) => a.serverId.localeCompare(b.serverId))
  return createHash('sha256').update(JSON.stringify(version === 1 ? { id: target.group.id, members }
    : { id: target.group.id, version, naming: 'group-boundary-v1', members })).digest('hex')
}

export function groupTargetMetadata(target: GroupTarget, version: GroupVersion): { digest: string; version?: 2; endpointDigest?: string } {
  const digest = groupTargetDigest(target, version)
  return version === 1 ? { digest } : { digest, version, endpointDigest: groupTargetDigest(target, 1) }
}

export function businessGroupTargetDigest(target: GroupTarget): string {
  const digest = groupTargetDigest(target, 2)
  const proved = signedGroupCompositions(target)
  const selected = target.group.members.flatMap(member => {
    const server = target.servers.find(item => item.id === member.serverId && item.enabled && item.platformComposition === true)
    return member.names.flatMap(name => {
      const version = server?.publishedToolVersions?.[name]
      const proof = proved?.get(name)
      return typeof version === 'string' ? [[name, version, ...(proof ? [proof.compositionId, proof.expectedImplementationDigest, proof.readProofDigest] : [])]] : []
    })
  }).sort(([left], [right]) => left.localeCompare(right))
  return selected.length ? createHash('sha256').update(JSON.stringify([digest, selected])).digest('hex') : digest
}

export function businessPublicationIdentity(target: GroupTarget) {
  return { groupId: target.group.id, targetDigest: businessGroupTargetDigest(target), endpointDigest: groupTargetDigest(target, 1) }
}

export function signedGroupCompositions(target: GroupTarget): ReadonlyMap<string, PublishedCompositionReadBinding> | undefined {
  if (!isPublishedCompositionGroup(target.group) || target.group.members.length !== 1) return
  const [member] = target.group.members
  if (!member.names.length || member.resourceUris?.length || member.resourceTemplates?.length) return
  const server = target.servers.find(item => item.id === COMPOSITION_SERVICE_ID && item.enabled && item.platformComposition === true)
  if (typeof server?.platformClient?.listSignedReadTools !== 'function' || typeof server.platformClient.callSignedReadTool !== 'function') return
  const bindings = new Map<string, PublishedCompositionReadBinding>()
  for (const name of member.names) {
    const binding = server.publishedReadTools?.[name] as PublishedCompositionReadBinding | undefined
    if (!binding || binding.versionId !== server.publishedToolVersions?.[name] || !allowsNamedGroupTool(server, name)) return
    bindings.set(name, binding)
  }
  return bindings
}

export function groupCatalogMetadata({ endpointDigest, ...target }: ReturnType<typeof groupTargetMetadata>, includeEndpoint: boolean) {
  return { [GROUP_TARGET_META_KEY]: target,
    ...(includeEndpoint && endpointDigest ? { [GROUP_ENDPOINT_META_KEY]: { digest: endpointDigest } } : {}) }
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

const groupResourceBindings = new Map<string, { digest: string; resources: any[] }>()

async function signedGroupToolCatalogue(client: any, proved: ReadonlyMap<string, PublishedCompositionReadBinding>,
  signal?: AbortSignal, requestedName?: string, sdkScope?: SdkCompositionScope) {
  const bindings = requestedName === undefined ? proved : new Map([[requestedName, proved.get(requestedName)!]])
  const catalogue = await client.listSignedReadTools(bindings, signal, client.supportsSdkSignedRead === true ? sdkScope : undefined)
  return catalogue.tools
}

function namedGroupToolCatalogs(target: GroupTarget, signal: AbortSignal | undefined, unavailable: string[],
  requestedServers: Set<string> | undefined, publication: 'ordinary' | 'business', requestedName?: string,
  sdkScope?: SdkCompositionScope): Promise<any[][]> {
  const ordinary = publication === 'ordinary'
  const proved = ordinary ? undefined : signedGroupCompositions(target)
  const compositionGroup = hasGroupCompositionMember(target.group)
  return Promise.all(target.group.members.map(async (member: any) => {
    const server = target.servers.find(item => item.id === member.serverId && item.enabled)
    if (!server) return []
    if (server.draftBindingError) unavailable.push(`${server.id}: stage=discovery operation=draft-binding state=unavailable; ${server.draftBindingError}`)
    const selected = member.names.filter((name: string) => allowsNamedGroupTool(server, name, compositionGroup)
      && (server.tools?.mode !== 'selected' || server.tools.names.includes(name)))
    let tools: any[] = []
    if (selected.length && (!requestedServers || requestedServers.has(server.id) || server.platformPublishedCatalog)) try {
      if (ordinary || !isCompositionPublicationSource(server)) tools = await publishedTools({ ...server, platformSignal: signal ?? server.platformSignal }, unavailable)
      else if (proved) tools = await signedGroupToolCatalogue(server.platformClient, proved, signal, requestedName, sdkScope)
    }
    catch (error) { if (signal?.aborted) throw error; unavailable.push(server.id) }
    return selected.flatMap((name: string) => {
      const matches = tools.filter(tool => tool.name === name)
      if (ordinary && compositionGroup && matches.some(hasReservedGroupToolOrigin)) return []
      return (matches.length ? matches : [undefined]).map(tool => ({ server, sourceName: name, tool,
        name, kind: 'tool', aliases: ordinary ? [v2ToolName(server.id, name)] : [] }))
    })
  }))
}

async function groupToolBindings(target: GroupTarget, signal?: AbortSignal, unavailable: string[] = [], requestedName?: string): Promise<any[]> {
  const requestedServers = requestedName === undefined ? undefined : new Set<string>(target.group.members
    .filter(member => member.names.some(name => name === requestedName || v2ToolName(member.serverId, name) === requestedName))
    .map(member => member.serverId))
  if (hasGroupCompositionMember(target.group)) {
    const catalogs = await namedGroupToolCatalogs(target, signal, unavailable, requestedServers, 'ordinary')
    return publishGroupToolBindings(catalogs.flat(), unavailable, isPublishedCompositionGroup(target.group))
  }
  const digest = createHash('sha256').update(JSON.stringify([groupTargetDigest(target, 2), target.group.members,
    target.servers.map(server => [server.id, server.specUrl, server.url, server.platformSource?.endpoint])])).digest('hex')
  const cached = groupResourceBindings.get(target.group.id)
  const localCatalog = target.servers.some(server => server.platformPublishedCatalog)
  const previous = !localCatalog && cached?.digest === digest ? cached : undefined
  for (const resource of previous?.resources ?? []) {
    if (requestedServers && (resource.item.name === requestedName
      || resourceToolName(resource.server.id, resource.kind, resource.item) === requestedName)) requestedServers.add(resource.server.id)
  }
  const catalogs = namedGroupToolCatalogs(target, signal, unavailable, requestedServers, 'ordinary')
  const scopedResources = previous && requestedServers?.size
  const resourceIssues: string[] = []
  const limitResourceDiscovery = requestedName === undefined && target.group.members.some(member => member.names.length)
  const [toolCatalogs, resources] = await Promise.all([catalogs, resourceToolsFor(scopedResources ? { ...target,
    group: { ...target.group, members: target.group.members.filter(member => requestedServers.has(member.serverId)) } } : target,
  signal, resourceIssues, limitResourceDiscovery)])
  const bindings = toolCatalogs.flat()
  unavailable.push(...resourceIssues)
  const resourceDiscoveryFailed = target.group.members.some(member => resourceIssues.includes(member.serverId))
  if (!previous && requestedName !== undefined && resourceDiscoveryFailed) {
    throw new Error('MCP 分组资源名称尚未发现：来源资源目录读取失败，本次未调用工具')
  }
  retainUndiscoveredResources(resources, previous?.resources ?? [])
  if (!localCatalog && !scopedResources) groupResourceBindings.set(target.group.id, { digest, resources })
  bindGroupResources(bindings, resources)
  return publishGroupToolBindings(bindings, unavailable, false)
}

function retainUndiscoveredResources(resources: any[], previous: any[]) {
  for (const resource of previous) if (!resources.some(item => item.uri === resource.uri)) {
    resources.push({ ...resource, tool: undefined })
  }
}

function bindGroupResources(bindings: any[], resources: any[]) {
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
}

function namedOpenApiRead(binding: { kind: string; server: any; tool?: PublishedToolContract }) {
  if (binding.kind !== 'tool' || !isOpenApiResourceSource(binding.server)) return
  const operation = binding.tool?.httpOperation as { method?: unknown; path?: unknown } | undefined
  if (operation?.method === 'GET' && typeof operation.path === 'string' && /^\/(?!\/)[^?#\\\s\p{Cc}]*$/u.test(operation.path)) {
    return { method: operation.method, path: operation.path }
  }
}

function publishGroupToolBindings(bindings: any[], unavailable: string[], compositionOnly: boolean): any[] {
  const counts = new Map<string, any[]>()
  const publication = compositionOnly ? { compositionOnly: true } : {}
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
    const sourceUri = binding.item?.uri ?? binding.item?.uriTemplate
    const httpOperation = namedOpenApiRead(binding)
    binding.tool = { ...binding.tool, name: binding.name, _meta: { ...binding.tool._meta, [GROUP_TOOL_META_KEY]: {
      serverId: binding.server.id, kind: binding.kind, sourceName: binding.sourceName, ...(sourceUri ? { sourceUri } : {}),
      ...(httpOperation ? { httpOperation } : {}), ...publication } } }
  }
  return bindings
}

async function businessGroupToolBindings(target: GroupTarget, signal: AbortSignal | undefined, unavailable: string[], requestedName?: string,
  sdkScope?: SdkCompositionScope) {
  const members: { names: string[]; serverId: string }[] = target.group.members
  const requestedServers = requestedName === undefined ? undefined : new Set(members
    .filter(member => member.names.includes(requestedName)).map(member => member.serverId))
  const catalogs = await namedGroupToolCatalogs(target, signal, unavailable, requestedServers, 'business', requestedName, sdkScope)
  const proved = signedGroupCompositions(target)
  const published = catalogs.flat().map(binding => {
    const origin = binding.tool?._meta?.[GROUP_TOOL_META_KEY]
    if ((isCompositionPublicationSource(binding.server) && !proved?.has(binding.sourceName))
      || origin?.serverId === COMPOSITION_SERVICE_ID || origin?.compositionOnly === true
      || isReservedCompositionToolName(binding.sourceName) || hasReservedGroupToolOrigin(binding.tool)) return { ...binding, tool: undefined }
    return binding
  })
  return publishGroupToolBindings(published, unavailable, isPublishedCompositionGroup(target.group))
}

export type BusinessGroupTool = PublishedToolContract & {
  serverId: string
  operationId: string
  method: 'GET' | 'TOOLS/CALL'
  schemaDigest: string
  publication: ReturnType<typeof businessPublicationIdentity> & { composition?: PublishedCompositionReadBinding }
  arguments?: Record<string, unknown>
}

type AuthorizeBusinessTool = (operation: BusinessGroupTool) => Promise<boolean> | boolean

function businessToolOperation({ server, sourceName, tool }: any, identity: ReturnType<typeof businessPublicationIdentity>,
  composition?: PublishedCompositionReadBinding): BusinessGroupTool | undefined {
  const openApi = isOpenApiResourceSource(server)
  const httpOperation = tool.httpOperation
  if (openApi && (httpOperation?.method !== 'GET' || typeof httpOperation.path !== 'string' || typeof httpOperation.urlTemplate !== 'string')) return
  return { serverId: server.id, operationId: sourceName, method: openApi ? 'GET' : 'TOOLS/CALL', inputSchema: tool.inputSchema, httpOperation,
    schemaDigest: publishedToolSchemaDigest(tool), publication: { ...identity, ...(composition ? { composition } : {}) } }
}

export async function businessToolsFor(target: GroupTarget, authorize: AuthorizeBusinessTool, signal?: AbortSignal): Promise<any[]> {
  const bindings = (await businessGroupToolBindings(target, signal, [])).filter(binding => binding.tool && !binding.conflict)
  const identity = businessPublicationIdentity(target), proved = signedGroupCompositions(target)
  const decisions = await Promise.all(bindings.map(binding => {
    const operation = businessToolOperation(binding, identity, proved?.get(binding.sourceName))
    return operation && authorize(operation)
  }))
  return bindings.filter((_, index) => decisions[index] === true).map(binding => binding.tool)
}

async function selectedBusinessGroupTool(target: GroupTarget, name: string, args: Record<string, unknown>,
  signal?: AbortSignal, meta?: Record<string, unknown>, unavailable: string[] = [], sdkScope?: SdkCompositionScope) {
  const bindings = await businessGroupToolBindings(target, signal, unavailable, name, sdkScope)
  const binding = bindings.find(candidate => candidate.name === name)
  if (binding && !binding.tool && isCompositionPublicationSource(binding.server)) throw new Error('组合缺少发布校验的逐叶只读范围')
  if (!binding?.tool || binding.conflict) throw new Error('工具不属于当前业务 MCP 范围或来源当前不可用')
  checkedOpenApiRead(binding, meta)
  const proof = signedGroupCompositions(target)?.get(binding.sourceName)
  const operation = businessToolOperation(binding, businessPublicationIdentity(target), proof)
  if (!operation) throw new Error('业务 MCP 工具缺少可核验的读取方法')
  const { server, sourceName, tool } = binding
  const violations = validateJsonSchemaValue(tool.inputSchema, args, '')
  if (violations.length) throw new Error(`工具参数无效：${violations.join('、')}`)
  return { server, sourceName, tool, proof, operation }
}

function credentialFreeTarget(target: string) {
  const url = new URL(target)
  return ['http:', 'https:'].includes(url.protocol) && !url.username && !url.password && !url.hash
    && ![...url.searchParams.keys()].some(key => sensitiveQueryName.test(key))
}

type SelectedBusinessTool = Awaited<ReturnType<typeof selectedBusinessGroupTool>>
type SdkDefinition = Pick<SdkPublishedTool, 'inputSchema' | 'outputSchema' | 'description'>

function schemaObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function sdkDefinition(tool: any): SdkDefinition | undefined {
  const { description, inputSchema, outputSchema } = tool
  if (!schemaObject(inputSchema) || (outputSchema !== undefined && !schemaObject(outputSchema))) return
  return structuredClone({ description: typeof description === 'string' ? description : '', inputSchema,
    ...(outputSchema === undefined ? {} : { outputSchema }) })
}

function sdkDefinitionDigest(definition: SdkDefinition, urlTemplate?: string) {
  return createHash('sha256').update(JSON.stringify([definition, urlTemplate ?? null])).digest('hex')
}

function sdkDirectSource(server: any) {
  return !server.platformLocalGroup && !server.platformGroup && !server.platformConnection && !server.platformSource
    && !isCompositionPublicationSource(server) && (!server.platformExecute || Boolean(server.platformSdkReadExecute))
}

function sourceUnavailable(unavailable: string[], serverId: string) {
  return unavailable.some(issue => issue === serverId || issue.startsWith(`${serverId}:`))
}

async function sdkOpenApiContract(server: any, sourceName: string, tool: PublishedToolContract, signal: AbortSignal,
  sources?: Map<string, Promise<any>>) {
  const backend = server.platformOpenApi as OpenApiBackend | undefined
  if (!backend?.inspectOpenApiReadContract || !backend.inspectOpenApiReadOperation) return
  const pending = sources?.get(server.id) ?? backend.loadOpenApi({ ...server, platformSignal: signal })
  sources?.set(server.id, pending)
  const source = await pending
  assertPublishedTool(source.businessTools.find((item: any) => item.name === sourceName), tool)
  const contract = backend.inspectOpenApiReadContract(source, sourceName)
  if (contract && credentialFreeTarget(contract.urlTemplate)) return { ...contract, source, inspect: backend.inspectOpenApiReadOperation }
}

async function canonicalSdkRead({ server, sourceName, proof, tool, operation }: SelectedBusinessTool,
  args: Record<string, unknown>, signal: AbortSignal): Promise<Pick<SdkPublishedRead, 'operation' | 'definitionDigest'> | undefined> {
  const { serverId, operationId, method, schemaDigest, publication } = operation
  const definition = sdkDefinition(tool)
  if (!definition) return
  if (proof) return { operation: { serverId, operationId, method, schemaDigest, kind: 'read', args,
    target: `/mcp/groups/${publication.groupId}/v2` }, definitionDigest: sdkDefinitionDigest(definition) }
  if (!sdkDirectSource(server)) return
  await server.platformAssertToolContract?.(server.id, sourceName)
  signal.throwIfAborted()
  if (server.specUrl) {
    const contract = await sdkOpenApiContract(server, sourceName, tool, signal)
    const read = contract?.inspect(contract.source, sourceName, args)
    if (contract && read && credentialFreeTarget(read.target)) {
      return { operation: read, definitionDigest: sdkDefinitionDigest(definition, contract.urlTemplate) }
    }
    return
  }
  const target = resolvedUrl(server)
  if (target && credentialFreeTarget(target)) return { operation: { serverId, operationId, method, schemaDigest, kind: 'read', args, target },
    definitionDigest: sdkDefinitionDigest(definition) }
}

type ReadGroup = (id: string) => GroupTarget | undefined
type PublicationIdentity = ReturnType<typeof businessPublicationIdentity>
export type ProjectSdkPublishedTool = (facts: PublicationIdentity & { definitionDigest: string; readProofDigest?: string },
  candidate: Omit<SdkPublishedTool, 'revision'>) => SdkPublishedTool | undefined

function assertCurrentPublication(currentGroup: ReadGroup, identity: PublicationIdentity, signal: AbortSignal) {
  signal.throwIfAborted()
  const current = currentGroup(identity.groupId)
  if (!current || !isDeepStrictEqual(identity, businessPublicationIdentity(current))) throw new Error('SDK 业务 MCP 发布已变化')
}

async function sdkCatalogueEntry(binding: any, identity: PublicationIdentity, sources: Map<string, Promise<any>>,
  project: ProjectSdkPublishedTool, signal: AbortSignal, proof?: PublishedCompositionReadBinding): Promise<SdkPublishedTool | undefined> {
  const { server, sourceName, tool, name, conflict } = binding
  if (conflict || !tool || !proof && !sdkDirectSource(server)) return
  try {
    const candidate = businessToolOperation(binding, identity, proof)
    const definition = sdkDefinition(tool)
    if (!candidate || !definition) return
    const { serverId, operationId, method } = candidate
    if (proof) return project({ ...identity, definitionDigest: sdkDefinitionDigest(definition), readProofDigest: proof.readProofDigest },
      { groupId: identity.groupId, toolName: name, ...definition, serverId, operationId, method, schemaDigest: candidate.schemaDigest })
    await server.platformAssertToolContract?.(server.id, sourceName)
    const contract = server.specUrl ? await sdkOpenApiContract(server, sourceName, tool, signal, sources) : undefined
    if (server.specUrl ? !contract : !credentialFreeTarget(resolvedUrl(server) ?? '')) return
    const schemaDigest = contract?.schemaDigest ?? candidate.schemaDigest
    const definitionDigest = sdkDefinitionDigest(definition, contract?.urlTemplate)
    return project({ ...identity, definitionDigest },
      { groupId: identity.groupId, toolName: name, ...definition, serverId, operationId, method, schemaDigest })
  } catch {
    signal.throwIfAborted()
  }
}

function sdkCatalogueProofs(target: GroupTarget, sdkScope?: SdkCompositionScope) {
  if (!sdkScope || !target.servers.some(server => server.id === COMPOSITION_SERVICE_ID && server.enabled
    && server.platformClient?.supportsSdkSignedRead === true)) return
  return signedGroupCompositions(target)
}

export async function listSdkPublishedTools(currentGroup: ReadGroup, groupIds: readonly string[], project: ProjectSdkPublishedTool,
  signal: AbortSignal, sdkScope?: SdkCompositionScope): Promise<SdkPublishedTool[]> {
  signal.throwIfAborted()
  const selected = [...new Set(groupIds)].flatMap(groupId => {
    const target = currentGroup(groupId)
    if (!target) return []
    const proofs = sdkCatalogueProofs(target, sdkScope)
    return !isPublishedCompositionGroup(target.group) || proofs ? [{ target, identity: businessPublicationIdentity(target), proofs }] : []
  })
  const sources = new Map<string, Promise<any>>()
  const results = await Promise.all(selected.map(async ({ target, identity, proofs }) => {
    const unavailable: string[] = []
    const bindings = await businessGroupToolBindings(target, signal, unavailable, undefined, proofs ? sdkScope : undefined)
    const candidates = bindings.filter(binding => !sourceUnavailable(unavailable, binding.server.id))
    const tools = await Promise.all(candidates.map(binding => sdkCatalogueEntry(binding, identity, sources, project, signal, proofs?.get(binding.sourceName))))
    return { identity, candidates, tools: tools.filter(tool => tool !== undefined) }
  }))
  signal.throwIfAborted()
  for (const { identity, candidates } of results) {
    assertCurrentPublication(currentGroup, identity, signal)
    for (const { server } of candidates) server.platformAssertCurrent?.()
  }
  return results.flatMap(({ tools }) => tools)
}

async function prepareSdkPublishedRead(currentGroup: ReadGroup, { groupId, toolName, arguments: args }: SdkPublishedToolSelector, signal: AbortSignal,
  sdkScope?: SdkCompositionScope) {
  signal.throwIfAborted()
  const target = currentGroup(groupId)
  if (!target) return
  const identity = businessPublicationIdentity(target)
  const unavailable: string[] = []
  const selected = await selectedBusinessGroupTool(target, toolName, args, signal, undefined, unavailable, sdkScope)
  if (sourceUnavailable(unavailable, selected.server.id)) return
  const read = await canonicalSdkRead(selected, args, signal)
  if (!read) return
  const assertCurrent = () => {
    assertCurrentPublication(currentGroup, identity, signal)
    selected.server.platformAssertCurrent?.()
  }
  assertCurrent()
  const readProofDigest = selected.proof?.readProofDigest
  const publication: SdkPublishedRead = { ...identity, toolName, ...read, ...(readProofDigest ? { readProofDigest } : {}) }
  return { selected, publication, assertCurrent }
}

export async function resolveSdkPublishedRead(currentGroup: ReadGroup, selector: SdkPublishedToolSelector, signal: AbortSignal,
  sdkScope?: SdkCompositionScope): Promise<SdkPublishedRead | undefined> {
  try {
    return (await prepareSdkPublishedRead(currentGroup, selector, signal, sdkScope))?.publication
  } catch {
    signal.throwIfAborted()
  }
}

async function sdkNativeFetch(server: SelectedBusinessTool['server'], endpoint: string) {
  const dispatch = await configuredMcpFetch(server, endpoint) ?? fetch
  return (input: string | URL, init?: RequestInit) => {
    if (new URL(input).href !== endpoint) throw new Error('SDK 业务 MCP 派发地址已变化')
    return dispatch(input, { ...init, redirect: 'error' })
  }
}

function sdkManagedExecute(server: SelectedBusinessTool['server'], expected: SdkPublishedRead['operation'], recheck: () => Promise<void>) {
  if (!server.platformSdkReadExecute) {
    if (server.platformExecute) throw new Error('管理宿主缺少 SDK 只读派发支持')
    return
  }
  return (actual: BusinessOperation, dispatch: (signal: AbortSignal) => Promise<unknown>, signal: AbortSignal) => {
    const operation = actual.kind === 'write' && actual.method === 'tools/call'
      ? { ...actual, kind: 'read', method: 'TOOLS/CALL' } : actual
    if (!isDeepStrictEqual(operation, expected)) throw new Error('SDK 业务 MCP 实际派发请求已变化')
    return server.platformSdkReadExecute(expected, dispatch, signal, recheck)
  }
}

async function callSdkSignedRead(selected: SelectedBusinessTool, args: Record<string, unknown>, authorize: () => Promise<void>,
  assertCurrent: () => void, signal: AbortSignal, composition?: SdkPublishedCompositionAccess) {
  const { server, sourceName, proof } = selected
  const client = server.platformClient
  const supported = client.supportsSdkSignedRead === true
  if (supported ? !composition : server.platformExecute || composition) throw new Error('管理宿主缺少 SDK 签发组合的逐叶派发支持')
  let leaves = 0
  const access = composition && {
    scope: composition.scope,
    async authorizeLeaf(operation: BusinessOperation, proofDigest: string, leafSignal: AbortSignal) {
      assertCurrent()
      await composition.authorizeLeaf(operation, proofDigest, AbortSignal.any([signal, leafSignal]))
      assertCurrent()
      leaves++
    },
  }
  const result = await client.callSignedReadTool(sourceName, args, proof, authorize, signal, access)
  if (access && leaves === 0) throw new Error('SDK 签发组合未完成逐叶授权')
  return result
}

export async function dispatchSdkPublishedRead(currentGroup: ReadGroup, expected: SdkPublishedRead, signal: AbortSignal,
  recheck: () => Promise<void>, composition?: SdkPublishedCompositionAccess): Promise<unknown> {
  const trusted = structuredClone(expected)
  const { groupId, toolName, operation } = trusted
  const args = structuredClone(operation.args) as Record<string, unknown>
  const selector = { groupId, toolName, arguments: args }
  const prepared = await prepareSdkPublishedRead(currentGroup, selector, signal, composition?.scope)
  if (!prepared || !isDeepStrictEqual(prepared.publication, trusted)) throw new Error('SDK 业务 MCP 派发许可与当前发布不匹配')
  const { assertCurrent, selected: { server, sourceName, tool, proof } } = prepared
  let dispatched = false, checked = false
  const checkCurrent = async () => {
    assertCurrent()
    await recheck()
    assertCurrent()
    checked = true
  }
  const platformExecute = !proof ? sdkManagedExecute(server, operation, checkCurrent) : undefined
  const authorize = async (actual?: SdkPublishedRead['operation']) => {
    if (server.specUrl && !isDeepStrictEqual(actual, operation)) throw new Error('SDK 业务 MCP 实际读取请求已变化')
    if (!platformExecute) await checkCurrent()
    assertCurrent()
    if (!checked) throw new Error('SDK 业务 MCP 派发前缺少当前许可复核')
    if (!isDeepStrictEqual(args, operation.args)) throw new Error('SDK 业务 MCP 实际读取参数已变化')
    if (!proof && dispatched) throw new Error('SDK 业务 MCP 本次派发已消费')
    dispatched = true
  }
  const active = { ...server, platformSignal: signal, platformExecute, platformRequestHeaders: undefined,
    ...(!proof && !server.specUrl ? { platformFetch: await sdkNativeFetch(server, operation.target) } : {}) }
  const result = proof
    ? await callSdkSignedRead(prepared.selected, args, authorize, assertCurrent, signal, composition)
    : await callManagedTool(active, sourceName, args, undefined, tool, authorize)
  assertCurrent()
  if (!dispatched || !isDeepStrictEqual(await resolveSdkPublishedRead(currentGroup, selector, signal, composition?.scope), trusted)) {
    throw new Error('SDK 业务 MCP 返回时发布许可已失效')
  }
  assertCurrent()
  return result
}

export async function callBusinessGroupTool(target: GroupTarget, name: string, args: Record<string, unknown>, signal: AbortSignal | undefined,
  assertCurrent: () => void, authorize: AuthorizeBusinessTool, meta?: Record<string, unknown>): Promise<any> {
  const { server, sourceName, tool, proof, operation } = await selectedBusinessGroupTool(target, name, args, signal, meta)
  const authorizeCall = async () => {
    if (await authorize({ ...operation, arguments: args }) !== true) throw new Error('业务 MCP 工具调用未获授权')
    assertCurrent()
  }
  await authorizeCall()
  if (proof) return compositionGroup.run(target.group.id, () => server.platformClient.callSignedReadTool(sourceName, args, proof, authorizeCall, signal))
  return callManagedTool({ ...server, platformSignal: signal ?? server.platformSignal }, sourceName, args,
    discoveredCompositionBinding(server, tool), tool, server.specUrl || server.platformLocalGroup ? undefined : authorizeCall)
}

export async function toolsFor(target: Target, version: GroupVersion = 1, signal?: AbortSignal, unavailable: string[] = []): Promise<any[]> {
  if (target.kind === 'agent') {
    const tools = await publishedTools({ ...target.server, platformSignal: signal ?? target.server.platformSignal }, unavailable)
    return tools.filter((tool: any) => !target.server.tools || target.server.tools.mode === 'all'
      || target.server.tools.names.includes(tool.name))
  }
  if (version === 2) return (await groupToolBindings(target, signal, unavailable))
    .filter(binding => !binding.conflict && binding.tool).map(binding => binding.tool)
  const compositionGroup = hasGroupCompositionMember(target.group)
  const result: any[] = []
  const catalogs = await Promise.all(target.group.members.filter(member => member.names.length).map(async member => {
    const server = target.servers.find(item => item.id === member.serverId && item.enabled)
    if (!server) return { member, server, tools: [] as any[] }
    const tools = await publishedTools({ ...server, platformSignal: signal ?? server.platformSignal }, unavailable)
    return { member, server, tools }
  }))
  for (const { member, server, tools } of catalogs) {
    for (const tool of tools) {
      if (member.names.includes(tool.name) && allowsNamedGroupTool(server, tool.name, compositionGroup)
        && (!compositionGroup || !hasReservedGroupToolOrigin(tool))) {
        const name = `mcp__${serverName(server)}__${tool.name}`
        result.push({ ...tool, name, _meta: { ...tool._meta,
          [GROUP_TOOL_META_KEY]: { serverId: server.id, kind: 'tool', sourceName: tool.name } } })
      }
    }
  }
  return result
}

async function legacyToolOwner(target: Target, name: string, signal?: AbortSignal): Promise<{ server: any; rawName: string } | undefined> {
  if (target.kind === 'agent') {
    if (target.server.tools.mode === 'selected' && !target.server.tools.names.includes(name)) return
    return { server: target.server, rawName: name }
  }
  const compositionGroup = hasGroupCompositionMember(target.group)
  for (const member of target.group.members) {
    const server = target.servers.find(item => item.id === member.serverId && item.enabled)
    if (!server) continue
    const prefix = `mcp__${serverName(server)}__`
    const rawName = name.slice(prefix.length)
    if (name.startsWith(prefix) && member.names.includes(rawName) && allowsNamedGroupTool(server, rawName, compositionGroup)) {
      if (compositionGroup) {
        const tools = await publishedTools({ ...server, platformSignal: signal ?? server.platformSignal }, [])
        const matches = tools.filter(tool => tool.name === rawName)
        if (!matches.length || matches.some(hasReservedGroupToolOrigin)) return
      }
      return { server, rawName }
    }
  }
}

function checkedOpenApiRead(binding: any, meta?: Record<string, unknown>): PublishedToolContract | undefined {
  const expected = meta?.[GROUP_TOOL_META_KEY] as {
    serverId?: unknown; kind?: unknown; sourceName?: unknown; httpOperation?: { method?: unknown; path?: unknown }
  } | undefined
  if (expected?.httpOperation === undefined) return
  const operation = namedOpenApiRead(binding)
  if (!operation || expected.serverId !== binding.server.id || expected.kind !== binding.kind || expected.sourceName !== binding.sourceName
    || expected.httpOperation?.method !== operation.method || expected.httpOperation?.path !== operation.path) {
    throw new Error('MCP 读取工具合同已变化，请重新发现工具')
  }
  return { inputSchema: binding.tool.inputSchema, httpOperation: binding.tool.httpOperation }
}

export async function callSelectedTool(target: Target, version: GroupVersion, name: string, args: any, meta?: Record<string, unknown>, signal?: AbortSignal,
  assertCurrent?: () => void): Promise<any> {
  const fixed = fixedCompositionRequest(meta)
  let owner
  let expected: PublishedToolContract | undefined
  if (target.kind === 'group' && version === 2) {
    const binding = await selectedV2Binding(target, name, signal)
    expected = checkedOpenApiRead(binding, meta)
    if (fixed && binding.kind !== 'tool') throw new Error('固定组合工具不属于当前 MCP 来源')
    if (binding.kind !== 'tool') return callResourceTool(target, binding, args, signal, assertCurrent)
    owner = { server: binding.server, rawName: binding.sourceName }
  } else owner = await legacyToolOwner(target, name, signal)
  if (!owner) throw new Error('工具不属于当前 MCP 范围')
  if (fixed && target.kind === 'group' && !owner.server.platformComposition) throw new Error('固定组合工具不属于当前 MCP 来源')
  assertCurrent?.()
  const invoke = () => callManagedTool({ ...owner.server, platformSignal: signal ?? owner.server.platformSignal }, owner.rawName, args, meta, expected)
  return owner.server.platformComposition && target.kind === 'group' ? compositionGroup.run(target.group.id, invoke) : invoke()
}

async function selectedV2Binding(target: GroupTarget, name: string, signal?: AbortSignal) {
  const unavailable: string[] = []
  const bindings = await groupToolBindings(target, signal, unavailable, name)
  const matches = bindings.filter(binding => binding.name === name || binding.aliases.includes(name))
  if (matches.length > 1 || matches.some(binding => binding.conflict)) throw new Error('MCP 分组工具名冲突，请调整分组选择并重新发现')
  const binding = matches[0]?.aliasResources?.[name] ?? matches[0]
  if (binding && (binding.tool || (binding.kind === 'tool' && binding.server.platformComposition))) return binding
  const unavailableSource = binding && unavailable.find(issue => isCatalogIssue(issue) && issue.startsWith(`${binding.server.id}: `))
  if (unavailableSource) throw new Error(`MCP 来源目录暂不可用（${unavailableSource}，本次未发起上游操作）`)
  throw new Error('工具不属于当前 MCP 范围或来源当前不可用')
}

export function assertGroupTarget(target: GroupTarget, currentTarget: (() => Target | undefined) | undefined,
  version: GroupVersion, request?: any): void {
  const digest = groupTargetDigest(target, version)
  const expected = request?.params?._meta?.[GROUP_TARGET_META_KEY]
  const endpointDigest = version === 2 ? expected?.endpointDigest : undefined
  const sameEndpoint = (value: GroupTarget) => endpointDigest === undefined || groupTargetDigest(value, 1) === endpointDigest
  const current = currentTarget?.()
  if (expected?.digest !== undefined && expected.digest !== digest || !sameEndpoint(target)
    || currentTarget && (!current || current.kind !== 'group' || groupTargetDigest(current, version) !== digest || !sameEndpoint(current))) {
    throw new Error('MCP 分组目标已变化')
  }
}
