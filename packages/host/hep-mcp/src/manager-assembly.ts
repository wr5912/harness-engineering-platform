import type { Context } from '@deepseek-ai/cordis'
import type { ConnectionRpcHandler } from '@deepseek-ai/dsh-client-connection'
import { createMcpAccess } from '@harness-engineering-platform/hep-business-control/mcp-access'
import { resolveGatewayInstance } from '@harness-engineering-platform/hep-instances/business-instance'
import { platformEntryUrl, platformGroupServer, platformGroupUrl, platformSourceServer, platformSourceUrl } from '../contracts/platform-links.ts'
import { platformMcpConfigurationScope, readPlatformMcpSharedToken } from '../contracts/mcp-configuration-scope.ts'
import { McpConfigStore } from '@harness-engineering-platform/hep-mcp/configuration-store'
import * as manager from '@harness-engineering-platform/hep-mcp/client-core'
import { withDraftInstance } from '@harness-engineering-platform/hep-mcp/draft-bindings'
import type { McpHttpDiagnostic, McpLocalTransport } from '@harness-engineering-platform/hep-mcp/client-http'
import type { McpConfiguration, McpCredentialProjection } from '../contracts/configuration-shape.ts'
import type { ManagerConfig } from '../contracts/manager-services.ts'
import type { CompositionExtension, CompositionProviderRegistry } from '../contracts/composition-runtime.ts'
import { readCompositionResult, type ReadCompositionResult } from '../contracts/composition-results.ts'
import { assertConnectionReady } from '../contracts/connection-readiness.ts'
import type { ContractStatus, PublishedCatalog, RetainedToolCatalog } from '../contracts/contract-catalog.ts'
import { bindPlatformGroupConnection, COMPOSITION_SERVICE_ID, hasGroupCompositionMember, isReservedCompositionToolName, mountMcpServers } from '../contracts/connections.ts'
import { resolveGroupResourceAddress } from '../contracts/resource-address.ts'
import type { createSdkPublishedRead, ReadGroup } from './sdk-published-read.ts'
import { createSourcePublicationAccess } from './source-publication-access.ts'

export const { name, Config, validateConfiguration } = manager
export const inject = manager.inject
const connectionFields = ['insecureSkipVerify', 'specUrl', 'url', 'managementUrl', 'authType', 'authHeader', 'loginUrl',
  'loginTokenPath', 'apiKey', 'loginUsername', 'loginPassword', 'headers'] as const

function businessGroups(candidateServers: any[], candidateGroups: any[], platform: { servers: any[]; groups: any[] }): any[] {
  const direct = new Set(candidateServers.map(server => server.id))
  return candidateGroups.flatMap(group => {
    if (group.members.every((member: any) => direct.has(member.serverId))) return [group]
    const saved = platform.groups.find(value => value.id === group.id)
    if (!saved) return []
    const members = group.members.flatMap((member: any) => {
      if (direct.has(member.serverId)) return [member]
      const selected = saved.members.find((value: any) => value.serverId === member.serverId)
      const source = platform.servers.find(server => server.id === member.serverId && server.enabled !== false)
      if (!selected || !source) return []
      const names = member.names.filter((name: string) => selected.names.includes(name))
      const currentResources = (values: string[], allowed: string[]) => values.flatMap(uri => {
        const current = resolveGroupResourceAddress(source, uri, new Set(allowed))
        return current ? [current] : []
      })
      const resourceUris = currentResources(member.resourceUris ?? [], selected.resourceUris ?? [])
      const resourceTemplates = currentResources(member.resourceTemplates ?? [], selected.resourceTemplates ?? [])
      return names.length || resourceUris.length || resourceTemplates.length
        ? [{ ...member, names, resourceUris, resourceTemplates }] : []
    })
    return members.length ? [{ ...group, members }] : []
  })
}

