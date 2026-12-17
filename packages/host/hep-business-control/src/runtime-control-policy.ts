import { performance } from 'node:perf_hooks'
import type { AgentAuthenticationEvidence, AgentInstanceStatus, BusinessAccessConfig, BusinessOperation, BusinessProviderKind, ControlScope, ControlSnapshot,
  GatewayProviderRegistration, IdentityEvidence, InstanceBinding, InstanceProviderBindings, OperationKind, RiskFact, TrustResult } from '../contracts/contract.ts'
import { digest, error, future } from './runtime-control-helpers.ts'

export function trustedUserMatches(evidence: IdentityEvidence, trust: Extract<TrustResult, { kind: 'trusted' }>): boolean {
  return trust.subject?.kind === 'human' && typeof evidence.externalSubject === 'string' && Boolean(evidence.externalSubject)
    && trust.subject.id === evidence.externalSubject && trust.subject.identitySource === evidence.issuer
    && typeof trust.expiresAt === 'string' && future(trust.expiresAt)
    && typeof evidence.expiresAt === 'string' && future(evidence.expiresAt)
}

export const kinds: OperationKind[] = ['read', 'write', 'resource', 'publish']
export function inspectionAction(stage: 'input' | 'operation' | 'report', action: string) {
  if (stage === 'report') return 'publish'
  if (stage === 'input') return 'input'
  return action
}
export function riskDenial(value: RiskFact['signals'][number], actions: string[]) {
  return value.code === 'deny-all' && value.value === 'true'
    || actions.some(action => value.code === `deny-${action}`) && value.value === 'true'
    || value.code === 'deny-operation' && (value.value === '*' || actions.includes(value.value))
}
export interface GatewayRegistration { agentId: string; instanceId: string; sourceDigest?: string; accessMode?: string; identityMode?: string; providerBindings?: InstanceProviderBindings }
export function gatewayRegistration(config: BusinessAccessConfig, agentId?: string, instanceId?: string): GatewayRegistration | undefined {
  return (config.gateway as { instances?: GatewayRegistration[] } | undefined)?.instances?.find(value => value.agentId === agentId && value.instanceId === instanceId)
}

type AgentChannel = {
  replica: boolean
  lease?: { snapshot: ControlSnapshot; receivedAt: number }
  authenticated?: { evidence: AgentAuthenticationEvidence; receivedAt: number }
  acknowledgement?: { at: string }
}

function applyAgentChannel(result: AgentInstanceStatus, channel: AgentChannel, development: boolean, restrictionVersion: number) {
  if (development) {
    result.trust.status = 'trusted'; result.trust.reason = 'development-pinned-source'
    return
  }
  if (channel.replica) applyAgentReplica(result, channel.lease, restrictionVersion)
  else applyAgentAuthentication(result, channel.authenticated, channel.acknowledgement)
}

function applyAgentReplica(result: AgentInstanceStatus, lease: AgentChannel['lease'], restrictionVersion: number) {
  const prior = lease?.snapshot.agentStatus
  if (!lease || !prior) return
  result.authentication = { ...prior.authentication }
  result.trust = { ...prior.trust, restrictionVersion }
  if (result.authentication.status === 'not_required') {
    result.authentication = { method: 'hmac-sha256', status: 'unknown' }
    result.trust.status = 'unknown'; result.trust.reason = 'identity_mode_changed'
  }
  if (performance.now() - lease.receivedAt >= Math.min(2000, lease.snapshot.leaseMs)) {
    result.authentication.status = 'expired'
    result.trust.status = 'expired'; result.trust.reason = 'agent_channel_expired'
  }
}

function applyAgentAuthentication(result: AgentInstanceStatus, authenticated: AgentChannel['authenticated'], acknowledgement: AgentChannel['acknowledgement']) {
  if (!authenticated) return
  const fresh = performance.now() - authenticated.receivedAt < 2000
  result.authentication = { method: 'hmac-sha256', status: fresh ? 'verified' : 'expired',
    verifiedAt: authenticated.evidence.verifiedAt, expiresAt: authenticated.evidence.expiresAt, evidence: authenticated.evidence.source }
  if (fresh && acknowledgement && Date.now() - Date.parse(acknowledgement.at) < 2000) {
    result.trust = { ...result.trust, status: 'trusted', reason: 'authenticated-pinned-channel' }
  } else {
    result.trust.status = fresh ? 'unknown' : 'expired'; result.trust.reason = fresh ? 'agent_channel_unconfirmed' : 'agent_authentication_expired'
  }
}

