import type { ConnectionRpcHandler } from '@deepseek-ai/dsh-client-connection'
import type { CompositionResultReply, CompositionResultRequest } from '@harness-engineering-platform/hep-business-control/runtime-transport'

export type { CompositionResultReply, CompositionResultRequest } from '@harness-engineering-platform/hep-business-control/runtime-transport'

export type ReadCompositionResult = (request: CompositionResultRequest, signal: AbortSignal) => Promise<CompositionResultReply>

export function compositionResultRequest(value: unknown): CompositionResultRequest {
  const request = value as Partial<Extract<CompositionResultRequest, { kind: 'details' }>> & { kind?: string; artifactId?: string }
  if (typeof request?.groupId !== 'string' || !/^[A-Za-z0-9_-]{1,32}$/.test(request.groupId)
    || typeof request.runId !== 'string' || !/^run-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(request.runId)) {
    throw new Error('组合结果请求缺少有效分组或运行 ID')
  }
  const { groupId, runId } = request
  const kind: string | undefined = request.kind
  if (kind === 'run') return { groupId, runId, kind }
  if (kind === 'details' && typeof request.nodeId === 'string' && request.nodeId.length > 0 && request.nodeId.length <= 256
    && (request.offset === undefined || Number.isSafeInteger(request.offset) && request.offset >= 0)
    && (request.limit === undefined || Number.isSafeInteger(request.limit) && request.limit >= 1 && request.limit <= 200)) {
    return { groupId, runId, kind, nodeId: request.nodeId, offset: request.offset, limit: request.limit }
  }
  if (kind === 'artifact' && typeof request.artifactId === 'string' && request.artifactId.length > 0 && request.artifactId.length <= 256) {
    return { groupId, runId, kind, artifactId: request.artifactId }
  }
  throw new Error('组合结果请求参数无效')
}

const endpoints = { run: 'compositionRun', details: 'compositionDetails', artifact: 'compositionArtifact' } as const

export async function readCompositionResult(handler: ConnectionRpcHandler, request: CompositionResultRequest,
  allowsTool: (toolName: string) => boolean, signal: AbortSignal): Promise<CompositionResultReply> {
  const run = await handler(endpoints.run, { run_id: request.runId }, signal, undefined as never)
  const owner = run.ok ? (run.value as { version?: { toolName?: unknown } })?.version?.toolName : undefined
  if (typeof owner !== 'string' || !allowsTool(owner)) throw new Error('组合运行不属于当前分组')
  const payload = { run_id: request.runId, ...(request.kind === 'details'
    ? { node_id: request.nodeId, offset: request.offset, limit: request.limit }
    : request.kind === 'artifact' ? { artifactId: request.artifactId } : {}) }
  const result = request.kind === 'run' ? run : await handler(endpoints[request.kind], payload, signal, undefined as never)
  if (!result.ok || !allowsTool(owner)) throw new Error('组合结果不可用')
  const structuredContent = { ok: true as const, result: result.value }
  return { structuredContent, content: [{ type: 'text', text: JSON.stringify(structuredContent) }] }
}
