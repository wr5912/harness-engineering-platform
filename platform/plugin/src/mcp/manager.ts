import type { Context } from '@deepseek-ai/cordis'
import { AsyncLocalStorage } from 'node:async_hooks'
import { createHash, timingSafeEqual } from 'node:crypto'
import { existsSync } from 'node:fs'
import * as manager from 'harness-mcp-client-core'
import type { ConnectionRpcHandler } from '@deepseek-ai/dsh-client-connection'
import { getBusinessControl, currentBusinessContext, withBusinessContext, withSignedRuntimeSession } from '../business-control/core.ts'
import { resolveGatewayInstance } from '../business-control/instance.ts'
import { BusinessTransportError, businessRpcDigest, readBusinessSecret, requireBusinessToken, verifyBusinessAssertion, type RuntimeAssertion } from '../business-control/transport.ts'
import type { BusinessGatewayConfig } from '../business-control/gateway.ts'
import { platformEntryUrl, platformGroupServer, platformGroupUrl, platformSourceServer, platformSourceUrl } from '../business-control/group-link.ts'
import { managedDispatch, managementDispatch } from './control.ts'
import { setBusinessReportHeaderResolver } from '../business-control/reports.ts'
import { createBusinessControlHandler } from '../business-control/management.ts'
import { McpConfigStore, readMcpRuntimeCatalog, type McpConfigurationView } from './store.ts'
import type { CompositionExtension, CompositionProviderRegistry } from './extension.ts'
import type { BusinessContext, InstanceBinding } from '../business-control/contracts.ts'
import { withDraftInstance } from './draft-bindings.ts'
import { bindPlatformGroupConnection, COMPOSITION_SERVICE_ID, mountMcpServers } from './connections.ts'
import { resolveGroupResourceAddress } from '../../../../plugins/mcp-manager/resource-address.ts'
import { workspaceConfigPath } from '../workspace.ts'
import { mcpRegistryEnabled, type McpCredentialProjection } from '../../../store/mcp-credentials-projection.mts'
import type { McpConfiguration } from './store.ts'
import type { ContractStatus, PublishedCatalog, RetainedToolCatalog } from '../../../mcp/contracts.mts'
import type { McpHttpDiagnostic, McpLocalTransport } from './client-http.ts'

export const { name, Config, validateConfiguration } = manager
export const inject = manager.inject
export interface ManagerConfig {
  servers: { get(): any[] }
  groups: { get(): any[] }
  sharedToken?: { get(): string }
  mountServers?: (servers: any[]) => any[]
  dispatch?: (request: any, signal?: AbortSignal) => Promise<{ status: number; value: any }>
  compositionHandler?: ConnectionRpcHandler
  compositionExtension?: CompositionExtension
  registerCompositionProvider?: CompositionProviderRegistry['register']
  currentGroup?: (id: string, version?: 1 | 2) => { id: string; targetDigest: string } | undefined
  control?: ConnectionRpcHandler
  configuration?: () => McpConfigurationView
  acceptContract?: (serverId: string, digest: string, signal?: AbortSignal) => Promise<ContractStatus>
  saveConfiguration?: (ops: any[], revision: string) => McpConfigurationView | Promise<McpConfigurationView>
}

const connectionFields = ['insecureSkipVerify', 'specUrl', 'url', 'managementUrl', 'authType', 'authHeader', 'loginUrl',
  'loginTokenPath', 'apiKey', 'loginUsername', 'loginPassword', 'headers'] as const

/** 仅补充来源已声明、但没有本地客户端的组成员引用；不发布平台全部目录。 */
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
    // Candidate 保留分组身份；部署入口由当前工作区解析，不沿用种子中的宿主地址。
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
    // 平台保留真实连接和凭据；业务容器通过同一来源的原生 MCP 出口访问。
    for (const field of connectionFields) delete projected[field]
    return { ...projected, url: platformSourceUrl(assetRoot, candidate.id), headers: [], platformConnection: 'source',
      platformSource: { kind: current.specUrl ? 'openapi' : 'mcp', endpoint: current.specUrl || current.url } }
  })
}