function revokedAgentTrust(config: BusinessAccessConfig, rule: BusinessAccessConfig['agents'][number] | undefined,
  registered: GatewayRegistration | undefined, development: boolean, observedGateway: boolean) {
  if (!config.enabled) return 'business_disabled'
  if (!development && (!rule || rule.enabled === false || rule.agentTrust?.enabled === false)) return !rule?.enabled ? 'agent_closed' : 'agent_trust_revoked'
  if (observedGateway && !config.gateway) return 'gateway_registration_unavailable'
  if (config.gateway && !registered) return 'instance_not_registered'
}

export function agentChannelStatus(instanceId: string, config: BusinessAccessConfig, binding: InstanceBinding | undefined,
  restrictionVersion: number, observedGateway: boolean, channel: AgentChannel): AgentInstanceStatus {
  const rule = config.agents.find(rule => rule.agentId === binding?.agentId)
  const registered = gatewayRegistration(config, binding?.agentId, instanceId)
  const development = registered?.identityMode === 'development'
  const pinnedDigest = development ? registered.sourceDigest : registered?.sourceDigest ?? rule?.sourceDigest
  const result: AgentInstanceStatus = { instanceId, agentId: binding?.agentId,
    authentication: development ? { method: 'none', status: 'not_required' } : { method: 'hmac-sha256', status: 'unknown' },
    trust: { status: 'unknown', reason: development ? 'development_channel_unknown' : 'agent_authentication_unknown', sourceDigest: binding?.sourceDigest,
      runtimeGeneration: binding?.runtimeGeneration, restrictionVersion } }
  if (!binding) { result.trust.reason = 'instance_unregistered'; return result }
  if (registered?.accessMode === 'anonymous') {
    result.authentication = { method: 'none', status: 'not_required' }
    result.trust.status = 'trusted'; result.trust.reason = 'anonymous-shared-access'
    return result
  }
  applyAgentChannel(result, channel, development, restrictionVersion)
  if (!development && rule?.agentAuthentication?.enabled === false) {
    result.authentication.status = 'disabled'; result.trust.status = 'revoked'; result.trust.reason = 'agent_authentication_disabled'
    return result
  }
  const revoked = revokedAgentTrust(config, rule, registered, development, observedGateway)
  if (revoked) { result.trust.status = 'revoked'; result.trust.reason = revoked }
  else if (!pinnedDigest) { result.trust.status = 'unknown'; result.trust.reason = 'agent_source_unpinned' }
  else if (binding.sourceDigest !== pinnedDigest) { result.trust.status = 'mismatch'; result.trust.reason = 'agent_source_mismatch' }
  return result
}
const providerKinds: BusinessProviderKind[] = ['authentication', 'identityTrust', 'riskAssessment', 'accessAuthorization']
export function applyInstanceProviders(config: BusinessAccessConfig, binding?: Pick<ControlScope, 'agentId' | 'instanceId'>): BusinessAccessConfig {
  const instance = binding && gatewayRegistration(config, binding.agentId, binding.instanceId)
  const selected = instance?.providerBindings
  if (!selected) return config
  const registrations = ((config.gateway as { providerRegistrations?: GatewayProviderRegistration[] } | undefined)?.providerRegistrations ?? [])
  const byId = new Map(registrations.map(item => [item.id, item]))
  const result = { ...config }
  for (const kind of providerKinds) {
    if (!Object.hasOwn(selected, kind)) {
      if (instance?.accessMode === 'anonymous' || kind === 'riskAssessment' || kind === 'accessAuthorization') delete result[kind]
      continue
    }
    const id = selected[kind]
    if (id === null) { delete result[kind]; continue }
    const provider = id && byId.get(id)
    if (!provider || provider.kind !== kind) return error('control_config_invalid', 503)
    const { id: _id, kind: _kind, name: _name, description: _description, scope: _scope, ...providerConfig } = provider
    result[kind] = providerConfig
  }
  return result
}
const maximumReportBytes = 1024 * 1024
export function reportInspectionInput(input: unknown): unknown {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return input
  const value = input as { fileContentBase64?: unknown; body?: { fileContentBase64?: unknown } }
  const candidates = [value, value.body].filter((entry): entry is { fileContentBase64: unknown } =>
    !!entry && typeof entry === 'object' && Object.hasOwn(entry, 'fileContentBase64'))
  if (!candidates.length) return input
  const encoded = candidates[0]!.fileContentBase64
  if (candidates.length !== 1 || typeof encoded !== 'string' || !encoded.length
    || encoded.length > Math.ceil(maximumReportBytes / 3) * 4 || encoded.length % 4 !== 0
    || !/^[A-Za-z0-9+/]+={0,2}$/.test(encoded)) return error('report_content_invalid')
  const decoded = Buffer.from(encoded, 'base64')
  if (decoded.byteLength > maximumReportBytes || decoded.toString('base64') !== encoded) return error('report_content_invalid')
  try { return new TextDecoder('utf-8', { fatal: true }).decode(decoded) }
  catch { return error('report_content_invalid') }
}

