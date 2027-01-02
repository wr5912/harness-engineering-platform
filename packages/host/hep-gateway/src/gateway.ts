import { isDeepStrictEqual } from 'node:util'
import { randomBytes, randomUUID } from 'node:crypto'
import type { IncomingMessage, ServerResponse, Server } from 'node:http'
import type { Duplex } from 'node:stream'
import type { TLSSocket } from 'node:tls'
import type { Context } from '@deepseek-ai/cordis'
import type { ProxyServer } from 'httpxy'
import type {
  AgentAccessRule, AgentInstanceStatus, AuthenticatedIdentity, BusinessContext, BusinessGatewayConfig,
  BusinessGatewayInstance, InstanceBinding, OperationRule, Restriction, RiskFact,
} from '@harness-engineering-platform/hep-business-control/contract'
import { BUSINESS_REQUEST_ID_HEADER, businessRequestId, businessSessionAction, logBusinessProxyFailure,
  logBusinessSessionFailure, logScheduleConfirmation, postgresAuthorityFailure, scheduleConfirmationCause } from '@harness-engineering-platform/hep-business-control/runtime-diagnostics'
import { nativeScheduleAuthorityStore } from '@harness-engineering-platform/hep-business-control/postgres-authority'
import { BusinessTransportError, businessAssertionHeaders, readBusinessAssertionValue, readBusinessSecret, requireBusinessToken,
  signBusinessAssertion, signBusinessControlAssertion, verifyBusinessControlAssertion,
  type RuntimeAssertion } from '@harness-engineering-platform/hep-business-control/runtime-transport'
import { businessFeedbackPath } from '@harness-engineering-platform/hep-business-feedback/path'
import { background } from '@harness-engineering-platform/hep-context/background'
import { runningPlatformEntry } from '@harness-engineering-platform/hep-context/platform-entry'
import type { PlatformFeedback } from '@harness-engineering-platform/hep-feedback'
import type {} from '@harness-engineering-platform/hep-mcp'
import { compositionResultRequest, type ReadCompositionResult } from '@harness-engineering-platform/hep-mcp/composition-results'
import { limitedText } from '@harness-engineering-platform/hep-mcp/limits'
import { validateBusinessGateway } from '@harness-engineering-platform/hep-business-control/configuration'
import { gatewayHttps, gatewayHttpsOrigin, gatewayInstanceAccessUrl, validAccessProtocol } from '@harness-engineering-platform/hep-business-control/gateway-https'
import { ensureBusinessSecret } from '@harness-engineering-platform/hep-business-control/secret-file'
import { effectiveGatewayInstances, resolveGatewayInstance, type RegisteredBusinessInstance } from '@harness-engineering-platform/hep-instances/business-instance'
import { createAgentAccessHandler, createExternalAccessHandler } from '@harness-engineering-platform/hep-instances/instance-access'
import { businessMcpSessions, publishedMcpSession } from '@harness-engineering-platform/hep-business-control/mcp-sessions'
import { getBusinessControl, sharedInstanceIdentity, type BusinessControl } from '@harness-engineering-platform/hep-business-control/runtime-control'
import { readPlatformMcpSharedToken } from '@harness-engineering-platform/hep-mcp/mcp-configuration-scope'
import {
  FeedbackCaptureError, feedbackSelectionRequest, type FeedbackSelection, type NativeFeedbackItem,
} from '@harness-engineering-platform/hep-business-feedback/evidence'
import { listenBusinessGateway } from './listeners.ts'
import { forwardedSecretHeader, trustedProxyScheme } from './proxy-transport.ts'

const instanceRoute = /^\/agents\/([a-z0-9-]+)\/instances\/([a-z0-9-]+)(\/.*)?$/
type GatewaySessionTrace = { id: string; action: 'create' | 'rename'; stage: string }
const namedLogin = ({ providerBindings }: BusinessGatewayInstance) => Boolean(providerBindings?.authentication || providerBindings?.identityTrust)
const businessHttpsError = () => Object.assign(new Error('该实例只接受 HTTPS 和 WSS'), { httpStatus: 426, code: 'business_https_required' })

