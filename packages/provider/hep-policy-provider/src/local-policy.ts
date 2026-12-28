import { createHash, randomUUID } from 'node:crypto'
import type { AccessAuthorizationPlugin, AuthorizationRequest, ProviderConfig } from '@harness-engineering-platform/hep-business-control/contract'
import { authorizationBinding } from '@harness-engineering-platform/hep-business-control/authorization-binding'

const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex')
const future = () => new Date(Date.now() + 60_000).toISOString()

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
