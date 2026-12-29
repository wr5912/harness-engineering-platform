import { AsyncLocalStorage } from 'node:async_hooks'
import { randomBytes, randomUUID } from 'node:crypto'
import type { IncomingMessage } from 'node:http'
import type { Context } from '@deepseek-ai/cordis'
import type { ToolExecution } from '@deepseek-ai/dsh-tools'
import type { ConnectionTrustRequest, PeerAdmission, PeerScope } from '@deepseek-ai/dsh-client-connection'
import { background } from '@harness-engineering-platform/hep-context/background'
import { runtimeModule } from '@harness-engineering-platform/hep-context/dsh-runtime'
import { currentBusinessContext, type BusinessControl } from '@harness-engineering-platform/hep-business-control/runtime-control'
import { BUSINESS_PROVIDER_REVISION_HEADER, BUSINESS_TRANSPORT_HEADER, BUSINESS_TRANSPORT_VERSION,
  type BusinessContext, type InstanceBinding, type ReplicaBatch, type ReplicaObservation } from '@harness-engineering-platform/hep-business-control/contract'
import { readBusinessAssertion, readBusinessAssertionValue, businessRpcDigest, readBusinessSecret, signBusinessAssertion,
  verifyBusinessAssertion, signBusinessControlAssertion, verifyBusinessControlAssertion,
  type RuntimeAssertion, type ScheduleAdmission } from '@harness-engineering-platform/hep-business-control/runtime-transport'
import { replicaBatches } from '@harness-engineering-platform/hep-business-control/runtime-replica'
import { createRuntimeLocalProviders } from '@harness-engineering-platform/hep-business-control/runtime-providers'
import { BUSINESS_REQUEST_ID_HEADER, logScheduleConfirmation, scheduleConfirmationCause } from '@harness-engineering-platform/hep-business-control/runtime-diagnostics'
import { readPlatformMcpSharedToken as readMcpSharedToken } from '@harness-engineering-platform/hep-mcp/mcp-configuration-scope'
import { platformEntryUrl, platformGroupUrl, platformSourceUrl } from '@harness-engineering-platform/hep-mcp/platform-links'
import { compositionResultRequest, type CompositionResultReply, type CompositionResultRequest } from '@harness-engineering-platform/hep-mcp/composition-results'
import type { BusinessRuntimeConfig } from '../contracts/boot.ts'
import type { NativeMcpBinding } from './native-mcp.ts'

const NativeConnection: typeof import('@deepseek-ai/dsh-client-connection') = await runtimeModule('@deepseek-ai/dsh-client-connection')
export const PRINCIPAL = 'harness-business'
const INSTANCE_MCP_METHODS = new Set(['initialize', 'notifications/initialized', 'ping', 'tools/list'])
export interface BusinessPrincipal { kind: 'harness-business'; context: BusinessContext }
declare module '@deepseek-ai/dsh-typert-protocol' { interface PrincipalMap { 'harness-business': BusinessPrincipal } }

export function matchesInstance(context: BusinessContext, binding: InstanceBinding): boolean {
  return context.scope.workspaceId === binding.workspaceId && context.scope.agentId === binding.agentId
    && context.scope.instanceId === binding.instanceId && context.scope.runtimeGeneration === binding.runtimeGeneration
    && context.sourceDigest === binding.sourceDigest
}

type BusinessAdmission = { peer: PeerScope; context: BusinessContext; release(): Promise<void> } | Extract<PeerAdmission, { rejection: number }>
function headersOf(request: ConnectionTrustRequest): IncomingMessage['headers'] {
  return request.headers instanceof Headers ? Object.fromEntries(request.headers) : request.headers as IncomingMessage['headers']
}
function requestAddress(request: ConnectionTrustRequest): { method: string; path: string } {
  const url = new URL(request.url || '/', 'http://runtime')
  return { method: request.method || 'GET', path: url.pathname + url.search }
}

function mcpSessionContext(control: BusinessControl, unrestricted: boolean, sessionId?: string): BusinessContext | undefined {
  const active = currentBusinessContext()
  let context: BusinessContext | undefined
  try { context = !sessionId || active?.scope.sessionId === sessionId ? active : control.contextForSession(sessionId) }
  catch (error) { if (!unrestricted) throw error }
  if (!unrestricted && sessionId && !context) throw new Error('业务 MCP 请求缺少当前 Session')
  if (!unrestricted && context) control.assert(context, 'agent:access', [{ kind: 'agent', id: context.scope.agentId }])
  return context
}

