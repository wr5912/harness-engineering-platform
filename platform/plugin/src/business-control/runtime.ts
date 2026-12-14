import { background } from '../background.ts'
import { AsyncLocalStorage } from 'node:async_hooks'
import { randomBytes, randomUUID } from 'node:crypto'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { Readable } from 'node:stream'
import type { Context } from '@deepseek-ai/cordis'
import type { SessionId, SessionStore } from '@deepseek-ai/dsh-session'
import type { PreToolDecision, ToolExecution } from '@deepseek-ai/dsh-tools'
import type { ConnectionTrustRequest, PeerAdmission, PeerScope } from '@deepseek-ai/dsh-client-connection'
import { runtimeModule } from '../../../../runtime/adapters/dsh-web/src/resolve-runtime.ts'
import type { ApprovalRequest, ApprovalOutcome } from '@deepseek-ai/dsh-user-approval'
import { getBusinessControl, configureBusinessControlStateRoot, currentBusinessContext, withBusinessContext, type BusinessControl } from './core.ts'
import type { BusinessContext, BusinessOperation, InstanceBinding } from './contracts.ts'
import { BUSINESS_PROVIDER_REVISION_HEADER, BUSINESS_TRANSPORT_HEADER, BUSINESS_TRANSPORT_VERSION, businessFeedbackPath } from './contracts.ts'
import { readBusinessReport } from './reports.ts'
import { HttpIdentityTrustProvider } from './providers.ts'
import { businessAssertionHeaders, readBusinessAssertion, readBusinessAssertionValue, businessRpcDigest, readBusinessSecret, signBusinessAssertion, verifyBusinessAssertion, signBusinessControlAssertion, verifyBusinessControlAssertion, type RuntimeAssertion } from './transport.ts'
import { replicaBatches } from './replica.ts'
import { readMcpSharedToken } from '../mcp/store.ts'
import { platformGroupUrl, platformSourceUrl } from './group-link.ts'
import { bindPlatformEntryProjection } from '../platform-entry.ts'
import { FeedbackCaptureError, feedbackSelectionRequest, readNativeFeedback, type NativeFeedbackServices } from './native-feedback.ts'
import { assertBusinessWorkspaceRpc, assertBusinessWorkspaceTool, businessWorkspaceFileActions, businessWorkspacePathError } from './workspace-files.ts'
import { BUSINESS_REQUEST_ID_HEADER, BusinessStageError, businessRequestId, businessSessionAction, businessStageCause, logBusinessSessionFailure, logBusinessStage, type ScheduleDiagnostic } from './request-diagnostics.ts'
import { businessRuntimeInject } from './patch.ts'
import type { ScheduleAdmission } from '../../../store/native-schedule.mts'
import { intervalScheduleTool, intervalScheduleToolName } from './interval-schedule.ts'
import { admitScheduledMessage, readScheduleConfirmation, registerCreatedSchedule, registrationFor, ScheduleConfirmationTimeout, type NativeSchedules, type ScheduleDeliveryFailure } from './native-schedule.ts'

const NativeConnection: typeof import('@deepseek-ai/dsh-client-connection') = await runtimeModule('@deepseek-ai/dsh-client-connection')
const PRINCIPAL = 'harness-business'
import type { BusinessRuntimeConfig } from './patch.ts'
export { createBusinessRuntimePatch } from './patch.ts'
export type { BusinessRuntimeConfig } from './patch.ts'
interface BusinessPrincipal { kind: 'harness-business'; context: BusinessContext }
declare module '@deepseek-ai/dsh-typert-protocol' { interface PrincipalMap { 'harness-business': BusinessPrincipal } }
const generalReads = ['session/list', 'session/search', 'models/catalog', 'session/control', 'remoteAccess/follow',
  'settings/describe', 'credentials/describe', 'permissionPresets/catalog', 'llm/listProviders',
  'dynamicCordisRunner/inventory', 'dynamicCordisRunner/syncInspectManifest', 'commands/list', 'skills/list', 'voiceMode/follow',
  'pluginInventory/list', 'pluginManager/listBundles', 'pluginManager/listPlugins']
/** 自动化任务当前按实例开放；任务目录尚未按访问者过滤，跨用户可见性作为已知缺陷记录。 */
const scheduleActions = ['schedule/list', 'schedule/catalog', 'schedule/history', 'schedule/create', 'schedule/edit', 'event:schedule/changed']
const scheduleWrites = new Set(['schedule/create', 'schedule/edit'])
const checkedScheduleRequest = new AsyncLocalStorage<string>()
const sessionActions = ['session/page', 'session/follow', 'session/projections', 'session/attachment', 'session/prompt', 'session/cancel', 'session/updateQueue', 'session/rename', 'session/fork', 'session/selectModel']
const nativeFeedbackActions = ['messageFeedback/list', 'messageFeedback/put', 'messageFeedback/delete']
const sessionEvents = ['event:api-session/activity', 'event:api-session/added', 'event:api-session/error', 'event:api-session/removed', 'event:api-session/status']
type BusinessAdmission = { peer: PeerScope; context: BusinessContext; release(): Promise<void> } | Extract<PeerAdmission, { rejection: number }>
function headersOf(request: ConnectionTrustRequest): IncomingMessage['headers'] {
  return request.headers instanceof Headers ? Object.fromEntries(request.headers) : request.headers as IncomingMessage['headers']
}
function requestAddress(request: ConnectionTrustRequest): { method: string; path: string } {
  const url = new URL(request.url || '/', 'http://runtime')
  return { method: request.method || 'GET', path: url.pathname + url.search }
}

