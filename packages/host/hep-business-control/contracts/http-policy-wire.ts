import { randomUUID } from 'node:crypto'
import { authorizationBinding } from './authorization-binding.ts'
import type { AccessAuthorizationPlugin, AuthorizationRequest, ExternalAccessDecision, ProviderConfig } from './contract.ts'
import { isFutureTimestamp, isNonemptyString, postProviderJson } from './provider-http.ts'

export function readPolicyDecision(value: unknown, requestId: string, binding: string): Pick<ExternalAccessDecision, 'decision' | 'expiresAt'> | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return
  const result = value as Record<string, unknown>
  if (result.protocolVersion !== 1 || result.requestId !== requestId || result.binding !== binding
    || (result.decision !== 'allow' && result.decision !== 'deny' && result.decision !== 'confirm')
    || !isFutureTimestamp(result.expiresAt)) return
  return { decision: result.decision, expiresAt: result.expiresAt }
}

export class HttpAccessAuthorizationProvider implements AccessAuthorizationPlugin {
  constructor(config: ProviderConfig) { this.config = config }
  private readonly config: ProviderConfig
  async decide(request: AuthorizationRequest, signal: AbortSignal): Promise<ExternalAccessDecision> {
    const { context } = request
    const { scope, operation, input, resources, binding } = authorizationBinding(request)
    const requestId = randomUUID()
    const risk = { ...request.risk, facts: request.risk.facts.map(fact => {
      let source = '第三方风险评估'
      try { const url = new URL(fact.source); if (['http:', 'https:'].includes(url.protocol)) source = url.origin } catch {   }
      return { ...fact, source }
    }) }
    const result = await postProviderJson(this.config, { protocolVersion: 1, requestId, binding, scope, sourceDigest: context.sourceDigest,
      operation, input, resources, risk }, signal)
    const verdict = readPolicyDecision(result, requestId, binding)
    if (!verdict || !isNonemptyString(result.policyVersion) || result.policyVersion.length > 256 || result.policyVersion.trim() !== result.policyVersion
      || !isNonemptyString(result.reason) || !result.reason.trim() || result.reason.length > 1000
      || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,3})?Z$/.test(verdict.expiresAt)) {
      throw new Error('访问控制提供方返回无效决定')
    }
    return { protocolVersion: 1, requestId, binding, decision: verdict.decision, policyVersion: result.policyVersion,
      reason: result.reason, expiresAt: verdict.expiresAt }
  }
}