declare module '@deepseek-ai/cordis' {
  interface Context { platformMcp: ManagerConfig }
}
/** 平台入口注入服务器能力；业务入口的依赖图不包含 OpenAPI 或编排执行器。 */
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
}

export function apply(ctx: Context, suppliedConfig: ManagerConfig) {
  applyManager(ctx, suppliedConfig)
}

export function applyManager(ctx: Context, suppliedConfig: ManagerConfig, platform?: PlatformMcpServices) {
  const assetRoot = platform?.assetRoot ?? process.env.HARNESS_ASSET_ROOT
  if (!assetRoot) throw new Error('未设置 HARNESS_ASSET_ROOT')
  const businessRuntime = (ctx as any).get('businessRuntime')
  const mcpManager = platform?.manager ?? manager
  const compositionExtension: CompositionExtension = { providerSnapshot: platform?.compositionProviders?.snapshot }
  const publishedService = () => platform?.publishedService(assetRoot, compositionExtension)
  const store = new McpConfigStore(assetRoot, value => {
    if (value.servers.some(server => server.id === COMPOSITION_SERVICE_ID || server.platformComposition)) {
      throw new Error('platform-compositions 是已发布编排的保留服务 ID')
    }
    // 虚拟服务参与平台登记的引用校验，业务仍只连接已发布 MCP，不装载编排执行器。
    const service = businessRuntime ? { id: COMPOSITION_SERVICE_ID, enabled: true,
      url: platformSourceUrl(assetRoot, COMPOSITION_SERVICE_ID), tools: { mode: 'all', names: [] } } : publishedService()
    // 业务侧读取平台登记只用于生成 MCP 出口，不能按客户端配置校验上游 OpenAPI。
    const servers = businessRuntime ? businessServers(assetRoot, value.servers, value.servers) : value.servers
    mcpManager.validateConfiguration({ ...value, servers: service ? [...servers, service] : servers })
  })
  if (!businessRuntime) {
    if (!mcpRegistryEnabled()) store.ensureGroupToken()
    store.prepareRuntimeCatalog()
  }
  const businessCatalog = () => existsSync(workspaceConfigPath(assetRoot, 'mcp-manager.json'))
    ? store.view().value : readMcpRuntimeCatalog(assetRoot) ?? store.view().value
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
  let dispatch: ManagerConfig['dispatch']
  const { compositionHandler, platformClient } = platform?.compositionClient(assetRoot, () => config.servers.get(), compositionExtension) ?? {}
  const control = getBusinessControl(assetRoot)
  const dispatchOperation = managedDispatch(assetRoot)
  type SourceGrant = { id: string; digest: string }
  const sourceRequests = new WeakMap<object, SourceGrant>()
  const sourcePublication = new AsyncLocalStorage<SourceGrant>()
  const validSourcePublication = ({ id, digest }: SourceGrant) => {
    const view = store.view().value
    return view.sourceTokenDigests?.[id] === digest
      && view.servers.some(server => server.id === id && server.enabled !== false && !server.platformComposition)
  }
  const execute: typeof dispatchOperation = async (operation, dispatch, signal) => {
    await platform?.assertContract?.(operation.serverId, operation.operationId)
    signal?.throwIfAborted()
    const observe = platform?.observeInvocation
    const invoke = observe ? (controlled: AbortSignal) => observe(operation.serverId, operation.operationId, () => dispatch(controlled)) : dispatch
    const publication = sourcePublication.getStore()
    if (publication) {
      if (publication.id !== operation.serverId || !validSourcePublication(publication)) throw new Error('MCP 来源许可已变化或超出范围')
      return invoke(signal ?? new AbortController().signal)
    }
    return dispatchOperation(operation, invoke, signal)
  }
  execute.requestHeaders = dispatchOperation.requestHeaders
  const businessGroupRequests = new WeakMap<object, RuntimeAssertion>()
  const groupNonces = new Map<string, number>()
  ctx.effect(() => setBusinessReportHeaderResolver(assetRoot, async (serverId, expectedOrigin) => {
    const server = config.servers.get().find(value => value.id === serverId && value.enabled !== false)
    if (!server) throw new Error('报告依赖连接已停用')
    mcpManager.assertConnectionReady(server)
    const fingerprint = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex')
    const expected = fingerprint(server)
    const currentOrigins = platform ? await platform.connectionOrigins(server) : new Set([new URL(server.url).origin])
    if (!currentOrigins.has(expectedOrigin)) throw new Error('报告依赖连接的实际目标已经变化')
    const headers = Object.fromEntries((server.headers ?? []).map((header: any) => [header.name, header.value])) as Record<string, string>
    Object.assign(headers, execute.requestHeaders?.(expectedOrigin))
    if (server.apiKey) headers[server.authHeader ?? 'Authorization'] = server.authType === 'credential' ? server.apiKey : `Bearer ${server.apiKey}`
    if (server.authType === 'login') throw new Error('此报告下载连接尚未支持登录凭据适配')
    return { headers, assertCurrent: () => {
      const current = config.servers.get().find(value => value.id === serverId && value.enabled !== false)
      if (!current || fingerprint(current) !== expected) throw new Error('报告依赖连接或工具范围已变化')
    } }
  }))
  const nativeControl = platform ? undefined : createBusinessControlHandler(assetRoot)
  mcpManager.apply(ctx, { ...config, platformClient, autoMountServers: Boolean(businessRuntime),
    platformMcpObserver: (diagnostic: McpHttpDiagnostic) =>
      ctx.logger('harness-platform').info('MCP 链路 %s', JSON.stringify(diagnostic)),
    platformMcpLocalTransport: platform?.mcpLocalTransport,
    platformExecute: execute,
    platformRetainedTools: platform?.retainedTools,
    platformPublishedCatalog: platform?.publishedCatalog,
    platformAssertToolContract: platform?.assertContract,
    ...(businessRuntime ? {
      // 引用成员仅供组服务内部调用，不自动变成主/子角色的新底层MCP客户端。
      mountServers: (servers: any[]) => {
        const declared = suppliedConfig.servers.get()
        const direct = mountMcpServers(servers, config.groups.get(), declared.map((server: any) => server.id), undefined,
          id => ({ url: businessRuntime.groupUrl(id), headers: [] }))
        return suppliedConfig.mountServers ? suppliedConfig.mountServers(direct) : direct
      },
      businessGroupUrl: (id: string) => businessRuntime.groupUrl(id),
      businessGroupFetch: (id: string, sessionId?: string) => businessRuntime.groupFetch(id, sessionId),
    } : {}),
    acceptSourceTransport: (req: any, id: string): boolean => {
      if (businessRuntime || typeof req.headers.authorization !== 'string') return false
      const credential = /^Bearer ([a-f0-9]{64})$/.exec(req.headers.authorization)?.[1]
      if (!credential) return false
      const view = store.view().value
      const digest = view.sourceTokenDigests?.[id]
      if (typeof digest !== 'string' || !/^[a-f0-9]{64}$/.test(digest)
        || !view.servers.some(server => server.id === id && server.enabled !== false && !server.platformComposition)) return false
      const hash = createHash('sha256').update(credential).digest()
      if (!timingSafeEqual(hash, Buffer.from(digest, 'hex'))) return false
      sourceRequests.set(req, { id, digest })
      return true
    },
    acceptGroupTransport: async (req: any) => {
      const encoded = req.headers['x-harness-business-context']
      let candidate: any
      try {
        if (typeof encoded !== 'string' || encoded.length > 256_000) throw new Error()
        candidate = JSON.parse(Buffer.from(encoded, 'base64url').toString())
      } catch { throw new BusinessTransportError('binding', '业务分组上下文无效') }
      const selected = candidate?.routing ?? candidate?.binding ?? {}
      const gateway = control.config().gateway as Partial<BusinessGatewayConfig> | undefined
      const registered = gateway?.instances?.find(item => item.agentId === selected.agentId && item.instanceId === selected.instanceId)
      const verify = (binding: InstanceBinding) => {
        const logical = new URL(req.url || '/', 'http://localhost')
        const path = ctx.webServer.publicPath(logical.pathname) + logical.search
        return verifyBusinessAssertion(readBusinessSecret(gateway?.sharedSecretFile), req.headers, req.method || 'POST', path, binding, groupNonces)
      }
      // 开发和匿名连接与普通 MCP 使用相同 Bearer；实例信息只用于草稿路由和 Run 关联。
      if (candidate?.routing && (!registered || control.isUnrestrictedInstance(selected))) {
        requireBusinessToken(req.headers.authorization, assetRoot)
        if (registered) try {
          const instance = await resolveGatewayInstance(assetRoot, registered)
          control.registerInstance(instance.binding)
          const sessionId = candidate.routing?.sessionId ?? candidate.context?.scope?.sessionId
          let context: BusinessContext | undefined
          try { context = typeof sessionId === 'string' ? control.contextForSession(sessionId) : undefined } catch { /* 关联信息不是接入门禁。 */ }
          if (context?.scope.instanceId !== instance.binding.instanceId) context = undefined
          if (context) context = { ...context, invocationId: candidate.routing?.invocationId ?? candidate.context?.invocationId }
          let requestDigest: string | undefined
          if (context && req.headers['x-harness-business-signature']) try {
            const signed = verify(instance.binding)
            const model = signed.context?.callerModel
            if (signed.requestDigest && signed.context?.scope.sessionId === sessionId && typeof model === 'string' && model.trim() && model.length <= 256) {
              context = { ...context, callerModel: model }
              requestDigest = signed.requestDigest
            }
          } catch { /* Bearer access can proceed without model provenance. */ }
          businessGroupRequests.set(req, { binding: instance.binding, context, requestDigest })
        } catch { /* 当前来源尚未登记时，正常 Bearer 连接仍可使用已发布服务。 */ }
        return true
      }
      if (!registered || !control.enabled()) throw new BusinessTransportError('registration', '业务实例未开放')
      let instance: Awaited<ReturnType<typeof resolveGatewayInstance>>
      try { instance = await resolveGatewayInstance(assetRoot, registered) }
      catch { throw new BusinessTransportError('binding', '业务实例来源或代次不匹配') }
      let assertion: RuntimeAssertion
      try { assertion = verify(instance.binding) }
      catch { throw new BusinessTransportError('signature', '已发布实例的签名无效、过期或已使用') }
      control.registerInstance(instance.binding)
      control.recordAgentAuthentication(instance.binding)
      businessGroupRequests.set(req, assertion)
      return true
    },
    withGroupTransport: <T>(req: any, run: () => Promise<T>) => {
      const assertion = businessGroupRequests.get(req)
      return assertion ? withDraftInstance(assertion.binding, run) : run()
    },
    exchangeWorkflow: (payload: unknown, signal: AbortSignal) => {
      if (!compositionHandler) throw new Error('编排服务未装载')
      return compositionHandler('exchangeWorkflow', payload, signal, undefined as never)
    },
    withGroupRequest: <T>(req: any, method: string, run: () => Promise<T>, rpcRequest: any) => {
      const publication = sourceRequests.get(req)
      if (publication) {
        if (!validSourcePublication(publication)) throw new BusinessTransportError('token', 'MCP 来源许可已变化')
        return sourcePublication.run(publication, async () => {
          const result = await run()
          if (!validSourcePublication(publication)) throw new BusinessTransportError('token', 'MCP 来源许可已变化')
          return result
        })
      }
      const assertion = businessGroupRequests.get(req)
      if (!assertion) return managementDispatch(assetRoot, run)
      if (method !== 'hep/workflow/exchange' && control.isUnrestrictedInstance(assertion.binding)) {
        const scopedRun = () => withDraftInstance(assertion.binding, run)
        const context = assertion.context
        if (!context) return managementDispatch(assetRoot, scopedRun)
        const callerModel = assertion.requestDigest && method === 'tools/call' && assertion.requestDigest === businessRpcDigest(rpcRequest)
          ? context.callerModel : undefined
        return withBusinessContext({ ...context, callerModel }, scopedRun)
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
        return withBusinessContext(context, scopedRun)
      })
    },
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
    withManagement: <T>(run: () => Promise<T>) => {
      if ((ctx as any).get('businessRuntime') && !currentBusinessContext()) throw new Error('业务执行缺少受信任务上下文')
      return managementDispatch(assetRoot, run)
    },
    withToolContext: async (execution: any, run: () => Promise<any>) => {
      execution.signal?.throwIfAborted()
      const runtime = (ctx as any).get('businessRuntime')
      const unrestricted = Boolean(runtime?.binding && control.isUnrestrictedInstance(runtime.binding))
      const sessionId = execution.agent?.session?.id ?? (runtime ? undefined : execution.agent?.id)
      let context: BusinessContext | undefined
      try { context = typeof sessionId === 'string' ? control.contextForSession(sessionId) : undefined }
      catch (error) { if (!unrestricted) throw error }
      const invocationId = execution.callId
      const message = typeof invocationId === 'string' && execution.agent?.session?.snapshotEvents?.()
        .findLast((event: any) => event.type === 'assistant/message' && event.data.message?.source?.kind === 'model'
          && event.data.message.content?.some((block: any) => block.type === 'tool-call' && block.id === invocationId))?.data.message
      const model = message?.source?.model
      const callerModel = typeof model === 'string' && model.trim() && model.length <= 256 ? model : undefined
      const invocation = { invocationId, ...(callerModel ? { callerModel } : {}) }
      if (unrestricted) {
        return context ? withBusinessContext({ ...context, ...invocation }, run) : run()
      }
      if (runtime && (!sessionId || !context)) throw new Error('业务工具调用缺少受信 Session 归属')
      if (context) {
        const active = currentBusinessContext()
        if (runtime && active && (active.subject.id !== context.subject.id
          || active.subject.identitySource !== context.subject.identitySource
          || active.scope.workspaceId !== context.scope.workspaceId || active.scope.agentId !== context.scope.agentId
          || active.scope.instanceId !== context.scope.instanceId || active.scope.runtimeGeneration !== context.scope.runtimeGeneration
          || active.sourceDigest !== context.sourceDigest)) throw new Error('业务工具调用的主体或实例与当前上下文不一致')
        if (runtime && active?.scope.sessionId && active.scope.sessionId !== sessionId
          && !runtime.isTrustedChildSession?.(active.scope.sessionId, sessionId)) throw new Error('业务工具调用的 Session 与当前上下文不一致')
        return withBusinessContext({ ...context, ...invocation }, run)
      }
      if (currentBusinessContext()) return run()
      return managementDispatch(assetRoot, run)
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
  ctx.provide('platformMcp', { ...config, compositionHandler, compositionExtension,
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
    control: (endpoint, payload, signal) => {
      const handler = platform ? platform.control?.() : nativeControl
      if (!handler) return Promise.resolve({ ok: false, error: { code: 'unavailable', message: '业务控制服务尚未装载' } })
      return handler(endpoint, payload, signal, ctx.connection.browserPeer)
    },
    currentGroup: (id, version) => (ctx as any).mcpSessionManager.currentGroup(id, version), dispatch: (request, signal) => {
    if (!dispatch) throw new Error('MCP 管理服务尚未就绪')
    return dispatch(request, signal)
  } })
}
