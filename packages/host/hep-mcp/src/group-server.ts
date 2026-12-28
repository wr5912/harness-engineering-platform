import { timingSafeEqual } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { McpServer, createMcpHandler } from '@modelcontextprotocol/server'
import { toNodeHandler } from '@modelcontextprotocol/node'
import { mcpRequestIdHeader, traceMcpPublication } from '@harness-engineering-platform/hep-mcp/client-http'
import { snapshot, validatedConfiguration } from '@harness-engineering-platform/hep-mcp/client-configuration'
import { hasGroupCompositionMember, isReservedCompositionToolName } from '../contracts/connections.ts'
import {
  assertGroupTarget, businessPublicationIdentity, businessToolsFor, callBusinessGroupTool, callSelectedTool, GROUP_DISCOVERY_META_KEY, GROUP_TARGET_META_KEY,
  groupCatalogMetadata, groupTargetMetadata, isCompositionPublicationSource,
  readGroupResource, readManagedResource, resourceCatalog, resourcesFor, send, serverName,
  sourceWireCatalog, toolsFor, type BusinessGroupTool, type GroupTransportRegistration, type GroupVersion, type Target,
} from '@harness-engineering-platform/hep-mcp/client-core'

function bearerAccepted(req: any, sharedToken: string): boolean {
  if (!sharedToken) return false
  const header = req.headers.authorization
  if (typeof header !== 'string' || !header.startsWith('Bearer ')) return false
  const actual = Buffer.from(header.slice(7))
  const expected = Buffer.from(sharedToken)
  return actual.length === expected.length && timingSafeEqual(actual, expected)
}

function assertPublicationTarget(target: Target, currentTarget: (() => Target | undefined) | undefined, version: GroupVersion, request?: any) {
  if (target.kind === 'group') return assertGroupTarget(target, currentTarget, version, request)
  if (!currentTarget) return
  const identity = (server: any) => JSON.stringify([server?.id, server?.enabled, server?.specUrl, server?.url, server?.tools])
  const current = currentTarget()
  if (current?.kind !== 'agent' || current.server.enabled === false || identity(current.server) !== identity(target.server)) {
    throw new Error('MCP 服务器目标已变化或已停用')
  }
}

function matchesBusinessPublication(expected: ReturnType<typeof businessPublicationIdentity>, current: Target | undefined) {
  return current?.kind === 'group' && isDeepStrictEqual(businessPublicationIdentity(current), expected)
}

type RunRequest = (method: string, request: any, run: () => Promise<any>) => Promise<any>

function registerResourceHandlers(mcp: McpServer, target: Target, runRequest: RunRequest, assertTarget: (request?: any) => void,
  listingMeta: (unavailable: string[]) => Record<string, unknown>) {
  mcp.server.setRequestHandler('resources/list', async (request: any, extra: any) => runRequest('resources/list', request, async () => {
    const signal = extra?.mcpReq?.signal ?? extra?.signal
    const unavailable: string[] = []
    const resources = target.kind === 'group' ? await resourcesFor(target, 'r', signal, unavailable)
      : await resourceCatalog({ ...target.server, platformSignal: signal }, 'r', unavailable)
    assertTarget()
    return { resources: sourceWireCatalog(target, resources), _meta: listingMeta(unavailable) }
  }))
  mcp.server.setRequestHandler('resources/templates/list', async (request: any, extra: any) => runRequest('resources/templates/list', request, async () => {
    const signal = extra?.mcpReq?.signal ?? extra?.signal
    const unavailable: string[] = []
    const resourceTemplates = target.kind === 'group' ? await resourcesFor(target, 't', signal, unavailable)
      : await resourceCatalog({ ...target.server, platformSignal: signal }, 't', unavailable)
    assertTarget()
    return { resourceTemplates: sourceWireCatalog(target, resourceTemplates), _meta: listingMeta(unavailable) }
  }))
  mcp.server.setRequestHandler('resources/read', async (request: any, extra: any) => runRequest('resources/read', request, async () => {
    assertTarget(request)
    const signal = extra?.mcpReq?.signal ?? extra?.signal
    const response = target.kind === 'group' ? await readGroupResource(target, request.params.uri, signal, () => assertTarget(request))
      : await readManagedResource({ ...target.server, platformSignal: signal }, request.params.uri)
    assertTarget(request)
    return response
  }))
}