/** 保留原生 Connection 注册表与 Gateway/mux，仅替换公开的接入认证方法。 */
export class BusinessConnection extends NativeConnection.HostConnectionService {
  private nonces = new Map<string, number>()
  private businessPeers = new Map<PeerScope, BusinessContext>()
  private requestContext = new WeakMap<object, BusinessAdmission>()
  private sharedPeer?: PeerScope
  private disposedBusiness = false
  private businessLifetime = new AbortController()
  private refreshing?: Promise<void>
  private peerTrustChecks = new Map<string, Promise<void>>()
  private latestSnapshot?: RuntimeAssertion['snapshot']
  constructor(ctx: Context, readonly businessConfig: BusinessRuntimeConfig, readonly control: BusinessControl) {
    // 保留实例路由上下文；无需登录时共享原生 owner Peer。
    super(ctx, [])
    const exchange = new AsyncLocalStorage<{ req: IncomingMessage; res: ServerResponse }>()
    const prefix = businessConfig.basePath?.replace(/\/$/, '') || ''
    ctx.on('webserver/request', async (req, res, next) => {
      const path = new URL(req.url || '/', 'http://runtime').pathname
      if (path === `${prefix}/` || path === `${prefix}/index.html`) {
        res.setHeader(BUSINESS_TRANSPORT_HEADER, BUSINESS_TRANSPORT_VERSION)
        if (businessConfig.providerBindingRevision) res.setHeader(BUSINESS_PROVIDER_REVISION_HEADER, businessConfig.providerBindingRevision)
      }
      await exchange.run({ req, res }, next)
    })
    ctx.on('webserver/authorize', (request, policy) => {
      const pathname = request.url.pathname
      if (prefix && !pathname.startsWith(`${prefix}/`)) return policy === 'anonymous' ? undefined : { kind: 'deny', status: 403 }
      const path = pathname.slice(prefix.length)
      if (path === '/connect' || path === '/pairing' || path.startsWith('/pairing/')
        || ((path === '/' || path === '/index.html') && request.url.searchParams.get('login') === 'qr')) return { kind: 'deny', status: 403 }
      if (request.transport === 'http' && policy === 'anonymous' && (path === '/api' || path.startsWith('/api/'))) return undefined
      const http = exchange.getStore()
      const facts = { ...request, url: request.url.href }
      const native = super.admit(facts)
      if ('rejection' in native && native.rejection !== 401) return { kind: 'deny', status: native.rejection }
      const admitted = this.admit(http?.req ?? facts)
      if ('rejection' in admitted) return { kind: 'deny', status: admitted.rejection }
      const release = () => {
        http?.res.off('close', release).off('finish', release)
        background('释放业务连接', admitted.release, { signal: this.businessLifetime.signal })
      }
      if (http) http.res.once('finish', release).once('close', release)
      else request.signal?.addEventListener('abort', release, { once: true })
      return { kind: 'allow', peer: admitted.peer }
    }, { prepend: true })
    control.registerInstance(businessConfig.binding)
    control.requireSnapshot(businessConfig.binding.instanceId)
    let nextSync = Date.now() + (control.isUnrestrictedInstance(businessConfig.binding) ? 5000 : 500)
    const timer = setInterval(() => {
      this.refreshPeerTrust()
      try {
        const unrestricted = control.isUnrestrictedInstance(businessConfig.binding)
        if (unrestricted && Date.now() < nextSync) return
        nextSync = Date.now() + (unrestricted ? 5000 : 500)
      } catch { return }
      void this.refresh().catch(() => { /* 发布租约由授权检查拒绝；开发同步失败不影响交互。 */ })
    }, 500)
    const monitor = setInterval(() => { for (const [peer, context] of this.businessPeers) {
      try {
        if ((!control.isUnrestrictedInstance(businessConfig.binding) || !control.isAnonymousInstance(businessConfig.binding)) && !control.enabled()) throw new Error('业务控制已关闭')
        if (peer === this.sharedPeer && !control.isSharedContext(context)) throw new Error('无需登录的共享访问已关闭')
        control.assert(context, 'agent:access', [{ kind: 'agent', id: context.scope.agentId }])
      }
      catch {
        background('释放业务 Peer', () => peer.dispose(), { signal: this.businessLifetime.signal })
        this.businessPeers.delete(peer)
      }
    } }, 100)
    timer.unref(); monitor.unref()
    void this.refresh().catch(() => { /* 发布模式等待许可，开发模式仅在后台重试记录同步。 */ })
    ctx.effect(() => async () => { this.disposedBusiness = true; this.businessLifetime.abort(); clearInterval(timer); clearInterval(monitor); await Promise.all([...this.businessPeers.keys()].map(peer => peer.dispose())); this.businessPeers.clear() }, 'business connection: Peer and lease lifecycle')
  }
  /** 仅向当前平台分组发送请求；上下文来自 Runtime 当前 Session。 */
  groupFetch(groupId: string, sessionId?: string): typeof fetch {
    return BusinessConnection.mcpFetch(this, groupId, 'group', sessionId)
  }
  sourceFetch(serverId: string, sessionId?: string): typeof fetch {
    return BusinessConnection.mcpFetch(this, serverId, 'source', sessionId)
  }
  private static mcpFetch(connection: BusinessConnection, id: string, kind: 'group' | 'source', sessionId?: string): typeof fetch {
    return async (input, init) => {
      const actual = new URL(input instanceof Request ? input.url : String(input))
      const expected = (kind === 'group' ? platformGroupUrl : platformSourceUrl)(connection.businessConfig.assetRoot, id)
      if (actual.href !== expected) throw new Error('平台 MCP 请求目标已变化')
      const unrestricted = connection.control.isUnrestrictedInstance(connection.businessConfig.binding)
      let context: BusinessContext | undefined
      const active = currentBusinessContext()
      try { context = !sessionId || active?.scope.sessionId === sessionId ? active : connection.control.contextForSession(sessionId) }
      catch (error) { if (!unrestricted) throw error }
      if (!unrestricted && sessionId && !context) throw new Error('业务 MCP 请求缺少当前 Session')
      if (!unrestricted && context) connection.control.assert(context, 'agent:access', [{ kind: 'agent', id: context.scope.agentId }])
      const method = (init?.method ?? (input instanceof Request ? input.method : 'GET')).toUpperCase()
      const headers = new Headers(input instanceof Request ? input.headers : undefined)
      new Headers(init?.headers).forEach((value, key) => headers.set(key, value))
      for (const key of [...headers.keys()]) if (key.startsWith('x-harness-')) headers.delete(key)
      headers.delete('authorization')
      if (unrestricted) headers.set('authorization', `Bearer ${readMcpSharedToken(connection.businessConfig.assetRoot)}`)
      const outgoing = new Request(input, { ...init, method, headers, redirect: 'error' })
      let requestDigest: string | undefined
      let provenanceKey: Buffer | undefined
      let signed = !unrestricted
      if (method === 'POST' && (signed || kind === 'group')) {
        const body = await outgoing.clone().text()
        if (Buffer.byteLength(body) > 64 * 1024) throw new Error('业务 MCP 请求体超过 64 KiB')
        const rpc = JSON.parse(body)
        signed ||= kind === 'group' && rpc?.method === 'hep/workflow/exchange'
        if (!signed && kind === 'group' && rpc?.method === 'tools/call' && context?.callerModel) {
          try { provenanceKey = readBusinessSecret(connection.businessConfig.sharedSecretFile) } catch { /* Bearer access does not require a signing key. */ }
        }
        if (signed || provenanceKey) requestDigest = businessRpcDigest(rpc)
      }
      const routing = unrestricted && !signed ? {
          agentId: connection.businessConfig.binding.agentId, instanceId: connection.businessConfig.binding.instanceId,
          ...(context?.scope.sessionId ? { sessionId: context.scope.sessionId } : {}),
          ...(context?.invocationId ? { invocationId: context.invocationId } : {}),
      } : undefined
      const assertion = { binding: connection.businessConfig.binding,
        ...(context ? { context } : {}), ...(requestDigest ? { requestDigest } : {}), ...(routing ? { routing } : {}),
        ...(signed || provenanceKey ? { issuedAt: Date.now(), nonce: randomBytes(24).toString('base64url') } : {}) } satisfies RuntimeAssertion & { routing?: object }
      if (!signed && !provenanceKey) {
        headers.set('x-harness-business-context', Buffer.from(JSON.stringify({ routing })).toString('base64url'))
      } else for (const [key, value] of Object.entries(signBusinessAssertion(provenanceKey ?? readBusinessSecret(connection.businessConfig.sharedSecretFile), assertion, method,
        actual.pathname + actual.search))) headers.set(key, value)
      return fetch(outgoing, { headers, redirect: 'error' })
    }
  }
  invalidateSubject(ctx: Context, context: BusinessContext): void {
    for (const [peer, current] of this.businessPeers) {
      if (current.subject.id === context.subject.id && current.subject.identitySource === context.subject.identitySource
        && current.scope.workspaceId === context.scope.workspaceId && current.scope.agentId === context.scope.agentId
        && current.scope.instanceId === context.scope.instanceId) (ctx as any).remoteAccess.invalidate(peer.principal)
    }
  }
  private assertion(request: ConnectionTrustRequest): RuntimeAssertion {
    const { method, path: logicalPath } = requestAddress(request)
    const prefix = this.businessConfig.basePath?.replace(/\/$/, '') || ''
    const path = prefix && !logicalPath.startsWith(prefix + '/') ? prefix + logicalPath : logicalPath
    if (this.control.isUnrestrictedInstance(this.businessConfig.binding)) return readBusinessAssertion(headersOf(request), this.businessConfig.binding)
    const assertion = verifyBusinessAssertion(readBusinessSecret(this.businessConfig.sharedSecretFile), headersOf(request), method, path, this.businessConfig.binding, this.nonces)
    if (assertion.snapshot) {
      if (!this.control.acceptSnapshot(assertion.snapshot)) throw new Error('业务许可快照无效')
      this.latestSnapshot = assertion.snapshot
    } else if (assertion.snapshotVersion === undefined || !this.control.hasCurrentSnapshot(this.businessConfig.binding.instanceId, assertion.snapshotVersion)) throw new Error('业务许可尚未同步')
    return assertion
  }
  override admit(request: ConnectionTrustRequest, onRejected?: (error: unknown) => void): BusinessAdmission {
    if (this.disposedBusiness) return { rejection: 401 }
    const cached = this.requestContext.get(request)
    if (cached) return 'peer' in cached && cached.peer.signal.aborted ? { rejection: 403 } : cached
    try {
      const assertion = this.assertion(request)
      if (!assertion.context) return { rejection: 401 }
      const context = this.control.acceptContext(assertion.context)
      this.control.assert(context, 'agent:access', [{ kind: 'agent', id: context.scope.agentId }])
      // 无需登录的实例共享整个原生界面，不以发布状态增加访问限制。
      const sharedAccess = this.control.isSharedContext(context)
      // 原生问答按 Peer 对象关联事件流与回答，生命周期与实例连接服务一致。
      const peer = sharedAccess && this.sharedPeer || this.createPeer({ principal: sharedAccess ? { kind: 'owner' } : { kind: PRINCIPAL, context }, interactions: 'answer' })
      if (!this.businessPeers.has(peer)) {
        if (sharedAccess) this.sharedPeer = peer
        peer.signal.addEventListener('abort', () => {
          this.businessPeers.delete(peer)
          if (this.sharedPeer === peer) this.sharedPeer = undefined
        }, { once: true })
      }
      this.businessPeers.set(peer, context)
      const admitted = { peer, context, release: sharedAccess ? async () => {} : () => peer.dispose() }
      this.requestContext.set(request, admitted)
      return admitted
    } catch (error) {
      onRejected?.(error)
      return { rejection: 403 }
    }
  }
  refresh(trace?: ScheduleDiagnostic): Promise<void> {
    if (this.refreshing) return this.refreshing
    const task = this.refreshOnce(trace).then(() => this.control.recordSynchronization(this.businessConfig.binding), error => {
      this.control.recordSynchronization(this.businessConfig.binding, '控制同步失败；等待下次重试')
      throw error
    }).finally(() => { if (this.refreshing === task) this.refreshing = undefined })
    this.refreshing = task
    return task
  }
  async synchronizeNewSession(): Promise<void> {
    if (!this.control.isUnrestrictedInstance(this.businessConfig.binding)) return
    // 旧心跳可能在原生会话绑定前就已采集观察。
    await this.refreshing?.catch(() => {})
    await this.refresh()
  }
  /** 确认前先完成旧心跳，再发送含本次检测事实的新观察；调用取消不打断共享心跳。 */
  async refreshLatest(signal?: AbortSignal): Promise<void> {
    if (this.control.isUnrestrictedInstance(this.businessConfig.binding)) return
    const wait = async (task: Promise<void>): Promise<void> => {
      if (!signal) return task
      signal.throwIfAborted()
      let abort!: () => void
      const cancelled = new Promise<never>((_resolve, reject) => { abort = () => reject(signal.reason); signal.addEventListener('abort', abort, { once: true }) })
      try { await Promise.race([task, cancelled]) } finally { signal.removeEventListener('abort', abort) }
    }
    const previous = this.refreshing
    if (previous) await wait(previous)
    signal?.throwIfAborted()
    const facts = this.control.exportReplicaState(this.businessConfig.binding).riskFacts
    await wait(this.refresh())
    if (facts.some(fact => !this.latestSnapshot?.riskFacts.some(known => known.id === fact.id && known.version >= fact.version))) throw new Error('控制快照未确认本次风险事实')
  }
  async synchronizeSchedule(trace: ScheduleDiagnostic): Promise<void> {
    const started = performance.now(), reused = Boolean(this.refreshing)
    try {
      await this.refresh(trace)
      logBusinessStage(trace, 'runtime', 'session-sync', started, 'ok', undefined, { step: reused ? 'shared-sync' : 'requested-sync' })
    } catch (error) {
      const cause = businessStageCause(error)
      logBusinessStage(trace, 'runtime', 'session-sync', started, cause === 'cancelled' ? 'cancelled' : 'failed', cause,
        { status: error instanceof BusinessStageError ? error.status : undefined, step: reused ? 'shared-sync' : 'requested-sync' })
      throw error
    }
  }
  private async refreshOnce(trace?: ScheduleDiagnostic): Promise<void> {
    if (this.disposedBusiness) return
    const url = new URL(`/control/${this.businessConfig.binding.instanceId}`, this.businessConfig.coordinatorOrigin)
    const unrestricted = this.control.isUnrestrictedInstance(this.businessConfig.binding)
    const observation = this.control.exportReplicaState(this.businessConfig.binding, !unrestricted)
    const batches = replicaBatches(observation)
    for (const batch of batches) {
      const assertion: RuntimeAssertion = { binding: this.businessConfig.binding, ...(!unrestricted ? { ...(this.latestSnapshot ? { acknowledgement: { leaseId: this.latestSnapshot.leaseId, restrictionVersion: this.latestSnapshot.restrictionVersion } } : {}), issuedAt: Date.now(), nonce: randomBytes(24).toString('base64url') } : {}), batch }
      const response = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json',
        ...(unrestricted ? { authorization: `Bearer ${readMcpSharedToken(this.businessConfig.assetRoot)}` } : {}),
        ...(trace ? { [BUSINESS_REQUEST_ID_HEADER]: trace.id } : {}) },
        body: JSON.stringify(unrestricted ? assertion : signBusinessControlAssertion(readBusinessSecret(this.businessConfig.sharedSecretFile), assertion, 'POST', url.pathname)),
        signal: AbortSignal.any([this.businessLifetime.signal, AbortSignal.timeout(1000)]) })
      if (this.disposedBusiness) return
      if (!response.ok) throw new BusinessStageError('http_rejected', response.status, '控制服务未确认同步')
      const signed = await response.json() as Record<string, any>
      const updated = unrestricted ? readBusinessAssertionValue(signed, this.businessConfig.binding)
        : verifyBusinessControlAssertion(readBusinessSecret(this.businessConfig.sharedSecretFile), signed, 'RESPONSE', url.pathname, this.businessConfig.binding, this.nonces)
      if (updated.synchronization?.id !== batch.id || updated.synchronization.index !== batch.index
        || typeof updated.synchronization.complete !== 'boolean'
        || batch.index === batch.count - 1 && !updated.synchronization.complete) throw new BusinessStageError('invalid_receipt', undefined, '控制同步回执无效')
      if (!updated.synchronization.complete) continue
      if (unrestricted) {
        if (signed.synchronized !== true) throw new BusinessStageError('invalid_receipt', undefined, '控制同步回执无效')
        return
      }
      if (!updated.snapshot || !this.control.acceptSnapshot(updated.snapshot)) throw new BusinessStageError('invalid_receipt', undefined, '控制服务快照无效')
      const auditEventIds = updated.synchronization.auditEventIds
      if (auditEventIds !== undefined) this.control.acknowledgePermissionAudit(this.businessConfig.binding, observation.events, auditEventIds)
      this.latestSnapshot = updated.snapshot
      this.refreshPeerTrust()
      return
    }
  }
  async scheduleAdmission(sessionId: string, scheduleAdmission: ScheduleAdmission, signal: AbortSignal,
    trace: ScheduleDiagnostic = { id: randomUUID(), kind: scheduleAdmission.kind }): Promise<boolean> {
    const { binding, coordinatorOrigin, sharedSecretFile } = this.businessConfig
    const requestSignal = AbortSignal.any([signal, this.businessLifetime.signal]), started = performance.now()
    let status: number | undefined
    try {
      const context = this.control.contextForSession(sessionId)
      if (!context || !matchesInstance(context, binding) || context.subject.kind !== 'human'
        || this.control.isAnonymousInstance(binding) !== this.control.isSharedContext(context)) {
        logBusinessStage(trace, 'runtime', 'ownership-confirm', started, 'rejected', 'context_invalid')
        return false
      }
      const unrestricted = this.control.isUnrestrictedInstance(binding)
      const url = new URL(`/control/${binding.instanceId}`, coordinatorOrigin)
      const secret = unrestricted ? undefined : readBusinessSecret(sharedSecretFile), nonce = randomBytes(24).toString('base64url')
      const assertion = { binding, context, scheduleAdmission, nonce, issuedAt: Date.now() }
      const reply = await readScheduleConfirmation(scheduleAdmission.kind, requestSignal, async signal => {
        const response = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json', [BUSINESS_REQUEST_ID_HEADER]: trace.id,
          ...(unrestricted ? { authorization: `Bearer ${readMcpSharedToken(this.businessConfig.assetRoot)}` } : {}) },
          body: JSON.stringify(secret ? signBusinessControlAssertion(secret, assertion, 'POST', url.pathname) : assertion), signal })
        status = response.status
        if (!response.ok) {
          await response.body?.cancel()
          throw new BusinessStageError('http_rejected', status)
        }
        const value = await response.json() as Record<string, unknown>
        return secret ? verifyBusinessControlAssertion(secret, value, 'RESPONSE', url.pathname, binding, this.nonces) : readBusinessAssertionValue(value, binding)
      })
      if (reply.requestDigest !== nonce || typeof reply.scheduleAdmitted !== 'boolean') throw new BusinessStageError('invalid_receipt')
      logBusinessStage(trace, 'runtime', 'ownership-confirm', started, reply.scheduleAdmitted ? 'ok' : 'rejected',
        reply.scheduleAdmitted ? undefined : 'authority_rejected', { status })
      return reply.scheduleAdmitted
    } catch (error) {
      const cause = error instanceof ScheduleConfirmationTimeout ? 'confirmation_timeout'
        : requestSignal.aborted ? 'cancelled' : businessStageCause(error)
      logBusinessStage(trace, 'runtime', 'ownership-confirm', started, cause === 'cancelled' ? 'cancelled' : 'failed', cause, { status })
      throw error
    }
  }
  private peerTrustKey(context: BusinessContext): string {
    const evidence = context.identity?.evidence
    return JSON.stringify([context.subject, evidence && { issuer: evidence.issuer, externalSubject: evidence.externalSubject, method: evidence.method, credentialRef: evidence.credentialRef, expiresAt: evidence.expiresAt }])
  }
  /** 用户信任复核独立于Agent续租；同一凭据只保留一项请求，慢用户不拖住其他连接。 */
  private refreshPeerTrust(): void {
    const trustConfig = this.control.config().identityTrust
    if (!trustConfig || this.disposedBusiness) return
    for (const context of this.businessPeers.values()) {
      if (this.control.isSharedContext(context)) continue
      const key = this.peerTrustKey(context)
      if (this.peerTrustChecks.has(key)) continue
      const task = (async () => {
        const result = context.identity ? await new HttpIdentityTrustProvider(trustConfig).resolve(context.identity.evidence, AbortSignal.any([this.businessLifetime.signal, AbortSignal.timeout(1000)])) : undefined
        if (this.disposedBusiness || (result?.kind === 'trusted' && result.subject.id === context.subject.id && result.subject.identitySource === context.subject.identitySource)) return
        await Promise.all([...this.businessPeers].filter(([, current]) => this.peerTrustKey(current) === key).map(async ([peer]) => { this.businessPeers.delete(peer); await peer.dispose() }))
      })().finally(() => { if (this.peerTrustChecks.get(key) === task) this.peerTrustChecks.delete(key) })
      this.peerTrustChecks.set(key, task)
      void task.catch(() => { /* Peer释放失败不影响独立的Agent控制通道。 */ })
    }
  }
}

