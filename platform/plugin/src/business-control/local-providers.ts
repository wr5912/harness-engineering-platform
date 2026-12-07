import { createHash, createHmac, randomUUID, timingSafeEqual } from 'node:crypto'
import { controlProviderSource, type AccessAuthorizationPlugin, type AccessRequest, type AuthorizationRequest, type BusinessProviderKind, type IdentityEvidence, type LocalProviderSettings, type ProviderConfig, type RiskAssessmentPlugin, type UserAuthenticationPlugin, type UserIdentityTrustPlugin } from './contracts.ts'
import { authorizationBinding } from './provider-evidence.ts'
import type { ControlAdapterFactory, ControlProvider } from './provider-registry.ts'

const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex')
const future = () => new Date(Date.now() + 60_000).toISOString()
const tokenEqual = (a: string, b: string) => timingSafeEqual(createHash('sha256').update(a).digest(), createHash('sha256').update(b).digest())
const id = (value: unknown) => typeof value === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/.test(value)
const stringList = (value: unknown) => Array.isArray(value) && value.length <= 128 && value.every(id) && new Set(value).size === value.length
const only = (obj: object, keys: string[]) => Object.keys(obj).every(key => keys.includes(key))
const reject = () => { throw new Error('内置控制服务的规则、身份配置或凭据引用无效') }

function validSubjects(settings: LocalProviderSettings): boolean {
  if (typeof settings.audience !== 'string' || !/^[a-z][a-z0-9-]*\/[a-z][a-z0-9-]*$/.test(settings.audience)
    || !Array.isArray(settings.subjects) || !settings.subjects.length || settings.subjects.length > 64) return false
  const refs = new Set<string>(), subjects = new Set<string>()
  for (const row of settings.subjects) {
    if (!row || !only(row, ['id', 'credentialRef', 'credentialVersion']) || !id(row.id) || !id(row.credentialVersion)
      || !/^HEP_CONTROL_IDENTITY_[A-Z0-9_]{1,90}$/.test(row.credentialRef)
      || refs.has(row.credentialRef) || subjects.has(row.id)) return false
    refs.add(row.credentialRef)
    subjects.add(row.id)
  }
  return true
}
function validPolicy(settings: LocalProviderSettings): boolean {
  if (!['deny', 'confirm'].includes(settings.defaultDecision ?? '') || !Array.isArray(settings.rules) || settings.rules.length > 128) return false
  const keys = new Set<string>()
  return settings.rules.every(rule => {
    if (!rule || !only(rule, ['serverId', 'operationId', 'decision']) || !id(rule.serverId) || !id(rule.operationId) || !['allow', 'deny', 'confirm'].includes(rule.decision)) return false
    const key = rule.serverId + '/' + rule.operationId
    if (keys.has(key)) return false
    keys.add(key)
    return true
  })
}
export function validateLocalControl(kind: BusinessProviderKind, config: ProviderConfig): void {
  const s = config.settings
  if (config.endpoint !== undefined || config.timeoutMs !== undefined || config.testRunId !== undefined || !s || typeof s !== 'object' || Array.isArray(s)) return reject()
  if (kind === 'authentication' || kind === 'identityTrust') {
    if (!only(s, ['audience', 'subjects']) || !validSubjects(s)) reject()
  } else if (kind === 'riskAssessment') {
    if (!only(s, ['stages', 'highRiskOperations', 'lowRiskOperations', 'contentSignals']) || !stringList(s.stages) || !s.stages?.length
      || !s.stages.every(stage => ['input', 'operation', 'report'].includes(stage)) || !stringList(s.highRiskOperations)
      || !stringList(s.lowRiskOperations ?? []) || s.lowRiskOperations?.some(operation => s.highRiskOperations!.includes(operation))) reject()
    if (s.contentSignals !== undefined && (!Array.isArray(s.contentSignals) || s.contentSignals.length > 64 || s.contentSignals.some(rule =>
      !rule || !only(rule, ['stage', 'contains', 'level']) || !['input', 'report'].includes(rule.stage) || !['low', 'high'].includes(rule.level)
        || typeof rule.contains !== 'string' || !rule.contains.trim() || rule.contains.length > 128))) reject()
  } else if (!only(s, ['rules', 'defaultDecision']) || !validPolicy(s)) reject()
}

