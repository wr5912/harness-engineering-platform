import { setTimeout as delay } from 'node:timers/promises'
import { configuredMcpFetch, withClient } from '@harness-engineering-platform/hep-mcp/client-http'
import { configuredGroupTarget, snapshot, type validatedConfiguration } from '@harness-engineering-platform/hep-mcp/client-configuration'
import { registerManagement } from '@harness-engineering-platform/hep-mcp/management-dispatch'
import { connectionIssue } from '../contracts/connection-readiness.ts'
import { hasGroupCompositionMember, isPublishedCompositionGroup, isReservedCompositionToolName } from '../contracts/connections.ts'
import { callManagedTool, discoverServer, discoveryMetadata, GROUP_DISCOVERY_META_KEY, isCatalogIssue, publicToolName, publishedCatalog,
  readManagedResource, resolvedUrl, resourceCatalog, serverName, serverToolListing, type ToolListing } from './client-upstream.ts'
import { assertGroupTarget, businessGroupTargetDigest, callSelectedTool, compositionDiscoveryServer, discoveredCompositionBinding,
  GROUP_TARGET_META_KEY, GROUP_TOOL_META_KEY, groupCatalogMetadata, groupTargetMetadata,
  signedGroupCompositions, toolsFor, type GroupTarget, type GroupVersion } from './group-publication.ts'
import { readGroupResource, resourcesFor, sourceTemplate } from './group-resources.ts'
import { nativeMcpClient } from './native-client-runtime.ts'

export { assertConnectionReady } from '../contracts/connection-readiness.ts'
export { validateConfiguration } from '@harness-engineering-platform/hep-mcp/client-configuration'
export { send } from '@harness-engineering-platform/hep-mcp/management-dispatch'
export { GROUP_DISCOVERY_META_KEY, isCompositionPublicationSource, readManagedResource, resourceCatalog, serverName, sourceWireCatalog } from './client-upstream.ts'
export { assertGroupTarget, businessGroupTargetDigest, businessPublicationIdentity, businessToolsFor, callBusinessGroupTool, callSelectedTool,
  GROUP_ENDPOINT_META_KEY, GROUP_TARGET_META_KEY, GROUP_TOOL_META_KEY, groupCatalogMetadata, groupTargetDigest, groupTargetMetadata,
  toolsFor, type BusinessGroupTool, type GroupTarget, type GroupVersion, type Target } from './group-publication.ts'
export { readGroupResource, resourcesFor } from './group-resources.ts'

const { z, createScope, scopeParentOf, createMcpToolDefinition } = nativeMcpClient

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

async function discoverMountedTools(server: any, lifetime: AbortSignal, issues: string[] = []): Promise<ToolListing> {
  const signal = server.platformSignal ? AbortSignal.any([lifetime, server.platformSignal]) : lifetime
  const timeoutMs = Number.isSafeInteger(server.platformTimeoutMs) && server.platformTimeoutMs > 0
    ? Math.min(server.platformTimeoutMs, 10_000) : 10_000
  const discover = async (timeout: AbortSignal) => {
    signal.throwIfAborted()
    server.platformAssertCurrent?.()
    const target = { ...server, platformSignal: AbortSignal.any([signal, timeout]), platformCatalogIssues: issues }
    const catalog = await publishedCatalog(target, issues)
    const listing = catalog ? { tools: catalog.tools, resourceCapable: Boolean(catalog.resources.length || catalog.resourceTemplates.length) }
      : await serverToolListing(target)
    signal.throwIfAborted()
    server.platformAssertCurrent?.()
    return listing
  }
  const timeout = AbortSignal.timeout(timeoutMs)
  try { return await discover(timeout) }
  catch (error) {
    signal.throwIfAborted()
    if (!timeout.aborted && !transientDiscoveryFailure(error)) throw error
    await delay(250, undefined, { signal })
    return discover(AbortSignal.timeout(Math.min(timeoutMs, 4000)))
  }
}

async function disposeMountedServers(servers: MountedServers) {
  const mounted = [...servers.values()]
  servers.clear()
  await Promise.all(mounted.map(item => item.scope.dispose()))
}

