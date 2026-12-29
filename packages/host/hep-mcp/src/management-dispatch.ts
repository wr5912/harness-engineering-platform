import type { IncomingMessage, ServerResponse } from 'node:http'
import type { ConnectionRpcHandler } from '@deepseek-ai/dsh-client-connection'
import { currentBusinessContext, getBusinessControl } from '@harness-engineering-platform/hep-business-control/runtime-control'
import { snapshot } from '@harness-engineering-platform/hep-mcp/client-configuration'
import { validateUrl } from '@harness-engineering-platform/hep-mcp/client-http'
import { assertConnectionReady, connectionIssue } from '../contracts/connection-readiness.ts'

type ResourceKind = 'r' | 't'
type ManagementHandlers = {
  callManagedTool(server: any, name: string, args: Record<string, unknown>): Promise<unknown>
  discoverServer(server: any, groups: string[]): Promise<unknown>
  resourceCatalog(server: any, kind: ResourceKind): Promise<any[]>
  discoveryMetadata(server: any, kind: ResourceKind, items: any[]): any[]
  readManagedResource(server: any, uri: string): Promise<unknown>
  sourceTemplate(uri: string): {
    template: { expand(args: Record<string, unknown>): string }
    requiredNames: string[]
  }
}

const MAX_BODY = 64 * 1024
const MAX_RESPONSE = 1024 * 1024

