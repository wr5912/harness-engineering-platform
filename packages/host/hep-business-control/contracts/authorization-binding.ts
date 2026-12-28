import { createHash } from 'node:crypto'
import type { AuthorizationRequest } from './contract.ts'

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

export function sdkPublishedToolRevision(input: { groupId: string; toolName: string; targetDigest: string; endpointDigest: string;
  schemaDigest?: string; readProofDigest?: string; definitionDigest?: string }) {
  const { groupId, toolName, targetDigest, endpointDigest, schemaDigest, readProofDigest, definitionDigest } = input
  return 'sha256:' + createHash('sha256').update(JSON.stringify([
    groupId, toolName, targetDigest, endpointDigest, schemaDigest, readProofDigest, definitionDigest,
  ])).digest('hex')
}