type CurrentGroup = Parameters<GroupTransportRegistration>[2]
type PublicPath = (path: string) => string
type Warn = (message: string, error: unknown) => void
type WithToolContext = (execution: any, task: (signal?: AbortSignal) => Promise<any>, rawToolName?: string) => Promise<any>

function warnFor(ctx: any): Warn {
  return (message, error) => {
    const reasons: string[] = []
    const seen = new Set<unknown>()
    for (let cause: any = error; cause && !seen.has(cause); cause = cause.cause) {
      seen.add(cause)
      const reason = cause instanceof Error ? `${(cause as any).code ? `${(cause as any).code}: ` : ''}${cause.message}` : String(cause)
      if (!reasons.includes(reason)) reasons.push(reason)
    }
    ctx.logger?.warn(`${message}：${reasons.join('；')}；智能体继续运行，修复后可在 MCP 管理重试`)
  }
}

function localGroupServer(server: any, currentGroup: CurrentGroup) {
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
    listTools: (signal?: AbortSignal, issues?: string[]) => run(async target => ({
      tools: await toolsFor(target, 2, signal, issues),
      resourceCapable: !hasGroupCompositionMember(target.group),
    })),
    call: (name: string, args: any, meta?: Record<string, unknown>, signal?: AbortSignal) =>
      run((target, assertTarget) => callSelectedTool(target, 2, name, args, meta, signal, assertTarget), meta),
    resources: (kind: 'r' | 't', signal?: AbortSignal) => run(target => resourcesFor(target, kind, signal)),
    read: (uri: string, signal?: AbortSignal) => run((target, assertTarget) => readGroupResource(target, uri, signal, assertTarget)),
  } }
}

function createGroupBindings(ctx: any, config: any, publicPath: PublicPath, hasTransport: boolean) {
  const currentGroup: CurrentGroup = (id, current = snapshot(config)) => configuredGroupTarget(id, current)
  const selectedServers = (servers: any[]) => (config.mountServers ? config.mountServers(servers) : servers)
    .map((server: any) => localGroupServer(server, currentGroup))
  function groupConnection(id: string) {
    if (currentGroup(id)) {
      if (!hasTransport) throw new Error('本地 MCP 分组没有发布地址，请配置平台发布的 MCP URL')
      const server = { id, enabled: true,
        url: config.groupUrl ? config.groupUrl(id) : new URL(publicPath(`/mcp/groups/${id}/v2`), ctx.webServer.getOrigin()).href,
        headers: [{ name: 'Authorization', value: `Bearer ${config.sharedToken.get()}` }], tools: { mode: 'all', names: [] } }
      return { ...server, platformFetch: config.platformFetchForServer?.(server), platformMcpLocalTransport: config.platformMcpLocalTransport }
    }
    const server = snapshot(config).servers.find(item => item.id === id && item.enabled !== false)
    if (!server?.url) throw new Error('MCP 分组或远端连接不存在')
    return server
  }
  return { currentGroup, selectedServers, groupConnection }
}

type GroupBindings = ReturnType<typeof createGroupBindings>
type RegistrationCounts = Map<string, number>

function groupFetch(id: string, groupConnection: GroupBindings['groupConnection']) {
  return async (input: any, init: any = {}) => {
    const server = groupConnection(id)
    if (new URL(input instanceof Request ? input.url : String(input)).href !== new URL(server.url).href) throw new Error('MCP 当前连接地址已变化')
    const headers = new Headers(input instanceof Request ? input.headers : undefined)
    new Headers(init.headers).forEach((value, name) => headers.set(name, value))
    for (const header of server.headers ?? []) headers.set(header.name, header.value)
    const dispatch = await configuredMcpFetch(server, server.url) ?? fetch
    return dispatch(input, { ...init, headers })
  }
}