function businessServers(assetRoot: string, candidateServers: any[], platformServers: any[]): any[] {
  const platformById = new Map(platformServers.map(server => [server.id, server]))
  return candidateServers.map(candidate => {
    const bound = bindPlatformGroupConnection(candidate, id => platformGroupUrl(assetRoot, id))
    if (bound) return { ...bound, platformConnection: 'group' }
    const current = platformById.get(candidate.id)
    const server = { ...candidate }
    for (const field of connectionFields) delete server[field]
    if (!current) return { ...server, enabled: false }
    for (const field of connectionFields) if (Object.hasOwn(current, field)) server[field] = current[field]
    const candidateTools = candidate.tools
    const platformTools = current.tools
    const tools = candidateTools.mode === 'selected'
      ? { ...candidateTools, names: candidateTools.names.filter((name: string) => platformTools.mode === 'all' || platformTools.names.includes(name)) }
      : platformTools.mode === 'selected' ? platformTools : candidateTools
    const projected = { ...server, enabled: candidate.enabled !== false && current.enabled !== false, tools }
    for (const field of connectionFields) delete projected[field]
    return { ...projected, url: platformSourceUrl(assetRoot, candidate.id), headers: [], platformConnection: 'source',
      platformSource: { kind: current.specUrl ? 'openapi' : 'mcp', endpoint: current.specUrl || current.url } }
  })
}

export interface PlatformMcpServices {
  assetRoot?: string
  control?: () => ConnectionRpcHandler | undefined
  manager: typeof manager
  compositionProviders?: CompositionProviderRegistry
  mcpLocalTransport?: McpLocalTransport
  publishedService(assetRoot: string, extension: CompositionExtension): any
  compositionClient(assetRoot: string, servers: () => any[], extension: CompositionExtension): {
    compositionHandler: ConnectionRpcHandler; platformClient: any
  }
  connectionOrigins(server: any): Promise<Set<string>>
  assertContract?(serverId: string, operationId: string): Promise<void>
  configurationChanged?(): void
  observeInvocation?<T>(serverId: string, operationId: string, dispatch: () => Promise<T>): Promise<T>
  saveRegistry?(revision: string, value: McpConfiguration): Promise<McpCredentialProjection>
  acceptContract?(current: () => any, digest: string, signal?: AbortSignal): Promise<ContractStatus>
  retainedTools?(server: unknown, error?: unknown): Promise<RetainedToolCatalog | undefined>
  publishedCatalog?(server: unknown): Promise<PublishedCatalog>
  createSdkPublishedRead?: typeof createSdkPublishedRead
}

export function apply(ctx: Context, suppliedConfig: ManagerConfig) {
  applyManager(ctx, suppliedConfig)
}

function managerWorkspace(assetRoot: string, suppliedConfig: ManagerConfig, businessRuntime: boolean,
  mcpManager: typeof manager, publishedService: () => any) {
  const scope = platformMcpConfigurationScope(assetRoot)
  const store = new McpConfigStore(scope, value => {
    if (value.servers.some(server => server.id === COMPOSITION_SERVICE_ID || server.platformComposition)) {
      throw new Error('platform-compositions 是已发布编排的保留服务 ID')
    }
    const service = businessRuntime ? { id: COMPOSITION_SERVICE_ID, enabled: true,
      url: platformSourceUrl(assetRoot, COMPOSITION_SERVICE_ID), tools: { mode: 'all', names: [] } } : publishedService()
    const servers = businessRuntime ? businessServers(assetRoot, value.servers, value.servers) : value.servers
    mcpManager.validateConfiguration({ ...value, servers: service ? [...servers, service] : servers })
  })
  if (!businessRuntime) {
    if (!scope.authority) store.ensureGroupToken()
    store.prepareRuntimeCatalog()
  }
  const businessCatalog = () => store.readBusinessCatalog()
  const readConfiguration = () => {
    if (!businessRuntime) return store.view().value
    const current = businessCatalog(), declared = suppliedConfig.servers.get()
    const groups = businessGroups(declared, suppliedConfig.groups.get(), current)
    const servers = [...declared]
    for (const member of groups.flatMap(group => group.members)) if (!declared.some(server => server.id === member.serverId)) {
      const existing = servers.find(server => server.id === member.serverId)
      if (existing) existing.tools.names = [...new Set([...existing.tools.names, ...member.names])]
      else servers.push({ id: member.serverId, enabled: true, tools: { mode: 'selected', names: [...member.names] } })
    }
    return { servers: businessServers(assetRoot, servers, current.servers), groups, sharedToken: suppliedConfig.sharedToken?.get() ?? '' }
  }
  const config = { ...suppliedConfig,
    servers: { get: () => readConfiguration().servers },
    groups: { get: () => readConfiguration().groups },
    sharedToken: { get: () => readConfiguration().sharedToken },
  }
  const withPublishedService = (servers: any[]) => {
    if (servers.some(server => server.id === COMPOSITION_SERVICE_ID || server.platformComposition)) throw new Error('platform-compositions 是已发布编排的保留服务 ID')
    if (businessRuntime) return servers
    const service = publishedService()
    return service ? [...servers, service] : servers
  }
  return { store, businessCatalog, config, readConfiguration, withPublishedService }
}