async function serveMcp(req: any, res: any, target: Target, currentTarget?: () => Target | undefined,
  version: GroupVersion = 1, withGroupRequest?: (req: any, rpcMethod: string, run: () => Promise<any>, rpcRequest: any) => Promise<any>,
  authorizeBusinessTool?: (operation: BusinessGroupTool) => Promise<boolean> | boolean,
  hidePlatformCompositionTools = false): Promise<void> {
  const groupMeta = target.kind === 'group' ? groupTargetMetadata(target, version) : undefined
  const toolListingTarget = { params: { _meta: { [GROUP_TARGET_META_KEY]: groupMeta } } }
  const business = target.kind === 'group' && authorizeBusinessTool
  const publication = business && target.kind === 'group' ? businessPublicationIdentity(target) : undefined
  const compositionGroup = target.kind === 'group' && hasGroupCompositionMember(target.group)
  const hideManagementTools = hidePlatformCompositionTools || compositionGroup
  const toolNameAllowed = (name: string) => !hideManagementTools || !isReservedCompositionToolName(name)
  const resourcesEnabled = !business && !compositionGroup && (target.kind === 'agent' || version === 2)
  let wireRequest: any
  const runRequest: RunRequest = (method, rpcRequest, run) => withGroupRequest
    ? withGroupRequest(req, method, run, wireRequest ?? rpcRequest) : run()
  const assertTarget = (request?: any) => {
    const current = currentTarget?.()
    assertPublicationTarget(target, currentTarget && (() => current), version, request)
    if (publication && !matchesBusinessPublication(publication, current)) throw new Error('已签发的业务 MCP 发布或上游端点已变化')
  }
  const handler = createMcpHandler(() => {
    const mcp = new McpServer({ name: target.kind === 'group' ? target.group.id : serverName(target.server),
      version: '0.1.0' }, { capabilities: resourcesEnabled ? { tools: {}, resources: {} } : { tools: {} } })
    const listingMeta = (unavailable: string[], includeEndpoint = false) => ({
      ...(groupMeta ? groupCatalogMetadata(groupMeta, includeEndpoint) : {}),
      ...(unavailable.length ? { [GROUP_DISCOVERY_META_KEY]: { unavailable: [...new Set(unavailable)].sort() } } : {}),
    })
    mcp.server.setRequestHandler('tools/list', async (request: any, extra: any) => runRequest('tools/list', request, async () => {
      if (business) assertTarget(toolListingTarget)
      const unavailable: string[] = []
      const signal = extra?.mcpReq?.signal ?? extra?.signal
      const tools = business && target.kind === 'group' ? await businessToolsFor(target, business, signal) : await toolsFor(target, version, signal, unavailable)
      assertTarget(toolListingTarget)
      return { tools: sourceWireCatalog(target, tools.filter(tool => toolNameAllowed(tool.name))), _meta: listingMeta(unavailable, true) }
    }))
    mcp.server.setRequestHandler('tools/call', async (request: any, extra: any) => runRequest('tools/call', request, async () => {
      assertTarget(request)
      const { name, arguments: args = {}, _meta: meta } = request.params
      if (!toolNameAllowed(name)) throw new Error('工具不属于当前 MCP 范围')
      const signal = extra?.mcpReq?.signal ?? extra?.signal
      const assertCurrent = () => assertTarget(request)
      const response = business && target.kind === 'group' ? await callBusinessGroupTool(target, name, args, signal, assertCurrent, business, meta)
        : await callSelectedTool(target, version, name, args, meta, signal, assertCurrent)
      assertTarget(request)
      return response
    }))
    if (resourcesEnabled) registerResourceHandlers(mcp, target, runRequest, assertTarget, listingMeta)
    return mcp
  })
  try {
    await toNodeHandler({ fetch: async (request, options) => {
      if (withGroupRequest && request.method === 'POST') {
        try { wireRequest = await request.clone().json() } catch {   }
      }
      return handler.fetch(request, wireRequest === undefined ? options : { ...options, parsedBody: wireRequest })
    } })(req, res)
  } finally {
    await handler.close()
  }
}