function addressedSession(args: unknown, verifyChild?: (parentId: string, childId: string) => void): string | undefined {
  if (!args || typeof args !== 'object') return undefined
  const value = args as { request?: { sessionId?: unknown; address?: { kind?: unknown; sessionId?: unknown; parentSessionId?: unknown; childSessionId?: unknown; mode?: unknown } }; sessionId?: unknown; address?: { kind?: unknown; sessionId?: unknown; parentSessionId?: unknown; childSessionId?: unknown; mode?: unknown } }
  const request = value.request ?? value
  if (request.address !== undefined) {
    if (request.address?.kind === 'session' && typeof request.address.sessionId === 'string' && request.address.sessionId) return request.address.sessionId
    if (request.address?.kind !== 'subagent' || typeof request.address.parentSessionId !== 'string' || !request.address.parentSessionId
      || typeof request.address.childSessionId !== 'string' || !request.address.childSessionId
      || !['one-shot', 'continuable', 'unknown'].includes(String(request.address.mode)) || !verifyChild) throw new Error('业务 Session 地址无效')
    verifyChild(request.address.parentSessionId, request.address.childSessionId)
    return request.address.childSessionId
  }
  const session = request.sessionId
  return typeof session === 'string' && session ? session : undefined
}
function workspaceFileSession(args: unknown): string | undefined {
  const id = (args as { workspaceFileScopeId?: unknown } | undefined)?.workspaceFileScopeId
  return typeof id === 'string' && id.length > 0 ? id : undefined
}
function assertChildAddress(control: BusinessControl, context: BusinessContext, binding: InstanceBinding, parentId: string, childId: string): void {
  const parent = control.sessionContext(context, parentId), child = control.sessionContext(context, childId)
  if (!matchesInstance(parent, binding) || !matchesInstance(child, binding)
    || control.parentSessionId(context, childId) !== parentId
    || parent.subject.id !== child.subject.id || parent.subject.identitySource !== child.subject.identitySource) throw new Error('子 Session 归属与地址不一致')
}
function actionFor(endpoint: string): string { return endpoint === 'session/create' || endpoint === 'session/fork' || endpoint === 'workspace/create' ? 'session:create' : endpoint === 'session/prompt' || endpoint === 'session/updateQueue' ? 'session:prompt' : 'session:read' }
function fixedWorkspaceRequest(args: unknown, path?: string): boolean {
  const request = (args as { request?: { path?: unknown } } | undefined)?.request
  return !!path && !!request && typeof request === 'object' && !Array.isArray(request) && Object.keys(request).every(key => key === 'path') && request.path === path
}
function nativeFixedWorkspace(ctx: Context, path?: string): { id: string; path: string } | undefined {
  return path ? (ctx.get('workspaceRegistry') as { list(): { id: string; path: string }[] } | undefined)?.list().find(item => item.path === path) : undefined
}