async function readMcpRpc(request: Request) {
  const body = await request.clone().text()
  if (Buffer.byteLength(body) > 64 * 1024) throw new Error('业务 MCP 请求体超过 64 KiB')
  return JSON.parse(body)
}

function mcpRequestProof(rpc: Awaited<ReturnType<typeof readMcpRpc>>, signed: boolean, secret: string | undefined, context?: BusinessContext) {
  if (rpc === undefined) return {}
  let provenanceKey: Buffer | undefined
  if (!signed && rpc?.method === 'tools/call' && context?.callerModel) {
    try { provenanceKey = readBusinessSecret(secret) } catch {   }
  }
  return { provenanceKey, requestDigest: signed || provenanceKey ? businessRpcDigest(rpc) : undefined }
}

function mcpRouting({ agentId, instanceId }: InstanceBinding, context?: BusinessContext) {
  return { agentId, instanceId, ...(context?.scope.sessionId ? { sessionId: context.scope.sessionId } : {}),
    ...(context?.invocationId ? { invocationId: context.invocationId } : {}) }
}

function mcpHeaders(input: unknown, init?: RequestInit) {
  const headers = new Headers(input instanceof Request ? input.headers : undefined)
  new Headers(init?.headers).forEach((value, key) => headers.set(key, value))
  for (const key of [...headers.keys()]) if (key.startsWith('x-harness-')) headers.delete(key)
  headers.delete('authorization')
  return headers
}