export function matchesOperationTarget(registered: string, actual: string, queryParameters: readonly string[] = []): boolean {
  let expected: URL, received: URL
  try { expected = new URL(registered); received = new URL(actual) } catch { return registered === actual }
  if (!['http:', 'https:'].includes(expected.protocol)) return registered === actual
  if (expected.origin !== received.origin || received.username || received.password || received.hash) return false
  try {
    const expectedParts = expected.pathname.split('/').map(decodeURIComponent), actualParts = received.pathname.split('/').map(decodeURIComponent)
    if (expectedParts.length !== actualParts.length || expectedParts.some((part, index) => {
      const value = actualParts[index]!
      return /^\{[a-zA-Z0-9_-]+\}$/.test(part) ? !value || value.includes('/') || value === '.' || value === '..' : part !== value
    })) return false
    const allowed = new Set([...queryParameters, ...expected.searchParams.keys()])
    for (const name of received.searchParams.keys()) if (!allowed.has(name)) return false
    for (const [name, value] of expected.searchParams) {
      const values = received.searchParams.getAll(name)
      if (values.length !== 1 || (!/^\{[a-zA-Z0-9_-]+\}$/.test(value) && values[0] !== value)) return false
    }
    return true
  } catch { return false }
}

export function assertSdkRegisteredOperation(config: BusinessAccessConfig, operation: BusinessOperation) {
  const { serverId, operationId } = operation
  const rules = config.operations?.filter(value => value.serverId === serverId && value.operationId === operationId) ?? []
  const [rule] = rules
  if (rules.length !== 1 || !rule || rule.kind !== operation.kind || rule.method !== operation.method
    || !matchesOperationTarget(rule.target, operation.target, rule.queryParameters)
    || rule.schemaDigest !== undefined && rule.schemaDigest !== operation.schemaDigest) return error('operation_binding_changed')
  if (rule.confirmation) return error('confirmation_required')
}

export function validRiskFact(fact: RiskFact): boolean {
  const codes = (value: unknown) => Array.isArray(value) && value.length <= 64
    && value.every(item => typeof item === 'string' && item.trim() === item && item.length > 0 && item.length <= 256)
  const evidence = fact?.conditionEvidence
  const binding = fact?.operationBinding
  return !!fact?.id && !['__proto__', 'constructor', 'prototype'].includes(fact.id)
    && Number.isSafeInteger(fact.version) && fact.version >= 0 && !!fact.scope?.workspaceId && !!fact.scope.agentId
    && ['assessed', 'unknown'].includes(fact.status) && Array.isArray(fact.signals)
    && (fact.level === undefined || ['low', 'high', 'unknown'].includes(fact.level))
    && fact.signals.every(value => typeof value.code === 'string' && typeof value.value === 'string' && typeof value.reason === 'string')
    && typeof fact.source === 'string' && Number.isFinite(Date.parse(fact.expiresAt))
    && (evidence === undefined || !!evidence && typeof evidence === 'object' && !Array.isArray(evidence)
      && Object.keys(evidence).every(key => ['scenarioIds', 'operationTags'].includes(key))
      && (evidence.scenarioIds === undefined || codes(evidence.scenarioIds)) && (evidence.operationTags === undefined || codes(evidence.operationTags)))
    && (binding === undefined || !!binding && typeof binding === 'object' && !Array.isArray(binding)
      && Object.keys(binding).every(key => ['serverId', 'operationId', 'method', 'kind', 'targetDigest', 'inputDigest'].includes(key))
      && [binding.serverId, binding.operationId, binding.method].every(value => typeof value === 'string' && value.length > 0)
      && kinds.includes(binding.kind) && /^[a-f0-9]{64}$/.test(binding.targetDigest) && /^[a-f0-9]{64}$/.test(binding.inputDigest))
}
export function riskMeaning(fact: RiskFact): string { return digest([fact.scope, fact.status, fact.level, fact.signals, fact.source, fact.contentDigest, fact.conditionEvidence]) }