export function registerBusinessRemotePolicy(ctx: Context, control: BusinessControl, instanceBinding: InstanceBinding, workspacePath?: string, feedbackMode = false): void {
  const remoteAccess = (ctx as any).remoteAccess
  const scopedSessionActions = feedbackMode ? [...sessionActions, ...nativeFeedbackActions] : sessionActions
  remoteAccess.registerPolicy(PRINCIPAL, {
    bindings(principal: BusinessPrincipal) {
      const context = principal.context
      const binding = (kind: string, id: string | undefined, actions: string[]) => ({
        resource: id === undefined ? { kind } : { kind, id }, role: { name: '业务归属', resource: kind, actions },
        condition(request: { action: string; args?: unknown }) {
          try {
            if (scheduleWrites.has(request.action) &&
              request.args !== undefined && checkedScheduleRequest.getStore() !== request.action) throw new Error('日程写入未核验')
            if (request.action === 'workspace/create' && !fixedWorkspaceRequest(request.args, workspacePath)) throw new Error('业务工作区使用服务端固定路径')
            const workspaceFile = businessWorkspaceFileActions.includes(request.action)
            const session = workspaceFile ? workspaceFileSession(request.args)
              : addressedSession(request.args, (parentId, childId) => assertChildAddress(control, context, instanceBinding, parentId, childId))
            const scoped = session ? control.sessionContext(context, session) : context
            if ((workspaceFile || scopedSessionActions.includes(request.action)) && !session && request.args) throw new Error('Session 缺失')
            control.assert(scoped, actionFor(request.action), kind === 'session' ? [{ kind, id: id! }] : [])
            return { kind: 'allow' }
          } catch { return { kind: 'deny', reason: 'business-access-denied' } }
        },
      })
      const owned = control.listSessions(context)
      const workspace = nativeFixedWorkspace(ctx, workspacePath)
      const workspaceActions = workspacePath ? ['workspace/create', 'workspace/follow', 'officeKit/generation'] : []
      return [binding('global', undefined, [...generalReads, ...scheduleActions, 'session/create', ...scopedSessionActions, ...workspaceActions]),
        ...owned.map(id => binding('session', id, [...generalReads, ...scheduleActions, ...scopedSessionActions, ...sessionEvents,
          ...(workspacePath ? ['workspace/follow', ...businessWorkspaceFileActions] : [])])),
        ...(workspace ? [binding('workspace', workspace.id, ['workspace/follow', 'session/create'])] : [])]
    },
    explain: () => 'business-access-denied',
  })
  // HTML首帧永远不带owner baseline；原生follow会立刻取得该主体的实际快照。
  ctx.on('webserver/index-inject', table => {
    table.push({ kind: 'html', placement: 'head', html: `<meta name="${BUSINESS_TRANSPORT_HEADER}" content="${BUSINESS_TRANSPORT_VERSION}">` })
    table.push({ kind: 'global', name: '__DSH_REMOTE_ACCESS__', value: { type: 'baseline', owner: false, grants: [] } })
    // 仅业务 Runtime 装载此样式；只隐藏原生工作区按钮，保留同一行的模型等选项。
    table.push({ kind: 'style', text: '[data-conversation-content] button[aria-haspopup="menu"][aria-label="选择工作区"], [data-conversation-content] button[aria-haspopup="menu"][aria-label="Choose workspace"] { display: none !important; }' })
  })
}

