import { createHash } from 'node:crypto'
import type { AuthorizationRequest, BusinessProviderKind, ProviderConfig } from './contracts.ts'

/** 内置与远端策略都绑定同一个受信主体、操作、资源和输入。 */
export function authorizationBinding(request: AuthorizationRequest) {
  const { context } = request
  const scope = { ...context.scope, subjectId: context.subject.id, serverId: request.operation.serverId }
  const operation = { serverId: request.operation.serverId, operationId: request.operation.operationId,
    kind: request.operation.kind, target: request.operation.target, method: request.operation.method,
    ...(request.operation.schemaDigest !== undefined ? { schemaDigest: request.operation.schemaDigest } : {}) }
  const input = request.operation.args ?? null, resources = request.operation.resources ?? []
  const binding = createHash('sha256').update(JSON.stringify([context.subject, scope, context.sourceDigest, operation, input, resources])).digest('hex')
  return { scope, operation, input, resources, binding }
}

export function controlConfigurationDigest(kind: BusinessProviderKind, config: ProviderConfig): string {
  return createHash('sha256').update(JSON.stringify([kind, config.providerPluginId, config.implementationVersion, config.settings, config.endpoint, config.timeoutMs, config.testRunId])).digest('hex')
}
