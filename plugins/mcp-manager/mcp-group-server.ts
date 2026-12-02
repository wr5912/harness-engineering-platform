import { timingSafeEqual } from 'node:crypto'
import { McpServer, createMcpHandler } from '@modelcontextprotocol/server'
import { toNodeHandler } from '@modelcontextprotocol/node'
import { mcpRequestIdHeader, traceMcpPublication } from '../../platform/plugin/src/mcp/client-http.ts'
import {
  assertGroupTarget, callSelectedTool, validatedConfiguration, GROUP_DISCOVERY_META_KEY, GROUP_TARGET_META_KEY, groupTargetDigest,
  readGroupResource, readManagedResource, resourceCatalog, resourcesFor, send, serverName, snapshot,
  sourceWireCatalog, toolsFor, type GroupTransportRegistration, type GroupVersion, type Target,
} from './mcp-client-core.ts'

function bearerAccepted(req: any, sharedToken: string): boolean {
  if (!sharedToken) return false
  const header = req.headers.authorization
  if (typeof header !== 'string' || !header.startsWith('Bearer ')) return false
  const actual = Buffer.from(header.slice(7))
  const expected = Buffer.from(sharedToken)
  return actual.length === expected.length && timingSafeEqual(actual, expected)
}

async function serveMcp(req: any, res: any, target: Target, currentTarget?: () => Target | undefined,
  version: GroupVersion = 1, withGroupRequest?: (req: any, rpcMethod: string, run: () => Promise<any>, rpcRequest: any) => Promise<any>,
  exchangeWorkflow?: (payload: unknown, signal: AbortSignal) => Promise<any>): Promise<void> {
  const digest = target.kind === 'group' ? groupTargetDigest(target, version) : undefined
  let wireRequest: any
  const runRequest = (method: string, rpcRequest: any, run: () => Promise<any>) => withGroupRequest
    ? withGroupRequest(req, method, run, wireRequest ?? rpcRequest) : run()
  const agentDigest = (value: any) => JSON.stringify([value?.id, value?.enabled, value?.specUrl, value?.url, value?.tools])
  const assertTarget = (request?: any) => {
    if (target.kind === 'group') return assertGroupTarget(target, currentTarget, version, request)
    const current = currentTarget?.()
    if (target.kind === 'agent' && currentTarget && (!current || current.kind !== 'agent' || current.server.enabled === false
      || agentDigest(current.server) !== agentDigest(target.server))) throw new Error('MCP 服务器目标已变化或已停用')
  }
  const handler = createMcpHandler(() => {
    const mcp = new McpServer({ name: target.kind === 'group' ? target.group.id : serverName(target.server),
      version: '0.1.0' }, { capabilities: target.kind === 'agent' || target.kind === 'group' && version === 2
        ? { tools: {}, resources: {} } : { tools: {} } })
    mcp.server.setRequestHandler('tools/list', async (request: any, extra: any) => runRequest('tools/list', request, async () => {
      const unavailable: string[] = []
      const tools = await toolsFor(target, version, extra?.mcpReq?.signal ?? extra?.signal, unavailable); assertTarget()
      return { tools: sourceWireCatalog(target, tools), ...(digest ? { _meta: { [GROUP_TARGET_META_KEY]: version === 1 ? { digest } : { digest, version },
        ...(unavailable.length ? { [GROUP_DISCOVERY_META_KEY]: { unavailable } } : {}) } } : {}) }
    }))
    mcp.server.setRequestHandler('tools/call', async (request: any, extra: any) => runRequest('tools/call', request, async () => {
      assertTarget(request)
      const response = await callSelectedTool(target, version, request.params.name, request.params.arguments ?? {}, request.params._meta,
        extra?.mcpReq?.signal ?? extra?.signal, () => assertTarget(request))
      assertTarget(request)
      return response
    }))
    if (target.kind === 'agent' || target.kind === 'group' && version === 2) {
      mcp.server.setRequestHandler('resources/list', async (request: any, extra: any) => runRequest('resources/list', request, async () => {
        const signal = extra?.mcpReq?.signal ?? extra?.signal
        const unavailable: string[] = []
        const resources = target.kind === 'group' ? await resourcesFor(target, 'r', signal, unavailable)
          : (await resourceCatalog({ ...target.server, platformSignal: signal }, 'r'))
        assertTarget(); return { resources: sourceWireCatalog(target, resources), ...(digest ? { _meta: { [GROUP_TARGET_META_KEY]: { digest, version },
          ...(unavailable.length ? { [GROUP_DISCOVERY_META_KEY]: { unavailable } } : {}) } } : {}) }
      }))
      mcp.server.setRequestHandler('resources/templates/list', async (request: any, extra: any) => runRequest('resources/templates/list', request, async () => {
        const signal = extra?.mcpReq?.signal ?? extra?.signal
        const unavailable: string[] = []
        const resourceTemplates = target.kind === 'group' ? await resourcesFor(target, 't', signal, unavailable)
          : (await resourceCatalog({ ...target.server, platformSignal: signal }, 't'))
        assertTarget(); return { resourceTemplates: sourceWireCatalog(target, resourceTemplates), ...(digest ? { _meta: { [GROUP_TARGET_META_KEY]: { digest, version },
          ...(unavailable.length ? { [GROUP_DISCOVERY_META_KEY]: { unavailable } } : {}) } } : {}) }
      }))
      mcp.server.setRequestHandler('resources/read', async (request: any, extra: any) => runRequest('resources/read', request, async () => {
        assertTarget(request)
        const response = target.kind === 'group' ? await readGroupResource(target, request.params.uri, extra?.mcpReq?.signal ?? extra?.signal, () => assertTarget(request))
          : await readManagedResource({ ...target.server, platformSignal: extra?.mcpReq?.signal ?? extra?.signal }, request.params.uri)
        assertTarget(request); return response
      }))
    }
    return mcp
  })
  try {
    await toNodeHandler({ fetch: async (request, options) => {
      // SDK 会提取现代协议的信封字段；签名必须核对传输原文。
      if (withGroupRequest && request.method === 'POST') {
        try { wireRequest = await request.clone().json() } catch { /* 由 SDK 返回协议解析错误。 */ }
      }
      if (wireRequest?.method === 'hep/workflow/exchange') {
        const id = wireRequest.id ?? null
        if (!exchangeWorkflow || wireRequest.jsonrpc !== '2.0' || id === null) {
          return Response.json({ jsonrpc: '2.0', id, error: { code: -32601, message: 'Method not available' } })
        }
        try {
          assertTarget()
          const result = await runRequest(wireRequest.method, wireRequest, () => exchangeWorkflow(wireRequest.params, request.signal))
          return Response.json({ jsonrpc: '2.0', id, result }, { headers: { 'cache-control': 'no-store' } })
        } catch {
          return Response.json({ jsonrpc: '2.0', id, error: { code: -32603, message: 'Workflow exchange refused' } })
        }
      }
      return handler.fetch(request, wireRequest === undefined ? options : { ...options, parsedBody: wireRequest })
    } })(req, res)
  } finally {
    await handler.close()
  }
}

