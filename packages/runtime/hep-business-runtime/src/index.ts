import { redactText } from '@harness-engineering-platform/hep-context/redaction'
import { randomBytes } from 'node:crypto'
import type { IncomingMessage, ServerResponse } from 'node:http'
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-host-webserver'
import type { SessionId, SessionStore } from '@deepseek-ai/dsh-session'
import type { ToolExecution } from '@deepseek-ai/dsh-tools'
import type { ApprovalRequest, ApprovalOutcome } from '@deepseek-ai/dsh-user-approval'
import { configureBusinessControlStateRoot, currentBusinessContext, withBusinessContext, type BusinessControl } from '@harness-engineering-platform/hep-business-control/runtime-control'
import type { BusinessContext, BusinessOperation } from '@harness-engineering-platform/hep-business-control/contract'
import type { ScheduleAdmission } from '@harness-engineering-platform/hep-business-control/runtime-transport'
import { platformGroupUrl, platformSourceUrl } from '@harness-engineering-platform/hep-mcp/platform-links'
import { bindPlatformEntryProjection } from '@harness-engineering-platform/hep-context/platform-entry'
import type { BusinessControlClient } from '@harness-engineering-platform/hep-business-control-client/core'
import type { CompositionResultRequest } from '@harness-engineering-platform/hep-mcp/composition-results'
import { businessRuntimeInject, expectedControlBinding, type BusinessRuntimeConfig } from '../contracts/boot.ts'
import { BusinessConnection, matchesInstance } from './connection.ts'
import { createNativeMcpSessions } from './native-mcp.ts'
import { intervalScheduleTool, intervalScheduleToolName } from './interval-schedule.ts'
import { admitScheduledMessage, type NativeSchedules } from './native-schedule.ts'
import { registerBusinessInboxChecks, registerBusinessRemotePolicy, trustedNativeChild, type BusinessAgent } from './session-policy.ts'
import { registerBusinessToolPolicy, registerCompositionMcpVisibility, registerWorkspaceAndScheduleTools, type BusinessToolRef } from './tool-policy.ts'
import { readBody, registerBusinessApiBridge, type BusinessApiHandler } from './http-bridge.ts'

export { createBusinessRuntimePatch, type BusinessRuntimeConfig } from '../contracts/boot.ts'
export { BusinessConnection } from './connection.ts'
export { businessInboxContent, registerBusinessInboxChecks, registerBusinessRemotePolicy } from './session-policy.ts'
export { businessToolDeniedReason, registerCompositionMcpVisibility } from './tool-policy.ts'

function validateNativeMcpGroupIds(ids: string[] | undefined) {
  if (ids === undefined) return
  if (!Array.isArray(ids) || ids.some(id => typeof id !== 'string' || !/^[A-Za-z0-9_-]{1,32}$/.test(id))
    || new Set(ids).size !== ids.length) throw new Error('原生业务 MCP 分组声明无效')
}

function installNativeMcpProjection(ctx: Context, binding: ReturnType<typeof expectedControlBinding>, connection: BusinessConnection,
  currentControlClient: () => BusinessControlClient | undefined) {
  if (!binding?.toolControl || !connection.businessConfig.nativeMcpGroupIds?.length) return undefined
  const sessions = createNativeMcpSessions()
  ctx.effect(() => () => sessions.dispose())
  const activeClient = () => {
    const client = currentControlClient()
    return client?.readStatus().state === 'ready' && client.readBinding().bindingDigest === binding.bindingDigest ? client : undefined
  }
  const trustedClient = (agent: { session: { id: string } }) => {
    try {
      const client = activeClient()
      const { control, businessConfig } = connection
      const context = client && control.contextForSession(agent.session.id)
      if (!context || !matchesInstance(context, businessConfig.binding) || control.isSharedContext(context)) return undefined
      control.assert(context, 'agent:access', [{ kind: 'agent', id: context.scope.agentId }])
      return client
    } catch { return undefined }
  }
  async function refresh(agent: { session: { id: string } }, signal: AbortSignal) {
    const client = trustedClient(agent)
    try {
      const failed = await sessions.refresh(agent as never, client ? async active => {
        const bindings = await connection.nativeMcpBindings(agent.session.id, active)
        return client === trustedClient(agent) ? bindings : []
      } : undefined, signal)
      if (failed.length) ctx.logger('hep-business-runtime').warn('部分原生业务 MCP 未装载，请核对已确认分组与发布状态')
    } catch (error) {
      if (signal.aborted) throw error
      ctx.logger('hep-business-runtime').warn('原生业务 MCP 绑定暂不可用')
    }
  }
  ctx.on('agent/pre-step', async ({ agent, signal }, next) => {
    await refresh(agent, signal)
    return next()
  })
  return {
    owns(exec: BusinessToolRef) {
      const agent = exec.agent
      if (!agent || !activeClient()) return false
      return sessions.owns(agent, exec.name, exec.definition)
    },
    refresh,
  }
}

