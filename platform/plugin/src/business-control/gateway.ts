import { background } from '../background.ts'
import { randomBytes, randomUUID } from 'node:crypto'
import { createServer, type IncomingMessage, type ServerResponse, type Server } from 'node:http'
import type { Duplex } from 'node:stream'
import { sharedInstanceIdentity, getBusinessControl, type BusinessControl } from './core.ts'
import { resolveGatewayInstance, type BusinessGatewayInstance, type RegisteredBusinessInstance } from './instance.ts'
import { createAgentAccessHandler } from '../agent-access/index.ts'
import { createExternalAccessHandler } from '../instances/external/index.ts'
import { limitedText } from '../../../../plugins/mcp-manager/limits.ts'
import { receiveNativeFeedback } from '../evaluation/feedback.ts'
import { FeedbackCaptureError, feedbackSelectionRequest, type FeedbackSelection, type NativeFeedbackItem } from './native-feedback.ts'
import { businessFeedbackPath } from './contracts.ts'
import { runningPlatformEntry } from '../platform-entry.ts'
import { BUSINESS_REQUEST_ID_HEADER, BusinessStageError, businessRequestId, businessSessionAction, businessStageCause, logBusinessProxyFailure, logBusinessSessionFailure, logBusinessStage, type ScheduleDiagnostic } from './request-diagnostics.ts'
import { nativeScheduleAuthorityStore } from './authority.ts'
export { resolveBusinessInstance } from './instance.ts'
export type { BusinessGatewayInstance, RegisteredBusinessInstance } from './instance.ts'
import type { BusinessContext, AuthenticatedIdentity, AgentAccessRule, RiskFact, Restriction, AgentInstanceStatus, OperationRule, GatewayProviderRegistration } from './contracts.ts'

import { BusinessTransportError, businessAssertionHeaders, readBusinessAssertionValue, readBusinessSecret, requireBusinessToken, signBusinessAssertion, signBusinessControlAssertion, verifyBusinessControlAssertion, type RuntimeAssertion } from './transport.ts'

const instanceRoute = /^\/agents\/([a-z0-9-]+)\/instances\/([a-z0-9-]+)(\/.*)?$/
type GatewaySessionTrace = { id: string; action: 'create' | 'rename'; stage: string }
const namedLogin = ({ providerBindings }: BusinessGatewayInstance) => Boolean(providerBindings?.authentication || providerBindings?.identityTrust)
export interface BusinessGatewayConfig {
  host: string; port: number; publicOrigin: string; sharedSecretFile?: string
  proxyOrigin?: string
  instances: BusinessGatewayInstance[]; providerRegistrations?: GatewayProviderRegistration[]
}

