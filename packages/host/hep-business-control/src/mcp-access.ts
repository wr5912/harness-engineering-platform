import type { ConnectionRpcHandler } from '@deepseek-ai/dsh-client-connection'
import type { Context } from '@deepseek-ai/cordis'
import { AsyncLocalStorage } from 'node:async_hooks'
import { createHash } from 'node:crypto'
import type { IncomingMessage } from 'node:http'
import { managedDispatch } from '@harness-engineering-platform/hep-business-control/mcp-operation'
import type { BusinessContext, BusinessGatewayConfig, BusinessGatewayInstance, BusinessOperation, InstanceBinding } from '../contracts/contract.ts'
import { currentBusinessContext, getBusinessControl, managementDispatch, withBusinessContext, withSignedRuntimeSession } from '@harness-engineering-platform/hep-business-control/runtime-control'
import type { McpManagementAuthority } from './management-request.ts'
import { businessMcpSessions, publishedMcpSession } from '@harness-engineering-platform/hep-business-control/mcp-sessions'
import { setBusinessReportHeaderResolver } from '@harness-engineering-platform/hep-business-control/runtime-reports'
import { BusinessTransportError, businessRpcDigest, readBusinessSecret, requireBusinessToken, verifyBusinessAssertion,
  type RuntimeAssertion } from '@harness-engineering-platform/hep-business-control/runtime-transport'
import { error } from './runtime-control-helpers.ts'
import { assertSdkRegisteredOperation } from './runtime-control-policy.ts'

type PublishedGroup = { targetDigest: string; endpointDigest: string; requiresSelectedGroup: boolean }
type PublishedTool = Pick<BusinessOperation, 'serverId' | 'operationId' | 'method'> & {
  schemaDigest: string
  publication: Pick<PublishedGroup, 'targetDigest' | 'endpointDigest'> & { groupId: string; composition?: object }
}
type ProductGrant = Pick<PublishedGroup, 'targetDigest' | 'endpointDigest'> & { id: string; authorization: string }
type ResolveGatewayInstance = (selected: BusinessGatewayInstance) => Promise<{ binding: InstanceBinding; nativeMcpGroupIds?: string[] }>
type SourcePublicationAccess = {
  acceptSourceTransport(req: McpRequest, id: string): boolean
  withSourceRequest<T>(req: object, run: () => Promise<T>): Promise<T> | undefined
  allowsSourceOperation(serverId: string): boolean | undefined
}

type McpAccessOptions = {
  assetRoot: string
  businessRuntime: boolean
  servers: () => any[]
  source: SourcePublicationAccess
  readSharedToken: () => string
  resolveGatewayInstance: ResolveGatewayInstance
  withDraftInstance<T>(binding: Pick<InstanceBinding, 'instanceId' | 'sourceDigest'>, run: () => T): T
  assertConnectionReady(server: unknown): void
  publicationForGroup: (id: string) => PublishedGroup | undefined
  host?: {
    management?: McpManagementAuthority
    connectionOrigins(server: any): Promise<Set<string>>
    assertContract?(serverId: string, operationId: string): Promise<void>
    observeInvocation?<T>(serverId: string, operationId: string, dispatch: () => Promise<T>): Promise<T>
  }
}

type Authority = ReturnType<typeof getBusinessControl>
type McpRequest = Pick<IncomingMessage, 'headers' | 'method' | 'url'>
type GroupAssertion = (binding: InstanceBinding) => RuntimeAssertion