type ReadCredential = (ref: string) => Promise<string | undefined>
const stamp = (secret: string, e: IdentityEvidence, version: string) => createHmac('sha256', secret)
  .update(JSON.stringify([e.issuer, e.externalSubject, e.method, e.verifiedAt, e.expiresAt, version])).digest('base64url')

export function localAuthentication(config: ProviderConfig, read: ReadCredential): UserAuthenticationPlugin {
  return { async authenticate(input, signal) {
    const token = /^Bearer ([^\s]+)$/i.exec(input.headers.authorization ?? input.headers.Authorization ?? '')?.[1]
    if (!token) return { kind: 'missing', reason: 'credential_missing' }
    const pathname = new URL(input.path, 'http://business').pathname
    const audience = /\/agents\/([a-z][a-z0-9-]*)\/instances\/([a-z][a-z0-9-]*)(?:\/|$)/.exec(pathname)?.slice(1).join('/')
    if (audience !== config.settings!.audience) return { kind: 'invalid', reason: 'credential_audience_mismatch' }
    let match: { secret: string; row: NonNullable<LocalProviderSettings['subjects']>[number] } | undefined
    for (const row of config.settings!.subjects!) {
      signal.throwIfAborted()
      const secret = await read(row.credentialRef)
      signal.throwIfAborted()
      if (!secret || !tokenEqual(secret, token)) continue
      if (match) return { kind: 'invalid', reason: 'credential_ambiguous' }
      match = { secret, row }
    }
    if (match) {
      const { secret, row } = match
      const evidence: IdentityEvidence = { issuer: controlProviderSource(config), externalSubject: row.id, method: 'business-bearer', verifiedAt: new Date().toISOString(), expiresAt: future() }
      evidence.credentialRef = stamp(secret, evidence, row.credentialVersion)
      return { kind: 'authenticated', evidence }
    }
    return { kind: 'invalid', reason: 'credential_invalid' }
  } }
}

export function localIdentityTrust(config: ProviderConfig, read: ReadCredential): UserIdentityTrustPlugin {
  return { async resolve(evidence, signal) {
    signal.throwIfAborted()
    const now = Date.now(), expires = Date.parse(evidence.expiresAt), issued = Date.parse(evidence.verifiedAt)
    if (evidence.issuer !== controlProviderSource(config) || !Number.isFinite(issued) || !Number.isFinite(expires)
      || now < issued || now >= expires || expires - issued > 60_100 || !evidence.credentialRef) return { kind: 'untrusted', reason: 'credential_invalid' }
    const row = config.settings!.subjects!.find(item => item.id === evidence.externalSubject)
    if (!row) return { kind: 'untrusted', reason: 'subject_revoked' }
    const secret = await read(row.credentialRef)
    signal.throwIfAborted()
    if (!secret || !tokenEqual(stamp(secret, evidence, row.credentialVersion), evidence.credentialRef)) return { kind: 'untrusted', reason: 'credential_revoked' }
    return { kind: 'trusted', subject: { id: row.id, kind: 'human', identitySource: evidence.issuer }, trustVersion: row.credentialVersion, expiresAt: evidence.expiresAt }
  } }
}

function localRiskLevel(settings: LocalProviderSettings, request: AccessRequest, stage: 'input' | 'report' | 'operation'): 'high' | 'low' | 'unknown' {
  if (!settings.stages!.includes(stage) || request.conditionRequest?.scenarioIds?.length || request.conditionRequest?.operationTags?.length) return 'unknown'
  const operation = request.operationBinding
  if (stage === 'operation' && operation) {
    if (settings.highRiskOperations!.includes(operation.operationId)) return 'high'
    if (settings.lowRiskOperations?.includes(operation.operationId)) return 'low'
    return 'unknown'
  }
  const content = request.validatedArgs
  if (typeof content !== 'string') return 'unknown'
  const matched = settings.contentSignals?.filter(rule => rule.stage === stage && content.includes(rule.contains))
  if (matched?.some(rule => rule.level === 'high')) return 'high'
  return matched?.length ? 'low' : 'unknown'
}