function attachMcpProof(headers: Headers, url: URL, method: string, config: BusinessRuntimeConfig, unrestricted: boolean,
  context: BusinessContext | undefined, { requestDigest, provenanceKey }: Awaited<ReturnType<typeof mcpRequestProof>>) {
  const routing = unrestricted ? mcpRouting(config.binding, context) : undefined
  if (unrestricted && !provenanceKey) {
    headers.set('x-harness-business-context', Buffer.from(JSON.stringify({ routing })).toString('base64url'))
    return
  }
  const assertion = { binding: config.binding, ...(context ? { context } : {}), ...(requestDigest ? { requestDigest } : {}),
    ...(routing ? { routing } : {}), issuedAt: Date.now(), nonce: randomBytes(24).toString('base64url') }
  const proof = signBusinessAssertion(provenanceKey ?? readBusinessSecret(config.sharedSecretFile), assertion, method, url.pathname + url.search)
  for (const [key, value] of Object.entries(proof)) headers.set(key, value)
}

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

  static create(ctx: Context, config: BusinessRuntimeConfig, control: BusinessControl): BusinessConnection {
    const authentication = new NativeConnection.ConnectionAuthentication(ctx)
    return new BusinessConnection(ctx.extend({ 'connection:authentication': authentication }), config, control)
  }

  private constructor(ctx: Context, readonly businessConfig: BusinessRuntimeConfig, readonly control: BusinessControl) {
    super(ctx, (ctx.get('webStartup' as never) as { trustedHosts?: string[] } | undefined)?.trustedHosts ?? [])
    const admission = new AsyncLocalStorage<Extract<BusinessAdmission, { peer: PeerScope }>>()
    ctx['connection:authentication'].register({ authenticate: request => this.authenticateCarrier(request, () => admission.getStore()?.peer) })
    ctx.on('webserver/request', async (request, response, next) => {
      const path = new URL(request.url || '/', 'http://runtime').pathname
      const publicPath = ctx.webServer.publicPath('/')
      const isIndex = [publicPath, ctx.webServer.publicPath('/index.html')].includes(path)
      if (!isIndex) return next()
      const result = this.admit(request)
      response.setHeader(BUSINESS_TRANSPORT_HEADER, BUSINESS_TRANSPORT_VERSION)
      if (businessConfig.providerBindingRevision) response.setHeader(BUSINESS_PROVIDER_REVISION_HEADER, businessConfig.providerBindingRevision)
      if ('rejection' in result) {
        response.writeHead(result.rejection)
        response.end('业务访问被拒绝')
        return
      }
      try { await admission.run(result, next) }
      finally { await result.release() }
    })
    ctx.on('webserver/entry-url', (base, entries) => entries.push({ label: '业务智能体', url: base, open: true }))
    ctx.effect(() => ctx.webServer.register({
      kind: 'exact', path: '/connect', auth: 'anonymous',
      handler(_request, response) { response.writeHead(403); response.end('业务入口不提供 owner 接入') },
    }))
    const providers = createRuntimeLocalProviders({ ...businessConfig, readSharedToken: () => readMcpSharedToken(businessConfig.assetRoot) },
      () => control.isUnrestrictedInstance(businessConfig.binding), this.businessLifetime.signal)
    ctx.effect(() => control.attachRuntimeProviders(providers), '业务运行时提供方连接')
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
      void this.refresh().catch(() => {   })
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
    void this.refresh().catch(() => {   })
    ctx.effect(() => async () => { this.disposedBusiness = true; this.businessLifetime.abort(); clearInterval(timer); clearInterval(monitor); await Promise.all([...this.businessPeers.keys()].map(peer => peer.dispose())); this.businessPeers.clear() }, 'business connection: Peer and lease lifecycle')
  }
  groupFetch(groupId: string, sessionId?: string): typeof fetch {
    return BusinessConnection.mcpFetch(this, groupId, 'group', sessionId)
  }
  sourceFetch(serverId: string, sessionId?: string): typeof fetch {
    return BusinessConnection.mcpFetch(this, serverId, 'source', sessionId)
  }
  private static mcpFetch(connection: BusinessConnection, id: string, kind: 'group' | 'source', sessionId?: string): typeof fetch {
    return async (input, init) => {
      const { assetRoot, binding, sharedSecretFile } = connection.businessConfig
      const actual = new URL(input instanceof Request ? input.url : String(input))
      const expected = (kind === 'group' ? platformGroupUrl : platformSourceUrl)(assetRoot, id)
      if (actual.href !== expected) throw new Error('平台 MCP 请求目标已变化')
      const unrestricted = connection.control.isUnrestrictedInstance(binding)
      const method = (init?.method ?? (input instanceof Request ? input.method : 'GET')).toUpperCase()
      const headers = mcpHeaders(input, init)
      if (unrestricted) headers.set('authorization', `Bearer ${readMcpSharedToken(assetRoot)}`)
      const outgoing = new Request(input, { ...init, method, headers, redirect: 'error' })
      const rpc = method === 'POST' && (!unrestricted || kind === 'group') ? await readMcpRpc(outgoing) : undefined
      // 平台按实例提供工具目录，业务操作才需要会话许可。
      const context = !unrestricted && INSTANCE_MCP_METHODS.has(rpc?.method)
        ? undefined : mcpSessionContext(connection.control, unrestricted, sessionId)
      const proof = mcpRequestProof(rpc, !unrestricted, sharedSecretFile, context)
      attachMcpProof(headers, actual, method, connection.businessConfig, unrestricted, context, proof)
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
  private authenticateCarrier(request: ConnectionTrustRequest, pagePeer: () => PeerScope | undefined): PeerScope | undefined {
    if (!('transport' in request) || request.transport !== 'upgrade') return pagePeer()
    const { signal } = request
    const pathname = requestAddress(request).path.split('?', 1)[0]
    if (!signal || signal.aborted || pathname !== this.ctx.webServer.publicPath('/api/remote.mux')) return
    const admission = this.admit(request)
    if ('rejection' in admission) return
    const release = () => { void background('释放业务 WebSocket Peer', admission.release) }
    if (signal.aborted) { release(); return }
    signal.addEventListener('abort', release, { once: true })
    return admission.peer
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
      const sharedAccess = this.control.isSharedContext(context)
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
  refresh(): Promise<void> {
    if (this.refreshing) return this.refreshing
    const task = this.refreshOnce().then(() => this.control.recordSynchronization(this.businessConfig.binding), error => {
      this.control.recordSynchronization(this.businessConfig.binding, '控制同步失败；等待下次重试')
      throw error
    }).finally(() => { if (this.refreshing === task) this.refreshing = undefined })
    this.refreshing = task
    return task
  }
  async synchronizeNewSession(): Promise<void> {
    if (!this.control.isUnrestrictedInstance(this.businessConfig.binding)) return
    await this.refreshing?.catch(() => {})
    await this.refresh()
  }
  async confirmSessionAuthority(signal: AbortSignal): Promise<void> {
    const { binding } = this.businessConfig
    if (this.control.isUnrestrictedInstance(binding) || this.control.isDevelopmentInstance(binding)) return
    if (!this.control.hasCurrentSnapshot(binding.instanceId, this.control.currentRestrictionVersion())
      || this.control.agentStatus(binding.instanceId).trust.reason === 'agent_channel_unconfirmed') await this.refreshLatest(signal)
  }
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
    if (previous) await wait(previous.catch(() => {}))
    signal?.throwIfAborted()
    const { binding } = this.businessConfig
    const facts = this.control.exportReplicaState(binding).riskFacts
    await wait(this.refresh())
    // After expiration, the coordinator needs acknowledgment of its new lease before trusting the channel.
    if (this.control.agentStatus(binding.instanceId).trust.reason === 'agent_channel_unconfirmed') await wait(this.refresh())
    if (facts.some(fact => !this.latestSnapshot?.riskFacts.some(known => known.id === fact.id && known.version >= fact.version))) throw new Error('控制快照未确认本次风险事实')
  }
  private async refreshOnce(): Promise<void> {
    if (this.disposedBusiness) return
    const url = new URL(`/control/${this.businessConfig.binding.instanceId}`, this.businessConfig.coordinatorOrigin)
    const unrestricted = this.control.isUnrestrictedInstance(this.businessConfig.binding)
    const observation = this.control.exportReplicaState(this.businessConfig.binding, !unrestricted)
    const batches = replicaBatches(observation)
    for (const batch of batches) {
      const response = await this.requestReplicaBatch(url, batch, unrestricted)
      if (this.disposedBusiness) return
      if (!response.ok) throw new Error('控制服务未确认同步')
      const signed = await response.json() as Record<string, any>
      const updated = this.verifyReplicaReceipt(signed, batch, url.pathname, unrestricted)
      if (!updated.synchronization.complete) continue
      if (unrestricted) {
        if (signed.synchronized !== true) throw new Error('控制同步回执无效')
        return
      }
      this.applyReplicaReceipt(updated, observation.events)
      return
    }
  }
  private applyReplicaReceipt(receipt: ReturnType<BusinessConnection['verifyReplicaReceipt']>, events: ReplicaObservation['events']) {
    if (!receipt.snapshot || !this.control.acceptSnapshot(receipt.snapshot)) throw new Error('控制服务快照无效')
    const auditEventIds = receipt.synchronization.auditEventIds
    if (auditEventIds !== undefined) this.control.acknowledgePermissionAudit(this.businessConfig.binding, events, auditEventIds)
    this.latestSnapshot = receipt.snapshot
    this.refreshPeerTrust()
  }
  private requestReplicaBatch(url: URL, batch: ReplicaBatch, unrestricted: boolean) {
    const { assetRoot, binding, sharedSecretFile } = this.businessConfig
    const snapshot = this.latestSnapshot
    const acknowledgement = snapshot ? { leaseId: snapshot.leaseId, restrictionVersion: snapshot.restrictionVersion } : undefined
    const assertion: RuntimeAssertion = { binding, ...(!unrestricted ? { ...(acknowledgement ? { acknowledgement } : {}),
      issuedAt: Date.now(), nonce: randomBytes(24).toString('base64url') } : {}), batch }
    const headers = { 'content-type': 'application/json', ...(unrestricted ? { authorization: `Bearer ${readMcpSharedToken(assetRoot)}` } : {}) }
    const body = JSON.stringify(unrestricted ? assertion : signBusinessControlAssertion(readBusinessSecret(sharedSecretFile), assertion, 'POST', url.pathname))
    return fetch(url, { method: 'POST', headers, body, signal: AbortSignal.any([this.businessLifetime.signal, AbortSignal.timeout(1000)]) })
  }
  private verifyReplicaReceipt(signed: Record<string, any>, batch: ReplicaBatch, path: string, unrestricted: boolean) {
    const { binding, sharedSecretFile } = this.businessConfig
    const updated = unrestricted ? readBusinessAssertionValue(signed, binding)
      : verifyBusinessControlAssertion(readBusinessSecret(sharedSecretFile), signed, 'RESPONSE', path, binding, this.nonces)
    const synchronization = updated.synchronization
    if (synchronization?.id !== batch.id || synchronization.index !== batch.index
      || typeof synchronization.complete !== 'boolean'
      || batch.index === batch.count - 1 && !synchronization.complete) throw new Error('控制同步回执无效')
    return { ...updated, synchronization }
  }
  async scheduleAdmission(sessionId: string, scheduleAdmission: ScheduleAdmission, signal: AbortSignal, requestId: string = randomUUID()): Promise<boolean> {
    const { binding, coordinatorOrigin, sharedSecretFile } = this.businessConfig
    const { kind } = scheduleAdmission
    const started = performance.now()
    const lifetime = AbortSignal.any([signal, this.businessLifetime.signal])
    const log = (cause?: string, status?: number) => logScheduleConfirmation(requestId, 'runtime', kind, started, cause, status)
    const context = this.control.contextForSession(sessionId)
    if (!context || !matchesInstance(context, binding) || context.subject.kind !== 'human'
      || this.control.isAnonymousInstance(binding) !== this.control.isSharedContext(context)) {
      log('context_invalid')
      throw new Error('原生日程缺少当前会话归属')
    }
    const unrestricted = this.control.isUnrestrictedInstance(binding)
    const url = new URL(`/control/${binding.instanceId}`, coordinatorOrigin)
    const secret = unrestricted ? undefined : readBusinessSecret(sharedSecretFile), nonce = randomBytes(24).toString('base64url')
    const assertion = { binding, context, scheduleAdmission, nonce, issuedAt: Date.now() }
    const limited = AbortSignal.any([lifetime, AbortSignal.timeout(8000)])
    try {
      const response = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json', [BUSINESS_REQUEST_ID_HEADER]: requestId,
        ...(unrestricted ? { authorization: `Bearer ${readMcpSharedToken(this.businessConfig.assetRoot)}` } : {}) },
        body: JSON.stringify(secret ? signBusinessControlAssertion(secret, assertion, 'POST', url.pathname) : assertion), signal: limited })
      if (!response.ok) {
        await response.body?.cancel()
        throw Object.assign(new Error('原生日程登记服务返回异常'), { status: response.status })
      }
      const value = await response.json() as Record<string, unknown>
      limited.throwIfAborted()
      const reply = secret ? verifyBusinessControlAssertion(secret, value, 'RESPONSE', url.pathname, binding, this.nonces) : readBusinessAssertionValue(value, binding)
      if (reply.requestDigest !== nonce || typeof reply.scheduleAdmitted !== 'boolean') {
        throw new SyntaxError('原生日程登记回执无效')
      }
      log(reply.scheduleAdmitted ? undefined : 'authority_rejected', response.status)
      return reply.scheduleAdmitted
    } catch (error) {
      const status = (error as { status?: number } | undefined)?.status
      log(lifetime.aborted ? 'cancelled' : status ? 'http_rejected' : scheduleConfirmationCause(error), status)
      throw error
    }
  }
  async nativeMcpBindings(sessionId: string, signal: AbortSignal): Promise<NativeMcpBinding[]> {
    const { assetRoot, binding, coordinatorOrigin, sharedSecretFile, nativeMcpGroupIds: groupIds } = this.businessConfig
    if (!groupIds?.length || this.control.isAnonymousInstance(binding) || this.control.isDevelopmentInstance(binding)) return []
    await this.refreshLatest(signal)
    const context = this.control.contextForSession(sessionId)
    if (!context || !matchesInstance(context, binding) || this.control.isSharedContext(context)) throw new Error('业务 MCP 缺少可信 Session')
    const secret = readBusinessSecret(sharedSecretFile)
    const url = new URL(`/control/${binding.instanceId}`, coordinatorOrigin)
    const nonce = randomBytes(24).toString('base64url')
    const assertion: RuntimeAssertion = { binding, context, mcpAdmission: { kind: 'bind', groupIds }, nonce, issuedAt: Date.now() }
    const response = await fetch(url, {
      method: 'POST', headers: { 'content-type': 'application/json' }, redirect: 'error',
      body: JSON.stringify(signBusinessControlAssertion(secret, assertion, 'POST', url.pathname)),
      signal: AbortSignal.any([signal, this.businessLifetime.signal, AbortSignal.timeout(2500)]),
    })
    if (!response.ok) throw new Error('平台未确认原生业务 MCP 绑定')
    const value = await response.json() as Record<string, unknown>
    const reply = verifyBusinessControlAssertion(secret, value, 'RESPONSE', url.pathname, binding, this.nonces)
    if (reply.requestDigest !== nonce || !Array.isArray(reply.mcpBindings)) throw new Error('原生业务 MCP 绑定回执无效')
    const claimed = new Set<string>()
    return reply.mcpBindings.map(({ groupId, serverName, credential, expiresAt }) => {
      if (!groupIds.includes(groupId) || serverName !== groupId || claimed.has(groupId)) throw new Error('原生业务 MCP 回执超出业务声明')
      claimed.add(groupId)
      const url = new URL(`mcp/business/groups/${groupId}/v2`, platformEntryUrl(assetRoot)).href
      return { serverName, url, credential, expiresAt }
    })
  }
  supportsCompositionResults(groupId: string) {
    const { binding, compositionResultGroupIds } = this.businessConfig
    return !this.control.isUnrestrictedInstance(binding) && compositionResultGroupIds?.includes(groupId) === true
  }
  async readCompositionResult(request: CompositionResultRequest, execution: ToolExecution): Promise<CompositionResultReply> {
    const { binding, coordinatorOrigin, sharedSecretFile } = this.businessConfig
    const { signal, callId } = execution, sessionId = execution.agent?.session.id
    const selected = compositionResultRequest(request)
    if (!sessionId || !this.supportsCompositionResults(selected.groupId)) {
      throw new Error('组合结果需要受信业务 Session 和已声明的组合分组')
    }
    await this.refreshLatest(signal)
    const context = this.control.contextForSession(sessionId), active = currentBusinessContext()
    if (!context || !matchesInstance(context, binding) || (active && (active.scope.sessionId !== sessionId
      || active.subject.id !== context.subject.id || active.subject.identitySource !== context.subject.identitySource))) {
      throw new Error('组合结果 Session 归属不匹配')
    }
    const url = new URL(`/control/${binding.instanceId}`, coordinatorOrigin), secret = readBusinessSecret(sharedSecretFile)
    const nonce = randomBytes(24).toString('base64url')
    const assertion = { binding, context: { ...context, invocationId: callId }, compositionResultRequest: selected, nonce, issuedAt: Date.now() }
    const response = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, redirect: 'error',
      body: JSON.stringify(signBusinessControlAssertion(secret, assertion, 'POST', url.pathname)),
      signal: AbortSignal.any([signal, this.businessLifetime.signal, AbortSignal.timeout(15_000)]) })
    if (!response.ok) throw new Error('平台未确认组合结果读取权限')
    const value = await response.json() as Record<string, unknown>
    const reply = verifyBusinessControlAssertion(secret, value, 'RESPONSE', url.pathname, binding, this.nonces)
    if (reply.requestDigest !== nonce || reply.compositionResult?.structuredContent.ok !== true) throw new Error('平台组合结果回执无效')
    signal.throwIfAborted()
    if (!this.supportsCompositionResults(selected.groupId)) throw new Error('组合结果分组已不可用')
    return reply.compositionResult
  }
  private peerTrustKey(context: BusinessContext): string {
    const evidence = context.identity?.evidence
    return JSON.stringify([context.subject, evidence && { issuer: evidence.issuer, externalSubject: evidence.externalSubject, method: evidence.method, credentialRef: evidence.credentialRef, expiresAt: evidence.expiresAt }])
  }
  private refreshPeerTrust(): void {
    if (this.disposedBusiness) return
    for (const context of this.businessPeers.values()) {
      if (this.control.isSharedContext(context) || !this.control.config(context.scope).identityTrust) continue
      const key = this.peerTrustKey(context)
      if (this.peerTrustChecks.has(key)) continue
      const task = (async () => {
        try {
          await this.control.revalidateIdentity(context, AbortSignal.any([this.businessLifetime.signal, AbortSignal.timeout(1000)]))
          return
        } catch { if (this.disposedBusiness) return }
        await Promise.all([...this.businessPeers].filter(([, current]) => this.peerTrustKey(current) === key).map(async ([peer]) => { this.businessPeers.delete(peer); await peer.dispose() }))
      })().finally(() => { if (this.peerTrustChecks.get(key) === task) this.peerTrustChecks.delete(key) })
      this.peerTrustChecks.set(key, task)
      void task.catch(() => {   })
    }
  }
}