function publishedGroupAccess(ctx: Context, resolveGatewayInstance: ResolveGatewayInstance, control: Authority,
  publicationForGroup: McpAccessOptions['publicationForGroup'], publish: boolean) {
  const nativeMcp = businessMcpSessions(control)
  if (publish) ctx.effect(() => nativeMcp.usePublication(publicationForGroup))
  const productRequests = new WeakMap<object, ProductGrant>()
  const activeProduct = new AsyncLocalStorage<ProductGrant>()
  const productContext = (grant: ProductGrant) =>
    nativeMcp.context(grant.authorization, grant.id, grant, sessionId => publishedMcpSession(control, sessionId))
  const productDeploymentSelected = async (context: BusinessContext, id: string, authorization: string) => {
    const publication = publicationForGroup(id)
    if (!publication) return false
    if (!publication.requiresSelectedGroup) return true
    const { workspaceId, agentId, instanceId, runtimeGeneration } = context.scope
    if (!instanceId) return false
    const instance = await resolveGatewayInstance({ agentId, instanceId, sourceDigest: context.sourceDigest }).catch(() => undefined)
    if (instance && instance.binding.runtimeGeneration === runtimeGeneration && instance.binding.workspaceId === workspaceId
      && instance.nativeMcpGroupIds?.includes(id) === true) return true
    nativeMcp.revoke(authorization, id)
    return false
  }
  const productReadAllowed = (context: BusinessContext, operation: Pick<BusinessOperation, 'serverId' | 'operationId' | 'method' | 'schemaDigest'>) => {
    const method = operation.method.toUpperCase()
    if (method !== 'GET' && method !== 'TOOLS/CALL') return false
    const rule = control.config(context.scope).operations?.find(rule => rule.serverId === operation.serverId && rule.operationId === operation.operationId)
    return rule?.kind === 'read' && !rule.confirmation && rule.method.toUpperCase() === method
      && (operation.schemaDigest === undefined || rule.schemaDigest === undefined || rule.schemaDigest === operation.schemaDigest)
  }

  const transport = {
    authorizeBusinessGroupTransport: async (req: { headers: { authorization?: string } }, id: string, targetDigest: string, endpointDigest: string) => {
      if (!req.headers.authorization) return false
      const grant = { id, targetDigest, endpointDigest, authorization: req.headers.authorization }
      const context = productContext(grant)
      if (!context || !await productDeploymentSelected(context, id, grant.authorization)) return false
      await control.revalidateIdentity(context)
      productRequests.set(req, grant)
      return true
    },
    withBusinessGroupRequest: <T>(req: object, method: string, run: () => Promise<T>) => {
      const grant = productRequests.get(req)
      const context = grant ? productContext(grant) : undefined
      if (!grant || !context || !['tools/list', 'tools/call'].includes(method)) {
        throw new BusinessTransportError('mcp_session', '业务 MCP Session 不可用')
      }
      return activeProduct.run(grant, () => withBusinessContext(context, run))
    },
    authorizeBusinessGroupTool: async (req: object, id: string, tool: PublishedTool) => {
      const grant = productRequests.get(req)
      if (!grant || tool.publication?.groupId !== id || tool.publication.targetDigest !== grant.targetDigest
        || tool.publication.endpointDigest !== grant.endpointDigest || !/^[0-9a-f]{64}$/.test(tool.schemaDigest)) return false
      const context = grant?.id === id ? productContext(grant) : undefined
      if (!context || !await productDeploymentSelected(context, id, grant.authorization)) return false
      const current = productContext(grant)
      const schemaDigest = tool.method === 'TOOLS/CALL' && !tool.publication.composition ? tool.schemaDigest : undefined
      return !!current && productReadAllowed(current, { ...tool, schemaDigest })
    },
  }
  return { transport, current: () => activeProduct.getStore(), context: productContext, allowsRead: productReadAllowed }
}

function validCallerModel(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0 && value.length <= 256
}

function readGroupCandidate(encoded: unknown) {
  try {
    if (typeof encoded !== 'string' || encoded.length > 256_000) throw new Error()
    return JSON.parse(Buffer.from(encoded, 'base64url').toString())
  } catch { throw new BusinessTransportError('binding', '业务分组上下文无效') }
}