function sessionManager(config: any, { currentGroup, groupConnection }: GroupBindings, registeredTools: RegistrationCounts,
  withToolContext: WithToolContext, warn: Warn) {
  return {
    groupUrl: (id: string) => config.businessGroupUrl ? config.businessGroupUrl(id) : groupConnection(id).url,
    groupFetch: (id: string, sessionId?: string) => config.businessGroupFetch ? config.businessGroupFetch(id, sessionId) : groupFetch(id, groupConnection),
    currentGroup(id: string, version: GroupVersion = 1) {
      try {
        const target = currentGroup(id)
        if (!target) return
        const { digest: targetDigest, endpointDigest } = groupTargetMetadata(target, version)
        const businessTargetDigest = version === 2 ? businessGroupTargetDigest(target) : targetDigest
        const compositionPublication = version === 2 && isPublishedCompositionGroup(target.group)
        return { id, version, token: config.sharedToken.get(), targetDigest, ...(endpointDigest ? { endpointDigest } : {}),
          ...(compositionPublication ? { businessComposition: signedGroupCompositions(target) ? 'proved' : 'unavailable' } : {}),
          ...(businessTargetDigest !== targetDigest ? { businessTargetDigest } : {}) }
      } catch (error) { warn(`MCP 分组 ${id} 当前不可用`, error); return undefined }
    },
    resolveTool(serverId: string, rawName: string) {
      try {
        const server = snapshot(config).servers.find(item => item.id === serverId && item.enabled !== false)
        if (!server || server.tools?.mode === 'selected' && !server.tools.names.includes(rawName)) return undefined
        const name = publicToolName(serverName(server), rawName)
        return (registeredTools.get(`${serverId}\0${name}`) ?? 0) > 0 ? name : undefined
      } catch (error) { warn(`MCP 工具 ${serverId}/${rawName} 当前不可用`, error); return undefined }
    },
    async listGroupTools(id: string, version: GroupVersion = 2, signal?: AbortSignal) {
      const target = currentGroup(id)
      if (!target) {
        const server = groupConnection(id)
        type Listed = Awaited<ReturnType<import('@modelcontextprotocol/client').Client['listTools']>>
        const listed = await withClient<Listed>({ ...server, platformSignal: signal }, client => client.listTools(undefined, { signal }))
        return { ...listed, tools: listed.tools.filter((tool: any) => server.tools.mode === 'all' || server.tools.names.includes(tool.name)) }
      }
      const targetInfo = groupTargetMetadata(target, version)
      const unavailable: string[] = []
      const tools = await toolsFor(target, version, signal, unavailable)
      assertGroupTarget(target, () => currentGroup(id), version, { params: { _meta: { [GROUP_TARGET_META_KEY]: targetInfo } } })
      return { tools, _meta: { ...groupCatalogMetadata(targetInfo, true),
        ...(unavailable.length ? { [GROUP_DISCOVERY_META_KEY]: { unavailable } } : {}) } }
    },
    async callGroupTool(id: string, version: GroupVersion, name: string, args: any, meta: Record<string, unknown> | undefined, exec: any) {
      return withToolContext(exec, async signal => {
        const target = currentGroup(id)
        if (!target) return callManagedTool({ ...groupConnection(id), platformSignal: signal }, name, args, meta)
        const request = { params: { _meta: meta } }
        assertGroupTarget(target, () => currentGroup(id), version, request)
        const response = await callSelectedTool(target, version, name, args, meta, signal,
          () => assertGroupTarget(target, () => currentGroup(id), version, request))
        assertGroupTarget(target, () => currentGroup(id), version, request)
        return response
      })
    },
  }
}

type MountBatch = { preset: object; scopes: MountedServers; unavailable: Set<string>; signal: AbortSignal }
type ServerMount = {
  ctx: any
  config: any
  selectedServers: GroupBindings['selectedServers']
  registeredTools: RegistrationCounts
  registeredResourceServers: RegistrationCounts
  withToolContext: WithToolContext
  warn: Warn
}

function trackRegistration(counts: RegistrationCounts, id: string, notify: (present: boolean) => void) {
  const count = (counts.get(id) ?? 0) + 1
  counts.set(id, count)
  if (count === 1) notify(true)
  return () => {
    const remaining = (counts.get(id) ?? 1) - 1
    if (remaining) counts.set(id, remaining)
    else {
      counts.delete(id)
      notify(false)
    }
  }
}