async function readBody(req: IncomingMessage): Promise<Buffer> {
  const parts: Buffer[] = []; let length = 0
  for await (const raw of req) { const bytes = Buffer.from(raw); length += bytes.length; if (length > 1_048_576) throw new Error('业务请求过大'); parts.push(bytes) }
  return Buffer.concat(parts)
}
async function sendFetch(res: ServerResponse, response: Response): Promise<void> {
  res.writeHead(response.status, Object.fromEntries(response.headers))
  if (!response.body) { res.end(); return }
  for await (const bytes of Readable.fromWeb(response.body as never)) {
    if (!res.write(bytes)) await new Promise<void>(resolve => res.once('drain', resolve))
  }
  res.end()
}

/** 所有公开消息写入口都先解析“新增入箱内容”，不依赖端点名称直接放行。 */
export function businessInboxContent(endpoint: string, args: unknown): readonly unknown[] | undefined {
  const request = (args as { request?: { content?: unknown; action?: { kind?: unknown; content?: unknown } } } | undefined)?.request
  const candidate = endpoint === 'session/prompt' ? request?.content
    : endpoint === 'session/updateQueue' && request?.action?.kind === 'edit' ? request.action.content : undefined
  if (candidate === undefined && endpoint !== 'session/prompt' && !(endpoint === 'session/updateQueue' && request?.action?.kind === 'edit')) return undefined
  if (!Array.isArray(candidate) || !candidate.length) throw new Error('业务输入必须有有效内容')
  return candidate
}

/** 原生串行创建接缝在释放恢复队列前等待检测；失败不修改旧队列。 */
interface BusinessAgent {
  session: { id: string; header?: { id?: string; origin?: string; parentSession?: string; delegationDepth?: number } }
  inbox: { nextTurn: readonly { content: readonly unknown[] }[]; nextStep: readonly { content: readonly unknown[] }[] }
}
function matchesInstance(context: BusinessContext, binding: InstanceBinding): boolean {
  return context.scope.workspaceId === binding.workspaceId && context.scope.agentId === binding.agentId
    && context.scope.instanceId === binding.instanceId && context.scope.runtimeGeneration === binding.runtimeGeneration
    && context.sourceDigest === binding.sourceDigest
}
function parentForNativeChild(ctx: Context, control: BusinessControl, binding: InstanceBinding, child: BusinessAgent): BusinessContext | undefined {
  const header = child.session.header, parentId = header?.parentSession
  if (header?.origin !== 'subagent' || typeof parentId !== 'string' || !parentId || header.delegationDepth !== 1
    || header.id !== child.session.id || parentId === child.session.id) return undefined
  const parent = (ctx as any).get('agents')?.get(parentId) as BusinessAgent | undefined
  if (!parent || parent.session.id !== parentId || parent.session.header?.id !== parentId) return undefined
  const context = control.contextForSession(parentId)
  return context && matchesInstance(context, binding) ? context : undefined
}
function trustedNativeChild(ctx: Context, control: BusinessControl, binding: InstanceBinding, parentId: string, childId: string): boolean {
  const child = (ctx as any).get('agents')?.get(childId) as BusinessAgent | undefined
  if (!child || child.session.header?.parentSession !== parentId || !parentForNativeChild(ctx, control, binding, child)) return false
  const parent = control.contextForSession(parentId), own = control.contextForSession(childId)
  return !!parent && !!own && matchesInstance(own, binding)
    && control.parentSessionId(parent, childId) === parentId
    && parent.subject.id === own.subject.id && parent.subject.identitySource === own.subject.identitySource
}

export function registerBusinessInboxChecks(ctx: Context, control: BusinessControl, binding: InstanceBinding): void {
  ;(ctx as any).on('agent/created', async ({ agent, signal }: { agent: BusinessAgent; signal?: AbortSignal }) => {
    const messages = [...agent.inbox.nextTurn, ...agent.inbox.nextStep]
    let context = control.contextForSession(agent.session.id)
    const header = agent.session.header
    if (header?.origin === 'subagent') {
      const parent = parentForNativeChild(ctx, control, binding, agent)
      if (!parent) throw new Error('子 Session 缺少受信原生父归属')
      context = control.bindSession(parent, agent.session.id, header!.parentSession)
    } else {
      if (header?.origin !== undefined || (header?.delegationDepth !== undefined && header.delegationDepth !== 0)) throw new Error('Session 来源元数据无效')
      const creator = currentBusinessContext()
      // 新Agent在原生串行创建边界先绑定归属，初始队列才可进入执行。
      if (!context && creator && !control.isManagement(creator)) context = control.bindSession(creator, agent.session.id)
    }
    if (!messages.length) return
    if (!context) throw new Error('历史待执行输入缺少可信业务归属，拒绝自动恢复')
    const lifetime = signal || new AbortController().signal
    await control.revalidateIdentity(context, lifetime)
    for (const message of messages) await control.inspect(context, 'input', message.content, lifetime, 'session:prompt')
    control.assert(context, 'session:prompt', [{ kind: 'session', id: agent.session.id }])
  })
}

export const name = 'harness-business-runtime'
export const inject = businessRuntimeInject
const scheduleTools = new Set(['schedule_create', 'schedule_list', 'schedule_view', 'schedule_edit', 'schedule_update', 'schedule_delete'])