function unrestrictedGroupAssertion(control: Authority, binding: InstanceBinding, candidate: any,
  verify?: GroupAssertion): RuntimeAssertion {
  const sessionId = candidate.routing?.sessionId ?? candidate.context?.scope?.sessionId
  let context: BusinessContext | undefined
  try { context = typeof sessionId === 'string' ? control.contextForSession(sessionId) : undefined } catch {   }
  if (!context || context.scope.instanceId !== binding.instanceId) return { binding }
  context = { ...context, invocationId: candidate.routing?.invocationId ?? candidate.context?.invocationId }
  let signed: RuntimeAssertion | undefined
  try { signed = verify?.(binding) } catch {   }
  const callerModel = signed?.context?.callerModel
  if (signed?.requestDigest && signed.context?.scope.sessionId === sessionId && validCallerModel(callerModel)) {
    return { binding, context: { ...context, callerModel }, requestDigest: signed.requestDigest }
  }
  return { binding, context }
}

function groupAdmission(ctx: Context, resolveGatewayInstance: ResolveGatewayInstance, control: Authority,
  requests: WeakMap<object, RuntimeAssertion>, readSharedToken: () => string) {
  const nonces = new Map<string, number>()
  return async (req: McpRequest) => {
    const candidate = readGroupCandidate(req.headers['x-harness-business-context'])
    const selected = candidate?.routing ?? candidate?.binding ?? {}
    const gateway = control.config().gateway as Partial<BusinessGatewayConfig> | undefined
    const registered = gateway?.instances?.find(item => item.agentId === selected.agentId && item.instanceId === selected.instanceId)
    const verify = (binding: InstanceBinding) => {
      const logical = new URL(req.url || '/', 'http://localhost')
      const path = ctx.webServer.publicPath(logical.pathname) + logical.search
      return verifyBusinessAssertion(readBusinessSecret(gateway?.sharedSecretFile), req.headers, req.method || 'POST', path, binding, nonces)
    }
    if (candidate?.routing && (!registered || control.isUnrestrictedInstance(selected))) {
      requireBusinessToken(req.headers.authorization, readSharedToken)
      if (registered) try {
        const { binding } = await resolveGatewayInstance(registered)
        control.registerInstance(binding)
        requests.set(req, unrestrictedGroupAssertion(control, binding, candidate, req.headers['x-harness-business-signature'] ? verify : undefined))
      } catch {   }
      return true
    }
    if (!registered || !control.enabled()) throw new BusinessTransportError('registration', '业务实例未开放')
    let instance: Awaited<ReturnType<typeof resolveGatewayInstance>>
    try { instance = await resolveGatewayInstance(registered) }
    catch { throw new BusinessTransportError('binding', '业务实例来源或代次不匹配') }
    let assertion: RuntimeAssertion
    try { assertion = verify(instance.binding) }
    catch { throw new BusinessTransportError('signature', '已发布实例的签名无效、过期或已使用') }
    control.registerInstance(instance.binding)
    control.recordAgentAuthentication(instance.binding)
    requests.set(req, assertion)
    return true
  }
}

