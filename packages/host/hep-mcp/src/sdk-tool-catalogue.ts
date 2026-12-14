import { sdkPublishedToolRevision } from '@harness-engineering-platform/hep-business-control/authorization-binding'
import { isSdkToolDefinition } from '@harness-engineering-platform/hep-business-control/contract'
import type { ProjectSdkPublishedTool } from './group-publication.ts'

export const projectSdkPublishedTool: ProjectSdkPublishedTool = (facts, candidate) => {
  const { serverId, operationId, method, schemaDigest, ...definition } = candidate
  const revision = sdkPublishedToolRevision({ ...facts, toolName: definition.toolName, schemaDigest })
  const entry = { ...definition, revision }
  if (isSdkToolDefinition(entry)) return { ...entry, serverId, operationId, method, schemaDigest }
}
