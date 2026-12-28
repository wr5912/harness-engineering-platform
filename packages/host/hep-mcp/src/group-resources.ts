import { UriTemplate } from '@modelcontextprotocol/client'
import { hasGroupCompositionMember } from '../contracts/connections.ts'
import { inspectOpenApiTemplate, isOpenApiResourceSource, resolveGroupResourceAddress, resourceAddressIdentity } from '../contracts/resource-address.ts'
import { isCompositionPublicationSource, publishedCatalog, readManagedResource, resourceCatalog } from './client-upstream.ts'
import type { GroupTarget } from './group-publication.ts'
import { nativeMcpClient } from './native-client-runtime.ts'

const { validateJsonSchemaValue } = nativeMcpClient

function groupResourceUri(groupId: string, serverId: string, kind: 'r' | 't', sourceUri: string): string {
  return `mcp-group:/${groupId}/${serverId}/${kind}/${Buffer.from(sourceUri, 'utf8').toString('base64url')}`
}

export function sourceTemplate(value: string): { template: any; variableNames: string[]; requiredNames: string[] } {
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

type CatalogTemplate = { uriTemplate: string; inputSchema: { properties: Record<string, unknown>; required?: string[] } }
type CompatibleTemplate = Extract<ReturnType<typeof inspectOpenApiTemplate>, { publishedUri: string }>
type TemplateBinding = { sourceUri: string; item: CatalogTemplate; exact: boolean; omittedQueryNames?: string[] }

function templateBinding(item: CatalogTemplate, compatible: CompatibleTemplate | null): TemplateBinding {
  if (!compatible) return { sourceUri: item.uriTemplate, exact: true, omittedQueryNames: undefined, item }
  const sourceUri = compatible.publishedUri
  const required = item.inputSchema.required?.filter(name => compatible.names.includes(name))
  return { sourceUri, exact: false, omittedQueryNames: compatible.added.map(parameter => parameter.name), item: {
    ...item, uriTemplate: sourceUri,
    inputSchema: {
      ...item.inputSchema,
      properties: Object.fromEntries(compatible.names.map(name => [name, item.inputSchema.properties[name]])),
      required: required?.length ? required : undefined,
    },
  } }
}

function currentTemplate(server: any, saved: string, candidates: Set<string>, catalog: CatalogTemplate[], unavailable: string[]) {
  const exact = resolveGroupResourceAddress(server, saved, candidates)
  const drift = exact ? null : inspectOpenApiTemplate(saved, catalog)
  const compatible = drift?.state === 'compatible' ? drift : null
  if (!exact && !compatible) {
    unavailable.push(`${server.id}: ${saved}（已选资源当前不可用）`)
    return
  }
  const current = compatible ? compatible.item.uriTemplate : exact!
  const matches = catalog.filter(item => item.uriTemplate === current)
  if (matches.length !== 1) {
    unavailable.push(`${server.id}: ${saved}（来源资源模板重复）`)
    return
  }
  return { current, compatible, item: matches[0] }
}

function openApiTemplateBindings(server: any, selected: string[], source: any, unavailable: string[]) {
  const catalog: CatalogTemplate[] = source.resourceTemplates
  const candidates = new Set<string>(catalog.map(item => item.uriTemplate))
  const bindings = new Map<string, TemplateBinding[]>()
  for (const saved of selected) {
    const found = currentTemplate(server, saved, candidates, catalog, unavailable)
    if (!found) continue
    const { current, compatible, item } = found
    const sourceUri = compatible ? compatible.publishedUri : current
    const entries = bindings.get(current) ?? []
    if (!entries.some(entry => entry.sourceUri === sourceUri)) entries.push(templateBinding(item, compatible))
    bindings.set(current, entries)
  }
  return [...bindings].flatMap(([current, entries]) => {
    const preferred = entries.length === 1 ? entries[0] : entries.find(entry => entry.exact)
    if (entries.length > 1) unavailable.push(`${server.id}: ${current}（多个已选模板指向同一资源）`)
    return preferred ? [{ ...preferred, source, current }] : []
  })
}

type GroupMember = GroupTarget['group']['members'][number]
type ResourceCatalog = { server?: any; selected: string[]; catalog: any[]; source?: any; failed?: boolean }
type ResourceKind = 'r' | 't'

async function fetchResourceCatalog(target: GroupTarget, member: GroupMember, kind: ResourceKind, execution: boolean,
  unavailable: string[], signal?: AbortSignal, discoverySignal = signal): Promise<ResourceCatalog> {
  const selected = kind === 'r' ? member.resourceUris ?? [] : member.resourceTemplates ?? []
  const server = target.servers.find(item => item.id === member.serverId && item.enabled)
  if (!server || isCompositionPublicationSource(server)) return { server, selected: [], catalog: [] }
  if (!selected.length) return { server, selected, catalog: [] }
  try {
    const active = { ...server, platformSignal: discoverySignal ?? server.platformSignal }
    if (kind === 't' && server.specUrl && !server.platformSource) {
      const published = !execution && await publishedCatalog(active, unavailable)
      const source = published || await server.platformOpenApi.loadOpenApi(active)
      if (published && !published.resourceTemplates.length) return { server, selected: [], catalog: [] }
      return { server, selected, catalog: source.resourceTemplates, source }
    }
    const catalog = await resourceCatalog(active, kind, execution ? undefined : unavailable)
    if (!execution && active.platformPublishedCatalog && !catalog.length) return { server, selected: [], catalog }
    return { server, selected, catalog }
  } catch (error) {
    if (execution || signal?.aborted) throw error
    return { server, selected, catalog: [], failed: true }
  }
}

function selectedAddresses(server: any, selected: string[], candidates: Set<string>, unavailable: string[]) {
  const resolved = new Set<string>()
  for (const address of selected) {
    const current = resolveGroupResourceAddress(server, address, candidates)
    if (current) resolved.add(current)
    else unavailable.push(`${server.id}: ${address}（已选资源当前不可用）`)
  }
  return resolved
}

function publishableResources(groupId: string, kind: ResourceKind, { server, selected, catalog, failed, source }: ResourceCatalog,
  unavailable: string[], uris: Set<string>): any[] {
  if (!server) return []
  if (failed) unavailable.push(server.id)
  const candidates = new Set<string>(catalog.map(item => kind === 'r' ? item.uri : item.uriTemplate))
  const resolved = source ? undefined : selectedAddresses(server, selected, candidates, unavailable)
  const entries = source ? openApiTemplateBindings(server, selected, source, unavailable)
    : catalog.map(item => ({ item, source: undefined, current: undefined, exact: true }))
  return entries.flatMap(entry => {
    const { item, current } = entry
    const sourceUri = kind === 'r' ? item.uri : item.uriTemplate
    if (resolved && !resolved.has(sourceUri)) return []
    const identity = resourceAddressIdentity(sourceUri)
    const stable = isOpenApiResourceSource(server) && (!entry.exact || resolveGroupResourceAddress(server, identity, candidates) === sourceUri)
    const uri = groupResourceUri(groupId, server.id, kind, stable ? identity : sourceUri)
    if (uris.has(uri)) throw new Error('MCP 分组 Resource URI 重复')
    uris.add(uri)
    let parsed: ReturnType<typeof sourceTemplate> | undefined
    if (kind === 't') {
      try { parsed = sourceTemplate(sourceUri) }
      catch { unavailable.push(`${server.id}: ${sourceUri}（不支持的资源模板）`); return [] }
    }
    return [{ server, kind, item, uri, parsed, source, current, omittedQueryNames: 'omittedQueryNames' in entry ? entry.omittedQueryNames : undefined }]
  })
}

async function selectedResources(target: GroupTarget, kind: 'r' | 't', signal?: AbortSignal, unavailable: string[] = [],
  discoverySignal = signal, execution = false): Promise<any[]> {
  if (hasGroupCompositionMember(target.group)) return []
  const uris = new Set<string>()
  const catalogs = await Promise.all(target.group.members.map(member =>
    fetchResourceCatalog(target, member, kind, execution, unavailable, signal, discoverySignal)))
  return catalogs.flatMap(catalog => publishableResources(target.group.id, kind, catalog, unavailable, uris))
}

export async function resourcesFor(target: GroupTarget, kind: 'r' | 't', signal?: AbortSignal, unavailable: string[] = []): Promise<any[]> {
  return (await selectedResources(target, kind, signal, unavailable)).map(({ item, uri, parsed }) => kind === 'r'
    ? { ...item, uri } : { ...item, uriTemplate: `${uri}{?${parsed.variableNames.join(',')}}` })
}

export async function resourceToolsFor(target: GroupTarget, signal?: AbortSignal, unavailable: string[] = [], limited = false): Promise<any[]> {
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

export async function callResourceTool(target: GroupTarget, binding: any, args: any, signal?: AbortSignal, assertCurrent?: () => void) {
  const { tool, uri, parsed, server } = binding
  const violations = validateJsonSchemaValue(tool.inputSchema, args, '')
  if (violations.length) throw new Error(`资源工具参数无效：${violations.join('; ')}`)
  const query = Object.entries(args).map(([key, value]) => `${key}=${(Array.isArray(value) ? value : [value]).map(item => encodeURIComponent(String(item))).join(',')}`).join('&')
  const response = binding.source?.operations ? await readBoundOpenApiTemplate(binding, uri, args, assertCurrent)
    : await readGroupResource(target, parsed && query && !server.specUrl ? `${uri}?${query}` : uri, signal, assertCurrent,
      server.specUrl ? args : undefined)
  return { content: response.contents.map((item: any) => ({ type: 'text', text: typeof item.text === 'string' ? item.text
    : `资源 ${item.uri} 返回二进制内容（${item.mimeType || '未知类型'}），请通过资源读取接口获取。` })),
    structuredContent: response }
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
  if (hasGroupCompositionMember(target.group)) throw new Error('当前 MCP 分组只发布工具')
  const proxy = parseProxyResourceUri(uri)
  const member = target.group.members.find(item => item.serverId === proxy.serverId)
  const selected = proxy.kind === 'r' ? member?.resourceUris ?? [] : member?.resourceTemplates ?? []
  const server = target.servers.find(item => item.id === proxy.serverId && item.enabled)
  if (proxy.groupId !== target.group.id || !member || !server || isCompositionPublicationSource(server) || !selected.length) {
    throw new Error('Resource URI 不属于当前 MCP 分组')
  }
  if (proxy.kind === 't' && server.specUrl && !server.platformSource) {
    return readSelectedOpenApiTemplate({ ...target, group: { ...target.group, members: [member] } }, server, proxy, uri, signal, assertCurrent, args)
  }
  const upstreamUri = await selectedUpstreamUri(server, selected, proxy, signal, args)
  assertCurrent?.()
  server.platformAssertCurrent?.()
  const response = await readManagedResource({ ...server, platformSignal: signal ?? server.platformSignal }, upstreamUri, args)
  return { ...response, contents: response.contents?.map((item: any) => ({ ...item, uri })) ?? [] }
}

type ResourceAddress = ReturnType<typeof parseProxyResourceUri>

async function readSelectedOpenApiTemplate(target: GroupTarget, server: any, proxy: ResourceAddress, uri: string,
  signal?: AbortSignal, assertCurrent?: () => void, args?: Record<string, unknown>) {
  const bindings = await selectedResources(target, 't', signal, [], signal, true)
  const published = new Set<string>(bindings.map(binding => binding.item.uriTemplate))
  const matched = resolveGroupResourceAddress(server, proxy.sourceUri, published)
  const binding = bindings.find(binding => binding.item.uriTemplate === matched)
  if (!binding) throw new Error('Resource URI 不属于当前 MCP 分组或已不可用')
  if (args !== undefined) {
    const violations = validateJsonSchemaValue(binding.item.inputSchema, args, '')
    if (violations.length) throw new Error(`资源工具参数已变化：${violations.join('; ')}`)
    return readBoundOpenApiTemplate(binding, uri, args, assertCurrent)
  }
  const values = requiredTemplateValues(proxy.query, binding.parsed)
  const wireValues = Object.fromEntries(Object.entries(values).map(([name, value]) => [name, Array.isArray(value) ? value.join(',') : value]))
  return readBoundOpenApiTemplate(binding, uri, wireValues, assertCurrent, true)
}

function requiredTemplateValues(query: string | undefined, { variableNames, requiredNames }: ReturnType<typeof sourceTemplate>) {
  const values = templateValues(query, variableNames)
  if (requiredNames.some(name => !Object.hasOwn(values, name))) throw new Error('Resource URI 模板缺少路径参数')
  return values
}

async function selectedUpstreamUri(server: any, selected: string[], proxy: ResourceAddress, signal?: AbortSignal, args?: Record<string, unknown>) {
  const catalog = await resourceCatalog({ ...server, platformSignal: signal ?? server.platformSignal }, proxy.kind)
  const candidates = new Set<string>(catalog.map(item => proxy.kind === 'r' ? item.uri : item.uriTemplate))
  const currentUri = resolveGroupResourceAddress(server, proxy.sourceUri, candidates)
  if (!currentUri || !selected.some(value => resolveGroupResourceAddress(server, value, candidates) === currentUri)) {
    throw new Error('Resource URI 不属于当前 MCP 分组或已不可用')
  }
  const sources = catalog.filter(item =>
    (proxy.kind === 'r' ? item.uri : item.uriTemplate) === currentUri)
  if (sources.length !== 1) throw new Error(sources.length ? '来源 Resource URI 重复' : '已选 Resource 在来源中不可用')
  if (proxy.kind === 't' && args === undefined) {
    const parsed = sourceTemplate(currentUri)
    return parsed.template.expand(requiredTemplateValues(proxy.query, parsed))
  }
  return currentUri
}