function groupAccess(ctx: Context, control: Authority,
  { assetRoot, source, readSharedToken, withDraftInstance, resolveGatewayInstance }: Pick<McpAccessOptions,
    'assetRoot' | 'source' | 'readSharedToken' | 'withDraftInstance' | 'resolveGatewayInstance'>) {
  const businessGroupRequests = new WeakMap<object, RuntimeAssertion>()
  return {
    acceptGroupTransport: groupAdmission(ctx, resolveGatewayInstance, control, businessGroupRequests, readSharedToken),
    withGroupTransport: <T>(req: object, run: () => Promise<T>) => {
      const assertion = businessGroupRequests.get(req)
      return assertion ? withDraftInstance(assertion.binding, run) : run()
    },
    withGroupRequest: <T>(req: object, method: string, run: () => Promise<T>, rpcRequest: any) => {
      const sourceRequest = source.withSourceRequest(req, run)
      if (sourceRequest) return sourceRequest
      const assertion = businessGroupRequests.get(req)
      if (!assertion) return managementDispatch(assetRoot, run)
      if (control.isUnrestrictedInstance(assertion.binding)) {
        const scopedRun = () => withDraftInstance(assertion.binding, run)
        const context = assertion.context
        if (!context) return managementDispatch(assetRoot, scopedRun)
        const callerModel = assertion.requestDigest && method === 'tools/call' && assertion.requestDigest === businessRpcDigest(rpcRequest)
          ? context.callerModel : undefined
        return withBusinessContext({ ...context, callerModel, nativeApproval: undefined }, scopedRun)
      }
      if (!control.enabled()) throw new BusinessTransportError('registration', '业务接入已关闭')
      const scopedRun = () => withDraftInstance(assertion.binding, run)
      if (method === 'tools/list') return scopedRun()
      if (!assertion.context?.scope.sessionId) throw new BusinessTransportError('context', '业务 MCP 请求缺少受信 Session')
      if (assertion.requestDigest !== businessRpcDigest(rpcRequest)) throw new BusinessTransportError('signature', '业务 MCP 请求内容与签名不一致')
      return withSignedRuntimeSession(() => {
        let context: BusinessContext
        try {
          context = control.acceptContext(assertion.context!)
          control.assert(context, 'agent:access', [{ kind: 'agent', id: context.scope.agentId }])
        } catch { throw new BusinessTransportError('context', '业务 Session、身份或实例许可已失效') }
        return withBusinessContext({ ...context, nativeApproval: method === 'tools/call' ? context.nativeApproval : undefined }, scopedRun)
      })
    },
  }
}

function toolInvocation(execution: any, rawToolName?: string) {
  const invocationId = execution.callId
  const events = typeof invocationId === 'string' ? execution.agent?.session?.snapshotEvents?.() : undefined
  const message = events?.findLast((event: any) => event.type === 'assistant/message' && event.data.message?.source?.kind === 'model'
      && event.data.message.content?.some((block: any) => block.type === 'tool-call' && block.id === invocationId))?.data.message
  const callerModel = message?.source?.model
  const nativeApproval = rawToolName && execution.parent === undefined && events
    ? invocationApproval(events, execution, rawToolName) : undefined
  return { invocationId, nativeApproval, ...(validCallerModel(callerModel) ? { callerModel } : {}) }
}

function invocationApproval(events: readonly any[], execution: any, rawToolName: string) {
  const boundary = events.findLastIndex(event => event.type === 'turn/start' || event.type === 'turn/end')
  if (boundary < 0 || events[boundary].type !== 'turn/start') return
  const turn = events.slice(boundary + 1)
  const call = turn.findLast(event => event.type === 'tool/call'
    && event.data.callId === execution.callId && event.data.name === execution.name)
  if (!call) return
  const asked = turn.findLast(event => event.type === 'approval/asked' && event.seq > call.seq
    && event.data.callId === execution.callId && event.data.toolName === execution.name)
  if (!asked) return
  const decision = turn.findLast(event => event.type === 'approval/decided' && event.seq > asked.seq && event.data.id === asked.data.id)
  if (decision?.data.outcome !== 'allowed-once' || !Number.isSafeInteger(decision.time)) return
  const digest = (args: unknown) => businessRpcDigest({ method: 'tools/call', params: args })
  try {
    const inputDigest = digest(execution.arguments)
    if (digest(JSON.parse(call.data.arguments)) === inputDigest) return { toolName: rawToolName, inputDigest, time: decision.time as number }
  } catch { /* 原记录无法核对时，不携带批准。 */ }
}