export const registerGroupServer: GroupTransportRegistration = (ctx, config, currentGroup) => {
  const serveTransport = async (req: any, res: any, version: GroupVersion, run: () => Promise<any>, sourceId?: string) => {
    const business = version === 2 && (req.headers['x-harness-business-context'] !== undefined
      || req.headers['x-harness-business-signature'] !== undefined)
    if (business) {
      try {
        if (!config.acceptGroupTransport || !await config.acceptGroupTransport(req)) return send(res, 401, { error: 'business_registration_invalid', stage: 'registration' })
      } catch (error) {
        const stage = ['token', 'registration', 'binding', 'signature', 'context'].includes((error as any)?.stage) ? (error as any).stage : 'registration'
        return send(res, 401, { error: `business_${stage}_invalid`, stage })
      }
    } else if (!bearerAccepted(req, config.sharedToken.get()) && !(sourceId && config.acceptSourceTransport?.(req, sourceId))) {
      return send(res, 401, { error: 'Bearer token required' })
    }
    return traceMcpPublication(config.platformMcpObserver, req.headers[mcpRequestIdHeader], req.method, res, async () => {
      try {
        if (config.withGroupTransport) await config.withGroupTransport(req, run)
        else await run()
      } catch (error) { if (!res.headersSent) send(res, 502, { error: String(error) }); else res.destroy() }
    })
  }

  // MCP HTTP 请求在各入口验证 Bearer 或业务签名，传输层负责 Host 和 Origin 校验。
  ctx.effect(() => ctx.webServer.register({ kind: 'prefix', path: '/mcp/groups', auth: 'anonymous', handler: async (req: any, res: any) => {
    const route = /^\/mcp\/groups\/([A-Za-z0-9_-]{1,32})(?:\/(v2))?$/.exec(new URL(req.url, 'http://localhost').pathname)
    if (!route) return send(res, 404, { error: 'group endpoint not found' })
    const id = route[1], version: GroupVersion = route[2] === 'v2' ? 2 : 1
    return serveTransport(req, res, version, async () => {
      const current = snapshot(config)
      const group = current.groups.find(item => item.id === id)
      if (!group) return send(res, 404, { error: 'group not found' })
      await serveMcp(req, res, { kind: 'group', group, servers: current.servers }, () => currentGroup(id, validatedConfiguration(config)),
        version, config.withGroupRequest, undefined, config.hidePlatformCompositionTools)
    })
  } }), 'mcp-manager.groups')

  const { authorizeBusinessGroupTransport, withBusinessGroupRequest, authorizeBusinessGroupTool } = config
  if (authorizeBusinessGroupTransport && withBusinessGroupRequest && authorizeBusinessGroupTool) {
    ctx.effect(() => ctx.webServer.register({ kind: 'prefix', path: '/mcp/business/groups', auth: 'anonymous', handler: async (req: any, res: any) => {
      const route = /^\/mcp\/business\/groups\/([A-Za-z0-9_-]{1,32})\/v2$/.exec(new URL(req.url, 'http://localhost').pathname)
      if (!route) return send(res, 404, { error: 'group endpoint not found' })
      const id = route[1]
      const select = () => currentGroup(id)
      const target = select()
      if (!target) return send(res, 401, { error: 'business_mcp_unauthorized' })
      const { targetDigest, endpointDigest } = businessPublicationIdentity(target)
      const admitted = await Promise.resolve().then(() => authorizeBusinessGroupTransport(req, id, targetDigest, endpointDigest)).catch(() => false)
      if (admitted !== true || !matchesBusinessPublication({ groupId: id, targetDigest, endpointDigest }, select())) {
        return send(res, 401, { error: 'business_mcp_unauthorized' })
      }
      return traceMcpPublication(config.platformMcpObserver, req.headers[mcpRequestIdHeader], req.method, res, async () => {
        try {
          await serveMcp(req, res, target, select, 2, withBusinessGroupRequest, operation => authorizeBusinessGroupTool(req, id, operation), true)
        } catch { if (!res.headersSent) send(res, 502, { error: 'business_mcp_unavailable' }); else res.destroy() }
      })
    } }), 'mcp-manager.business-groups')
  }

  ctx.effect(() => ctx.webServer.register({ kind: 'prefix', path: '/mcp/servers', auth: 'anonymous', handler: async (req: any, res: any) => {
    const route = /^\/mcp\/servers\/([A-Za-z0-9_-]{1,32})\/v2$/.exec(new URL(req.url, 'http://localhost').pathname)
    if (!route) return send(res, 404, { error: 'server endpoint not found' })
    return serveTransport(req, res, 2, async () => {
      const selected = () => snapshot(config).servers.find(server => server.id === route[1] && server.enabled !== false && !isCompositionPublicationSource(server))
      const server = selected()
      if (!server) return send(res, 404, { error: 'server not found' })
      await serveMcp(req, res, { kind: 'agent', server }, () => {
        const current = selected()
        return current ? { kind: 'agent', server: current } : undefined
      }, 2, config.withGroupRequest, undefined, config.hidePlatformCompositionTools)
    }, route[1])
  } }), 'mcp-manager.servers')
}