function registerScopeResources(mount: ServerMount, scope: any, id: string, currentServer: () => any) {
  const { config, registeredResourceServers, withToolContext } = mount
  scope.ctx.inject(['mcpResources'], (inner: any) => {
    inner.mcpResources.register(id, { request: (request: any, execution: any) => withToolContext(execution, async signal => {
      const active = { ...currentServer(), platformSignal: signal }
      active.platformAssertCurrent?.()
      if (config.resourceServerEnabled?.(active) === false) throw new Error('当前 MCP 连接只发布工具')
      let result: any
      if (request.method === 'resources/list') result = { resources: await resourceCatalog(active, 'r') }
      else if (request.method === 'resources/templates/list') result = { resourceTemplates: await resourceCatalog(active, 't') }
      else if (request.method === 'resources/read' && typeof request.uri === 'string') result = await readManagedResource(active, request.uri)
      else throw new Error('不支持的 MCP Resource 操作')
      active.platformAssertCurrent?.()
      return result
    }) })
    inner.effect(() => trackRegistration(registeredResourceServers, id, present => config.onManagedResourceServer?.(id, present)), 'mcp-manager.group-resources')
  })
}

function registerScopeTool(mount: ServerMount, scope: any, server: any, tool: any, currentServer: () => any, signal: AbortSignal) {
  const { config, registeredTools, withToolContext } = mount
  const publicName = publicToolName(serverName(server), tool.name)
  let fixed = discoveredCompositionBinding(server, tool)
  const call = (args: any, execution: any) => withToolContext(execution, async authorized => {
    const active = { ...currentServer(), platformSignal: authorized }
    const binding = fixed?.harness
    const reply = await callManagedTool(active, tool.name, args, fixed)
    if (!binding?.contractDigest || binding.draft || !reply.isError
      || reply.structuredContent?.error?.code !== 'composition_implementation_changed') return reply
    const refreshedCatalog = await discoverMountedTools(active, signal).catch(() => undefined)
    const refreshed = discoveredCompositionBinding(active, refreshedCatalog?.tools.find(item => item.name === tool.name))
    const update = refreshed?.harness
    if (!update || update.compositionId !== binding.compositionId || update.versionId !== binding.versionId
      || update.contractDigest !== binding.contractDigest || update.draft || !update.expectedImplementationDigest
      || update.expectedImplementationDigest === binding.expectedImplementationDigest) return reply
    fixed = refreshed
    return callManagedTool(active, tool.name, args, refreshed)
  }, tool.name)
  scope.ctx.effect(() => {
    const unregister = scope.ctx.tools.register(createMcpToolDefinition(scope.ctx, {
      name: publicName, rawName: tool.name, description: tool.description ?? '', inputSchema: tool.inputSchema, outputSchema: tool.outputSchema, call,
    }))
    const release = trackRegistration(registeredTools, `${server.id}\0${publicName}`, present => config.onManagedTool?.(publicName, present))
    return () => {
      release()
      return unregister()
    }
  })
}

function toolIsVisible(config: any, server: any, item: any) {
  const selected = server.tools.mode === 'all' || server.tools.names.includes(item.name)
  return selected && (!config.hidePlatformCompositionTools || ![item.name, item._meta?.[GROUP_TOOL_META_KEY]?.sourceName].some(isReservedCompositionToolName))
}