function json(res: ServerResponse, status: number, value: unknown): void { res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' }); res.end(JSON.stringify(value)) }
export function businessRequestHeaders(req: IncomingMessage): Record<string, string | undefined> {
  return { authorization: typeof req.headers.authorization === 'string' ? req.headers.authorization : undefined }
}
function rejectSocket(socket: Duplex, status = 401): void { socket.end(`HTTP/1.1 ${status} Rejected\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`) }
export function allowedBusinessPath(path: string, method: string, transport: 'http' | 'websocket'): boolean {
  void path; void method; void transport
  return true
}
async function readControlRequest(req: IncomingMessage): Promise<Record<string, any>> {
  if (!req.headers['content-type']?.startsWith('application/json')) throw new Error('控制同步必须使用 JSON')
  const chunks: Buffer[] = []; let length = 0
  for await (const raw of req) { const bytes = Buffer.from(raw); length += bytes.length; if (length > 512 * 1024) throw new Error('控制观察超过允许大小'); chunks.push(bytes) }
  const value = JSON.parse(Buffer.concat(chunks).toString('utf8'))
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('控制续租信封无效')
  return value
}
async function admitNativeSchedule(assetRoot: string, control: BusinessControl, binding: RegisteredBusinessInstance['binding'],
  context: RuntimeAssertion['context'], request: NonNullable<RuntimeAssertion['scheduleAdmission']>, signal: AbortSignal,
  advanceStage: (stage: string) => void): Promise<boolean> {
  signal.throwIfAborted()
  const sessionId = context?.scope.sessionId
  const anonymous = control.isAnonymousInstance(binding)
  if (!context || !sessionId || context.subject.kind !== 'human' || control.isSharedContext(context) !== anonymous)
    throw new Error('原生自动化任务缺少可信的业务会话')
  const refresh = () => {
    signal.throwIfAborted()
    advanceStage('refresh-authority')
    return control.refreshAuthority()
  }
  if (request.kind === 'check') advanceStage('ownership-save')
  const restrictionVersion = await (request.kind === 'check' ? control.persistObservedSessions(binding, refresh) : refresh())
  signal.throwIfAborted()
  if (restrictionVersion === undefined) return false
  advanceStage('identity')
  const current = control.contextForSession(sessionId)
  if (!current || current.scope.runtimeGeneration !== binding.runtimeGeneration || current.scope.workspaceId !== binding.workspaceId
    || current.scope.instanceId !== binding.instanceId || current.scope.agentId !== binding.agentId || current.sourceDigest !== binding.sourceDigest
    || current.subject.id !== context.subject.id || current.subject.identitySource !== context.subject.identitySource
    || current.subject.kind !== 'human' || control.isSharedContext(current) !== anonymous) throw new Error('原生日程会话归属已变更')
  await control.revalidateIdentity(current, signal)
  control.assert(current, 'session:prompt', [{ kind: 'session', id: sessionId }])
  advanceStage('store-transaction')
  const { store, url } = await nativeScheduleAuthorityStore()
  signal.throwIfAborted()
  return store.useNativeScheduleAdmission(assetRoot, url, binding, sessionId, current.subject.id, restrictionVersion, request)
}
function escapeHtml(value: unknown): string { return String(value ?? '').replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;').replaceAll("'", '&#39;') }
type BusinessGatewayHome = { identity?: AuthenticatedIdentity; availableAgents: { agentId: string }[]; anonymousInstances?: BusinessGatewayInstance[]; instanceLink?: (item: BusinessGatewayInstance) => string; unavailableCount?: number; rules: AgentAccessRule[]; facts: RiskFact[]; restrictions: Restriction[]; authenticationMessage: string; managementUrl?: string; sessionEndpoint?: string; riskProvider: boolean; accessProvider: boolean; agentStatuses: { agentId: string; instanceId: string; pinnedSourceDigest?: string; status: AgentInstanceStatus }[]; operations: readonly OperationRule[] }
type GatewayFact = (label: string, value: unknown) => string

function renderGatewayAgentAuthentication(input: BusinessGatewayHome, pair: GatewayFact) {
  const { identity } = input
  const authText: Record<string, string> = { verified: '已验证', unknown: '尚未收到有效实例签名', expired: '实例认证已过期', disabled: 'Agent认证已关闭，禁止业务执行', not_required: '开发调试，不验证发布身份' }
  return identity ? (input.agentStatuses.length ? input.agentStatuses.map(item => item.status.authentication.status === 'not_required'
    ? `<section><h3>${escapeHtml(item.agentId)}</h3><dl>${pair('实例', item.instanceId)}${pair('模式', authText.not_required)}${pair('接入说明', '网关与 Runtime 核对实例和会话归属，无需发布签名或短租约')}</dl></section>`
    : `<section><h3>${escapeHtml(item.agentId)}</h3><dl>${pair('实例', item.instanceId)}${pair('Agent认证方式', item.status.authentication.method)}${pair('认证状态', authText[item.status.authentication.status] || item.status.authentication.status)}${pair('真实证据', item.status.authentication.evidence || '尚无有效实例签名')}${pair('最近实例签名', item.status.authentication.verifiedAt || '尚无有效签名')}${pair('认证有效至', item.status.authentication.expiresAt || '未知')}</dl></section>`).join('') : '<p>当前没有获准的业务 Agent 实例。</p>') : '<p>登录后展示获准业务 Agent 的实例认证方式和真实签名验证状态。</p>'
}

function renderGatewayAgentTrust(input: BusinessGatewayHome, pair: GatewayFact) {
  const { identity } = input
  const trustText: Record<string, string> = { trusted: '身份条件已满足', unknown: '待核验', revoked: '身份已撤销', mismatch: '来源或实例代次不匹配', expired: '身份依据已过期' }
  return identity ? (input.agentStatuses.length ? input.agentStatuses.map(item => `<section><h3>${escapeHtml(item.agentId)}</h3><dl>${pair('实例', item.instanceId)}${pair('可信来源核验状态', trustText[item.status.trust.status] || item.status.trust.status)}${pair('判断依据', item.status.trust.reason)}${pair('实际来源摘要', item.status.trust.sourceDigest || '未知')}${pair('已固定来源摘要', item.pinnedSourceDigest || '尚未固定')}${pair('实例代次', item.status.trust.runtimeGeneration || '未知')}${pair('限制版本', item.status.trust.restrictionVersion)}</dl></section>`).join('') : '<p>当前没有可核验的业务 Agent 实例。</p>') : '<p>核对业务智能体的固定来源、实例代次和有效签名；身份条件不满足时直接拒绝，不折算为业务风险分数。</p>'
}

function renderGatewayAgentAuthorization(input: BusinessGatewayHome, pair: GatewayFact) {
  const { identity, rules } = input
  const targetLabel = (target: string) => { try { const url = new URL(target); return `${url.protocol}//${url.host}${url.pathname}${url.search ? '?…' : ''}` } catch { return target } }
  return identity ? (rules.length ? rules.map(rule => {
    const operations = input.operations.filter(operation => (!rule.serverIds || rule.serverIds.includes(operation.serverId)) && (rule.actions.includes('*') || rule.actions.includes(operation.kind)))
    return `<section><h3>${escapeHtml(rule.agentId)}</h3><dl>${pair(input.accessProvider ? '手动兜底动作' : 'Agent基础动作', rule.actions.join('、'))}${pair('服务范围', rule.serverIds?.join('、') || '按已登记操作的实际目标执行')}</dl>${operations.length ? `<ul>${operations.map(operation => `<li>${escapeHtml(operation.serverId)} / ${escapeHtml(operation.operationId)}：${escapeHtml(operation.kind)} · ${escapeHtml(operation.method)} ${escapeHtml(targetLabel(operation.target))}</li>`).join('')}</ul>` : '<p>当前没有已登记且匹配基础授权的工具或资源操作。</p>'}<p>${input.accessProvider ? '以上仅是第三方不可用时的手动兜底范围；正常工具许可由第三方按每次实际请求决定。' : '以上是配置的能力范围；实际执行会综合智能体身份、当前风险、运行许可和业务归属作出访问决定。'}</p></section>`
  }).join('') : input.agentStatuses.some(item => item.status.authentication.status === 'not_required') ? '<p>未发布实例经统一网关全部放行，不做风险评估；无需认证时所有访问者共享实例的数据和会话。</p>' : '<p>当前没有获准的业务 Agent。</p>') : '<p>登录后展示本人可见业务 Agent 的动作、工具和资源范围。</p>'
}

function renderGatewayHomeLinks(input: BusinessGatewayHome, publicLinks: string) {
  const { identity, availableAgents } = input
  return identity ? `<h2>我的业务智能体</h2>${availableAgents.length ? availableAgents.map(item => `<p><a href="/agents/${escapeHtml(item.agentId)}/">${escapeHtml(item.agentId)}</a></p>`).join('') : '<p>当前没有可以进入的已认证业务智能体。</p>'}${publicLinks}${input.unavailableCount ? `<p role="status">${input.unavailableCount} 个已登记实例无法核对，请在平台实例管理检查来源与状态。</p>` : ''}` : publicLinks ? `<h2>无需登录的业务智能体</h2>${publicLinks}` : ''
}

function gatewayRiskStatus(latest: RiskFact | undefined, restricted: boolean) {
  if (!latest) return '待业务事件触发评估'
  if (latest.status === 'unknown') return '评估结果未知'
  if (Date.parse(latest.expiresAt) <= Date.now()) return '最近事实已过期，受保护动作需要重新评估'
  if (restricted) return '当前存在访问限制'
  if (latest.signals.some(signal => signal.code.startsWith('deny-'))) {
    return latest.contentDigest ? '最近一条内容检测拒绝；新内容会重新检查' : '最近一条风险事实含访问限制'
  }
  return '最近一条评估完成；后续动作按当前实例检查'
}

function gatewayScopeLabel(scope: { instanceId?: string; sessionId?: string; serverId?: string }) {
  return [scope.instanceId && `实例 ${scope.instanceId}`, scope.sessionId && `会话 ${scope.sessionId}`, scope.serverId && `服务 ${scope.serverId}`]
    .filter(Boolean).join('；') || 'Agent 范围（适用于全部实例）'
}

function renderGatewayRiskFact(fact: RiskFact) {
  const signals = fact.signals.length ? fact.signals.map(signal => `${escapeHtml(signal.code)}=${escapeHtml(signal.value)}（${escapeHtml(signal.reason)}）`).join('；')
    : '此范围最近一次评估没有新增限制'
  const status = fact.status === 'unknown' ? '（未知）' : Date.parse(fact.expiresAt) <= Date.now() ? '（已过期）' : ''
  return `<li>${escapeHtml(gatewayScopeLabel(fact.scope))}：${signals}${status}</li>`
}

function renderGatewayRisk(input: BusinessGatewayHome, pair: GatewayFact) {
  const { rules, facts, restrictions } = input
  return rules.flatMap(rule => input.agentStatuses.filter(item => item.agentId === rule.agentId).map(instance => {
    const own = facts.filter(fact => fact.scope.agentId === rule.agentId && (!fact.scope.instanceId || fact.scope.instanceId === instance.instanceId))
      .sort((a, b) => Date.parse(b.observedAt) - Date.parse(a.observedAt)), latest = own[0]
    const limits = restrictions.filter(item => item.active && item.scope.agentId === rule.agentId
      && (!item.scope.instanceId || item.scope.instanceId === instance.instanceId))
    const status = gatewayRiskStatus(latest, limits.length > 0)
    const recent = latest ? `<dl>${pair('最近自动评估', latest.observedAt)}${pair('有效至', latest.expiresAt)}${pair('范围', gatewayScopeLabel(latest.scope))}${pair('评估来源', latest.source)}</dl>` : ''
    const observations = own.length ? `<ul>${own.map(renderGatewayRiskFact).join('')}</ul>` : ''
    const active = limits.length ? `<ul>${limits.map(limit => `<li>当前限制 ${escapeHtml(gatewayScopeLabel(limit.scope))}：${escapeHtml(limit.deniedActions.join('、'))}；${escapeHtml(limit.reason)}</li>`).join('')}</ul>` : ''
    return `<section class="agent-risk"><h3>${escapeHtml(rule.agentId)} · 实例 ${escapeHtml(instance.instanceId)}</h3><p>${escapeHtml(status)}</p>${recent}${observations}${active}</section>`
  })).join('')
}

function renderBusinessGatewayHome(input: BusinessGatewayHome): string {
  const { identity } = input
  const pair = (label: string, value: unknown) => `<dt>${escapeHtml(label)}</dt><dd>${escapeHtml(value)}</dd>`
  const riskRows = renderGatewayRisk(input, pair)
  let management = ''
  if (identity && input.managementUrl) {
    const url = new URL(input.managementUrl)
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) throw new Error('现有平台管理入口配置无效')
    management = `<a href="${escapeHtml(url.href)}" rel="noopener noreferrer">打开现有平台管理入口</a>（仍需平台管理登录）`
  }
  const auth = renderGatewayAgentAuthentication(input, pair)
  const trust = renderGatewayAgentTrust(input, pair)
  const authorization = renderGatewayAgentAuthorization(input, pair)
  const visitor = identity ? `<p class="visitor">当前访问者：${escapeHtml(identity.subject.id)}；会话有效至 ${escapeHtml(identity.expiresAt)}。个人登录用于区分业务上下文，不代替智能体的凭据、可信来源与实例绑定核验。</p>` : input.anonymousInstances?.length ? '<p>无需登录的实例可直接打开；其他业务实例使用个人凭据登录。无需登录的访问者共享同一实例的历史和工作区数据。</p>' : '<p>先使用个人凭据登录；登录身份用于会话隔离，智能体身份、风险评估与访问控制的对象是业务 Agent。</p>'
  const publicLinks = (input.anonymousInstances ?? []).map(item => `<p><a href="${escapeHtml(input.instanceLink?.(item))}">${escapeHtml(item.agentId)} · ${escapeHtml(item.instanceId)}</a>（无需登录；共享此实例的历史和数据）</p>`).join('')
  const directory = renderGatewayHomeLinks(input, publicLinks)
  return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>统一网关</title><style>body{max-width:1000px;margin:5vh auto;padding:24px;font:16px/1.6 system-ui;background:Canvas;color:CanvasText}h1,h2,h3{line-height:1.3}.notice{padding:14px 18px;border:1px solid #b58b31;border-radius:8px}.cards{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:16px;margin-top:24px}.card{padding:20px;border:1px solid #8886;border-radius:10px;min-width:0}.card h2{margin-top:0;font-size:20px}dt{font-weight:600}dd{margin:0 0 10px;overflow-wrap:anywhere}li{overflow-wrap:anywhere}.agent-risk{border-top:1px solid #8884;margin-top:16px}input,button{font:inherit;padding:7px 10px;margin:4px}input{max-width:65%}a{color:LinkText}@media(max-width:900px){.cards{grid-template-columns:1fr}body{padding:16px;margin:1vh auto}}</style></head><body><h1>统一网关</h1><p>所有实例经网关核对来源与接入通道；发布实例另需通过智能体身份签名和访问规则。</p>${visitor}<p class="notice"><strong>原生定时任务已开放。</strong>定时任务尚未纳入检测、防护闭环；到期投递不代表巡检或报表已经执行，需核对实际任务回执。</p><form id="login" data-session-endpoint="${escapeHtml(input.sessionEndpoint ?? '/session')}"><label>${identity ? '更换个人凭据' : '个人访问凭据'} <input id="credential" type="password" autocomplete="off" required></label><button>登录</button></form><p id="message" role="status">${escapeHtml(input.authenticationMessage)}</p>${identity ? '<button id="logout">退出</button>' : ''}${directory}<div class="cards"><section class="card"><h2>智能体身份</h2><h3>认证方式与凭据</h3>${auth}<h3>可信来源与身份状态</h3>${trust}</section><section class="card"><h2>风险评估</h2><p>开启第三方风险评估后，适用的业务输入、工具执行、报告发布和下载会自动触发评估，并按策略联动访问限制；手动重评用于辅助复核。</p><p>${input.riskProvider ? '已配置风险提供方；以下展示当前业务上下文内 Agent 的真实评估记录。' : '未启用第三方风险评估；业务请求继续按访问控制策略和手动限制执行。'}</p>${identity ? riskRows || '<p>当前没有可核验的实例风险状态。</p>' : '<p>登录后展示本人可见业务 Agent 的自动评估状态、时间、依据和限制。</p>'}</section><section class="card"><h2>访问控制</h2><p>${input.accessProvider ? '第三方访问控制优先，服务无法提供有效结果时使用手动配置；明确禁止仍执行禁止。' : '当前使用手动访问策略。'}</p>${authorization}</section></div><p>${management || '功能配置请在平台“统一网关”管理页完成。'}业务入口不提供管理配置写入。</p><script>const output=document.getElementById('message');const form=document.getElementById('login');form.onsubmit=async e=>{e.preventDefault();const field=document.getElementById('credential');const value=field.value;field.value='';const response=await fetch(form.dataset.sessionEndpoint,{method:'POST',headers:{authorization:'Bearer '+value}});if(response.ok)location.reload();else output.textContent='凭据无效或身份服务不可用。'};const logout=document.getElementById('logout');if(logout)logout.onclick=async()=>{await fetch(form.dataset.sessionEndpoint,{method:'DELETE'});location.reload()};</script></body></html>`
}
function renderInstanceChoice(agentId: string, instances: BusinessGatewayInstance[], link: (item: BusinessGatewayInstance) => string, unavailableCount: number): string {
  const links = instances.map(value => `<li><a href="${escapeHtml(link(value))}">${escapeHtml(value.instanceId)}</a>${value.sourceId ? ` · ${escapeHtml(value.sourceId)}` : ''}</li>`).join('')
  return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>选择业务实例</title><style>body{max-width:720px;margin:5vh auto;padding:24px;font:16px/1.6 system-ui;background:Canvas;color:CanvasText}li{padding:8px 0;overflow-wrap:anywhere}a{color:LinkText}</style></head><body><h1>${escapeHtml(agentId)}</h1><p>请选择要进入的业务实例。不同版本的历史会话分别保存在各自实例中。</p>${links ? `<ul>${links}</ul>` : '<p>当前没有可进入的实例。</p>'}${unavailableCount ? `<p role="status">${unavailableCount} 个已登记实例无法核对，请在平台实例管理检查来源与状态。</p>` : ''}<p><a href="/">返回统一网关</a></p></body></html>`
}
export interface GatewayRoutes {
  readRoutes(): BusinessGatewayInstance[]
  resolveTarget(agentId: string, instanceId: string): Promise<RegisteredBusinessInstance>
}
export interface BusinessGatewayHandle { server: Server; origin: string; routes: GatewayRoutes; close(): Promise<void> }

export async function applyBusinessGateway(
  ctx: Context, assetRoot: string, onUnexpected?: (type: string) => void,
  control = getBusinessControl(assetRoot, undefined, effectiveGatewayInstances),
): Promise<GatewayRoutes | undefined> {
  const { enabled, gateway } = control.config()
  if (!gateway) return
  validateBusinessGateway(gateway)
  if (enabled && gateway.sharedSecretFile) {
    try { ensureBusinessSecret(assetRoot, gateway.sharedSecretFile) }
    catch {   }
  }
  const handle = await startBusinessGateway(assetRoot, gateway, onUnexpected, () => ctx.get('platformFeedback')?.receive, control,
    () => ctx.get('platformMcp')?.readBusinessCompositionResult)
  control.setAvailable(true)
  ctx.effect(() => () => { control.setAvailable(false); return handle.close() }, '业务网关独立监听')
  return handle.routes
}

async function admitNativeMcp(control: BusinessControl, instance: RegisteredBusinessInstance, assertion: RuntimeAssertion, signal: AbortSignal) {
  const { binding, nativeMcpGroupIds } = instance
  const claim = assertion.context
  if (control.isUnrestrictedInstance(binding) || control.isAnonymousInstance(binding) || control.isDevelopmentInstance(binding)
    || assertion.mcpAdmission?.kind !== 'bind' || !claim?.scope.sessionId) {
    throw new BusinessTransportError('mcp_session', '缺少已发布实例的受信 Session')
  }
  control.recordAgentAuthentication(binding)
  if (assertion.observation) await control.importSignedReplicaState(binding, assertion.observation)
  const resolve = (sessionId: string) => publishedMcpSession(control, sessionId)
  const session = resolve(claim.scope.sessionId)
  if (!session) throw new BusinessTransportError('mcp_session', '业务 MCP Session 尚未登记或已失效')
  await control.revalidateIdentity(session, signal)
  return businessMcpSessions(control).issue(claim, assertion.mcpAdmission.groupIds, resolve, nativeMcpGroupIds)
}

async function readRuntimeCompositionResult(control: BusinessControl, binding: InstanceBinding, assertion: RuntimeAssertion,
  read: ReadCompositionResult | undefined, signal: AbortSignal) {
  const claim = assertion.context, sessionId = claim?.scope.sessionId
  if (!read || control.isUnrestrictedInstance(binding) || !claim || !sessionId || !assertion.nonce) {
    throw new BusinessTransportError('composition_result', '组合结果需要已登记的受信业务 Session')
  }
  if (assertion.observation) await control.importSignedReplicaState(binding, assertion.observation)
  const current = control.contextForSession(sessionId)
  if (!current || current.scope.instanceId !== binding.instanceId || current.scope.runtimeGeneration !== binding.runtimeGeneration
    || current.sourceDigest !== binding.sourceDigest || current.subject.id !== claim.subject.id
    || current.subject.identitySource !== claim.subject.identitySource) {
    throw new BusinessTransportError('composition_result', '组合运行不可用')
  }
  control.acceptContext(claim)
  const request = compositionResultRequest(assertion.compositionResultRequest)
  return control.readOwnedRun({ ...current, invocationId: claim.invocationId }, request.runId, () => read(request, signal), signal)
}

function gatewayRouteReader(assetRoot: string, config: BusinessGatewayConfig, control: BusinessControl,
  signal: AbortSignal, tlsSettings: ReturnType<typeof gatewayHttps>) {
  const currentInstances = (): BusinessGatewayInstance[] => {
    signal.throwIfAborted()
    const access = control.config(), current = access.gateway as Partial<BusinessGatewayConfig> | undefined
    if (!current) throw new Error('业务网关登记已移除')
    if (current.publicOrigin !== config.publicOrigin || current.proxyOrigin !== config.proxyOrigin || current.sharedSecretFile !== config.sharedSecretFile
      || current.host !== config.host || current.port !== config.port || !Array.isArray(current.instances)) {
      throw new Error('业务网关监听配置已变化，请重新启动平台后访问')
    }
    if (!isDeepStrictEqual(current.trustedProxy, config.trustedProxy)
      || !isDeepStrictEqual(gatewayHttps(current.https), tlsSettings)) throw new Error('业务网关 HTTPS 或受信代理配置已变化，请重新启动平台')
    if (current.instances.some(item => !item || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(item.agentId)
      || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(item.instanceId)
      || item.accessMode !== undefined && !['authenticated', 'anonymous'].includes(item.accessMode)
      || item.accessProtocol !== undefined && !validAccessProtocol(item.accessProtocol)
      || item.identityMode !== undefined && !['development', 'published'].includes(item.identityMode)
      || item.sourceId !== undefined && typeof item.sourceId !== 'string'
      || item.sourceDigest !== undefined && (typeof item.sourceDigest !== 'string' || !/^sha256:[a-f0-9]{64}$/.test(item.sourceDigest)))) {
      throw new Error('业务实例网关登记无效')
    }
    return current.instances
  }
  function registeredRoute(agentId: string, instanceId: string) {
    const route = currentInstances().find(item => item.agentId === agentId && item.instanceId === instanceId)
    if (!route) throw new Error('业务入口没有登记该实例')
    return route
  }
  async function resolveSelected(route: BusinessGatewayInstance) {
    const target = await resolveGatewayInstance(assetRoot, route)
    if (!isDeepStrictEqual(route, registeredRoute(route.agentId, route.instanceId))) throw new Error('业务路由已变更，请重新读取')
    return target
  }
  return { currentInstances, registeredRoute, resolveSelected }
}

function trackBrowserSocket(connections: Map<string, Set<Duplex>>, sessionId: string, socket: Duplex) {
  const owned = connections.get(sessionId) ?? new Set<Duplex>()
  owned.add(socket)
  connections.set(sessionId, owned)
  socket.once('close', () => { owned.delete(socket); if (!owned.size) connections.delete(sessionId) })
}

function gatewayOrigins(assetRoot: string, config: BusinessGatewayConfig) {
  const origin = new URL(config.publicOrigin)
  const proxyOrigin = config.proxyOrigin ? new URL(config.proxyOrigin) : undefined
  const tlsSettings = gatewayHttps(config.https)
  const tlsOrigin = tlsSettings && gatewayHttpsOrigin(tlsSettings)
  const forwardedScheme = trustedProxyScheme(assetRoot, config.trustedProxy)
  for (const value of [origin, proxyOrigin]) if (value && (!['http:', 'https:'].includes(value.protocol) || value.pathname !== '/' || value.search || value.hash || value.username || value.password)) throw new Error('业务公开来源必须是独立 origin')
  return { origin, proxyOrigin, tlsSettings, tlsOrigin, forwardedScheme }
}

const cookieValue = (req: IncomingMessage, name: string) => req.headers.cookie?.split(';').map(part => part.trim()).find(part => part.startsWith(`${name}=`))?.slice(name.length + 1)
const sessionBase = (selected?: BusinessGatewayInstance) => selected && namedLogin(selected) ? `/agents/${selected.agentId}/instances/${selected.instanceId}/` : '/'
function sessionCookie(base: string, origin: URL) {
  const name = base === '/' ? 'harness-business' : 'harness-business-instance'
  if (origin.protocol !== 'https:') return name
  return (base === '/' ? '__Host-' : '__Secure-') + name
}

type GatewayRequestOptions = ReturnType<typeof gatewayOrigins> & ReturnType<typeof gatewayRouteReader> & {
  assetRoot: string
  config: BusinessGatewayConfig
  control: BusinessControl
  proxy: ProxyServer
  lifetime: AbortController
  feedback?: () => PlatformFeedback['receive'] | undefined
  compositionResults?: () => ReadCompositionResult | undefined
}

type GatewayBrowserSession = { headers: Record<string, string | undefined>; expiresAt: number; base: string; origin: string; revision: string }

class GatewayRequests {
  private readonly options: GatewayRequestOptions
  private readonly sessions = new Map<string, GatewayBrowserSession>()
  private readonly browserConnections = new Map<string, Set<Duplex>>()
  private readonly controlNonces = new Map<string, number>()
  private readonly machineAccess
  private readonly externalAccess

  constructor(options: GatewayRequestOptions) {
    this.options = options
    this.machineAccess = createAgentAccessHandler(options.assetRoot)
    this.externalAccess = createExternalAccessHandler(options.assetRoot)
  }

  close() {
    this.externalAccess.close()
    this.options.lifetime.abort()
    this.sessions.clear()
  }

  private currentManagementUrl() {
    return runningPlatformEntry(this.options.assetRoot)
  }

  private readonly instanceLink = (item: BusinessGatewayInstance) => item.accessProtocol === 'https-only'
    ? gatewayInstanceAccessUrl(this.options.config, item) : `/agents/${item.agentId}/instances/${item.instanceId}/`

  private browserSession(req: IncomingMessage, selected?: BusinessGatewayInstance) {
    const origin = this.requestOrigin(req)
    if (!origin) return
    const base = sessionBase(selected)
    const id = cookieValue(req, sessionCookie(base, origin))
    if (!id) return
    const session = this.sessions.get(id)
    if (session?.base === base && session.origin === origin.origin) return { id, session }
  }

  private credentialForIdentity(req: IncomingMessage, selected?: BusinessGatewayInstance): { headers: Record<string, string | undefined>; revision?: string } {
    if (req.headers.authorization) return { headers: businessRequestHeaders(req) }
    const session = this.browserSession(req, selected)?.session
    return session && session.expiresAt > Date.now() ? session : { headers: {} }
  }

  private requestOrigin(req: IncomingMessage, selected?: BusinessGatewayInstance): URL | undefined {
    const { forwardedScheme, origin, proxyOrigin, tlsOrigin } = this.options
    const encrypted = (req.socket as TLSSocket).encrypted === true
    const forwarded = encrypted ? undefined : forwardedScheme(req)
    const expected = forwarded ? proxyOrigin : encrypted && tlsOrigin ? tlsOrigin : origin
    const protocol = forwarded ?? (encrypted ? 'https' : 'http')
    if (selected?.accessProtocol === 'https-only' && (!tlsOrigin || protocol !== 'https')) throw businessHttpsError()
    if (!expected || expected.protocol !== protocol + ':') return
    if (req.headers.host !== expected.host && !(forwarded && req.headers.host === expected.hostname)) return
    if (!req.headers.origin || req.headers.origin === expected.origin) return expected
  }

  private assertOrigin(req: IncomingMessage, selected?: BusinessGatewayInstance): URL {
    const expected = this.requestOrigin(req, selected)
    if (!expected) throw new Error('业务请求来源无效')
    return expected
  }

  private instanceRequestOrigin(req: IncomingMessage, selected: BusinessGatewayInstance, route: string) {
    if (selected.accessMode === 'anonymous' && selected.accessProtocol !== 'https-only' && route !== businessFeedbackPath) {
      return this.requestOrigin(req)
    }
    return this.assertOrigin(req, selected)
  }

  private async admit(req: IncomingMessage, transport: 'http' | 'websocket', selected?: BusinessGatewayInstance, expectedRevision?: string) {
    const { control, lifetime } = this.options
    this.assertOrigin(req)
    const { headers, revision } = this.credentialForIdentity(req, selected)
    const identity = await control.authenticate({ transport, method: req.method || 'GET', path: req.url || '/', headers }, lifetime.signal, selected, expectedRevision ?? revision)
    return identity
  }

  private assertionFor(instance: RegisteredBusinessInstance, context?: BusinessContext): RuntimeAssertion {
    const { control } = this.options
    return control.isUnrestrictedInstance(instance.binding)
      ? { binding: instance.binding, context }
      : { binding: instance.binding, context, snapshotVersion: control.currentRestrictionVersion(), issuedAt: Date.now(), nonce: randomBytes(24).toString('base64url') }
  }

  private async prepare(req: IncomingMessage, transport: 'http' | 'websocket', trace?: GatewaySessionTrace) {
    const { control, currentInstances, origin, resolveSelected } = this.options
    const url = new URL(req.url || '/', origin)
    const match = instanceRoute.exec(url.pathname)
    if (!match) throw new Error('请选择已开放业务实例')
    if (trace) trace.stage = 'gateway-registration'
    const selected = currentInstances().find(instance => instance.agentId === match[1] && instance.instanceId === match[2])
    if (!selected) throw new Error('业务实例未开放')
    const route = match[3] || '/'
    const verifiedOrigin = this.instanceRequestOrigin(req, selected, route)
    if (trace) trace.stage = 'gateway-instance'
    const instance = await resolveSelected(selected)
    if (!allowedBusinessPath(route, req.method || 'GET', transport)) throw new Error('业务路径未开放')
    if (trace) trace.stage = 'gateway-access'
    const identity = selected.accessMode === 'anonymous' ? sharedInstanceIdentity(instance.binding) : await this.admit(req, transport, selected)
    const sessionId = selected.accessMode === 'anonymous' || req.headers.authorization ? undefined : this.browserSession(req, selected)?.id
    control.registerInstance(instance.binding)
    const context = control.createContext(identity, trace ? { ...instance.binding, requestId: trace.id } : instance.binding)
    control.assert(context, 'agent:access', [{ kind: 'agent', id: selected.agentId }])
    if (trace) trace.stage = 'gateway-lease'
    if (!control.isUnrestrictedInstance(instance.binding) && !control.hasAcknowledgedSnapshot(instance.binding.instanceId)) {
      await this.waitForLease(instance.binding.instanceId)
    }
    if (trace) trace.stage = 'gateway-forward'
    this.setUpstreamRequest(req, instance, instance.basePath + route + url.search, context, verifiedOrigin, trace)
    return { ...instance, sessionId }
  }

  private async waitForLease(instanceId: string) {
    const { control, lifetime } = this.options
    const deadline = Date.now() + 1500
    while (!control.hasAcknowledgedSnapshot(instanceId) && Date.now() < deadline && !lifetime.signal.aborted) {
      await new Promise(resolve => setTimeout(resolve, 20))
    }
    if (!control.hasAcknowledgedSnapshot(instanceId)) throw Object.assign(new Error('业务许可尚未同步，请稍后重试'), { httpStatus: 503 })
  }

  private setUpstreamRequest(req: IncomingMessage, instance: RegisteredBusinessInstance, path: string, context: BusinessContext,
    verifiedOrigin: URL | undefined, trace?: GatewaySessionTrace) {
    const { config, control, origin } = this.options
    const externalOrigin = verifiedOrigin ?? origin
    for (const name of Object.keys(req.headers)) if (name.startsWith('x-harness-') || ['authorization', 'cookie', 'forwarded', 'x-forwarded-for', 'x-forwarded-host', 'x-forwarded-proto', forwardedSecretHeader].includes(name)) delete req.headers[name]
    req.headers['x-forwarded-host'] = externalOrigin.host
    req.headers['x-forwarded-proto'] = externalOrigin.protocol.replace(':', '')
    if (trace) req.headers[BUSINESS_REQUEST_ID_HEADER] = trace.id
    req.url = path
    Object.assign(req.headers, control.isUnrestrictedInstance(instance.binding) ? businessAssertionHeaders(this.assertionFor(instance, context))
      : signBusinessAssertion(readBusinessSecret(config.sharedSecretFile), this.assertionFor(instance, context), req.method || 'GET', path))
    const upstream = new URL(instance.origin)
    req.headers.host = upstream.host
    if (verifiedOrigin && req.headers.origin) req.headers.origin = upstream.origin
  }

  private async registerAnonymousInstance(selected: BusinessGatewayInstance) {
    const { control, resolveSelected } = this.options
    const instance = await resolveSelected(selected)
    control.registerInstance(instance.binding)
  }

  private canListAgent(selected: BusinessGatewayInstance, identity: AuthenticatedIdentity | undefined, home: boolean) {
    if (home && (!identity || namedLogin(selected))) return false
    const { control } = this.options
    const rule = control.config().agents.find(item => item.agentId === selected.agentId)
    if (!identity) return false
    if (selected.identityMode === 'development') return true
    return !!rule?.enabled && rule.subjects.includes(identity.subject.id)
      && (rule.actions.includes('*') || rule.actions.includes('agent:access'))
  }

  private permitDirectoryEntry(selected: BusinessGatewayInstance, identity: AuthenticatedIdentity,
    instance: RegisteredBusinessInstance, home: boolean) {
    const { control } = this.options
    try {
      control.registerInstance(instance.binding)
      if (home && control.agentStatus(instance.binding.instanceId).trust.status !== 'trusted') return false
      const context = control.createContext(identity, instance.binding)
      control.assert(context, 'agent:access', [{ kind: 'agent', id: selected.agentId }])
      return true
    } catch { return false }
  }

  private async listGatewayEntries(instances: BusinessGatewayInstance[], identity: AuthenticatedIdentity | undefined, home: boolean) {
    const { tlsSettings, resolveSelected } = this.options
    const available: BusinessGatewayInstance[] = []
    const resolved: BusinessGatewayInstance[] = []
    let unavailableCount = 0
    for (const selected of instances) {
      if (selected.accessProtocol === 'https-only' && !tlsSettings) { unavailableCount++; continue }
      if (selected.accessMode === 'anonymous') {
        try {
          await this.registerAnonymousInstance(selected)
          available.push(selected)
        } catch { unavailableCount++ }
        continue
      }
      if (!this.canListAgent(selected, identity, home) || !identity) continue
      const instance = await resolveSelected(selected).catch(() => undefined)
      if (!instance) { unavailableCount++; continue }
      resolved.push(selected)
      if (this.permitDirectoryEntry(selected, identity, instance, home)) available.push(selected)
    }
    return { available, resolved, unavailableCount }
  }

  private async openGatewayDirectory(req: IncomingMessage, res: ServerResponse) {
    const { control, currentInstances } = this.options
    const instances = currentInstances()
    if (!instances.some(item => item.accessMode === 'anonymous')) this.assertOrigin(req)
    let pageStatus = 200, authenticationMessage = ''
    let identity: Awaited<ReturnType<typeof control.authenticate>> | undefined
    if (req.headers.authorization || this.browserSession(req)) {
      try { identity = await this.admit(req, 'http') } catch (error) { pageStatus = (error as { httpStatus?: number }).httpStatus || 403; authenticationMessage = '当前身份不可用，请重新登录。' }
    }
    const { available, resolved, unavailableCount } = await this.listGatewayEntries(instances, identity, true)
    const anonymousInstances = available.filter(item => item.accessMode === 'anonymous')
    const availableAgents = available.filter(item => item.accessMode !== 'anonymous')
    res.writeHead(pageStatus, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' })
    const rules = identity ? control.config().agents.filter(rule => rule.enabled && rule.subjects.includes(identity.subject.id)) : []
    const status = control.status()
    const visible = (scope: { agentId: string; subjectId?: string }) => !!identity && rules.some(rule => rule.agentId === scope.agentId) && (scope.subjectId === undefined || scope.subjectId === identity.subject.id)
    const agentStatuses = identity ? resolved.map(item => ({ ...item,
      pinnedSourceDigest: item.sourceDigest ?? rules.find(rule => rule.agentId === item.agentId)?.sourceDigest,
      status: control.agentStatus(item.instanceId) })) : []
    res.end(renderBusinessGatewayHome({ identity, availableAgents: [...new Map(availableAgents.map(item => [item.agentId, item])).values()], anonymousInstances, instanceLink: this.instanceLink, unavailableCount, rules, facts: identity ? status.riskFacts.filter(fact => fact.scope.subjectId === identity.subject.id && visible(fact.scope)) : [], restrictions: identity ? status.restrictions.filter(item => visible(item.scope)) : [], authenticationMessage, managementUrl: this.currentManagementUrl(), riskProvider: !!control.config().riskAssessment, accessProvider: !!control.config().accessAuthorization, agentStatuses, operations: control.config().operations || [] }))
  }

  private async changeBrowserSession(req: IncomingMessage, res: ServerResponse, login: RegExpExecArray | null) {
    const { control, currentInstances } = this.options
    const selected = login ? currentInstances().find(item => item.agentId === login[1] && item.instanceId === login[2]) : undefined
    const origin = this.assertOrigin(req, selected)
    if (login && (!selected || selected.accessMode === 'anonymous' || !namedLogin(selected))) return json(res, 404, { error: '实例未开放单独登录' })
    const base = sessionBase(selected), key = this.browserSession(req, selected)?.id
    const cookie = `${sessionCookie(base, origin)}=`
    const attributes = `; HttpOnly; SameSite=Strict; Path=${base}${origin.protocol === 'https:' ? '; Secure' : ''}`
    const clear = () => {
      if (!key) return
      this.sessions.delete(key)
      for (const socket of this.browserConnections.get(key) || []) socket.destroy()
      this.browserConnections.delete(key)
    }
    if (req.method === 'DELETE') {
      clear()
      res.setHeader('set-cookie', cookie + attributes + '; Max-Age=0')
      return json(res, 200, { ended: true })
    }
    if (!req.headers.authorization) return json(res, 401, { error: '个人凭据缺失' })
    const revision = control.authenticationRevision(selected)
    const identity = await this.admit(req, 'http', selected, revision)
    if (control.authenticationRevision(selected) !== revision) return json(res, 409, { error: '登录配置已变化，请重试' })
    clear()
    const id = randomBytes(32).toString('base64url')
    this.sessions.set(id, { headers: businessRequestHeaders(req), expiresAt: Date.parse(identity.expiresAt), base, origin: origin.origin, revision })
    res.setHeader('set-cookie', cookie + id + attributes)
    return json(res, 200, { subject: identity.subject, expiresAt: identity.expiresAt })
  }

  private async openAgentDirectory(req: IncomingMessage, res: ServerResponse, agentId: string) {
    const { currentInstances } = this.options
    const candidates = currentInstances().filter(item => item.agentId === agentId)
    const hasAnonymous = candidates.some(item => item.accessMode === 'anonymous')
    if (!hasAnonymous) this.assertOrigin(req)
    let identity: AuthenticatedIdentity | undefined
    if (req.headers.authorization || this.browserSession(req)) {
      try { identity = await this.admit(req, 'http') }
      catch (error) { if (!hasAnonymous) throw error }
    }
    if (!identity && !hasAnonymous) throw Object.assign(new Error('个人凭据缺失'), { httpStatus: 401 })
    const { available, unavailableCount } = await this.listGatewayEntries(candidates, identity, false)
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' })
    res.end(renderInstanceChoice(agentId, available, this.instanceLink, unavailableCount))
  }

  private async handleRuntimeControl(req: IncomingMessage, res: ServerResponse, path: string) {
    const { assetRoot, config, control, currentInstances, lifetime, resolveSelected, compositionResults } = this.options
    const instanceId = path.slice('/control/'.length)
    const selected = currentInstances().find(item => item.instanceId === instanceId)
    if (!selected) throw new Error('业务实例未登记')
    const instance = await resolveSelected(selected); control.registerInstance(instance.binding)
    const unrestricted = control.isUnrestrictedInstance(instance.binding)
    if (unrestricted) requireBusinessToken(req.headers.authorization, () => readPlatformMcpSharedToken(assetRoot))
    const body = await readControlRequest(req)
    const assertion = unrestricted ? readBusinessAssertionValue(body, instance.binding)
      : verifyBusinessControlAssertion(readBusinessSecret(config.sharedSecretFile), body, 'POST', path, instance.binding, this.controlNonces)
    if (assertion.compositionResultRequest !== undefined) {
      const pending = new AbortController(), abort = () => pending.abort()
      res.once('close', abort)
      try {
        const signal = AbortSignal.any([lifetime.signal, pending.signal, AbortSignal.timeout(14_000)])
        const compositionResult = await readRuntimeCompositionResult(control, instance.binding, assertion, compositionResults?.(), signal)
        const reply = { ...this.assertionFor(instance), requestDigest: assertion.nonce, compositionResult }
        return json(res, 200, signBusinessControlAssertion(readBusinessSecret(config.sharedSecretFile), reply, 'RESPONSE', path))
      } finally { res.removeListener('close', abort) }
    }
    if (assertion.mcpAdmission !== undefined) {
      const mcpBindings = await admitNativeMcp(control, instance, assertion, lifetime.signal)
      const reply = { ...this.assertionFor(instance), requestDigest: assertion.nonce, mcpBindings }
      return json(res, 200, signBusinessControlAssertion(readBusinessSecret(config.sharedSecretFile), reply, 'RESPONSE', path))
    }
    if (assertion.providerCheck !== undefined) {
      const result = await control.checkRuntimeProvider(instance.binding, assertion.context, assertion.providerCheck, assertion.providerRevision, lifetime.signal)
      const reply = { ...this.assertionFor(instance), requestDigest: assertion.nonce, providerResult: result }
      return json(res, 200, unrestricted ? reply : signBusinessControlAssertion(readBusinessSecret(config.sharedSecretFile), reply, 'RESPONSE', path))
    }
    if (assertion.scheduleAdmission !== undefined) {
      return this.confirmSchedule(req, res, instance, assertion, assertion.scheduleAdmission, unrestricted, path)
    }
    return json(res, 200, await this.syncRuntimeReplica(instance, assertion, instanceId, unrestricted, !!body.assertion, path))
  }

  private async confirmSchedule(req: IncomingMessage, res: ServerResponse, instance: RegisteredBusinessInstance,
    assertion: RuntimeAssertion, request: NonNullable<RuntimeAssertion['scheduleAdmission']>, unrestricted: boolean, path: string) {
    const { assetRoot, config, control, lifetime } = this.options
    const requestId = businessRequestId(req.headers[BUSINESS_REQUEST_ID_HEADER]) ?? randomUUID()
    const pending = new AbortController(), abort = () => pending.abort()
    const signal = AbortSignal.any([lifetime.signal, pending.signal]), started = performance.now()
    const stages: Record<string, number> = {}
    let stage = 'binding-check', stageStarted = started
    const advanceStage = (next: string) => {
      const now = performance.now()
      stages[stage] = Math.round(now - stageStarted)
      stage = next
      stageStarted = now
    }
    const log = (cause?: string, status?: number) => {
      stages[stage] = Math.round(performance.now() - stageStarted)
      logScheduleConfirmation(requestId, 'gateway', request.kind, started, cause, status, { stage, stages })
    }
    res.once('close', abort)
    if (res.destroyed) abort()
    try {
      const scheduleAdmitted = await admitNativeSchedule(assetRoot, control, instance.binding, assertion.context, request, signal, advanceStage)
      signal.throwIfAborted()
      if (scheduleAdmitted) advanceStage('reply')
      const reply = { ...this.assertionFor(instance), requestDigest: assertion.nonce, scheduleAdmitted }
      json(res, 200, unrestricted ? reply : signBusinessControlAssertion(readBusinessSecret(config.sharedSecretFile), reply, 'RESPONSE', path))
      log(scheduleAdmitted ? undefined : 'authority_rejected', 200)
    } catch (error) {
      const postgresFailure = stage === 'ownership-save' || stage === 'store-transaction' ? postgresAuthorityFailure(error) : undefined
      log(signal.aborted ? 'cancelled' : postgresFailure ?? scheduleConfirmationCause(error))
      if (!signal.aborted) throw error
    } finally { res.removeListener('close', abort) }
  }

  private async syncRuntimeReplica(instance: RegisteredBusinessInstance, assertion: RuntimeAssertion, instanceId: string,
    unrestricted: boolean, signedBody: boolean, path: string) {
    const { config, control, lifetime } = this.options
    control.recordAgentAuthentication(instance.binding)
    const acknowledgement = assertion.acknowledgement ?? assertion.snapshot
    if (!unrestricted && acknowledgement) control.acknowledge(instanceId, acknowledgement.restrictionVersion, acknowledgement.leaseId)
    const synchronization = assertion.batch && await control.importReplicaBatch(instance.binding, assertion.batch, !unrestricted)
    const complete = synchronization?.complete ?? true
    if (assertion.observation) {
      if (unrestricted) control.importReplicaState(instance.binding, assertion.observation)
      else await control.importSignedReplicaState(instance.binding, assertion.observation)
    }
    if (complete) {
      control.recordSynchronization(instance.binding)
      background('保存已校验业务会话归属', () => control.persistObservedSessions(instance.binding), { signal: lifetime.signal })
    }
    const reply = { ...this.assertionFor(instance), ...(synchronization ? { synchronization } : {}),
      ...(complete && !unrestricted ? { snapshot: control.issueSnapshot(instanceId) } : {}) }
    if (unrestricted) return { ...reply, synchronized: complete }
    const sign = signedBody ? signBusinessControlAssertion : signBusinessAssertion
    return sign(readBusinessSecret(config.sharedSecretFile), reply, 'RESPONSE', path)
  }

  private async assertCurrentFeedbackTarget(instance: RegisteredBusinessInstance) {
    const { registeredRoute, resolveSelected } = this.options
    const { binding } = instance
    const conflict = new FeedbackCaptureError(409, '反馈实例登记无法按原取证范围核对，请重新预览后提交')
    let current: RegisteredBusinessInstance
    try { current = await resolveSelected(registeredRoute(binding.agentId, binding.instanceId)) }
    catch { throw conflict }
    if (!isDeepStrictEqual(current.binding, binding) || current.feedbackSourceId !== instance.feedbackSourceId
      || current.origin !== instance.origin) throw conflict
  }

  private async deliverFeedback(req: IncomingMessage, res: ServerResponse, instance: RegisteredBusinessInstance) {
    const { feedback, lifetime } = this.options
    if (!instance.feedbackSourceId) throw new FeedbackCaptureError(404, '本实例未启用评测反馈模式')
    if (req.method !== 'POST') throw new FeedbackCaptureError(405, '反馈请求须使用 JSON POST')
    let body: unknown
    try { body = await readControlRequest(req) } catch { throw new FeedbackCaptureError(400, '反馈请求须使用 JSON POST') }
    const request = feedbackSelectionRequest(body)
    const headers = new Headers({ 'content-type': 'application/json' })
    for (const [name, value] of Object.entries(req.headers)) {
      if (typeof value === 'string' && (name.startsWith('x-harness-') || name === 'x-forwarded-host' || name === 'x-forwarded-proto')) headers.set(name, value)
    }
    const abort = new AbortController()
    res.once('close', () => abort.abort())
    let answer: Response
    try { answer = await fetch(new URL(req.url!, instance.origin), { method: 'POST', headers, body: JSON.stringify(request),
      redirect: 'error', signal: AbortSignal.any([lifetime.signal, abort.signal, AbortSignal.timeout(5000)]) }) }
    catch { throw new FeedbackCaptureError(503, '实例原生反馈读取失败，可稍后重试') }
    if (!answer.ok) {
      const message = await limitedText(answer, 4096).then(value => JSON.parse(value)?.error).catch(() => undefined)
      throw new FeedbackCaptureError(answer.status, typeof message === 'string' ? message.slice(0, 180) : '实例未确认原生反馈')
    }
    const packet = await limitedText(answer, 512 * 1024).then(value => JSON.parse(value) as FeedbackSelection & { item?: NativeFeedbackItem })
      .catch(() => { throw new FeedbackCaptureError(503, '实例反馈回执无效或超出大小限制') })
    if (!request.native_version) return json(res, 200, packet)
    await this.assertCurrentFeedbackTarget(instance)
    const receive = feedback?.()
    if (!receive) throw new FeedbackCaptureError(503, '平台反馈服务尚未就绪')
    const receipt = await receive(instance.binding, instance.feedbackSourceId, request, packet)
    return json(res, 200, { status: receipt.status, feedback_id: receipt.feedback.id, native_version: receipt.feedback.native_version })
  }

  readonly handleHttpRequest = async (req: IncomingMessage, res: ServerResponse) => {
    const action = req.method === 'POST' ? businessSessionAction(instanceRoute.exec(req.url?.split('?', 1)[0] ?? '')?.[3]) : undefined
    const trace = action ? { id: randomUUID(), action, stage: 'gateway-route' } : undefined
    if (trace) res.setHeader(BUSINESS_REQUEST_ID_HEADER, trace.id)
    try {
      if (await this.machineAccess(req, res) || await this.externalAccess(req, res)) return
      if (req.url === '/' && req.method === 'GET') return await this.openGatewayDirectory(req, res)
      const login = /^\/agents\/([a-z0-9-]+)\/instances\/([a-z0-9-]+)\/session$/.exec(req.url || '')
      if ((req.url === '/session' || login) && (req.method === 'POST' || req.method === 'DELETE')) return await this.changeBrowserSession(req, res, login)
      const legacy = /^\/agents\/([a-z0-9-]+)\/$/.exec(req.url || '')
      if (legacy && req.method === 'GET') return await this.openAgentDirectory(req, res, legacy[1])
      if (req.url?.startsWith('/control/') && req.method === 'POST') return await this.handleRuntimeControl(req, res, req.url)
      const instance = await this.prepare(req, 'http', trace)
      if (new URL(req.url || '/', instance.origin).pathname === instance.basePath + businessFeedbackPath) return await this.deliverFeedback(req, res, instance)
      await this.forwardHttp(req, res, instance.origin, trace)
    } catch (error) {
      this.respondToHttpError(req, res, error, trace)
    }
  }

  private async forwardHttp(req: IncomingMessage, res: ServerResponse, target: string, trace?: GatewaySessionTrace) {
    const { proxy } = this.options
    try { await proxy.web(req, res, { target }) }
    catch (error) {
      const status = logBusinessProxyFailure(trace, error)
      if (res.destroyed) return
      if (res.headersSent) { res.destroy(); return }
      json(res, status, status === 504
        ? { error: '等待业务实例响应超时', code: 'business_upstream_timeout' }
        : { error: '业务实例暂时无法连接', code: 'business_upstream_unavailable' })
    }
  }

  private showLoginForAgent(req: IncomingMessage, res: ServerResponse) {
    const { control, currentInstances } = this.options
    if (req.method !== 'GET' || !req.headers.accept?.includes('text/html') || !this.requestOrigin(req)) return false
    const match = /^\/agents\/([a-z0-9-]+)(?:\/instances\/([a-z0-9-]+))?\/$/.exec(req.url || '')
    if (!match) return false
    let selected: BusinessGatewayInstance | undefined
    try { selected = currentInstances().find(item => item.agentId === match[1] && (!match[2] || item.instanceId === match[2])) } catch { return false }
    if (!selected) return false
    res.writeHead(401, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' })
    res.end(renderBusinessGatewayHome({ availableAgents: [], rules: [], facts: [], restrictions: [],
      authenticationMessage: '请先登录，再访问业务智能体。', managementUrl: this.currentManagementUrl(),
      sessionEndpoint: sessionBase(match[2] ? selected : undefined) + 'session',
      riskProvider: !!control.config().riskAssessment, accessProvider: !!control.config().accessAuthorization, agentStatuses: [], operations: [] }))
    return true
  }

  private respondToHttpError(req: IncomingMessage, res: ServerResponse, error: unknown, trace?: GatewaySessionTrace) {
    if (error instanceof FeedbackCaptureError && !res.headersSent) return json(res, error.status, { error: error.message })
    const status = (error as { httpStatus?: number }).httpStatus || 403
    if (trace) logBusinessSessionFailure(trace, trace.stage, status, error)
    if (res.headersSent) { res.destroy(); return }
    if (status === 426) return json(res, 426, { error: '该实例只接受 HTTPS 和 WSS', code: 'business_https_required' })
    if (status === 401 && this.showLoginForAgent(req, res)) return
    const code = (error as { code?: string }).code
    const auditFailure = req.url?.startsWith('/control/') && code && ['postgres_unavailable', 'replica_audit_conflict', 'replica_audit_busy'].includes(code)
    json(res, status, { error: '业务访问被拒绝', ...(error instanceof BusinessTransportError
      ? { stage: error.stage, code: `business_${error.stage}_invalid` } : auditFailure ? { code } : {}) })
  }

  readonly upgrade = (req: IncomingMessage, socket: Duplex, head: Buffer) => {
    const { proxy } = this.options
    void this.prepare(req, 'websocket').then(instance => {
      if (instance.sessionId) trackBrowserSocket(this.browserConnections, instance.sessionId, socket)
      return proxy.ws(req, socket as import('node:net').Socket, { target: instance.origin }, head)
    }).catch(error => rejectSocket(socket, error?.httpStatus === 426 ? 426 : 401))
  }
}

export async function startBusinessGateway(assetRoot: string, config: BusinessGatewayConfig,
  onUnexpected?: (type: string) => void, feedback?: () => PlatformFeedback['receive'] | undefined,
  control = getBusinessControl(assetRoot, undefined, effectiveGatewayInstances),
  compositionResults?: () => ReadCompositionResult | undefined,
  tlsTiming?: { clock?: () => number; intervalMs?: number }): Promise<BusinessGatewayHandle> {
  if (config.instances.some(item => !/^[a-z][a-z0-9-]*$/.test(item.agentId) || !/^[a-z][a-z0-9-]*$/.test(item.instanceId)
    || item.accessMode !== undefined && !['authenticated', 'anonymous'].includes(item.accessMode))) throw new Error('业务 Agent、实例名称或访问方式无效')
  const origins = gatewayOrigins(assetRoot, config)
  const lifetime = new AbortController()
  const reader = gatewayRouteReader(assetRoot, config, control, lifetime.signal, origins.tlsSettings)
  const { createProxyServer } = await import('httpxy')
  const proxy = createProxyServer({ xfwd: false, ws: true })
  background('装载业务控制权限投影', () => control.refreshAuthority(), { signal: lifetime.signal })
  const requests = new GatewayRequests({ assetRoot, config, control, proxy, lifetime, feedback, compositionResults, ...origins, ...reader })
  let listeners
  try {
    listeners = await listenBusinessGateway(assetRoot, config, origins.tlsSettings, {
      handle: requests.handleHttpRequest, upgrade: requests.upgrade,
      currentInstances: reader.currentInstances, onUnexpected, tlsTiming,
    })
  } catch (error) {
    requests.close()
    try { proxy.close() } catch {   }
    throw error
  }
  return {
    server: listeners.server,
    origin: origins.origin.origin,
    routes: {
      readRoutes: () => structuredClone(reader.currentInstances()),
      resolveTarget: async (agentId, instanceId) => reader.resolveSelected(reader.registeredRoute(agentId, instanceId)),
    },
    async close() {
      requests.close()
      await Promise.all([listeners.close(), proxy.close()])
    },
  }
}