function provideBusinessRuntime(ctx: Context, config: BusinessRuntimeConfig, control: BusinessControl, connection: BusinessConnection,
  managedTools: Set<string>, resourceServers: Set<string>, schedule: () => NativeSchedules | undefined,
  scheduleAuthority: BusinessConnection['scheduleAdmission']) {
  const apiRoutes = new Map<string, BusinessApiHandler>()
  const registerApiRoute = (path: string, handler: BusinessApiHandler) => {
    if (!/^\/api\/[A-Za-z0-9._~!$&'()*+,;=:@%/-]+$/.test(path) || typeof handler !== 'function') throw new Error('业务 API 路由无效')
    if (apiRoutes.has(path)) throw new Error(`业务 API 路由重复：${path}`)
    apiRoutes.set(path, handler)
    return () => { if (apiRoutes.get(path) === handler) apiRoutes.delete(path) }
  }
  const readableSession = (base: BusinessContext, sessionId: string) => {
    const context = control.sessionContext(base, sessionId)
    control.assert(context, 'session:read', [{ kind: 'session', id: sessionId }])
    return context
  }
  const registerSessionApiRoute = (path: string, handler: BusinessApiHandler) => registerApiRoute(path, (req, res, base) => {
    const sessionId = new URL(req.url || '/', 'http://runtime').searchParams.get('sessionId')
    if (!sessionId) throw new Error('业务 API 缺少 Session')
    const context = readableSession(base, sessionId)
    return withBusinessContext(context, () => handler(req, res, context))
  })
  ctx.provide('businessCompositionResults', Object.freeze({ pageBytes: 65536, supports: (groupId: string) => connection.supportsCompositionResults(groupId),
    read: (request: CompositionResultRequest, execution: ToolExecution) =>
    connection.readCompositionResult(request, execution) }))
  ctx.provide('businessRuntime', Object.freeze({ binding: Object.freeze({ ...config.binding }), redactEvidence: redactText,
    requiresAuthentication: () => !control.isAnonymousInstance(config.binding),
    authorizeCurrentRequest: async (sessionId: string, message: Parameters<typeof admitScheduledMessage>[3], signal: AbortSignal) => {
      if (message.source?.kind === 'user') return { kind: 'direct' as const }
      const text = await admitScheduledMessage(schedule(), scheduleAuthority, sessionId, message, signal)
      return text === undefined ? undefined : { kind: 'deferred' as const, text }
    },
    basePath: config.basePath ?? `/agents/${config.binding.agentId}/instances/${config.binding.instanceId}/`, managedTools, resourceServers,
    currentIdentity: () => {
      const current = currentBusinessContext()
      return current ? { ...current.subject, expiresAt: current.identity?.expiresAt, shared: control.isSharedContext(current) } : undefined
    },
    registerApiRoute, registerSessionApiRoute,
    withReadableSession: <T>(sessionId: string, read: () => T) => {
      const base = currentBusinessContext()
      if (!base) throw new Error('业务 API 缺少可信访问上下文')
      return withBusinessContext(readableSession(base, sessionId), read)
    },
    isTrustedChildSession: (parentId: string, childId: string) => trustedNativeChild(ctx, control, config.binding, parentId, childId),
    groupUrl: (id: string) => platformGroupUrl(config.assetRoot, id),
    groupFetch: (id: string, sessionId?: string) => connection.groupFetch(id, sessionId),
    sourceUrl: (id: string) => platformSourceUrl(config.assetRoot, id),
    sourceFetch: (id: string, sessionId?: string) => connection.sourceFetch(id, sessionId) }))
  return apiRoutes
}

export const name = 'hep-business-runtime'
export const inject = businessRuntimeInject
export async function apply(ctx: Context, config: BusinessRuntimeConfig): Promise<void> {
  Object.assign(process.report, { excludeNetwork: true })
  if (!config?.binding || !config.assetRoot || !config.stateRoot || !config.coordinatorOrigin || !config.workspacePath) throw new Error('业务 Runtime 配置缺失')
  if (config.providerBindingRevision !== undefined && config.providerBindingRevision !== config.binding.runtimeGeneration) throw new Error('提供方绑定修订与 Runtime 代次不一致')
  if (config.localTools !== undefined && (!Array.isArray(config.localTools) || config.localTools.some(name => typeof name !== 'string' || !name)
    || new Set(config.localTools).size !== config.localTools.length)) throw new Error('业务本地工具声明无效')
  validateNativeMcpGroupIds(config.nativeMcpGroupIds)
  if (ctx.get('connection')) throw new Error('业务 Profile 必须停用默认 owner Connection')
  const workspacePath = config.workspacePath
  bindPlatformEntryProjection(config.assetRoot, config.binding.workspaceId)
  const control = configureBusinessControlStateRoot(config.assetRoot, config.stateRoot)
  if (config.access) control.setRuntimeRegistration(config.binding, config.access)
  if ((!control.isAnonymousInstance(config.binding) || !control.isUnrestrictedInstance(config.binding)) && !control.enabled()) throw new Error('业务 Runtime 控制未启用')
  try {
    await (ctx.get('workspaceRegistry') as { create(path: string): Promise<unknown> }).create(workspacePath)
  } catch (error) {
    throw new Error(`业务固定工作区登记失败：${config.workspacePath}：${error instanceof Error ? error.message : String(error)}`, { cause: error })
  }
  control.setAvailable(true)
  ctx.effect(() => () => control.setAvailable(false), 'business Runtime: authorization lifecycle')
  const managedTools = new Set<string>(), resourceServers = new Set<string>(), localTools = new Set(config.localTools ?? [])
  const connection = BusinessConnection.create(ctx, config, control)
  const binding = expectedControlBinding(config)
  const currentControlClient = () => ctx.get('businessControlClient' as any) as BusinessControlClient | undefined
  const nativeMcp = installNativeMcpProjection(ctx, binding, connection, currentControlClient)
  const isBoundNativeMcp = (exec: BusinessToolRef) => nativeMcp?.owns(exec) === true
  const schedule = () => ctx.get('schedule') as NativeSchedules | undefined
  if (localTools.has(intervalScheduleToolName)) {
    ctx.inject(['schedule'], scope => {
      const service = scope.get('schedule') as Parameters<typeof intervalScheduleTool>[0] | undefined
      if (typeof service?.create === 'function') scope.tools.register(intervalScheduleTool(service))
    })
  }
  const scheduleAuthority = (sessionId: string, request: ScheduleAdmission, signal: AbortSignal) =>
    connection.scheduleAdmission(sessionId, request, signal)
  const apiRoutes = provideBusinessRuntime(ctx, config, control, connection, managedTools, resourceServers, schedule, scheduleAuthority)
  registerBusinessRemotePolicy(ctx, control, config.binding, config.workspacePath, config.feedbackMode === true && control.isDevelopmentInstance(config.binding))
  registerBusinessInboxChecks(ctx, control, config.binding, nativeMcp?.refresh)
  if (config.compositionMcpOnly) registerCompositionMcpVisibility(ctx)
  ;(ctx as any).on('subagent/start', (info: { id: string; provider: string; local: boolean }) => {
    if (!info.local || info.provider !== 'spawn') return
    const child = (ctx as any).get('agents')?.get(info.id) as BusinessAgent | undefined
    const parentId = child?.session.header?.parentSession
    if (!parentId || !trustedNativeChild(ctx, control, config.binding, parentId, info.id)) return
    connection.invalidateSubject(ctx, control.contextForSession(info.id)!)
  })
  const typert = ctx.get('typert') as { lookups: { configure(key: string, resolver: (id: SessionId) => Promise<unknown>): void } }
  const sessions = ctx.get('sessions') as unknown as Pick<SessionStore, 'get'>
  typert.lookups.configure('workspaceFileScope', async sessionId => {
    const live = sessions.get(sessionId)?.header
    const stored = live ?? (await ctx.get('sessionPersistence')?.stat(sessionId))?.header
    return stored === undefined ? undefined : { sessionId, workspaceRoot: workspacePath }
  })
  registerWorkspaceAndScheduleTools(ctx, control, workspacePath, schedule, connection, scheduleAuthority)
  registerBusinessToolPolicy(ctx, config, control, binding, currentControlClient, managedTools, localTools, resourceServers, isBoundNativeMcp)
  const approvals = createBusinessApprovalAdapter(ctx, control)
  registerBusinessApiBridge(ctx, config, workspacePath, { control, connection, schedule, scheduleAuthority, apiRoutes, approvals, nativeMcp })
}


interface PendingBusinessApproval {
  id: string; context: BusinessContext; operation: BusinessOperation; version: number; expiresAt: number
  reason: string
  finish(outcome: ApprovalOutcome): void
}
export function createBusinessApprovalAdapter(ctx: Context, control: BusinessControl) {
  const pending = new Map<string, PendingBusinessApproval>()
  const bindings = new WeakMap<object, { context: BusinessContext; operation: BusinessOperation }>()
  const liveAgents = new Map<string, ApprovalRequest['agent']>()
  ;(ctx as any).on('tools/pre-execute', (exec: { agent?: ApprovalRequest['agent'] }, next: () => Promise<unknown>) => {
    if (exec.agent) liveAgents.set(exec.agent.session.id, exec.agent)
    return next()
  })
  ;(ctx as any).on('agent/disposed', ({ agent }: { agent: ApprovalRequest['agent'] }) => {
    if (liveAgents.get(agent.session.id) === agent) liveAgents.delete(agent.session.id)
  })
  const waitForApproval = (context: BusinessContext, operation: BusinessOperation, signal?: AbortSignal, reason?: string): Promise<ApprovalOutcome> => {
    if (signal?.aborted) return Promise.resolve<ApprovalOutcome>('cancelled')
    return new Promise<ApprovalOutcome>(resolve => {
      const id = randomBytes(24).toString('base64url')
      const finish = (outcome: ApprovalOutcome) => { pending.delete(id); clearTimeout(timer); signal?.removeEventListener('abort', cancel); resolve(outcome) }
      const cancel = () => finish('cancelled')
      const timer = setTimeout(() => finish('cancelled'), 120_000); timer.unref()
      pending.set(id, { id, context: structuredClone(context), operation: structuredClone(operation), reason: reason ?? '此业务操作需要确认，请核对本次目标与参数', version: control.status().restrictionVersion, expiresAt: Date.now() + 120_000, finish })
      signal?.addEventListener('abort', cancel, { once: true })
    })
  }
  ;(ctx as any).on('approval/request', (request: object, next: () => Promise<ApprovalOutcome>) => {
    const saved = bindings.get(request)
    if (!saved) return next()
    const typed = request as ApprovalRequest
    return waitForApproval(saved.context, saved.operation, typed.signal, typed.reason)
  }, { prepend: true })
  control.setConfirmationHandler(async (context, operation, signal, reason) => {
    const sessionId = context.scope.sessionId
    if (!sessionId) throw new Error('业务确认缺少 Session')
    const assertOwner = () => control.assert(control.sessionContext(context, sessionId), 'session:read', [{ kind: 'session', id: sessionId }])
    assertOwner(); signal.throwIfAborted()
    if (operation.kind === 'publish' && operation.method.toUpperCase() === 'GET' && operation.resources?.some(resource => resource.kind === 'report')) {
      const outcome = await waitForApproval(context, operation, signal, reason)
      signal.throwIfAborted(); assertOwner()
      if (outcome !== 'allowed-once') throw new Error('业务操作未获确认')
      return
    }
    let agent = (ctx as any).get('agents')?.get(sessionId) as ApprovalRequest['agent'] | undefined
    agent ??= liveAgents.get(sessionId)
    if (!agent || agent.session.id !== sessionId) throw new Error('业务确认没有当前 Session 的真实 Agent')
    liveAgents.set(sessionId, agent)
    const request: ApprovalRequest = { agent, toolName: operation.operationId, reason: reason ?? '此业务操作需要确认，请在业务确认栏核对目标与参数。', signal }
    bindings.set(request, { context: structuredClone(context), operation: structuredClone(operation) })
    try {
      const outcome = await (ctx as any).approval.request(request)
      if (outcome !== 'allowed-once') throw new Error('业务操作未获确认')
    } finally { bindings.delete(request) }
  }, signal => (ctx.get('connection') as BusinessConnection).refreshLatest(signal))
  ctx.effect(() => () => { control.setConfirmationHandler(undefined); for (const request of pending.values()) request.finish('cancelled'); liveAgents.clear() }, 'business confirmations')
  const authorized = (context: BusinessContext, request: PendingBusinessApproval) => {
    try {
      const owned = control.sessionContext(context, request.context.scope.sessionId!)
      if (owned.subject.id !== request.context.subject.id || owned.subject.identitySource !== request.context.subject.identitySource) return false
      control.assert(owned, request.operation.kind, request.operation.resources, request.operation.args, request.operation); return true
    } catch { return false }
  }
  const send = (res: ServerResponse, status: number, value: unknown) => { res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' }); res.end(JSON.stringify(value)) }
  ctx.on('webserver/index-inject', table => { table.push({ kind: 'script', placement: 'body', text: `(function(){const base=${JSON.stringify((ctx.get('businessRuntime') as any).basePath)};const panel=document.createElement('aside');panel.setAttribute('aria-label','业务操作确认');panel.style.cssText='position:fixed;bottom:16px;right:16px;max-width:420px;background:Canvas;color:CanvasText;padding:16px;border:1px solid #888;z-index:9999;display:none';document.body.append(panel);let busy=false;async function poll(){if(busy)return;busy=true;try{const r=await fetch(base+'api/business-control/confirmations');if(!r.ok)return;const list=await r.json();panel.replaceChildren();panel.style.display=list.items.length?'block':'none';for(const item of list.items){const title=document.createElement('p');title.textContent='确认操作：'+item.operationId;const reason=document.createElement('p');reason.textContent=item.reason||'请核对本次操作目标与参数';const detail=document.createElement('pre');detail.style.cssText='white-space:pre-wrap;max-height:240px;overflow:auto';detail.textContent=item.target+'\\n'+JSON.stringify(item.args,null,2);panel.append(title,reason,detail);for(const allow of [true,false]){const b=document.createElement('button');b.textContent=allow?'确认执行':'拒绝';b.onclick=async()=>{await fetch(base+'api/business-control/confirmations',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({id:item.id,allow})});poll()};panel.append(b)}}}finally{busy=false}}setInterval(()=>poll().catch(()=>{}),750);poll().catch(()=>{})})();` }) })
  return {
    async handle(req: IncomingMessage, res: ServerResponse, context: BusinessContext): Promise<void> {
      control.assert(context, 'session:read')
      if (req.method === 'GET') return send(res, 200, { items: [...pending.values()].filter(item => authorized(context, item)).map(item => ({ id: item.id, sessionId: item.context.scope.sessionId, operationId: item.operation.operationId, reason: item.reason, target: item.operation.target, args: item.operation.args, expiresAt: new Date(item.expiresAt).toISOString() })) })
      if (req.method !== 'POST') return send(res, 405, { error: '操作不支持' })
      const body = JSON.parse((await readBody(req)).toString()) as { id?: string; allow?: boolean }
      const item = typeof body.id === 'string' ? pending.get(body.id) : undefined
      if (!item || typeof body.allow !== 'boolean' || !authorized(context, item)) return send(res, 403, { error: '业务确认不可用' })
      if (item.version !== control.status().restrictionVersion || item.expiresAt <= Date.now()) { item.finish('cancelled'); return send(res, 409, { error: '业务确认已失效' }) }
      item.finish(body.allow ? 'allowed-once' : 'rejected')
      send(res, 200, { accepted: true })
    },
  }
}