export function businessToolDeniedReason(exec: { agent?: { session: { id: string } }; name: string; arguments?: unknown },
  sessionContext: (id: string) => BusinessContext | undefined, managedTools: ReadonlySet<string>,
  localTools: ReadonlySet<string>, resourceServers: ReadonlySet<string>, useNativeTools = false): string | undefined {
  try {
    const id = exec.agent?.session.id
    if (!id || !sessionContext(id)) return '业务 Session 未登记'
    if (useNativeTools) return
    if (scheduleTools.has(exec.name)) return
    const resourceServer = exec.arguments && typeof exec.arguments === 'object'
      ? (exec.arguments as { server?: unknown }).server : undefined
    if (!managedTools.has(exec.name) && !localTools.has(exec.name) && !(typeof resourceServer === 'string' && resourceServers.has(resourceServer) &&
      ['list_mcp_resources', 'list_mcp_resource_templates', 'read_mcp_resource'].includes(exec.name))) {
      return '业务入口只开放受管 MCP 工具与资源或来源声明的本地工具'
    }
  } catch { return '业务任务上下文或许可无效' }
}

export async function apply(ctx: Context, config: BusinessRuntimeConfig): Promise<void> {
  // 原生文件锁会读取诊断报告；离线环境不得因此同步等待反向 DNS。
  Object.assign(process.report, { excludeNetwork: true })
  if (!config?.binding || !config.assetRoot || !config.stateRoot || !config.coordinatorOrigin || !config.workspacePath) throw new Error('业务 Runtime 配置缺失')
  if (config.providerBindingRevision !== undefined && config.providerBindingRevision !== config.binding.runtimeGeneration) throw new Error('提供方绑定修订与 Runtime 代次不一致')
  if (config.localTools !== undefined && (!Array.isArray(config.localTools) || config.localTools.some(name => typeof name !== 'string' || !name)
    || new Set(config.localTools).size !== config.localTools.length)) throw new Error('业务本地工具声明无效')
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
  const authentication = new NativeConnection.ConnectionAuthentication(ctx)
  const connection = new BusinessConnection(ctx.extend({ 'connection.authentication': authentication }), config, control)
  const schedule = () => ctx.get('schedule') as NativeSchedules | undefined
  if (localTools.has(intervalScheduleToolName)) ctx.inject(['schedule'], scope => {
    const service = scope.get('schedule') as Parameters<typeof intervalScheduleTool>[0] | undefined
    if (typeof service?.create === 'function') scope.tools.register(intervalScheduleTool(service))
  })
  const scheduleAuthority = (sessionId: string, request: ScheduleAdmission, signal: AbortSignal) =>
    connection.scheduleAdmission(sessionId, request, signal)
  type BusinessApiHandler = (req: IncomingMessage, res: ServerResponse, context: BusinessContext) => void | Promise<void>
  const apiRoutes = new Map<string, BusinessApiHandler>()
  const registerApiRoute = (path: string, handler: BusinessApiHandler) => {
    if (!/^\/api\/[A-Za-z0-9._~!$&'()*+,;=:@%/-]+$/.test(path) || typeof handler !== 'function') throw new Error('业务 API 路由无效')
    if (apiRoutes.has(path)) throw new Error(`业务 API 路由重复：${path}`)
    apiRoutes.set(path, handler)
    return () => { if (apiRoutes.get(path) === handler) apiRoutes.delete(path) }
  }
  const registerSessionApiRoute = (path: string, handler: BusinessApiHandler) => registerApiRoute(path, (req, res, base) => {
    const sessionId = new URL(req.url || '/', 'http://runtime').searchParams.get('sessionId')
    if (!sessionId) throw new Error('业务 API 缺少 Session')
    const context = control.sessionContext(base, sessionId)
    control.assert(context, 'session:read', [{ kind: 'session', id: sessionId }])
    return withBusinessContext(context, () => handler(req, res, context))
  })
  ctx.provide('businessRuntime', Object.freeze({ binding: Object.freeze({ ...config.binding }),
    requiresAuthentication: () => !control.isAnonymousInstance(config.binding),
    authorizeCurrentRequest: async (sessionId: string, message: Parameters<typeof admitScheduledMessage>[3], signal: AbortSignal,
      options?: { reportFailure: true }) => {
      if (message.source?.kind === 'user') return { kind: 'direct' as const }
      let reason: ScheduleDeliveryFailure = 'receipt_missing'
      const text = await admitScheduledMessage(schedule(), scheduleAuthority, sessionId, message, signal, code => { reason = code })
      if (text !== undefined) return { kind: 'deferred' as const, text }
      return options?.reportFailure === true ? { kind: 'denied' as const, reason } : undefined
    },
    basePath: config.basePath ?? `/agents/${config.binding.agentId}/instances/${config.binding.instanceId}/`, managedTools, resourceServers,
    currentIdentity: () => {
      const current = currentBusinessContext()
      return current ? { ...current.subject, expiresAt: current.identity?.expiresAt, shared: control.isSharedContext(current) } : undefined
    },
    registerApiRoute, registerSessionApiRoute,
    isTrustedChildSession: (parentId: string, childId: string) => trustedNativeChild(ctx, control, config.binding, parentId, childId),
    groupUrl: (id: string) => platformGroupUrl(config.assetRoot, id),
    groupFetch: (id: string, sessionId?: string) => connection.groupFetch(id, sessionId),
    sourceUrl: (id: string) => platformSourceUrl(config.assetRoot, id),
    sourceFetch: (id: string, sessionId?: string) => connection.sourceFetch(id, sessionId) }))
  registerBusinessRemotePolicy(ctx, control, config.binding, config.workspacePath, config.feedbackMode === true && control.isDevelopmentInstance(config.binding))
  registerBusinessInboxChecks(ctx, control, config.binding)
  ;(ctx as any).on('subagent/start', (info: { id: string; provider: string; local: boolean }) => {
    if (!info.local || info.provider !== 'spawn') return
    const child = (ctx as any).get('agents')?.get(info.id) as BusinessAgent | undefined
    const parentId = child?.session.header?.parentSession
    if (!parentId || !trustedNativeChild(ctx, control, config.binding, parentId, info.id)) return
    connection.invalidateSubject(ctx, control.contextForSession(info.id)!)
  })
  // 原生文件服务从受信配置取得实例工作区，历史 Session 保留原 cwd。
  const typert = ctx.get('typert') as { lookups: { configure(key: string, resolver: (id: SessionId) => Promise<unknown>): void } }
  const sessions = ctx.get('sessions') as unknown as Pick<SessionStore, 'get'>
  typert.lookups.configure('workspaceFileScope', async sessionId => {
    const live = sessions.get(sessionId)?.header
    const stored = live ?? (await ctx.get('sessionPersistence')?.stat(sessionId))?.header
    return stored === undefined ? undefined : { sessionId, workspaceRoot: workspacePath }
  })
  const workingDirectory = ctx.get('workingDirectory') as { ensure(agent: NonNullable<ToolExecution['agent']>, signal: AbortSignal): Promise<string> }
  ctx.on('tools/pre-execute', async (exec: ToolExecution, next: () => Promise<PreToolDecision>) => {
    try {
      await assertBusinessWorkspaceTool(ctx.fs, workspacePath, exec.name, exec.arguments, async () =>
        exec.agent ? workingDirectory.ensure(exec.agent, exec.signal) : undefined, exec.signal)
    } catch {
      return exec.signal.aborted ? { kind: 'cancel' } : { kind: 'deny', reason: businessWorkspacePathError }
    }
    if (exec.name === 'schedule_edit' || exec.name === 'schedule_view') {
      const args = exec.arguments as { id?: string; action?: string; active?: boolean; expectedUpdatedAt?: string | null } | undefined
      if (!args?.id || !exec.agent) return { kind: 'deny', reason: '缺少自动化任务标识' }
      const task = await schedule()?.view({ id: args.id })
      if (!task || 'code' in task || task.target.kind !== 'session' || task.target.sessionId !== exec.agent.session.id)
        return { kind: 'deny', reason: '请在自动化任务页面管理该任务' }
      if (exec.name === 'schedule_edit' && args.action !== 'delete' && !(args.action === 'update' && args.active === false
        && Object.keys(args).every(key => ['id', 'action', 'active', 'expectedUpdatedAt'].includes(key))))
        return { kind: 'deny', reason: '请在自动化任务页面修改任务或恢复执行' }
    }
    return next()
  }, { prepend: true })
  ctx.on('tools/execute', async (exec, next) => {
    const relative = exec.name === intervalScheduleToolName
    if (!relative && exec.name !== 'schedule_create') return next()
    const sessionId = exec.agent?.session.id
    const args = exec.arguments as { target?: string; prompt?: string } | undefined
    const context = sessionId && control.contextForSession(sessionId)
    const failed = (message: string) => ({ isError: true as const, error: { message }, content: [{ type: 'text' as const, text: message }] })
    if (!sessionId || !context || typeof args?.prompt !== 'string' || !relative && args.target !== 'this_session')
      return failed('自动化任务须选择本人当前会话')
    const trace: ScheduleDiagnostic = { id: randomUUID(), kind: 'check' }
    const started = performance.now()
    try {
      control.assert(context, 'session:prompt', [{ kind: 'session', id: sessionId }])
      await control.inspect(context, 'input', args.prompt, exec.signal, 'session:prompt')
    } catch (error) {
      const cause = exec.signal.aborted ? 'cancelled' : businessStageCause(error)
      logBusinessStage(trace, 'runtime', 'ownership-confirm', started, cause === 'cancelled' ? 'cancelled' : 'rejected', cause, { step: 'input-authorization' })
      return failed('未能核对自动化任务的会话归属')
    }
    try {
      await connection.synchronizeSchedule(trace)
      if (!await connection.scheduleAdmission(sessionId, { kind: 'check' }, exec.signal, trace)) return failed('未能核对自动化任务的会话归属')
    } catch {
      return failed('未能核对自动化任务的会话归属')
    }
    const result = await next()
    const task = result.value
    if (result.isError || !task || typeof task !== 'object' || Array.isArray(task) || typeof task.id !== 'string') return result
    const register: Parameters<typeof registerCreatedSchedule>[1] = (id, request, signal) =>
      connection.scheduleAdmission(id, request, signal, { id: trace.id, kind: request.kind })
    if (!await registerCreatedSchedule(schedule(), register, sessionId, task.id, args.prompt, exec.signal).catch(() => false))
      return failed('原生任务已保存，执行归属登记未确认。请在自动化任务中核对状态')
    return result
  })
  // 所有模型工具先恢复Session真实归属；来源声明仅增加精确本地工具，受管MCP仍走平台授权。
  ;(ctx as any).tools.guard((exec: { agent?: { session: { id: string } }; name: string; arguments?: unknown }) => {
    if (control.isUnrestrictedInstance(config.binding) && control.isAnonymousInstance(config.binding)) return
    const context = exec.agent?.session.id ? control.contextForSession(exec.agent.session.id) : undefined
    if (context) {
      try { control.assert(context, 'agent:access', [{ kind: 'agent', id: context.scope.agentId }]) }
      catch { return '业务任务上下文或许可无效' }
    }
    return businessToolDeniedReason(exec, id => control.contextForSession(id), managedTools, localTools, resourceServers,
      Boolean(context && control.isUnrestrictedContext(context)))
  })
  const approvals = createBusinessApprovalAdapter(ctx, control)
  const fetchHandler = connection.createSharedFetchHandler('/api')
  ctx.effect(() => ctx.webServer.register({ kind: 'prefix', path: '/api', auth: 'anonymous', handler: async (req, res) => {
    const action = req.method === 'POST' ? businessSessionAction(req.url?.split('?', 1)[0]) : undefined
    const id = action && businessRequestId(req.headers[BUSINESS_REQUEST_ID_HEADER])
    const trace = action && id ? { id, action } : undefined
    let admissionError: unknown
    const admission = connection.admit(req, trace ? error => { admissionError = error } : undefined)
    if ('rejection' in admission) {
      logBusinessSessionFailure(trace, 'runtime-admission', admission.rejection, admissionError)
      res.writeHead(admission.rejection); res.end('业务访问被拒绝'); return
    }
    const lifetime = new AbortController()
    res.once('close', () => lifetime.abort())
    let stage = 'runtime-request-body'
    try {
      const base = admission.context
      const requestPath = new URL(req.url || '/', 'http://runtime').pathname
      if (requestPath === businessFeedbackPath) {
        if (config.feedbackMode !== true || !control.isDevelopmentInstance(config.binding)) throw new FeedbackCaptureError(404, '本实例未启用评测反馈模式')
        if (req.method !== 'POST' || !req.headers['content-type']?.startsWith('application/json')) throw new FeedbackCaptureError(400, '反馈请求须使用 JSON POST')
        const request = feedbackSelectionRequest(JSON.parse((await readBody(req)).toString('utf8')))
        const context = control.sessionContext(base, request.session_id)
        control.assert(context, 'session:read', [{ kind: 'session', id: request.session_id }])
        const result = await readNativeFeedback({
          persistence: ctx.get('sessionPersistence') as NativeFeedbackServices['persistence'],
          feedback: ctx.get('messageFeedback') as NativeFeedbackServices['feedback'],
        }, request, lifetime.signal)
        await sendFetch(res, Response.json(result, { headers: { 'cache-control': 'no-store' } }))
        return
      }
      const customRoute = apiRoutes.get(requestPath)
      if (customRoute) {
        await withBusinessContext(base, () => customRoute(req, res, base))
        return
      }
      const report = /^\/api\/business-control\/reports\/([a-f0-9-]{36})$/.exec(requestPath)
      if (report) {
        if (req.method !== 'GET') throw new Error('报告只允许读取')
        const result = await readBusinessReport(config.assetRoot, base, report[1], lifetime.signal)
        res.writeHead(200, { 'content-type': result.contentType, 'cache-control': 'no-store', 'content-disposition': `attachment; filename="${result.filename}"`, 'x-content-type-options': 'nosniff', 'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'; img-src data:" }); res.end(result.body); return
      }
      if (new URL(req.url || '/', 'http://runtime').pathname === '/api/business-control/confirmations') { await approvals.handle(req, res, base); return }
      const url = new URL(req.url || '/', 'http://runtime')
      const endpoint = url.pathname.slice('/api/'.length)
      const streaming = fetchHandler.requestBodyMode({ method: req.method || 'GET', url }) === 'streaming'
      const upload = streaming && endpoint === 'session/uploadFileBinary'
      let body = !streaming && ['POST', 'PUT', 'PATCH'].includes(req.method || '') ? await readBody(req) : undefined
      const envelope = body ? JSON.parse(body.toString()) : undefined
      const args = envelope?.payload?.args
      let checkedSchedule: string | undefined
      let scheduleSession: string | undefined
      let scheduleTrace: ScheduleDiagnostic | undefined
      if (scheduleWrites.has(endpoint)) {
        const request = args?.request
        if (!request || typeof request !== 'object' || Array.isArray(request)) throw new Error('缺少日程操作参数')
        let target = request.target
        if (endpoint === 'schedule/edit') {
          if (typeof request.id !== 'string' || !['update', 'delete'].includes(request.action)) throw new Error('未知日程操作')
          const task = await schedule()?.view({ id: request.id })
          if (!task || 'code' in task) throw new Error('未找到该日程')
          target = task.target
          const moved = request.patch?.target
          if (moved !== undefined && (moved?.kind !== 'session' || moved.sessionId !== target.sessionId)) throw new Error('请在新会话创建任务')
          if (request.expectedUpdatedAt !== undefined && request.expectedUpdatedAt !== (task.updatedAt ?? null))
            throw new Error('日程版本已经变化，请查询当前状态')
          request.expectedUpdatedAt = task.updatedAt ?? null
          body = Buffer.from(JSON.stringify(envelope))
        }
        if (target?.kind !== 'session' || typeof target.sessionId !== 'string') throw new Error('自动化任务须选择本人已有会话')
        const confirming = request.action !== 'delete' && request.patch?.active !== false
        if (confirming) scheduleTrace = { id: randomUUID(), kind: 'check' }
        const started = performance.now()
        try {
          const owner = control.sessionContext(base, target.sessionId)
          control.assert(owner, 'session:prompt', [{ kind: 'session', id: target.sessionId }])
          const prompt = endpoint === 'schedule/create' ? request.prompt : request.patch?.prompt
          if (typeof prompt === 'string') await control.inspect(owner, 'input', prompt, lifetime.signal, 'session:prompt')
        } catch (error) {
          if (scheduleTrace) {
            const cause = lifetime.signal.aborted ? 'cancelled' : businessStageCause(error)
            logBusinessStage(scheduleTrace, 'runtime', 'ownership-confirm', started, cause === 'cancelled' ? 'cancelled' : 'rejected', cause, { step: 'input-authorization' })
          }
          throw error
        }
        if (scheduleTrace) {
          await connection.synchronizeSchedule(scheduleTrace)
          if (!await connection.scheduleAdmission(target.sessionId, { kind: 'check' }, lifetime.signal, scheduleTrace)) throw new Error('未能核对自动化任务的会话归属')
          scheduleSession = target.sessionId
        }
        checkedSchedule = endpoint
      }
      stage = 'runtime-session-context'
      const workspaceFile = businessWorkspaceFileActions.includes(endpoint)
      const session = workspaceFile ? workspaceFileSession(args)
        : upload ? url.searchParams.get('sessionId') || undefined : endpoint === 'session/create' ? undefined : addressedSession(args,
        (parentId, childId) => assertChildAddress(control, base, config.binding, parentId, childId))
      const context = session ? control.sessionContext(base, session) : base
      if (workspaceFile) {
        if (!session) throw new Error('业务工作区文件缺少 Session')
        control.assert(context, 'session:read', [{ kind: 'session', id: session }])
        await assertBusinessWorkspaceRpc(ctx.fs, workspacePath, endpoint, args, lifetime.signal)
      }
      if (upload && session) control.assert(context, 'session:read', [{ kind: 'session', id: session }])
      if (endpoint === 'workspace/create') {
        if (!fixedWorkspaceRequest(envelope?.payload?.args, config.workspacePath)) throw new Error('业务工作区使用服务端固定路径')
        envelope.payload.args.request = { path: config.workspacePath }
        body = Buffer.from(JSON.stringify(envelope))
      }
      if (endpoint === 'session/create') {
        const request = envelope?.payload?.args?.request
        if (!request || typeof request !== 'object' || Array.isArray(request) || Object.keys(request).some(key => !['sessionId', 'workspaceId', 'cwd', 'agentPreset'].includes(key))) throw new Error('业务 Session 使用固定工作区与Preset，不接受初始消息')
        // 开发与匿名实例保留原生 Preset 选择；工作区及实例来源仍由服务端固定。
        const workspace = nativeFixedWorkspace(ctx, config.workspacePath)
        const preset = control.isUnrestrictedContext(context) ? request.agentPreset ?? config.presetId : config.presetId
        envelope.payload.args.request = { ...(workspace ? { workspaceId: workspace.id } : config.workspacePath ? { cwd: config.workspacePath } : {}), ...(preset === undefined ? {} : { agentPreset: preset }) }
        body = Buffer.from(JSON.stringify(envelope))
      }
      const content = businessInboxContent(endpoint, envelope?.payload?.args)
      if (content) { await control.inspect(context, 'input', content, lifetime.signal, 'session:prompt'); control.assert(context, 'session:prompt', session ? [{ kind: 'session', id: session }] : []) }
      stage = 'runtime-native-handler'
      // 原生流式路由保留二进制和背压，不套用 JSON RPC 的解析与大小限制。
      const request = new Request(url, { method: req.method, headers: req.headers as Record<string, string>,
        body: streaming ? Readable.toWeb(req) as ReadableStream<Uint8Array> : body?.toString('utf8'),
        ...(streaming ? { duplex: 'half' } : {}), signal: lifetime.signal })
      // 原生二进制入口仅接受 owner；仅在会话归属核对后为本次上传使用临时 Peer。
      const uploadPeer = upload && admission.peer.principal.kind !== 'owner' ? connection.createPeer({ principal: { kind: 'owner' } }) : undefined
      let response: Response
      try {
        const dispatch = () => withBusinessContext(context, () => fetchHandler.fetch(request, uploadPeer ?? admission.peer))
        response = await (checkedSchedule ? checkedScheduleRequest.run(checkedSchedule, dispatch) : dispatch())
      }
      finally { await uploadPeer?.dispose() }
      if (response.status >= 400) logBusinessSessionFailure(trace, stage, response.status)
      if (scheduleSession && scheduleTrace && (endpoint === 'schedule/create' || args.request.action === 'update')) {
        const { result } = await response.clone().json()
        if (result?.ok && result.value?.status === 'active') {
          const registration = registrationFor(result.value, scheduleSession)
          const registered = registration && await connection.scheduleAdmission(scheduleSession, registration, lifetime.signal,
            { id: scheduleTrace.id, kind: 'register' }).catch(() => false)
          if (!registered) {
            await sendFetch(res, Response.json({ error: '原生任务已保存，执行归属登记未确认。请在自动化任务中核对状态', taskId: result.value.id }, { status: 502 }))
            return
          }
        }
      }
      if (endpoint === 'workspace/create') {
        const result = await response.clone().json() as { result?: { ok?: boolean; value?: { workspace?: { sessionIds?: string[] } } } }
        const workspace = result.result?.ok ? result.result.value?.workspace : undefined
        if (workspace?.sessionIds) { const owned = new Set(control.listSessions(base)); workspace.sessionIds = workspace.sessionIds.filter(id => owned.has(id)); const headers = new Headers(response.headers); headers.delete('content-length'); response = new Response(JSON.stringify(result), { status: response.status, headers }) }
      }
      if (endpoint === 'session/create' || endpoint === 'session/fork') {
        stage = 'runtime-session-binding'
        const result = await response.clone().json() as { result?: { ok?: boolean; value?: { sessionId?: string } } }
        if (result.result?.ok && result.result.value?.sessionId) {
          control.bindSession(base, result.result.value.sessionId);
          (ctx as any).remoteAccess.invalidate(admission.peer.principal)
          await connection.synchronizeNewSession().catch(error => logBusinessSessionFailure(trace, 'runtime-session-sync', 503, error))
        }
      }
      stage = 'runtime-response'
      await sendFetch(res, response)
    } catch (error) {
      if (res.headersSent) res.destroy()
      else if (error instanceof FeedbackCaptureError) await sendFetch(res, Response.json({ error: error.message }, { status: error.status }))
      else {
        logBusinessSessionFailure(trace, stage, 403, error)
        res.writeHead(403, { 'content-type': 'application/json' }); res.end(JSON.stringify({ error: '业务请求被拒绝' }))
      }
    }
    finally { await admission.release() }
  } }), 'business Runtime: native API bridge')
}


interface PendingBusinessApproval {
  id: string; context: BusinessContext; operation: BusinessOperation; version: number; expiresAt: number
  reason: string
  finish(outcome: ApprovalOutcome): void
}
/** 工具回合复用原生批准与日志，独立下载复用同一业务待答复队列；均只裁决当前调用。 */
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
    // 独立报告下载没有模型执行回合；使用同一业务确认栏，不恢复 Agent 或伪造原生回合审计。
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
  // 与原生UI共页；只使用自有受归属检查的接口，不能回答owner瀑布。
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
