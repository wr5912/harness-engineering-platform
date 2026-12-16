import { createHash } from 'node:crypto'
import { lstatSync, readFileSync } from 'node:fs'
import { workspaceLocalPath } from '@harness-engineering-platform/hep-context/paths'
import { sql, type createStore } from './postgres-store.ts'

type LegacySession = { id: string; instanceId: string; subjectId: string; nativeId: string; bindingDigest: string; createdAt: string }
export type LegacyInvocation = {
  id: string; instanceId: string; subjectId: string; digest: string; state: 'dispatching' | 'accepted' | 'responded' | 'unknown'
  sessionId?: string; upstreamSessionId?: string; bindingDigest?: string; conversationDigest?: string; messageId?: string
}
export type ExternalInvocationIdentity = {
  requestId: string; instanceId: string; subjectId: string; bindingDigest: string; requestDigest: string
}
export type ExternalAccessBinding = Pick<ExternalInvocationIdentity, 'instanceId' | 'subjectId' | 'bindingDigest'>
export type ExternalInvocationLookup = Omit<ExternalInvocationIdentity, 'requestDigest'> & { requestDigest?: string }
export type ExternalArchiveRow = { kind: 'external-session' | 'external-invocation'; id: string; instance: string; value: unknown }
const digestPattern = /^[a-f0-9]{64}$/

function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

function text(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0
}

function hash(value: unknown): value is string {
  return typeof value === 'string' && digestPattern.test(value)
}

function session(value: unknown): value is LegacySession {
  return record(value) && text(value.id) && text(value.instanceId) && text(value.subjectId)
    && text(value.nativeId) && hash(value.bindingDigest) && text(value.createdAt) && Number.isFinite(Date.parse(value.createdAt))
}

function invocation(value: unknown): value is LegacyInvocation {
  return record(value) && text(value.id) && text(value.instanceId) && text(value.subjectId) && hash(value.digest)
    && ['dispatching', 'accepted', 'responded', 'unknown'].includes(value.state as string)
    && [value.bindingDigest, value.conversationDigest].every(field => field === undefined || hash(field))
    && [value.sessionId, value.upstreamSessionId, value.messageId].every(field => field === undefined || text(field))
}

function rows<T extends { id: string }>(items: unknown[], valid: (item: unknown) => item is T, label: string): T[] {
  if (!items.every(valid)) throw new Error('旧外接' + label + '记录格式无效')
  if (new Set(items.map(item => item.id)).size !== items.length) throw new Error('旧外接' + label + '记录标识重复')
  return items
}

export function readLegacyExternalAccess(dataRoot: string) {
  const path = workspaceLocalPath(dataRoot, 'external-instances', 'sessions.json')
  let bytes: Buffer
  try {
    if (!lstatSync(path).isFile()) throw new Error('外接会话迁移来源必须是普通文件')
    bytes = readFileSync(path)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    return { digest: undefined, sessions: [], invocations: [] }
  }
  const state: unknown = JSON.parse(bytes.toString('utf8'))
  if (!record(state) || state.schemaVersion !== 1 || !Array.isArray(state.sessions) || !Array.isArray(state.requests)) {
    throw new Error('旧外接会话迁移来源格式无效')
  }
  return { digest: createHash('sha256').update(bytes).digest('hex'),
    sessions: rows(state.sessions, session, '会话'), invocations: rows(state.requests, invocation, '调用') }
}

export function externalArchiveRows(source: ReturnType<typeof readLegacyExternalAccess>): ExternalArchiveRow[] {
  return [
    ...source.sessions.map(value => ({ kind: 'external-session' as const, id: value.id, instance: value.instanceId, value })),
    ...source.invocations.map(value => ({ kind: 'external-invocation' as const, id: value.id, instance: value.instanceId, value })),
  ]
}

type Store = ReturnType<typeof createStore>
type ArchiveKind = 'external-invocation' | 'external-session'

async function archived(db: Store, workspaceId: string, kind: ArchiveKind, id: string) {
  const { rows: [row] } = await sql<{ payload: unknown }>`select payload from hep.business_control_archive
    where workspace_id = ${workspaceId} and row_kind = ${kind} and legacy_id = ${id}`.execute(db)
  return row?.payload
}

async function archivedBinding(db: Store, workspaceId: string, previous: LegacyInvocation) {
  if (previous.bindingDigest) return previous.bindingDigest
  if (!previous.sessionId) return undefined
  const candidate = await archived(db, workspaceId, 'external-session', previous.sessionId)
  if (session(candidate) && candidate.id === previous.sessionId && candidate.instanceId === previous.instanceId
    && candidate.subjectId === previous.subjectId) return candidate.bindingDigest
}

export async function readArchivedExternalSession(db: Store, workspaceId: string, scope: ExternalAccessBinding, sessionId: string) {
  const result = await archived(db, workspaceId, 'external-session', sessionId)
  if (session(result) && result.id === sessionId && result.instanceId === scope.instanceId
    && result.subjectId === scope.subjectId && result.bindingDigest === scope.bindingDigest) return result
}

export async function readArchivedExternalInvocation(db: Store, workspaceId: string, request: ExternalInvocationLookup) {
  const previous = await archived(db, workspaceId, 'external-invocation', request.requestId)
  if (previous === undefined) return
  if (!invocation(previous) || previous.id !== request.requestId || previous.instanceId !== request.instanceId
    || previous.subjectId !== request.subjectId || request.requestDigest !== undefined && previous.digest !== request.requestDigest) {
    throw Object.assign(new Error('请求标识已用于其他外接实例、主体或请求内容'), { code: 'request_conflict' })
  }
  if (await archivedBinding(db, workspaceId, previous) !== request.bindingDigest) {
    throw Object.assign(new Error('无法确认原请求的接入绑定仍有效'), { code: 'configuration_changed' })
  }
  return previous
}