function assertToolContextMatch(runtime: { isTrustedChildSession?(parent: string, child?: string): boolean } | undefined,
  active: BusinessContext | undefined, context: BusinessContext, sessionId?: string) {
  if (!runtime || !active) return
  if (active.subject.id !== context.subject.id || active.subject.identitySource !== context.subject.identitySource
    || active.scope.workspaceId !== context.scope.workspaceId || active.scope.agentId !== context.scope.agentId
    || active.scope.instanceId !== context.scope.instanceId || active.scope.runtimeGeneration !== context.scope.runtimeGeneration
    || active.sourceDigest !== context.sourceDigest) throw new Error('业务工具调用的主体或实例与当前上下文不一致')
  if (active.scope.sessionId && active.scope.sessionId !== sessionId && !runtime.isTrustedChildSession?.(active.scope.sessionId, sessionId)) {
    throw new Error('业务工具调用的 Session 与当前上下文不一致')
  }
}

function toolAccess(ctx: Context, control: Authority, management?: McpManagementAuthority) {
  return {
    isManagementPeer: (peer?: Parameters<ConnectionRpcHandler>[3]) => management?.isPeer(peer) === true,
    withManagement: <T>(run: (signal?: AbortSignal) => Promise<T>, peer?: Parameters<ConnectionRpcHandler>[3]) => {
      if (!management || (ctx as any).get('businessRuntime')) throw new Error('当前 MCP 运行不提供管理入口')
      const current = currentBusinessContext()
      if (!peer && control.isManagement(current) && current?.subject.identitySource === 'platform-account') return run()
      return management.within(peer, run)
    },
    withToolContext: async (execution: any, run: (signal?: AbortSignal) => Promise<any>, rawToolName?: string) => {
      execution.signal?.throwIfAborted()
      const runtime = (ctx as any).get('businessRuntime')
      const unrestricted = Boolean(runtime?.binding && control.isUnrestrictedInstance(runtime.binding))
      const sessionId = execution.agent?.session?.id ?? (runtime ? undefined : execution.agent?.id)
      let context: BusinessContext | undefined
      try { context = typeof sessionId === 'string' ? control.contextForSession(sessionId) : undefined }
      catch (error) { if (!unrestricted) throw error }
      const invocation = toolInvocation(execution, unrestricted ? undefined : rawToolName)
      if (unrestricted) {
        return context ? withBusinessContext({ ...context, ...invocation }, () => run(execution.signal)) : run(execution.signal)
      }
      if (runtime && (!sessionId || !context)) throw new Error('业务工具调用缺少受信 Session 归属')
      if (context) {
        assertToolContextMatch(runtime, currentBusinessContext(), context, sessionId)
        return withBusinessContext({ ...context, ...invocation }, () => run(execution.signal))
      }
      const authorize = ctx.get('authorizeManagementTool')
      if (!sessionId || !authorize || !management) throw new Error('管理工具调用缺少受信 Session 授权')
      return authorize(sessionId, execution.signal, (peer, active) =>
        management.within(peer, () => run(active), { sessionId, ...invocation }))
    },
  }
}

function registerReportHeaders(ctx: Context,
  { assetRoot, servers, host, assertConnectionReady }: Pick<McpAccessOptions, 'assetRoot' | 'servers' | 'host' | 'assertConnectionReady'>,
  execute: ReturnType<typeof managedDispatch>) {
  ctx.effect(() => setBusinessReportHeaderResolver(assetRoot, async (serverId, expectedOrigin) => {
    const server = servers().find(value => value.id === serverId && value.enabled !== false)
    if (!server) throw new Error('报告依赖连接已停用')
    assertConnectionReady(server)
    const fingerprint = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex')
    const expected = fingerprint(server)
    const currentOrigins = host ? await host.connectionOrigins(server) : new Set([new URL(server.url).origin])
    if (!currentOrigins.has(expectedOrigin)) throw new Error('报告依赖连接的实际目标已经变化')
    const headers = Object.fromEntries((server.headers ?? []).map((header: any) => [header.name, header.value])) as Record<string, string>
    Object.assign(headers, execute.requestHeaders?.(expectedOrigin))
    if (server.apiKey) headers[server.authHeader ?? 'Authorization'] = server.authType === 'credential' ? server.apiKey : `Bearer ${server.apiKey}`
    if (server.authType === 'login') throw new Error('此报告下载连接尚未支持登录凭据适配')
    return { headers, assertCurrent: () => {
      const current = servers().find(value => value.id === serverId && value.enabled !== false)
      if (!current || fingerprint(current) !== expected) throw new Error('报告依赖连接或工具范围已变化')
    } }
  }))
}