/** 在需要公开 MCP HTTP 路由的宿主装载协议和授权。 */
export const registerGroupServer: GroupTransportRegistration = (ctx, config, currentGroup) => {
  const serveTransport = async (req: any, res: any, version: GroupVersion, run: () => Promise<any>, sourceId?: string) => {
    const business = version === 2 && (req.headers['x-harness-business-context'] !== undefined
      || req.headers['x-harness-business-signature'] !== undefined)
    if (business) {
      // 业务上下文存在时必须核验业务接入，不能降级成管理身份。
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

  ctx.effect(() => ctx.webServer.register({ kind: 'prefix', path: '/mcp/groups', handler: async (req: any, res: any) => {
    const route = /^\/mcp\/groups\/([A-Za-z0-9_-]{1,32})(?:\/(v2))?$/.exec(new URL(req.url, 'http://localhost').pathname)
    if (!route) return send(res, 404, { error: 'group endpoint not found' })
    const id = route[1], version: GroupVersion = route[2] === 'v2' ? 2 : 1
    return serveTransport(req, res, version, async () => {
      const current = snapshot(config)
      const group = current.groups.find(item => item.id === id)
      if (!group) return send(res, 404, { error: 'group not found' })
      await serveMcp(req, res, { kind: 'group', group, servers: current.servers }, () => currentGroup(id, validatedConfiguration(config)), version,
        config.withGroupRequest, version === 2 && group.members.some(member => member.serverId === 'platform-compositions')
          ? config.exchangeWorkflow : undefined)
    })
  } }), 'mcp-manager.groups')

  // 与已有单 Agent 出口共用协议实现；真实上游连接只在平台宿主执行。
  ctx.effect(() => ctx.webServer.register({ kind: 'prefix', path: '/mcp/servers', handler: async (req: any, res: any) => {
    const route = /^\/mcp\/servers\/([A-Za-z0-9_-]{1,32})\/v2$/.exec(new URL(req.url, 'http://localhost').pathname)
    if (!route) return send(res, 404, { error: 'server endpoint not found' })
    return serveTransport(req, res, 2, async () => {
      const selected = () => snapshot(config).servers.find(server => server.id === route[1] && server.enabled !== false && !server.platformComposition)
      const server = selected()
      if (!server) return send(res, 404, { error: 'server not found' })
      await serveMcp(req, res, { kind: 'agent', server }, () => {
        const current = selected()
        return current ? { kind: 'agent', server: current } : undefined
      }, 2, config.withGroupRequest)
    }, route[1])
  } }), 'mcp-manager.servers')
}