function compositionResultReader(compositionHandler: ConnectionRpcHandler | undefined, groups: ManagerConfig['groups']): ReadCompositionResult | undefined {
  if (!compositionHandler) return
  return (request, signal) => {
    const allowsTool = (toolName: string) => {
      if (isReservedCompositionToolName(toolName)) return false
      const group = groups.get().find((item: { id: string }) => item.id === request.groupId)
      return group?.members.some((member: { serverId: string; names: string[] }) => member.serverId === COMPOSITION_SERVICE_ID
        && member.names.includes(toolName)) ?? false
    }
    return readCompositionResult(compositionHandler, request, allowsTool, signal)
  }
}

function publicationForGroup(ctx: Context, id: string) {
  const group: ReturnType<NonNullable<ManagerConfig['currentGroup']>> = (ctx as any).mcpSessionManager?.currentGroup(id, 2)
  const { targetDigest, businessTargetDigest, endpointDigest, businessComposition } = group ?? {}
  if (!targetDigest || !endpointDigest || businessComposition === 'unavailable') return
  return { targetDigest: businessTargetDigest ?? targetDigest, endpointDigest, requiresSelectedGroup: businessComposition === 'proved' }
}

export function applyManager(ctx: Context, suppliedConfig: ManagerConfig, platform?: PlatformMcpServices) {
  const assetRoot = platform?.assetRoot ?? process.env.HARNESS_ASSET_ROOT
  if (!assetRoot) throw new Error('未设置 HARNESS_ASSET_ROOT')
  const businessRuntime = (ctx as any).get('businessRuntime')
  const mcpManager = platform?.manager ?? manager
  const compositionExtension: CompositionExtension = { providerSnapshot: platform?.compositionProviders?.snapshot }
  const publishedService = () => platform?.publishedService(assetRoot, compositionExtension)
  const { store, businessCatalog, config, readConfiguration, withPublishedService } = managerWorkspace(
    assetRoot, suppliedConfig, Boolean(businessRuntime), mcpManager, publishedService,
  )
  let dispatch: ManagerConfig['dispatch']
  const { compositionHandler, platformClient } = platform?.compositionClient(assetRoot, () => config.servers.get(), compositionExtension) ?? {}
  const createSdkPublication = !businessRuntime ? platform?.createSdkPublishedRead : undefined
  const access = createMcpAccess(ctx, { assetRoot, businessRuntime: Boolean(businessRuntime),
    servers: () => config.servers.get(), source: createSourcePublicationAccess(() => store.view().value, Boolean(businessRuntime)),
    readSharedToken: () => readPlatformMcpSharedToken(assetRoot),
    resolveGatewayInstance: selected => resolveGatewayInstance(assetRoot, selected),
    withDraftInstance, assertConnectionReady,
    publicationForGroup: id => publicationForGroup(ctx, id), host: platform })
  mcpManager.apply(ctx, { ...config, platformClient, autoMountServers: Boolean(businessRuntime),
    hidePlatformCompositionTools: Boolean(businessRuntime),
    registerSdkPublishedRead: createSdkPublication
      ? (readGroup: ReadGroup, lifetime: AbortSignal) => ctx.provide('platformMcpSdkRead', createSdkPublication(readGroup, lifetime))
      : undefined,
    platformMcpObserver: (diagnostic: McpHttpDiagnostic) =>
      ctx.logger('harness-platform').info('MCP 链路 %s', JSON.stringify(diagnostic)),
    platformMcpLocalTransport: platform?.mcpLocalTransport,
    ...access.transport,
    platformRetainedTools: platform?.retainedTools,
    platformPublishedCatalog: platform?.publishedCatalog,
    platformAssertToolContract: platform?.assertContract,
    ...(businessRuntime ? {
      mountServers: (servers: any[]) => {
        const declared = suppliedConfig.servers.get()
        const direct = mountMcpServers(servers, config.groups.get(), declared.map((server: any) => server.id), undefined,
          id => ({ url: businessRuntime.groupUrl(id), headers: [] }))
        return suppliedConfig.mountServers ? suppliedConfig.mountServers(direct) : direct
      },
      resourceServerEnabled: (server: { id: string; platformConnection?: string }) =>
        server.platformConnection !== 'group' || !hasGroupCompositionMember(businessCatalog().groups.find(group => group.id === server.id)),
      businessGroupUrl: (id: string) => businessRuntime.groupUrl(id),
      businessGroupFetch: (id: string, sessionId?: string) => businessRuntime.groupFetch(id, sessionId),
    } : {}),
    platformTransportForServer: (server: { id: string; url?: string }) => {
      const runtime = (ctx as any).get('businessRuntime')
      if (!runtime) return undefined
      if (platformSourceServer(assetRoot, server)) return { fetch: runtime.sourceFetch(server.id) }
      return platformGroupServer(assetRoot, server) ? { fetch: runtime.groupFetch(server.id) } : undefined
    },
    onManagedResourceServer: (serverId: string, registered: boolean) => {
      const runtime = (ctx as any).get('businessRuntime')
      if (runtime?.resourceServers) { if (registered) runtime.resourceServers.add(serverId); else runtime.resourceServers.delete(serverId) }
    },
    onManagedTool: (name: string, registered: boolean) => {
      const runtime = (ctx as any).get('businessRuntime')
      if (runtime?.managedTools) { if (registered) runtime.managedTools.add(name); else runtime.managedTools.delete(name) }
    },
    workspaceId: assetRoot,
    groupUrl: (id: string) => platformGroupUrl(assetRoot, id),
    platformDispatch: (handler: NonNullable<ManagerConfig['dispatch']>) => { dispatch = handler },
    readConfiguration: () => {
      const current = readConfiguration()
      return { ...current, servers: withPublishedService(current.servers) }
    },
    servers: { get: () => withPublishedService(config.servers.get()) },
  })
  const readBusinessCompositionResult = compositionResultReader(compositionHandler, config.groups)
  ctx.provide('platformMcp', { ...config, compositionHandler, compositionExtension, readBusinessCompositionResult,
    registerCompositionProvider: platform?.compositionProviders?.register,
    ...(!businessRuntime ? { configuration: () => ({ ...store.view(), publicUrl: platformEntryUrl(assetRoot) }),
      acceptContract: platform?.acceptContract ? (id, digest, signal) => platform.acceptContract!(
        () => config.servers.get().find(server => server.id === id && server.enabled !== false), digest, signal) : undefined,
      saveConfiguration: async (ops: any[], revision: string) => {
        const publicUrl = platformEntryUrl(assetRoot)
        const saved = await store.save(ops, revision, platform?.saveRegistry)
        if (ops.some(operation => operation.path?.[0] === 'servers')) platform?.configurationChanged?.()
        return { ...saved, publicUrl }
      } } : {}),
    control: access.control,
    currentGroup: (id, version) => (ctx as any).mcpSessionManager.currentGroup(id, version), dispatch: (request, signal) => {
    if (!dispatch) throw new Error('MCP 管理服务尚未就绪')
    return dispatch(request, signal)
  } })
  return () => store.probeServers()
}