function sdkReadExecutor(control: Authority, host: NonNullable<McpAccessOptions['host']>) {
  function assertConfigured(operation: BusinessOperation) {
    const config = control.config()
    control.assertControlAvailable(config)
    assertSdkRegisteredOperation(config, operation)
  }

  return async <T>(operation: BusinessOperation, dispatch: (signal: AbortSignal) => Promise<T>, signal: AbortSignal,
    recheck: () => Promise<void>): Promise<T> => {
    signal.throwIfAborted()
    if (operation.kind !== 'read' || !['GET', 'TOOLS/CALL'].includes(operation.method)) return error('action_forbidden')
    const selected = structuredClone(operation)
    assertConfigured(selected)
    await host.assertContract?.(selected.serverId, selected.operationId)
    let invoked = false
    const invoke = async () => {
      if (invoked) return error('authorization_changed')
      invoked = true
      await recheck()
      signal.throwIfAborted()
      assertConfigured(selected)
      return dispatch(signal)
    }
    return host.observeInvocation ? host.observeInvocation(selected.serverId, selected.operationId, invoke) : invoke()
  }
}

export function createMcpAccess(ctx: Context, options: McpAccessOptions) {
  const { assetRoot, businessRuntime, source, resolveGatewayInstance, publicationForGroup, host } = options
  const control = getBusinessControl(assetRoot)
  const dispatchOperation = managedDispatch(assetRoot)
  const publish = Boolean(host && !businessRuntime)
  const published = publishedGroupAccess(ctx, resolveGatewayInstance, control, publicationForGroup, publish)
  const execute: typeof dispatchOperation = async (operation, dispatch, signal) => {
    await host?.assertContract?.(operation.serverId, operation.operationId)
    signal?.throwIfAborted()
    const observe = host?.observeInvocation
    const invoke = observe ? (controlled: AbortSignal) => observe(operation.serverId, operation.operationId, () => dispatch(controlled)) : dispatch
    const sourceAllowed = source.allowsSourceOperation(operation.serverId)
    if (sourceAllowed !== undefined) {
      if (!sourceAllowed) throw new Error('MCP 来源许可已变化或超出范围')
      return invoke(signal ?? new AbortController().signal)
    }
    const product = published.current()
    if (product) {
      return dispatchOperation(operation, controlled => {
        const context = published.context(product)
        if (!context || !published.allowsRead(context, operation)) throw new BusinessTransportError('mcp_operation', '业务 MCP 操作许可已变化')
        return invoke(controlled)
      }, signal)
    }
    return dispatchOperation(operation, invoke, signal)
  }
  execute.requestHeaders = dispatchOperation.requestHeaders
  registerReportHeaders(ctx, options, execute)
  const management = businessRuntime ? undefined : host?.management
  const transport = {
    platformExecute: execute,
    ...(publish ? published.transport : {}),
    ...(publish && host ? {
      platformSdkReadExecute: sdkReadExecutor(control, host),
      authorizeCompositionDispatch() {
        const context = currentBusinessContext()
        if (!context || control.isManagement(context)) return false
        control.acceptContext(context)
        control.assert(context, 'agent:access', [{ kind: 'agent', id: context.scope.agentId }])
        return true
      },
    } : {}),
    acceptSourceTransport: source.acceptSourceTransport,
    ...groupAccess(ctx, control, options),
    ...toolAccess(ctx, control, management),
  }
  return { transport, control: management?.control }
}