async function mountDiscoveredServer(mount: ServerMount, batch: MountBatch, server: any, listing: ToolListing, catalogIssues: string[]) {
  const { ctx, config, selectedServers, warn } = mount
  const { preset, scopes, unavailable, signal } = batch
  const issues = [...new Set(catalogIssues.filter(isCatalogIssue))]
  if (issues.length) {
    unavailable.add(server.id)
    ctx.logger?.warn(`MCP 服务 ${server.id} 的平台发布目录状态：${issues.join('；')}`)
  } else unavailable.delete(server.id)
  const tools = listing.tools.filter((item: any) => toolIsVisible(config, server, item))
  const exposeResources = listing.resourceCapable && config.resourceServerEnabled?.(server) !== false
  const signature = JSON.stringify([exposeResources, tools])
  const existing = scopes.get(server.id)
  if (existing?.signature === signature) return
  if (existing) {
    scopes.delete(server.id)
    await existing.scope.dispose()
  }
  signal.throwIfAborted()
  const scope = createScope(ctx, preset)
  scopes.set(server.id, { scope, signature })
  try {
    server.platformAssertCurrent?.()
    const currentServer = () => {
      const current = snapshot(config)
      const latest = selectedServers(current.servers).find((item: any) => item.id === server.id && item.enabled !== false)
      if (!latest) throw new Error('MCP 服务器已停用或移除')
      return latest
    }
    if (exposeResources) registerScopeResources(mount, scope, server.id, currentServer)
    for (const tool of tools) registerScopeTool(mount, scope, server, tool, currentServer, signal)
  } catch (error) {
    scopes.delete(server.id)
    await scope.dispose()
    unavailable.add(server.id)
    warn(`MCP 服务 ${server.id} 工具注册失败，本次 Session 不装载该服务`, error)
  }
}

async function loadServers(mount: ServerMount, selected: any[], batch: MountBatch) {
  if (selected.length > 1) {
    const results = await Promise.allSettled(selected.map(server => loadServers(mount, [server], batch)))
    const failed = results.find(result => result.status === 'rejected') as PromiseRejectedResult | undefined
    if (failed) throw failed.reason
    return
  }
  const enabled = selected.filter(server => server.enabled && (server.platformLocalGroup
    || !connectionIssue(server) && (server.platformComposition || server.specUrl || resolvedUrl(server))))
  const catalogIssues = enabled.map((): string[] => [])
  const discoveries = await Promise.allSettled(enabled.map((server, index) => discoverMountedTools(server, batch.signal, catalogIssues[index])))
  batch.signal.throwIfAborted()
  for (const [index, server] of enabled.entries()) {
    const result = discoveries[index]
    if (result.status === 'rejected') {
      if (server.platformSignal?.aborted) throw result.reason
      mount.warn(`MCP 服务 ${server.id} 工具发现失败，本次 Session 不装载该服务`, result.reason)
      batch.unavailable.add(server.id)
      continue
    }
    await mountDiscoveredServer(mount, batch, server, result.value, catalogIssues[index])
  }
}

type MountedPreset = {
  version: string
  ready: Promise<MountedServers>
  users: number
  controller: AbortController
  unavailable: Set<string>
  compositionReady?: Promise<void>
  retry?: Promise<void>
}
type PresetMounts = Map<object, MountedPreset>

async function disposePreset(entry: MountedPreset) {
  entry.controller.abort()
  await entry.retry?.catch(() => {})
  await entry.ready.then(disposeMountedServers, () => {})
}

function mountPreset(mount: ServerMount, preset: object, servers: any[], version: string, previous?: MountedPreset): MountedPreset {
  const unavailable = new Set<string>()
  const controller = new AbortController()
  const scopes: MountedServers = new Map()
  const disposed = previous ? disposePreset(previous) : Promise.resolve()
  const compositions = servers.filter(server => server.enabled && compositionDiscoveryServer(server))
  const others = servers.filter(server => !compositionDiscoveryServer(server))
  const load = (selected: any[]) => disposed.then(() => loadServers(mount, selected, { preset, scopes, unavailable, signal: controller.signal }))
  const compositionReady = compositions.length ? load(compositions) : undefined
  const ready = Promise.allSettled([compositionReady, load(others)]).then(async results => {
    const failed = results.find(result => result.status === 'rejected')
    if (!failed) return scopes
    await disposeMountedServers(scopes)
    throw failed.reason
  })
  return { version, users: 0, ready, unavailable, controller, compositionReady }
}

function retainPreset(agent: any, preset: object, active: MountedPreset, mounted: PresetMounts) {
  const release = async () => {
    active.users--
    if (active.users !== 0) return
    if (mounted.get(preset) === active) mounted.delete(preset)
    await disposePreset(active)
  }
  active.users++
  agent.ctx.effect(() => release, 'mcp-manager.agent')
}

