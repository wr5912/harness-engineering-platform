import { createHash } from 'node:crypto'
import { controlProviderSource, type AccessRequest, type LocalProviderSettings, type ProviderConfig, type RiskAssessmentPlugin } from '@harness-engineering-platform/hep-business-control/contract'

const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex')
const future = () => new Date(Date.now() + 60_000).toISOString()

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