function json(res: ServerResponse, status: number, value: unknown): void { res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' }); res.end(JSON.stringify(value)) }
export function businessRequestHeaders(req: IncomingMessage): Record<string, string | undefined> {
  return { authorization: typeof req.headers.authorization === 'string' ? req.headers.authorization : undefined }
}
function rejectSocket(socket: Duplex, status = 401): void { socket.end(`HTTP/1.1 ${status} Rejected\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`) }
/** 业务智能体请求默认全部转发；需要登录的实例才进入业务访问控制。 */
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
async function saveObservedOwnership(control: BusinessControl, binding: RegisteredBusinessInstance['binding'],
  trace: ScheduleDiagnostic, origin: 'background' | 'check') {
  const started = performance.now()
  let step: string = `${origin}:collect-sessions`
  try {
    const result = await control.persistObservedSessions(binding, name => { step = `${origin}:${name}` })
    if (trace.kind !== 'background' || result === 'saved')
      logBusinessStage(trace, 'gateway', 'ownership-save', started, 'ok', undefined, { step: `${origin}:${result}` })
  } catch (error) {
    const cause = businessStageCause(error)
    logBusinessStage(trace, 'gateway', 'ownership-save', started, cause === 'cancelled' ? 'cancelled' : 'failed', cause, { step })
    throw error
  }
}

async function admitNativeSchedule(assetRoot: string, control: BusinessControl, binding: RegisteredBusinessInstance['binding'],
  context: RuntimeAssertion['context'], request: NonNullable<RuntimeAssertion['scheduleAdmission']>, signal: AbortSignal,
  trace: ScheduleDiagnostic, stage: (name: string) => void): Promise<boolean> {
  const sessionId = context?.scope.sessionId
  signal.throwIfAborted()
  const anonymous = control.isAnonymousInstance(binding)
  if (!context || !sessionId || context.subject.kind !== 'human' || control.isSharedContext(context) !== anonymous)
    throw new BusinessStageError('context_invalid')
  if (request.kind === 'check') { stage('persist-sessions'); await saveObservedOwnership(control, binding, trace, 'check') }
  signal.throwIfAborted()
  stage('refresh-authority')
  await control.refreshAuthority()
  signal.throwIfAborted()
  stage('verify-identity')
  const current = control.contextForSession(sessionId)
  if (!current || current.scope.runtimeGeneration !== binding.runtimeGeneration || current.scope.workspaceId !== binding.workspaceId
    || current.scope.instanceId !== binding.instanceId || current.scope.agentId !== binding.agentId || current.sourceDigest !== binding.sourceDigest
    || current.subject.id !== context.subject.id || current.subject.identitySource !== context.subject.identitySource
    || current.subject.kind !== 'human' || control.isSharedContext(current) !== anonymous) throw new BusinessStageError('ownership_changed')
  await control.revalidateIdentity(current, signal)
  signal.throwIfAborted()
  control.assert(current, 'session:prompt', [{ kind: 'session', id: sessionId }])
  stage('resolve-store')
  const { store, url } = await nativeScheduleAuthorityStore()
  signal.throwIfAborted()
  stage('store-transaction')
  return store.useNativeScheduleAdmission(assetRoot, url, binding, sessionId, current.subject.id, request)
}
function escapeHtml(value: unknown): string { return String(value ?? '').replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;').replaceAll("'", '&#39;') }
function renderBusinessGatewayHome(input: { identity?: AuthenticatedIdentity; availableAgents: { agentId: string }[]; anonymousInstances?: BusinessGatewayInstance[]; unavailableCount?: number; rules: AgentAccessRule[]; facts: RiskFact[]; restrictions: Restriction[]; authenticationMessage: string; managementUrl?: string; sessionEndpoint?: string; riskProvider: boolean; accessProvider: boolean; agentStatuses: { agentId: string; instanceId: string; pinnedSourceDigest?: string; status: AgentInstanceStatus }[]; operations: readonly OperationRule[] }): string {
  const { identity, availableAgents, rules, facts, restrictions } = input
  const pair = (label: string, value: unknown) => `<dt>${escapeHtml(label)}</dt><dd>${escapeHtml(value)}</dd>`
  const scoped = (scope: { instanceId?: string; sessionId?: string; serverId?: string }) => [scope.instanceId && `实例 ${scope.instanceId}`, scope.sessionId && `会话 ${scope.sessionId}`, scope.serverId && `服务 ${scope.serverId}`].filter(Boolean).join('；') || 'Agent 范围（适用于全部实例）'
  const riskRows = rules.flatMap(rule => input.agentStatuses.filter(item => item.agentId === rule.agentId).map(instance => {
    const own = facts.filter(fact => fact.scope.agentId === rule.agentId && (!fact.scope.instanceId || fact.scope.instanceId === instance.instanceId))
      .sort((a, b) => Date.parse(b.observedAt) - Date.parse(a.observedAt)), latest = own[0]
    const limits = restrictions.filter(item => item.active && item.scope.agentId === rule.agentId
      && (!item.scope.instanceId || item.scope.instanceId === instance.instanceId))
    const status = !latest ? '待业务事件触发评估' : latest.status === 'unknown' ? '评估结果未知'
      : Date.parse(latest.expiresAt) <= Date.now() ? '最近事实已过期，受保护动作需要重新评估'
      : limits.length ? '当前存在访问限制'
      : latest.signals.some(signal => signal.code.startsWith('deny-')) ? (latest.contentDigest ? '最近一条内容检测拒绝；新内容会重新检查' : '最近一条风险事实含访问限制') : '最近一条评估完成；后续动作按当前实例检查'
    return `<section class="agent-risk"><h3>${escapeHtml(rule.agentId)} · 实例 ${escapeHtml(instance.instanceId)}</h3><p>${escapeHtml(status)}</p>${latest ? `<dl>${pair('最近自动评估', latest.observedAt)}${pair('有效至', latest.expiresAt)}${pair('范围', scoped(latest.scope))}${pair('评估来源', latest.source)}</dl>` : ''}${own.length ? `<ul>${own.map(fact => `<li>${escapeHtml(scoped(fact.scope))}：${fact.signals.length ? fact.signals.map(signal => `${escapeHtml(signal.code)}=${escapeHtml(signal.value)}（${escapeHtml(signal.reason)}）`).join('；') : '此范围最近一次评估没有新增限制'}${fact.status === 'unknown' ? '（未知）' : Date.parse(fact.expiresAt) <= Date.now() ? '（已过期）' : ''}</li>`).join('')}</ul>` : ''}${limits.length ? `<ul>${limits.map(limit => `<li>当前限制 ${escapeHtml(scoped(limit.scope))}：${escapeHtml(limit.deniedActions.join('、'))}；${escapeHtml(limit.reason)}</li>`).join('')}</ul>` : ''}</section>`
  })).join('')
  let management = ''
  if (identity && input.managementUrl) {
    const url = new URL(input.managementUrl)
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) throw new Error('现有平台管理入口配置无效')
    management = `<a href="${escapeHtml(url.href)}" rel="noopener noreferrer">打开现有平台管理入口</a>（仍需平台管理登录）`
  }
  const authText: Record<string, string> = { verified: '已验证', unknown: '尚未收到有效实例签名', expired: '实例认证已过期', disabled: 'Agent认证已关闭，禁止业务执行', not_required: '开发调试，不验证发布身份' }
  const trustText: Record<string, string> = { trusted: '身份条件已满足', unknown: '待核验', revoked: '身份已撤销', mismatch: '来源或实例代次不匹配', expired: '身份依据已过期' }
  const auth = identity ? (input.agentStatuses.length ? input.agentStatuses.map(item => item.status.authentication.status === 'not_required'
    ? `<section><h3>${escapeHtml(item.agentId)}</h3><dl>${pair('实例', item.instanceId)}${pair('模式', authText.not_required)}${pair('接入说明', '网关与 Runtime 核对实例和会话归属，无需发布签名或短租约')}</dl></section>`
    : `<section><h3>${escapeHtml(item.agentId)}</h3><dl>${pair('实例', item.instanceId)}${pair('Agent认证方式', item.status.authentication.method)}${pair('认证状态', authText[item.status.authentication.status] || item.status.authentication.status)}${pair('真实证据', item.status.authentication.evidence || '尚无有效实例签名')}${pair('最近实例签名', item.status.authentication.verifiedAt || '尚无有效签名')}${pair('认证有效至', item.status.authentication.expiresAt || '未知')}</dl></section>`).join('') : '<p>当前没有获准的业务 Agent 实例。</p>') : '<p>登录后展示获准业务 Agent 的实例认证方式和真实签名验证状态。</p>'
  const trust = identity ? (input.agentStatuses.length ? input.agentStatuses.map(item => `<section><h3>${escapeHtml(item.agentId)}</h3><dl>${pair('实例', item.instanceId)}${pair('可信来源核验状态', trustText[item.status.trust.status] || item.status.trust.status)}${pair('判断依据', item.status.trust.reason)}${pair('实际来源摘要', item.status.trust.sourceDigest || '未知')}${pair('已固定来源摘要', item.pinnedSourceDigest || '尚未固定')}${pair('实例代次', item.status.trust.runtimeGeneration || '未知')}${pair('限制版本', item.status.trust.restrictionVersion)}</dl></section>`).join('') : '<p>当前没有可核验的业务 Agent 实例。</p>') : '<p>核对业务智能体的固定来源、实例代次和有效签名；身份条件不满足时直接拒绝，不折算为业务风险分数。</p>'
  const targetLabel = (target: string) => { try { const url = new URL(target); return `${url.protocol}//${url.host}${url.pathname}${url.search ? '?…' : ''}` } catch { return target } }
  const authorization = identity ? (rules.length ? rules.map(rule => {
    const operations = input.operations.filter(operation => (!rule.serverIds || rule.serverIds.includes(operation.serverId)) && (rule.actions.includes('*') || rule.actions.includes(operation.kind)))
    return `<section><h3>${escapeHtml(rule.agentId)}</h3><dl>${pair(input.accessProvider ? '手动兜底动作' : 'Agent基础动作', rule.actions.join('、'))}${pair('服务范围', rule.serverIds?.join('、') || '按已登记操作的实际目标执行')}</dl>${operations.length ? `<ul>${operations.map(operation => `<li>${escapeHtml(operation.serverId)} / ${escapeHtml(operation.operationId)}：${escapeHtml(operation.kind)} · ${escapeHtml(operation.method)} ${escapeHtml(targetLabel(operation.target))}</li>`).join('')}</ul>` : '<p>当前没有已登记且匹配基础授权的工具或资源操作。</p>'}<p>${input.accessProvider ? '以上仅是第三方不可用时的手动兜底范围；正常工具许可由第三方按每次实际请求决定。' : '以上是配置的能力范围；实际执行会综合智能体身份、当前风险、运行许可和业务归属作出访问决定。'}</p></section>`
  }).join('') : input.agentStatuses.some(item => item.status.authentication.status === 'not_required') ? '<p>未发布实例经统一网关全部放行，不做风险评估；无需认证时所有访问者共享实例的数据和会话。</p>' : '<p>当前没有获准的业务 Agent。</p>') : '<p>登录后展示本人可见业务 Agent 的动作、工具和资源范围。</p>'
  const visitor = identity ? `<p class="visitor">当前访问者：${escapeHtml(identity.subject.id)}；会话有效至 ${escapeHtml(identity.expiresAt)}。个人登录用于区分业务上下文，不代替智能体的凭据、可信来源与实例绑定核验。</p>` : input.anonymousInstances?.length ? '<p>无需登录的实例可直接打开；其他业务实例使用个人凭据登录。无需登录的访问者共享同一实例的历史和工作区数据。</p>' : '<p>先使用个人凭据登录；登录身份用于会话隔离，智能体身份、风险评估与访问控制的对象是业务 Agent。</p>'
  const publicLinks = (input.anonymousInstances ?? []).map(item => `<p><a href="/agents/${escapeHtml(item.agentId)}/instances/${escapeHtml(item.instanceId)}/">${escapeHtml(item.agentId)} · ${escapeHtml(item.instanceId)}</a>（无需登录；共享此实例的历史和数据）</p>`).join('')
  const directory = identity ? `<h2>我的业务智能体</h2>${availableAgents.length ? availableAgents.map(item => `<p><a href="/agents/${escapeHtml(item.agentId)}/">${escapeHtml(item.agentId)}</a></p>`).join('') : '<p>当前没有可以进入的已认证业务智能体。</p>'}${publicLinks}${input.unavailableCount ? `<p role="status">${input.unavailableCount} 个已登记实例无法核对，请在平台实例管理检查来源与状态。</p>` : ''}` : publicLinks ? `<h2>无需登录的业务智能体</h2>${publicLinks}` : ''
  return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>统一网关</title><style>body{max-width:1000px;margin:5vh auto;padding:24px;font:16px/1.6 system-ui;background:Canvas;color:CanvasText}h1,h2,h3{line-height:1.3}.notice{padding:14px 18px;border:1px solid #b58b31;border-radius:8px}.cards{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:16px;margin-top:24px}.card{padding:20px;border:1px solid #8886;border-radius:10px;min-width:0}.card h2{margin-top:0;font-size:20px}dt{font-weight:600}dd{margin:0 0 10px;overflow-wrap:anywhere}li{overflow-wrap:anywhere}.agent-risk{border-top:1px solid #8884;margin-top:16px}input,button{font:inherit;padding:7px 10px;margin:4px}input{max-width:65%}a{color:LinkText}@media(max-width:900px){.cards{grid-template-columns:1fr}body{padding:16px;margin:1vh auto}}</style></head><body><h1>统一网关</h1><p>所有实例经网关核对来源与接入通道；发布实例另需通过智能体身份签名和访问规则。</p>${visitor}<p class="notice"><strong>原生定时任务已开放。</strong>定时任务尚未纳入检测、防护闭环；到期投递不代表巡检或报表已经执行，需核对实际任务回执。</p><form id="login" data-session-endpoint="${escapeHtml(input.sessionEndpoint ?? '/session')}"><label>${identity ? '更换个人凭据' : '个人访问凭据'} <input id="credential" type="password" autocomplete="off" required></label><button>登录</button></form><p id="message" role="status">${escapeHtml(input.authenticationMessage)}</p>${identity ? '<button id="logout">退出</button>' : ''}${directory}<div class="cards"><section class="card"><h2>智能体身份</h2><h3>认证方式与凭据</h3>${auth}<h3>可信来源与身份状态</h3>${trust}</section><section class="card"><h2>风险评估</h2><p>开启第三方风险评估后，适用的业务输入、工具执行、报告发布和下载会自动触发评估，并按策略联动访问限制；手动重评用于辅助复核。</p><p>${input.riskProvider ? '已配置风险提供方；以下展示当前业务上下文内 Agent 的真实评估记录。' : '未启用第三方风险评估；业务请求继续按访问控制策略和手动限制执行。'}</p>${identity ? riskRows || '<p>当前没有可核验的实例风险状态。</p>' : '<p>登录后展示本人可见业务 Agent 的自动评估状态、时间、依据和限制。</p>'}</section><section class="card"><h2>访问控制</h2><p>${input.accessProvider ? '第三方访问控制优先，服务无法提供有效结果时使用手动配置；明确禁止仍执行禁止。' : '当前使用手动访问策略。'}</p>${authorization}</section></div><p>${management || '功能配置请在平台“统一网关”管理页完成。'}业务入口不提供管理配置写入。</p><script>const output=document.getElementById('message');const form=document.getElementById('login');form.onsubmit=async e=>{e.preventDefault();const field=document.getElementById('credential');const value=field.value;field.value='';const response=await fetch(form.dataset.sessionEndpoint,{method:'POST',headers:{authorization:'Bearer '+value}});if(response.ok)location.reload();else output.textContent='凭据无效或身份服务不可用。'};const logout=document.getElementById('logout');if(logout)logout.onclick=async()=>{await fetch(form.dataset.sessionEndpoint,{method:'DELETE'});location.reload()};</script></body></html>`
}
function renderInstanceChoice(agentId: string, instances: BusinessGatewayInstance[], unavailableCount = 0): string {
  const links = instances.map(value => `<li><a href="/agents/${escapeHtml(agentId)}/instances/${escapeHtml(value.instanceId)}/">${escapeHtml(value.instanceId)}</a>${value.sourceId ? ` · ${escapeHtml(value.sourceId)}` : ''}</li>`).join('')
  return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>选择业务实例</title><style>body{max-width:720px;margin:5vh auto;padding:24px;font:16px/1.6 system-ui;background:Canvas;color:CanvasText}li{padding:8px 0;overflow-wrap:anywhere}a{color:LinkText}</style></head><body><h1>${escapeHtml(agentId)}</h1><p>请选择要进入的业务实例。不同版本的历史会话分别保存在各自实例中。</p>${links ? `<ul>${links}</ul>` : '<p>当前没有可进入的实例。</p>'}${unavailableCount ? `<p role="status">${unavailableCount} 个已登记实例无法核对，请在平台实例管理检查来源与状态。</p>` : ''}<p><a href="/">返回统一网关</a></p></body></html>`
}
export interface BusinessGatewayHandle { server: Server; origin: string; close(): Promise<void> }

/** 独立监听只代理已登记 Agent；httpxy 承担 HTTP/WS 协议转发。 */
export async function startBusinessGateway(assetRoot: string, config: BusinessGatewayConfig,
  onUnexpected?: (type: string) => void): Promise<BusinessGatewayHandle> {
  if (config.instances.some(item => !/^[a-z][a-z0-9-]*$/.test(item.agentId) || !/^[a-z][a-z0-9-]*$/.test(item.instanceId)
    || item.accessMode !== undefined && !['authenticated', 'anonymous'].includes(item.accessMode))) throw new Error('业务 Agent、实例名称或访问方式无效')
  const control = getBusinessControl(assetRoot)
  const origin = new URL(config.publicOrigin)
  const proxyOrigin = config.proxyOrigin ? new URL(config.proxyOrigin) : undefined
  for (const value of [origin, proxyOrigin]) if (value && (!['http:', 'https:'].includes(value.protocol) || value.pathname !== '/' || value.search || value.hash || value.username || value.password)) throw new Error('业务公开来源必须是独立 origin')
  const currentInstances = (): BusinessGatewayInstance[] => {
    const access = control.config(), current = access.gateway as Partial<BusinessGatewayConfig> | undefined
    if (!current) throw new Error('业务网关登记已移除')
    if (current.publicOrigin !== config.publicOrigin || current.proxyOrigin !== config.proxyOrigin || current.sharedSecretFile !== config.sharedSecretFile
      || current.host !== config.host || current.port !== config.port || !Array.isArray(current.instances)) {
      throw new Error('业务网关监听配置已变化，请重新启动平台后访问')
    }
    if (current.instances.some(item => !item || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(item.agentId)
      || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(item.instanceId)
      || item.accessMode !== undefined && !['authenticated', 'anonymous'].includes(item.accessMode)
      || item.identityMode !== undefined && !['development', 'published'].includes(item.identityMode)
      || item.sourceId !== undefined && typeof item.sourceId !== 'string'
      || item.sourceDigest !== undefined && (typeof item.sourceDigest !== 'string' || !/^sha256:[a-f0-9]{64}$/.test(item.sourceDigest)))) {
      throw new Error('业务实例网关登记无效')
    }
    return current.instances
  }
  const currentManagementUrl = () => runningPlatformEntry(assetRoot)
  const { createProxyServer } = await import('httpxy')
  const proxy = createProxyServer({ xfwd: false, ws: true })
  const sessions = new Map<string, { headers: Record<string, string | undefined>; expiresAt: number; base: string; revision: string }>()
  const connections = new Set<Duplex>()
  const browserConnections = new Map<string, Set<Duplex>>()
  const cookieValue = (req: IncomingMessage, name: string) => req.headers.cookie?.split(';').map(part => part.trim()).find(part => part.startsWith(`${name}=`))?.slice(name.length + 1)
  const sessionBase = (selected?: BusinessGatewayInstance) => selected && namedLogin(selected) ? `/agents/${selected.agentId}/instances/${selected.instanceId}/` : '/'
  const sessionCookie = (base: string) => base === '/' ? 'harness-business' : 'harness-business-instance'
  const browserSessionId = (req: IncomingMessage, selected?: BusinessGatewayInstance) => cookieValue(req, sessionCookie(sessionBase(selected)))
  const lifetime = new AbortController()
  background('装载业务控制权限投影', () => control.refreshAuthority(), { signal: lifetime.signal })
  const credentialForIdentity = (req: IncomingMessage, selected?: BusinessGatewayInstance): { headers: Record<string, string | undefined>; revision?: string } => {
    if (req.headers.authorization) return { headers: businessRequestHeaders(req) }
    const key = browserSessionId(req, selected)
    const session = key ? sessions.get(key) : undefined
    if (!session || session.base !== sessionBase(selected) || session.expiresAt <= Date.now()) return { headers: {} }
    return session
  }
  const requestOrigin = (req: IncomingMessage): URL | undefined => {
    // 门户转发 Host 时可能去掉端口；只接受已配置的代理来源及其协议。
    const expected = proxyOrigin && [proxyOrigin.host, proxyOrigin.hostname].includes(req.headers.host || '')
      && req.headers['x-forwarded-proto'] === proxyOrigin.protocol.slice(0, -1) ? proxyOrigin : origin
    if (req.headers.host !== expected.host && !(expected === proxyOrigin && req.headers.host === expected.hostname)) return undefined
    if (req.headers.origin && req.headers.origin !== expected.origin) return undefined
    return expected
  }
  const assertOrigin = (req: IncomingMessage): URL => {
    const expected = requestOrigin(req)
    if (!expected) throw new Error('业务请求来源无效')
    return expected
  }
  const admit = async (req: IncomingMessage, transport: 'http' | 'websocket', selected?: BusinessGatewayInstance, expectedRevision?: string) => {
    assertOrigin(req)
    const { headers, revision } = credentialForIdentity(req, selected)
    const identity = await control.authenticate({ transport, method: req.method || 'GET', path: req.url || '/', headers }, lifetime.signal, selected, expectedRevision ?? revision)
    return identity
  }
  const assertionFor = (instance: RegisteredBusinessInstance, context?: BusinessContext): RuntimeAssertion => control.isUnrestrictedInstance(instance.binding)
    ? { binding: instance.binding, context }
    : { binding: instance.binding, context, snapshotVersion: control.currentRestrictionVersion(), issuedAt: Date.now(), nonce: randomBytes(24).toString('base64url') }
  const prepare = async (req: IncomingMessage, transport: 'http' | 'websocket', trace?: GatewaySessionTrace) => {
    const url = new URL(req.url || '/', origin)
    const match = instanceRoute.exec(url.pathname)
    if (!match) throw new Error('请选择已开放业务实例')
    if (trace) trace.stage = 'gateway-registration'
    const selected = currentInstances().find(instance => instance.agentId === match[1] && instance.instanceId === match[2])
    if (!selected) throw new Error('业务实例未开放')
    const verifiedOrigin = selected.accessMode === 'anonymous' ? requestOrigin(req) : assertOrigin(req)
    const externalOrigin = verifiedOrigin ?? origin
    if (trace) trace.stage = 'gateway-instance'
    const instance = await resolveGatewayInstance(assetRoot, selected)
    const route = match[3] || '/'
    if (route === businessFeedbackPath) assertOrigin(req)
    if (!allowedBusinessPath(route, req.method || 'GET', transport)) throw new Error('业务路径未开放')
    if (trace) trace.stage = 'gateway-access'
    const identity = selected.accessMode === 'anonymous' ? sharedInstanceIdentity(instance.binding) : await admit(req, transport, selected)
    const sessionId = selected.accessMode === 'anonymous' || req.headers.authorization ? undefined : browserSessionId(req, selected)
    control.registerInstance(instance.binding)
    const context = control.createContext(identity, trace ? { ...instance.binding, requestId: trace.id } : instance.binding)
    control.assert(context, 'agent:access', [{ kind: 'agent', id: selected.agentId }])
    if (trace) trace.stage = 'gateway-lease'
    if (!control.isUnrestrictedInstance(instance.binding) && !control.hasAcknowledgedSnapshot(instance.binding.instanceId)) {
      // Native Connection 的接入方法是同步的；转发前等待后台控制回读当前版本。
      const deadline = Date.now() + 1500
      while (!control.hasAcknowledgedSnapshot(instance.binding.instanceId) && Date.now() < deadline && !lifetime.signal.aborted) {
        await new Promise(resolve => setTimeout(resolve, 20))
      }
      if (!control.hasAcknowledgedSnapshot(instance.binding.instanceId)) throw Object.assign(new Error('业务许可尚未同步，请稍后重试'), { httpStatus: 503 })
    }
    const path = instance.basePath + route + url.search
    if (trace) trace.stage = 'gateway-forward'
    // 代理丢弃调用方凭据与伪造控制 Header，由此边界重建实例上下文。
    for (const name of Object.keys(req.headers)) if (name.startsWith('x-harness-') || ['authorization', 'cookie', 'forwarded', 'x-forwarded-for', 'x-forwarded-host', 'x-forwarded-proto'].includes(name)) delete req.headers[name]
    // 受信网关重建公开来源；Runtime 内插件按 X-Forwarded-Host 识别反代，不能继承调用方值。
    req.headers['x-forwarded-host'] = externalOrigin.host
    req.headers['x-forwarded-proto'] = externalOrigin.protocol.replace(':', '')
    if (trace) req.headers[BUSINESS_REQUEST_ID_HEADER] = trace.id
    req.url = path
    Object.assign(req.headers, control.isUnrestrictedInstance(instance.binding) ? businessAssertionHeaders(assertionFor(instance, context))
      : signBusinessAssertion(readBusinessSecret(config.sharedSecretFile), assertionFor(instance, context), req.method || 'GET', path))
    const upstream = new URL(instance.origin)
    req.headers.host = upstream.host
    if (verifiedOrigin && req.headers.origin) req.headers.origin = upstream.origin
    return { ...instance, sessionId }
  }
  const machineAccess = createAgentAccessHandler(assetRoot)
  const externalAccess = createExternalAccessHandler(assetRoot)
  async function handleHttpRequest(req: IncomingMessage, res: ServerResponse) {
    const action = req.method === 'POST' ? businessSessionAction(instanceRoute.exec(req.url?.split('?', 1)[0] ?? '')?.[3]) : undefined
    const trace = action ? { id: randomUUID(), action, stage: 'gateway-route' } : undefined
    if (trace) res.setHeader(BUSINESS_REQUEST_ID_HEADER, trace.id)
    try {
      // 专用接入入口自行认证；任何错误都不能进入既有 DSH 或管理身份回退。
      if (await machineAccess(req, res) || await externalAccess(req, res)) return
      if (req.url === '/' && req.method === 'GET') {
        const instances = currentInstances()
        if (!instances.some(item => item.accessMode === 'anonymous')) assertOrigin(req)
        let availableAgents: { agentId: string; instanceId: string }[] = []
        const anonymousInstances: BusinessGatewayInstance[] = []
        const resolvedInstances: BusinessGatewayInstance[] = []
        let unavailableCount = 0, pageStatus = 200, authenticationMessage = ''
        let identity: Awaited<ReturnType<typeof control.authenticate>> | undefined
        if (req.headers.authorization || browserSessionId(req)) {
          try { identity = await admit(req, 'http') } catch (error) { pageStatus = (error as { httpStatus?: number }).httpStatus || 403; authenticationMessage = '当前身份不可用，请重新登录。' }
        }
        for (const selected of instances) {
          if (selected.accessMode === 'anonymous') {
            try {
              const instance = await resolveGatewayInstance(assetRoot, selected)
              control.registerInstance(instance.binding)
              anonymousInstances.push(selected)
            } catch { unavailableCount++ }
            continue
          }
          if (identity && !namedLogin(selected)) {
            const rule = control.config().agents.find(item => item.agentId === selected.agentId)
            if (selected.identityMode !== 'development' && (!rule?.enabled || !rule.subjects.includes(identity.subject.id)
              || !rule.actions.includes('*') && !rule.actions.includes('agent:access'))) continue
            let instance: RegisteredBusinessInstance
            try { instance = await resolveGatewayInstance(assetRoot, selected) }
            catch { unavailableCount++; continue }
            resolvedInstances.push(selected)
            try {
              control.registerInstance(instance.binding)
              if (control.agentStatus(instance.binding.instanceId).trust.status !== 'trusted') continue
              const context = control.createContext(identity, instance.binding)
              control.assert(context, 'agent:access', [{ kind: 'agent', id: selected.agentId }])
              availableAgents.push(selected)
            } catch { /* 无法确认的实例不进入当前身份目录。 */ }
          }
        }
        res.writeHead(pageStatus, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' })
        const rules = identity ? control.config().agents.filter(rule => rule.enabled && rule.subjects.includes(identity.subject.id)) : []
        const status = control.status()
        const visible = (scope: { agentId: string; subjectId?: string }) => !!identity && rules.some(rule => rule.agentId === scope.agentId) && (scope.subjectId === undefined || scope.subjectId === identity.subject.id)
        const agentStatuses = identity ? resolvedInstances.map(item => ({ ...item,
          pinnedSourceDigest: item.sourceDigest ?? rules.find(rule => rule.agentId === item.agentId)?.sourceDigest,
          status: control.agentStatus(item.instanceId) })) : []
        res.end(renderBusinessGatewayHome({ identity, availableAgents: [...new Map(availableAgents.map(item => [item.agentId, item])).values()], anonymousInstances, unavailableCount, rules, facts: identity ? status.riskFacts.filter(fact => fact.scope.subjectId === identity.subject.id && visible(fact.scope)) : [], restrictions: identity ? status.restrictions.filter(item => visible(item.scope)) : [], authenticationMessage, managementUrl: currentManagementUrl(), riskProvider: !!control.config().riskAssessment, accessProvider: !!control.config().accessAuthorization, agentStatuses, operations: control.config().operations || [] }))
        return
      }
      const login = /^\/agents\/([a-z0-9-]+)\/instances\/([a-z0-9-]+)\/session$/.exec(req.url || '')
      if ((req.url === '/session' || login) && (req.method === 'POST' || req.method === 'DELETE')) {
        const origin = assertOrigin(req)
        const selected = login ? currentInstances().find(item => item.agentId === login[1] && item.instanceId === login[2]) : undefined
        if (login && (!selected || selected.accessMode === 'anonymous' || !namedLogin(selected))) return json(res, 404, { error: '实例未开放单独登录' })
        const base = sessionBase(selected), key = browserSessionId(req, selected)
        const cookie = `${sessionCookie(base)}=`
        const attributes = `; HttpOnly; SameSite=Strict; Path=${base}${origin.protocol === 'https:' ? '; Secure' : ''}`
        const clear = () => {
          if (!key || sessions.get(key)?.base !== base) return
          sessions.delete(key)
          for (const socket of browserConnections.get(key) || []) socket.destroy()
          browserConnections.delete(key)
        }
        if (req.method === 'DELETE') {
          clear()
          res.setHeader('set-cookie', cookie + attributes + '; Max-Age=0')
          return json(res, 200, { ended: true })
        }
        if (!req.headers.authorization) return json(res, 401, { error: '个人凭据缺失' })
        const revision = control.authenticationRevision(selected)
        const identity = await admit(req, 'http', selected, revision)
        if (control.authenticationRevision(selected) !== revision) return json(res, 409, { error: '登录配置已变化，请重试' })
        clear()
        const id = randomBytes(32).toString('base64url')
        sessions.set(id, { headers: businessRequestHeaders(req), expiresAt: Date.parse(identity.expiresAt), base, revision })
        res.setHeader('set-cookie', cookie + id + attributes)
        return json(res, 200, { subject: identity.subject, expiresAt: identity.expiresAt })
      }
      const legacy = /^\/agents\/([a-z0-9-]+)\/$/.exec(req.url || '')
      if (legacy && req.method === 'GET') {
        const candidates = currentInstances().filter(item => item.agentId === legacy[1])
        if (!candidates.some(item => item.accessMode === 'anonymous')) assertOrigin(req)
        let identity: AuthenticatedIdentity | undefined
        if (req.headers.authorization || browserSessionId(req)) {
          try { identity = await admit(req, 'http') }
          catch (error) { if (!candidates.some(item => item.accessMode === 'anonymous')) throw error }
        }
        if (!identity && !candidates.some(item => item.accessMode === 'anonymous')) throw Object.assign(new Error('个人凭据缺失'), { httpStatus: 401 })
        const available: BusinessGatewayInstance[] = []
        let unavailableCount = 0
        for (const selected of candidates) {
          if (selected.accessMode === 'anonymous') {
            try {
              const instance = await resolveGatewayInstance(assetRoot, selected)
              control.registerInstance(instance.binding)
              available.push(selected)
            } catch { unavailableCount++ }
            continue
          }
          const rule = control.config().agents.find(item => item.agentId === selected.agentId)
          if (!identity || selected.identityMode !== 'development' && (!rule?.enabled || !rule.subjects.includes(identity.subject.id)
            || !rule.actions.includes('*') && !rule.actions.includes('agent:access'))) continue
          let instance: RegisteredBusinessInstance
          try { instance = await resolveGatewayInstance(assetRoot, selected) }
          catch { unavailableCount++; continue }
          try {
            control.registerInstance(instance.binding)
            const context = control.createContext(identity, instance.binding)
            control.assert(context, 'agent:access', [{ kind: 'agent', id: selected.agentId }])
            available.push(selected)
          } catch { /* 无法确认的实例不进入当前身份目录。 */ }
        }
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' })
        res.end(renderInstanceChoice(legacy[1], available, unavailableCount))
        return
      }
      // 开发模式同步会话记录；已发布模式另同步短租约和风险事实。
      if (req.url?.startsWith('/control/') && req.method === 'POST') {
        const controlStarted = performance.now()
        const instanceId = req.url.slice('/control/'.length)
        const selected = currentInstances().find(item => item.instanceId === instanceId)
        if (!selected) throw new Error('业务实例未登记')
        const instance = await resolveGatewayInstance(assetRoot, selected); control.registerInstance(instance.binding)
        const unrestricted = control.isUnrestrictedInstance(instance.binding)
        if (unrestricted) requireBusinessToken(req.headers.authorization, assetRoot)
        const body = await readControlRequest(req)
        const assertion = unrestricted ? readBusinessAssertionValue(body, instance.binding)
          : verifyBusinessControlAssertion(readBusinessSecret(config.sharedSecretFile), body, 'POST', req.url, instance.binding, controlNonces)
        const requestId = businessRequestId(req.headers[BUSINESS_REQUEST_ID_HEADER])
        if (assertion.scheduleAdmission !== undefined) {
          const kind = assertion.scheduleAdmission?.kind
          const diagnostic: ScheduleDiagnostic = { id: requestId ?? randomUUID(),
            kind: kind === 'check' || kind === 'register' || kind === 'admit' ? kind : 'invalid' }
          const disconnected = new AbortController()
          const close = () => disconnected.abort()
          res.once('close', close)
          if (res.destroyed) close()
          const signal = AbortSignal.any([lifetime.signal, disconnected.signal])
          const marks: [string, number][] = [['instance-and-envelope', controlStarted]]
          const stage = (name: string) => marks.push([name, performance.now()])
          let outcome: 'ok' | 'failed' | 'rejected' | 'cancelled' = 'failed'
          let cause: string | undefined
          let status: number | undefined
          try {
            stage('verify-context')
            const scheduleAdmitted = await admitNativeSchedule(assetRoot, control, instance.binding, assertion.context, assertion.scheduleAdmission, signal, diagnostic, stage)
            stage('reply')
            // A disconnected client may have missed a committed receipt; do not replay the transaction.
            if (signal.aborted) { outcome = 'cancelled'; cause = 'disconnected_after_store'; return }
            const reply = { ...assertionFor(instance), requestDigest: assertion.nonce, scheduleAdmitted }
            json(res, 200, unrestricted ? reply : signBusinessControlAssertion(readBusinessSecret(config.sharedSecretFile), reply, 'RESPONSE', req.url))
            status = 200
            outcome = scheduleAdmitted ? 'ok' : 'rejected'
            cause = scheduleAdmitted ? undefined : 'authority_rejected'
          } catch (error) {
            if (!signal.aborted) { cause = businessStageCause(error); throw error }
            outcome = 'cancelled'
            cause = marks.some(([name]) => name === 'store-transaction') ? 'disconnected_after_store' : 'cancelled_before_store'
          } finally {
            res.off('close', close)
            const end = performance.now()
            const stages = marks.map(([name, at], index) => `${name}:${Math.round((marks[index + 1]?.[1] ?? end) - at)}`).join(',')
            logBusinessStage(diagnostic, 'gateway', 'ownership-confirm', controlStarted, outcome, cause,
              { status, step: marks.at(-1)?.[0], stages })
          }
          return
        }
        const syncTrace: ScheduleDiagnostic = { id: requestId ?? randomUUID(), kind: requestId ? 'check' : 'background' }
        try {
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
            background('保存已校验业务会话归属', () => saveObservedOwnership(control, instance.binding, syncTrace, 'background'), { onError: () => {} })
          }
          const reply = { ...assertionFor(instance), ...(synchronization ? { synchronization } : {}),
            ...(complete && !unrestricted ? { snapshot: control.issueSnapshot(instanceId) } : {}) }
          json(res, 200, unrestricted ? { ...reply, synchronized: complete }
            : body.assertion ? signBusinessControlAssertion(readBusinessSecret(config.sharedSecretFile), reply, 'RESPONSE', req.url)
              : signBusinessAssertion(readBusinessSecret(config.sharedSecretFile), reply, 'RESPONSE', req.url))
          if (requestId) logBusinessStage(syncTrace, 'gateway', 'session-sync', controlStarted, 'ok', undefined,
            { status: 200, step: complete ? 'complete' : 'batch' })
        } catch (error) {
          const cause = businessStageCause(error)
          logBusinessStage(syncTrace, 'gateway', 'session-sync', controlStarted, cause === 'cancelled' ? 'cancelled' : 'failed', cause,
            { step: 'import-observation' })
          throw error
        }
        return
      }
      const instance = await prepare(req, 'http', trace)
      if (new URL(req.url || '/', instance.origin).pathname === instance.basePath + businessFeedbackPath) {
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
        const receipt = await receiveNativeFeedback(assetRoot, instance.binding, instance.feedbackSourceId, request, packet)
        return json(res, 200, { status: receipt.status, feedback_id: receipt.feedback.id, native_version: receipt.feedback.native_version })
      }
      try {
        await proxy.web(req, res, { target: instance.origin })
      } catch (error) {
        const status = logBusinessProxyFailure(trace, error)
        if (res.destroyed) return
        if (res.headersSent) { res.destroy(); return }
        json(res, status, status === 504
          ? { error: '等待业务实例响应超时', code: 'business_upstream_timeout' }
          : { error: '业务实例暂时无法连接', code: 'business_upstream_unavailable' })
      }
    } catch (error) {
      if (error instanceof FeedbackCaptureError && !res.headersSent) return json(res, error.status, { error: error.message })
      const status = (error as { httpStatus?: number }).httpStatus || 403
      if (trace) logBusinessSessionFailure(trace, trace.stage, status, error)
      const match = /^\/agents\/([a-z0-9-]+)(?:\/instances\/([a-z0-9-]+))?\/$/.exec(req.url || '')
      let selected: BusinessGatewayInstance | undefined
      try { if (match) selected = currentInstances().find(item => item.agentId === match[1] && (!match[2] || item.instanceId === match[2])) } catch { /* 配置失效时保持拒绝。 */ }
      if (!res.headersSent && status === 401 && req.method === 'GET' && req.headers.accept?.includes('text/html')
        && requestOrigin(req) && selected) {
        res.writeHead(401, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' })
        res.end(renderBusinessGatewayHome({ availableAgents: [], rules: [], facts: [], restrictions: [],
          authenticationMessage: '请先登录，再访问业务智能体。', managementUrl: currentManagementUrl(),
          sessionEndpoint: sessionBase(match?.[2] ? selected : undefined) + 'session',
          riskProvider: !!control.config().riskAssessment, accessProvider: !!control.config().accessAuthorization, agentStatuses: [], operations: [] }))
        return
      }
      const code = (error as { code?: string }).code
      const auditFailure = req.url?.startsWith('/control/') && code && ['postgres_unavailable', 'replica_audit_conflict', 'replica_audit_busy'].includes(code)
      if (!res.headersSent) json(res, status, { error: '业务访问被拒绝', ...(error instanceof BusinessTransportError
        ? { stage: error.stage, code: `business_${error.stage}_invalid` } : auditFailure ? { code } : {}) })
      else res.destroy()
    }
  }
  const server = createServer((req, res) => {
    background('处理网关 HTTP 请求', () => handleHttpRequest(req, res), { onError(type) {
      res.destroy()
      if (onUnexpected) onUnexpected(type)
      else console.warn('处理网关 HTTP 请求失败：%s', type)
    } })
  })
  const controlNonces = new Map<string, number>()
  server.on('connection', socket => { connections.add(socket); socket.once('close', () => connections.delete(socket)) })
  server.on('upgrade', (req, socket, head) => { void prepare(req, 'websocket').then(instance => { const { sessionId } = instance; if (sessionId) { const owned = browserConnections.get(sessionId) ?? new Set<Duplex>(); owned.add(socket); browserConnections.set(sessionId, owned); socket.once('close', () => { owned.delete(socket); if (!owned.size) browserConnections.delete(sessionId) }) }; return proxy.ws(req, socket as import('node:net').Socket, { target: instance.origin }, head) }).catch(() => rejectSocket(socket)) })
  try {
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject)
      server.listen(config.port, config.host, () => { server.removeListener('error', reject); resolve() })
    })
  } catch (error) {
    externalAccess.close()
    lifetime.abort()
    try { proxy.close() } catch { /* 保留监听失败的原因。 */ }
    throw error
  }
  return { server, origin: origin.origin, async close() { externalAccess.close(); lifetime.abort(); sessions.clear(); for (const socket of connections) socket.destroy(); await proxy.close(); await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve())) } }
}