export async function readManagementBody(req: Iterable<Buffer> | AsyncIterable<Buffer>): Promise<any> {
  let size = 0
  const chunks: Buffer[] = []
  for await (const chunk of req) {
    size += chunk.length
    if (size > MAX_BODY) throw new Error('请求超过 64 KiB')
    chunks.push(chunk)
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8'))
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

function managementServer(config: any, current: ReturnType<typeof snapshot>, request: any, signal?: AbortSignal) {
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
    server.platformMcpLocalTransport ??= config.platformMcpLocalTransport
  }
  return server
}

async function readManagementResource(server: any, request: any, handlers: ManagementHandlers) {
  let uri = request.uri
  if (request.uriTemplate) {
    const templates = await handlers.resourceCatalog(server, 't')
    if (!templates.some(item => item.uriTemplate === request.uriTemplate)) throw new Error('资源模板不属于当前调试目标，请重新发现')
    if (!request.arguments || typeof request.arguments !== 'object' || Array.isArray(request.arguments)) throw new Error('模板参数须为 JSON 对象')
    const parsed = handlers.sourceTemplate(request.uriTemplate)
    if (parsed.requiredNames.some(name => request.arguments[name] === undefined || request.arguments[name] === '')) throw new Error('缺少模板必填参数')
    uri = parsed.template.expand(request.arguments)
  }
  if (typeof uri !== 'string' || !uri) throw new Error('请填写资源 URI')
  return handlers.readManagedResource(server, uri)
}

const managementReply = (status: number, value: unknown) => ({ status, value })

const credentialHeader = /(?:authorization|cookie|(?:api|access)[-_]?key|credential|password|passwd|secret|signature|token)$/i
const authorizationScheme = /^(?:Basic|Bearer)\s+/i

function nativeCredentialMask(server: { specUrl?: string; authHeader?: string; headers?: { name: string; value: string }[] }) {
  if (server.specUrl) return
  const custom = server.authHeader?.toLowerCase()
  const values = new Set<string>()
  for (const { name, value } of server.headers ?? []) {
    if (typeof value !== 'string') continue
    const credential = value.trim()
    const isCredential = name.toLowerCase() === custom || credentialHeader.test(name) || authorizationScheme.test(credential)
    if (!credential || !isCredential) continue
    values.add(credential)
    const bare = credential.replace(authorizationScheme, '')
    if (bare) values.add(bare)
  }
  if (!values.size) return
  const literals = [...values].sort((a, b) => b.length - a.length).map(value => value.replace(/[.*+?^(){}|[\]\\$]/g, '\\$&'))
  return new RegExp(literals.join('|'), 'g')
}

function redactManagementReply(value: unknown, mask: RegExp | undefined): unknown {
  if (!mask) return value
  if (typeof value === 'string') return value.replace(mask, '[REDACTED]')
  if (Array.isArray(value)) return value.map(item => redactManagementReply(item, mask))
  if (value && typeof value === 'object') return Object.fromEntries(
    Object.entries(value).map(([key, item]) => [key.replace(mask, '[REDACTED]'), redactManagementReply(item, mask)]),
  )
  return value
}

async function dispatchManagementAction(server: any, groups: ReturnType<typeof snapshot>['groups'], request: any, handlers: ManagementHandlers) {
  if (request.groupId && !['test', 'callTool', 'resources', 'resourceTemplates', 'readResource'].includes(request.action)) {
    return managementReply(400, { error: '分组调试不提供来源管理操作' })
  }
  if (request.action === 'callTool') {
    if (typeof request.toolName !== 'string' || !request.arguments || typeof request.arguments !== 'object' || Array.isArray(request.arguments)) {
      return managementReply(400, { error: '工具名称或参数无效' })
    }
    return managementReply(200, await handlers.callManagedTool(server, request.toolName, request.arguments))
  }
  if (request.action === 'test') {
    return managementReply(200, await handlers.discoverServer(server, groups.filter(group =>
      group.members.some((member: any) => member.serverId === server.id)).map(group => group.id)))
  }
  if (request.action === 'resources' || request.action === 'resourceTemplates' || request.action === 'readResource') {
    if (request.action === 'readResource') return managementReply(200, await readManagementResource(server, request, handlers))
    const kind = request.action === 'resources' ? 'r' : 't'
    return managementReply(200, { [request.action]: handlers.discoveryMetadata(server, kind, await handlers.resourceCatalog(server, kind)) })
  }
  return managementReply(200, await manage(server, request))
}

export async function dispatchManagementRequest(config: any, request: any, signal: AbortSignal | undefined,
  errorResponse: (error: unknown) => unknown, handlers: ManagementHandlers, scope: 'management' | 'composition' = 'management') {
  signal?.throwIfAborted()
  if (scope === 'composition' && (request.groupId || !['test', 'callTool', 'readResource'].includes(request.action))) {
    return managementReply(403, { error: '业务编排只允许发现和调用 OpenAPI 来源' })
  }
  const current = snapshot(config)
  const timeoutMs = Number.isSafeInteger(request.timeoutMs) && request.timeoutMs > 0 && request.timeoutMs <= 36 * 60_000 ? request.timeoutMs : undefined
  current.servers = current.servers.map(server => ({ ...server, platformSignal: signal, platformTimeoutMs: timeoutMs, platformWorkspaceId: config.workspaceId }))
  let mask: RegExp | undefined
  try {
    const server = managementServer(config, current, request, signal)
    if (Boolean(request.serverId) === Boolean(request.groupId)) return managementReply(400, { error: '请选择一个服务器或已保存分组' })
    if (!server) return managementReply(404, { error: request.groupId ? '已保存分组不存在，请重新选择' : 'MCP server not found' })
    if (scope === 'composition' && (server.enabled === false || !server.specUrl || !server.platformExecute)) {
      return managementReply(403, { error: '业务编排来源未启用或缺少操作授权' })
    }
    mask = nativeCredentialMask(server)
    const result = await dispatchManagementAction(server, current.groups, request, handlers)
    return managementReply(result.status, redactManagementReply(result.value, mask))
  } catch (error) { return managementReply(400, redactManagementReply(errorResponse(error), mask)) }
}

export function send(response: ServerResponse, status: number, body: unknown): void {
  response.statusCode = status
  response.setHeader('content-type', 'application/json; charset=utf-8')
  response.setHeader('cache-control', 'no-store')
  response.end(JSON.stringify(body))
}

function managementStatus(current: ReturnType<typeof snapshot>, publicPath: (path: string) => string) {
  return {
    servers: current.servers.map(server => ({
      id: server.id, enabled: server.enabled,
      addressConfigured: Boolean(server.platformComposition || server.specUrl || server.url && validateUrl(server.url)),
      managementConfigured: Boolean(server.managementUrl), configurationIssue: connectionIssue(server),
    })),
    groupPaths: current.groups.map(group => ({
      id: group.id, path: publicPath(`/mcp/groups/${group.id}`), v2Path: publicPath(`/mcp/groups/${group.id}/v2`),
    })),
    tokenConfigured: Boolean(current.sharedToken),
  }
}

export function registerManagement(ctx: any, config: any, publicPath: (path: string) => string,
  hasTransport: boolean, handlers: ManagementHandlers): void {
  const errorResponse = config.errorResponse ?? ((error: unknown) => ({ error: error instanceof Error ? error.message : String(error) }))
  const platformDispatch = (request: any, signal?: AbortSignal, peer?: Parameters<ConnectionRpcHandler>[3]) => {
    const run = (lifetime?: AbortSignal) => dispatchManagementRequest(config, request,
      signal && lifetime ? AbortSignal.any([signal, lifetime]) : lifetime ?? signal, errorResponse, handlers)
    return config.withManagement ? config.withManagement(run, peer) : run()
  }
  config.platformDispatch?.((request: any, signal?: AbortSignal, peer?: Parameters<ConnectionRpcHandler>[3]) => {
    const context = !peer && config.exposeManagementRoutes && currentBusinessContext()
    if (context) {
      const control = getBusinessControl(config.workspaceId)
      if (!control.isManagement(context)) {
        control.acceptContext(context)
        control.assert(context, 'agent:access', [{ kind: 'agent', id: context.scope.agentId }])
        return dispatchManagementRequest(config, request, signal, errorResponse, handlers, 'composition')
      }
    }
    return platformDispatch(request, signal, peer)
  })
  if (!hasTransport || config.exposeManagementRoutes === false) return

  async function handler(req: IncomingMessage, res: ServerResponse, peer?: Parameters<ConnectionRpcHandler>[3]) {
    const admission = peer ? { peer } : ctx.connection.admit(req)
    if ('rejection' in admission) return send(res, admission.rejection, { error: 'unauthorized' })
    if (config.withManagement && !config.isManagementPeer?.(admission.peer)) return send(res, 403, { error: 'management owner required' })
    const controller = new AbortController()
    const abort = () => { if (!res.writableFinished) controller.abort() }
    req.once('aborted', abort)
    res.once('close', abort)
    try {
      const current = snapshot(config)
      if (req.aborted || res.destroyed) controller.abort()
      if (req.method === 'GET') return send(res, 200, managementStatus(current, publicPath))
      if (req.method !== 'POST') return send(res, 405, { error: 'method not allowed' })
      const request = await readManagementBody(req)
      const outcome = await platformDispatch(request, controller.signal, admission.peer)
      if (!controller.signal.aborted && !res.destroyed) send(res, outcome.status, outcome.value)
    } catch (error) {
      if (!controller.signal.aborted && !res.destroyed) send(res, 400, errorResponse(error))
    } finally {
      req.removeListener('aborted', abort)
      res.removeListener('close', abort)
    }
  }
  ctx.effect(() => ctx.webServer.register({ kind: 'exact', path: '/api/mcp-manager', auth: 'required', handler }), 'mcp-manager.admin')
}