async function refreshPreset(mount: ServerMount, preset: object, active: MountedPreset, mounted: PresetMounts, servers: any[], reused: boolean) {
  try {
    await active.ready
    if (active.users === 0) return
    const refresh = servers.filter(server => active.unavailable.has(server.id) || compositionDiscoveryServer(server))
    if (!reused || !refresh.length) return
    if (active.users === 0 || mounted.get(preset) !== active) return
    active.retry ??= (async () => {
      const scopes = await active.ready
      await loadServers(mount, refresh, { preset, scopes, unavailable: active.unavailable, signal: active.controller.signal })
    })().finally(() => { active.retry = undefined })
    await active.retry
  } catch (error) {
    if (!active.controller.signal.aborted) mount.warn('MCP 工具装载未完成', error)
  }
}

async function waitForCompositions(active: MountedPreset, ready: Promise<void>, signal?: AbortSignal) {
  signal?.throwIfAborted()
  const lifetime = signal ? AbortSignal.any([signal, active.controller.signal]) : active.controller.signal
  if (lifetime.aborted) return
  const { promise, resolve } = Promise.withResolvers<void>()
  const abort = () => resolve()
  lifetime.addEventListener('abort', abort, { once: true })
  try {
    await Promise.race([ready.catch(() => {}), promise])
  } finally { lifetime.removeEventListener('abort', abort) }
  signal?.throwIfAborted()
}

function registerAgentMounts(mount: ServerMount) {
  const { ctx, config, selectedServers, warn } = mount
  const mounted: PresetMounts = new Map()
  try { snapshot(config) } catch (error) { warn('MCP 配置不可用', error) }
  if (config.autoMountServers === false) return
  ctx.on('agent/created', async ({ agent, signal }: any) => {
    const preset = scopeParentOf(agent)
    if (!preset) return
    let current: ReturnType<typeof snapshot>
    try {
      current = snapshot(config)
      current.servers = selectedServers(current.servers)
    } catch (error) { warn('MCP 配置不可用，本次 Session 不装载 MCP 工具', error); return }
    const version = JSON.stringify([current.servers, current.groups, current.sharedToken])
    const previous = mounted.get(preset)
    const reused = previous?.version === version
    const active = reused ? previous : mountPreset(mount, preset, current.servers, version, previous)
    if (!reused) mounted.set(preset, active)
    retainPreset(agent, preset, active, mounted)
    const refreshed = refreshPreset(mount, preset, active, mounted, current.servers, reused)
    if (active.compositionReady) {
      await waitForCompositions(active, reused ? refreshed : active.compositionReady, signal)
    }
  }, { prepend: true })
}

function registerSdkPublishedRead(ctx: any, currentGroup: CurrentGroup,
  register: (readGroup: CurrentGroup, lifetime: AbortSignal) => void) {
  const lifetime = new AbortController()
  ctx.effect(() => () => lifetime.abort())
  register(currentGroup, lifetime.signal)
}

export function apply(ctx: any, config: any, registerTransport?: GroupTransportRegistration): void {
  const publicPath: PublicPath = path => ctx.webServer.publicPath?.(path) ?? path
  const withToolContext: WithToolContext = (execution, task, rawToolName) => config.withToolContext
    ? config.withToolContext(execution, task, rawToolName) : task(execution?.signal)
  const warn = warnFor(ctx)
  const registeredTools: RegistrationCounts = new Map()
  const bindings = createGroupBindings(ctx, config, publicPath, Boolean(registerTransport))
  ctx.provide('mcpSessionManager', sessionManager(config, bindings, registeredTools, withToolContext, warn))
  if (config.registerSdkPublishedRead) registerSdkPublishedRead(ctx, bindings.currentGroup, config.registerSdkPublishedRead)
  registerTransport?.(ctx, config, bindings.currentGroup)
  registerManagement(ctx, config, publicPath, Boolean(registerTransport), {
    callManagedTool, discoverServer, resourceCatalog, discoveryMetadata, readManagedResource, sourceTemplate,
  })
  registerAgentMounts({
    ctx, config, selectedServers: bindings.selectedServers, registeredTools, registeredResourceServers: new Map(), withToolContext, warn,
  })
}