export function localAssessment(config: ProviderConfig): RiskAssessmentPlugin {
  return { async assess(request: AccessRequest, signal: AbortSignal) {
    signal.throwIfAborted()
    const operation = request.operationBinding, source = controlProviderSource(config)
    const stage = request.action === 'input' ? 'input' : request.action === 'publish' ? 'report' : 'operation'
    const level = localRiskLevel(config.settings!, request, stage)
    const covered = level !== 'unknown'
    const scope = { ...request.context.scope, subjectId: request.context.subject.id, ...(operation ? { serverId: operation.serverId } : {}) }
    const operationBinding = operation && { serverId: operation.serverId, operationId: operation.operationId, method: operation.method, kind: operation.kind, targetDigest: digest(operation.target), inputDigest: digest(request.validatedArgs ?? null) }
    return { id: 'risk-' + digest([source, scope, stage, operationBinding, config.settings, digest(request.validatedArgs ?? null)]).slice(0, 24), version: 1, scope, source,
      status: covered ? 'assessed' : 'unknown', level, signals: [{ code: stage + '-rule', value: level, reason: covered ? '命中已配置的规则' : '本规则无法核验所需事实' }],
      observedAt: new Date().toISOString(), expiresAt: future(), ...(operationBinding ? { operationBinding } : {}) }
  } }
}

export function localPolicy(config: ProviderConfig): AccessAuthorizationPlugin {
  return { async decide(request: AuthorizationRequest, signal: AbortSignal) {
    signal.throwIfAborted()
    const { context, operation, risk } = request
    const rule = config.settings!.rules!.find(item => item.serverId === operation.serverId && item.operationId === operation.operationId)
    const bound = authorizationBinding(request)
    const valid = (fact: (typeof risk.facts)[number]) => {
      const observed = Date.parse(fact.observedAt), expires = Date.parse(fact.expiresAt), now = Date.now()
      if (!Number.isFinite(observed) || !Number.isFinite(expires) || observed > now || expires <= now
        || fact.status !== 'assessed' || fact.level !== 'low' || fact.scope.workspaceId !== context.scope.workspaceId
        || fact.scope.agentId !== context.scope.agentId || fact.scope.subjectId !== context.subject.id
        || Object.entries(fact.scope).some(([key, value]) => value !== undefined && value !== bound.scope[key as keyof typeof bound.scope])) return false
      const target = fact.operationBinding
      return !target || target.serverId === operation.serverId && target.operationId === operation.operationId && target.kind === operation.kind
        && target.method === operation.method && target.targetDigest === digest(operation.target) && target.inputDigest === digest(bound.input)
    }
    const uncertain = risk.enabled && (risk.status !== 'assessed' || !risk.facts.length || risk.facts.some(fact => !valid(fact)))
    const decision = uncertain ? 'deny' : rule?.decision ?? config.settings!.defaultDecision!
    return { protocolVersion: 1, requestId: randomUUID(), binding: bound.binding,
      decision, policyVersion: digest(config.settings), reason: uncertain ? '缺少有效的低风险事实' : rule ? '匹配固定操作规则' : '使用已配置的缺省决定', expiresAt: future() }
  } }
}

export function localControlProvider<K extends BusinessProviderKind>(providerId: string, kind: K, stages: ControlProvider<K>['stages'], create: ControlAdapterFactory<K>): ControlProvider<K> {
  return { providerId, version: '1.0.0', modes: ['web', 'sdk', 'external'], stages, configuration: value => validateLocalControl(kind, value), create }
}
