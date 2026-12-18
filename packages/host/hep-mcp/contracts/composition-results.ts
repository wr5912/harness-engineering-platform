import type { ManagerConfig } from './manager-services.ts'
import { COMPOSITION_SERVICE_ID, isReservedCompositionToolName } from './connections.ts'
import { createHash } from 'node:crypto'
import type { ConnectionRpcHandler } from '@deepseek-ai/dsh-client-connection'
import type { CompositionResultReply, CompositionResultRequest } from '@harness-engineering-platform/hep-business-control/runtime-transport'

export type { CompositionResultReply, CompositionResultRequest } from '@harness-engineering-platform/hep-business-control/runtime-transport'

export type ReadCompositionResult = (request: CompositionResultRequest, signal: AbortSignal) => Promise<CompositionResultReply>

const maxPage = 65536

function validPage(offset?: number, limit?: number) {
  return (offset === undefined || Number.isSafeInteger(offset) && offset >= 0)
    && (limit === undefined || Number.isSafeInteger(limit) && limit >= 4 && limit <= maxPage)
}

export function artifactPage(artifact: { body: string }, request: { offset?: number; limit?: number }) {
  if (request.offset === undefined && request.limit === undefined) return artifact
  const { offset = 0, limit = maxPage } = request
  const bytes = Buffer.from(artifact.body)
  const continuation = (i: number) => i < bytes.length && (bytes[i]! & 0xc0) === 0x80
  if (!validPage(offset, limit) || offset >= bytes.length || continuation(offset)
    || bytes.toString('utf8') !== artifact.body) throw new Error('运行产物分页或编码无效')
  let end = Math.min(bytes.length, offset + limit)
  while (continuation(end)) end--
  return { ...artifact, body: bytes.subarray(offset, end).toString('utf8'), page: { offset, total_bytes: bytes.length,
    next_offset: end === bytes.length ? null : end, sha256: createHash('sha256').update(bytes).digest('hex') } }
}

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
  if (kind === 'artifact' && typeof request.artifactId === 'string' && request.artifactId.length > 0 && request.artifactId.length <= 256
    && validPage(request.offset, request.limit)) {
    return { groupId, runId, kind, artifactId: request.artifactId, offset: request.offset, limit: request.limit }
  }
  throw new Error('组合结果请求参数无效')
}

const endpoints = { run: 'compositionRun', details: 'compositionDetails', artifact: 'compositionArtifact' } as const

export async function readCompositionResult(handler: ConnectionRpcHandler, request: CompositionResultRequest,
  allowsTool: (toolName: string, run: any) => boolean, signal: AbortSignal): Promise<CompositionResultReply> {
  signal.throwIfAborted()
  const run = await handler(endpoints.run, { run_id: request.runId, resultGroup: request.groupId }, signal, undefined as never)
  const owner = run.ok ? (run.value as { version?: { toolName?: unknown } })?.version?.toolName : undefined
  signal.throwIfAborted()
  if (!run.ok || (run.value as any)?.run_id !== request.runId || typeof owner !== 'string' || !allowsTool(owner, run.value)) throw new Error('组合运行不属于当前分组')
  const payload = { run_id: request.runId, resultGroup: request.groupId, ...(request.kind === 'details'
    ? { node_id: request.nodeId, offset: request.offset, limit: request.limit }
    : request.kind === 'artifact' ? { artifactId: request.artifactId, offset: request.offset, limit: request.limit } : {}) }
  const result = request.kind === 'run' ? run : await handler(endpoints[request.kind], payload, signal, undefined as never)
  signal.throwIfAborted()
  if (!result.ok || !allowsTool(owner, run.value)) throw new Error('组合结果不可用')
  const structuredContent = { ok: true as const, result: result.value }
  return { structuredContent, content: [{ type: 'text', text: JSON.stringify(structuredContent) }] }
}

export function compositionResultReader(compositionHandler: ConnectionRpcHandler | undefined, groups: ManagerConfig['groups'], published: () => any): ReadCompositionResult | undefined {
  if (!compositionHandler) return
  return (request, signal) => {
    const allowsTool = (toolName: string, run: any) => {
      if (isReservedCompositionToolName(toolName)) return false
      const service = published()
      const config = service?.publishedTools?.find((tool: any) => tool.toolName === toolName)
      if (!run.composition_id || run.composition_id !== service?.publishedToolIds?.[toolName]
        || !config?.implementation || run.version?.flowDigest !== config.flowDigest || !run.version?.implementationDigest
        || !run.version?.versionId || run.version.versionId !== service?.publishedToolVersions?.[toolName]) return false
      const group = groups.get().find((item: { id: string }) => item.id === request.groupId)
      return group?.members.some((member: { serverId: string; names: string[] }) => member.serverId === COMPOSITION_SERVICE_ID
        && member.names.includes(toolName)) ?? false
    }
    return readCompositionResult(compositionHandler, request, allowsTool, signal)
  }
}
