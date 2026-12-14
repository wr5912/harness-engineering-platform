import { createHash } from 'node:crypto'
import { httpControlEndpoint, type AccessRequest, type ProviderConfig, type RiskAssessmentPlugin,
  type RiskFact } from './contract.ts'
import { isFutureTimestamp, isNonemptyString, postProviderJson } from './provider-http.ts'

export function readExternalAssessment(value: unknown, scope: Record<string, string>) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return
  const { version, expiresAt, level, scope: reportedScope, constraints } = value as {
    version?: unknown
    expiresAt?: unknown
    level?: unknown
    scope?: Record<string, unknown>
    constraints?: { deniedOperations?: unknown }
  }
  if (typeof version !== 'number' || !Number.isSafeInteger(version) || !isFutureTimestamp(expiresAt)
    || reportedScope?.subjectId !== scope.subjectId
    || Object.entries(scope).some(([key, expected]) => reportedScope?.[key] !== undefined && reportedScope[key] !== expected)
    || (level !== 'low' && level !== 'high' && level !== 'unknown')
    || !Array.isArray(constraints?.deniedOperations) || !constraints.deniedOperations.every(value => typeof value === 'string')) return
  return { version, expiresAt, level, deniedOperations: constraints.deniedOperations }
}

function conditionEvidence(value: unknown): NonNullable<RiskFact['conditionEvidence']> {
  if (!value || typeof value !== 'object' || Array.isArray(value)
    || Object.keys(value).some(key => !['scenarioIds', 'operationTags'].includes(key))) throw new Error('风险提供方返回无效条件证据')
  const evidence: NonNullable<RiskFact['conditionEvidence']> = {}
  for (const key of ['scenarioIds', 'operationTags'] as const) {
    if (!Object.hasOwn(value, key)) continue
    const values = (value as Record<string, unknown>)[key]
    if (!Array.isArray(values) || values.length > 64 || values.some(item => typeof item !== 'string'
      || !item.length || item.length > 256 || item.trim() !== item)) throw new Error('风险提供方返回无效条件证据')
    evidence[key] = [...values]
  }
  return evidence
}

export class HttpRiskAssessmentProvider implements RiskAssessmentPlugin {
  constructor(config: ProviderConfig) { this.config = config }
  private readonly config: ProviderConfig
  async assess(request: AccessRequest, signal: AbortSignal): Promise<RiskFact> {
    const conditional = request.conditionRequest !== undefined
    const operation = request.operationBinding ? { serverId: request.operationBinding.serverId, operationId: request.operationBinding.operationId,
      target: request.operationBinding.target, method: request.operationBinding.method, kind: request.operationBinding.kind } : undefined
    const binding = conditional && request.operationBinding ? {
      serverId: request.operationBinding.serverId, operationId: request.operationBinding.operationId,
      method: request.operationBinding.method, kind: request.operationBinding.kind,
      targetDigest: createHash('sha256').update(JSON.stringify(request.operationBinding.target)).digest('hex'),
      inputDigest: createHash('sha256').update(JSON.stringify(request.validatedArgs ?? null)).digest('hex'),
    } : undefined
    const boundScope = binding ? { ...request.context.scope, subjectId: request.context.subject.id, serverId: binding.serverId } : undefined
    const requestedScope = boundScope ?? request.context.scope, subjectId = request.context.subject.id
    const result = await postProviderJson(this.config, {
      testRunId: this.config.testRunId, subjectId,
      sessionId: requestedScope.sessionId, operation: request.action,
      scope: requestedScope, sourceDigest: request.context.sourceDigest, operationBinding: operation,
      phase: request.action === 'input' ? 'input' : request.action === 'publish' ? 'report' : 'execute',
      input: request.validatedArgs,
      ...(conditional ? { conditionRequest: request.conditionRequest } : {}),
    }, signal)
    if (!Number.isSafeInteger(result.version) || result.version < 0 || !isFutureTimestamp(result.expiresAt)
      || result.scope?.subjectId !== subjectId
      || ((binding ? result.scope?.sessionId !== undefined : result.scope?.sessionId) && result.scope.sessionId !== requestedScope.sessionId)
      || ['workspaceId', 'agentId', 'instanceId', 'runtimeGeneration', 'serverId'].some(key =>
        result.scope?.[key] !== undefined && result.scope[key] !== requestedScope[key as keyof typeof requestedScope])
      || !['low', 'high', 'unknown'].includes(result.level)
      || !Array.isArray(result.constraints?.deniedOperations)
      || !result.constraints.deniedOperations.every(isNonemptyString)) {
      throw new Error('风险提供方返回无效事实')
    }
    const scope = boundScope ?? { workspaceId: request.context.scope.workspaceId, agentId: request.context.scope.agentId,
      subjectId: result.scope.subjectId, instanceId: request.context.scope.instanceId,
      runtimeGeneration: request.context.scope.runtimeGeneration,
      ...(result.scope.sessionId ? { sessionId: result.scope.sessionId } : {}),
      ...(result.scope.serverId ? { serverId: result.scope.serverId } : {}) }
    const source = httpControlEndpoint(this.config)
    return {
      id: `risk-${createHash('sha256').update(JSON.stringify(binding ? [source, scope, binding] : [source, scope])).digest('hex').slice(0, 24)}`,
      version: result.version, scope, source, status: result.level === 'unknown' ? 'unknown' : 'assessed',
      level: result.level,
      signals: result.constraints.deniedOperations.map((value: string) => ({ code: 'deny-operation', value,
        reason: Array.isArray(result.reasons) ? result.reasons.filter(isNonemptyString).join('; ').slice(0, 240) : 'risk_constraint' })),
      observedAt: new Date().toISOString(), expiresAt: result.expiresAt,
      ...(conditional && result.conditionEvidence !== undefined ? { conditionEvidence: conditionEvidence(result.conditionEvidence) } : {}),
      ...(binding ? { operationBinding: binding } : {}),
    }
  }
}
