import { createHash, randomUUID } from 'node:crypto'
import { createRequire } from 'node:module'
import { useExternalBusinessAuthority } from './business-control.mts'
import { readArchivedExternalInvocation, readArchivedExternalSession,
  type ExternalAccessBinding, type ExternalInvocationIdentity, type ExternalInvocationLookup, type LegacyInvocation } from './external-legacy.mts'
import type { createStore } from './store.mts'

const { sql } = createRequire(new URL('../plugin/package.json', import.meta.url))('kysely') as typeof import('../plugin/node_modules/kysely/dist/index.js')

type Store = ReturnType<typeof createStore>
type Operation = 'session:create' | 'session:prompt'
export type ExternalMutationRequest = ExternalInvocationIdentity & {
  operation: Operation; sessionId?: string; input?: string; conversationDigest?: string; messageId?: string
}
export type ExternalSessionBinding = ExternalAccessBinding & { id: string; nativeId: string; createdAt: string }
type ExternalMutationReceipt = { requestId: string; sessionId?: string; upstreamSessionId?: string; stage: 'unknown' | 'responded' | 'accepted' }
type DispatchResult = { stage: 'accepted' | 'responded'; upstreamSessionId: string }
type DispatchContext = { markDispatched: () => void; session?: ExternalSessionBinding; messageId?: string }

type StoredInvocation = ExternalAccessBinding & {
  id: string; digest: string; operation: Operation; state: LegacyInvocation['state']; createdAt: Date
  sessionId: string | null; upstreamSessionId: string | null; conversationDigest: string | null; messageId: string | null
}

export function checkExternalInvocationAuthority(dataRoot: string, urlFile: string) {
  return useExternalBusinessAuthority(dataRoot, urlFile, async () => undefined)
}

const columns = sql`request_id as id, instance_id as "instanceId", subject_id as "subjectId", binding_digest as "bindingDigest",
  request_digest as digest, operation, state, session_id as "sessionId", native_session_id as "upstreamSessionId",
  conversation_digest as "conversationDigest", message_id as "messageId", created_at as "createdAt"`

function conflict(): never {
  throw Object.assign(new Error('请求标识已用于其他外接实例、主体或请求内容'), { code: 'request_conflict' })
}

function result(requestId: string, row?: Pick<LegacyInvocation, 'state' | 'sessionId' | 'upstreamSessionId'>): ExternalMutationReceipt {
  if (row?.state === 'accepted' || row?.state === 'responded') return { requestId, stage: row.state,
    ...(row.sessionId ? { sessionId: row.sessionId } : {}), ...(row.upstreamSessionId ? { upstreamSessionId: row.upstreamSessionId } : {}) }
  return { requestId, stage: 'unknown', ...(row?.sessionId ? { sessionId: row.sessionId } : {}) }
}

function publicInvocation({ createdAt: _createdAt, sessionId, upstreamSessionId, conversationDigest, messageId, ...row }: StoredInvocation) {
  return { ...row, ...(sessionId ? { sessionId } : {}), ...(upstreamSessionId ? { upstreamSessionId } : {}),
    ...(conversationDigest ? { conversationDigest } : {}), ...(messageId ? { messageId } : {}) }
}

async function readStoredInvocation(db: Store, workspaceId: string, requestId: string) {
  const { rows: [row] } = await sql<StoredInvocation>`select ${columns} from hep.external_invocations
    where workspace_id = ${workspaceId} and request_id = ${requestId}`.execute(db)
  return row
}

function assertReceiptScope(row: StoredInvocation, scope: ExternalInvocationLookup) {
  if (row.subjectId !== scope.subjectId || row.instanceId !== scope.instanceId
    || scope.requestDigest !== undefined && row.digest !== scope.requestDigest) conflict()
  if (row.bindingDigest !== scope.bindingDigest) {
    throw Object.assign(new Error('原请求的接入绑定已变化，不能沿用旧回执'), { code: 'configuration_changed' })
  }
}

async function readBinding(db: Store, workspaceId: string, scope: ExternalAccessBinding, sessionId: string) {
  const { rows: [row] } = await sql<StoredInvocation>`select ${columns} from hep.external_invocations
    where workspace_id = ${workspaceId} and operation = 'session:create' and state = 'responded' and session_id = ${sessionId}`.execute(db)
  if (!row) return readArchivedExternalSession(db, workspaceId, scope, sessionId)
  if (row.instanceId === scope.instanceId && row.subjectId === scope.subjectId && row.bindingDigest === scope.bindingDigest && row.upstreamSessionId) {
    return { ...scope, id: sessionId, nativeId: row.upstreamSessionId, createdAt: row.createdAt.toISOString() }
  }
}

export function readExternalSessionBinding(dataRoot: string, urlFile: string, scope: ExternalAccessBinding, sessionId: string) {
  return useExternalBusinessAuthority(dataRoot, urlFile, (db, workspace) => readBinding(db, workspace.id, scope, sessionId))
}

export function readExternalInvocationStatus(dataRoot: string, urlFile: string, scope: ExternalInvocationLookup) {
  return useExternalBusinessAuthority(dataRoot, urlFile, async (db, workspace) => {
    const saved = await readStoredInvocation(db, workspace.id, scope.requestId)
    if (!saved) return readArchivedExternalInvocation(db, workspace.id, scope)
    assertReceiptScope(saved, scope)
    return publicInvocation(saved)
  })
}

export function externalInvocationDigest({ instanceId, subjectId, operation, sessionId, input, conversationDigest }:
  Pick<ExternalMutationRequest, 'instanceId' | 'subjectId' | 'operation' | 'sessionId' | 'input' | 'conversationDigest'>) {
  const fields = [instanceId, subjectId, operation, sessionId, input, ...(conversationDigest ? [conversationDigest] : [])]
  return createHash('sha256').update(JSON.stringify(fields)).digest('hex')
}

function importedResult(request: ExternalMutationRequest, previous: LegacyInvocation) {
  if (externalInvocationDigest(request) !== previous.digest || request.operation === 'session:create' && previous.state === 'accepted') conflict()
  if (request.operation === 'session:create' && previous.state === 'responded' && (!previous.sessionId || !previous.upstreamSessionId)) conflict()
  return result(request.requestId, previous)
}

function reserve(dataRoot: string, urlFile: string, request: ExternalMutationRequest, reservationId: string) {
  return useExternalBusinessAuthority(dataRoot, urlFile, (db, workspace) => db.transaction().execute(async transaction => {
    const lock = 'hep:external-create:' + workspace.id + ':' + request.requestId
    await sql`select pg_advisory_xact_lock(hashtextextended(${lock},0))`.execute(transaction)
    const session = request.operation === 'session:prompt' && request.sessionId
      ? await readBinding(transaction, workspace.id, request, request.sessionId) : undefined
    if (request.operation === 'session:prompt' && !session) {
      throw Object.assign(new Error('会话不属于本次主体和接入绑定'), { code: 'session_forbidden' })
    }
    const imported = await readArchivedExternalInvocation(transaction, workspace.id, request)
    if (imported) return { previous: importedResult(request, imported) }
    const previous = await readStoredInvocation(transaction, workspace.id, request.requestId)
    if (previous) {
      assertReceiptScope(previous, request)
      if (previous.operation !== request.operation || request.operation === 'session:prompt' && previous.sessionId !== session?.id) conflict()
      return { previous: result(request.requestId, publicInvocation(previous)) }
    }
    await sql`insert into hep.external_invocations (workspace_id, request_id, instance_id, subject_id, binding_digest, request_digest,
      reservation_id, operation, state, session_id, conversation_digest, message_id)
      values (${workspace.id}, ${request.requestId}, ${request.instanceId}, ${request.subjectId}, ${request.bindingDigest}, ${request.requestDigest},
        ${reservationId}::uuid, ${request.operation}, 'dispatching', ${session?.id ?? null}, ${request.conversationDigest ?? null},
        ${request.messageId ?? null})`.execute(transaction)
    return { session }
  }))
}

function settle(dataRoot: string, urlFile: string, requestId: string, reservationId: string, outcome?: DispatchResult & { sessionId: string }) {
  return useExternalBusinessAuthority(dataRoot, urlFile, (db, workspace) => db.transaction().execute(async transaction => {
    const updated = await sql<StoredInvocation>`update hep.external_invocations
      set state = ${outcome?.stage ?? 'unknown'}, session_id = coalesce(${outcome?.sessionId ?? null}, session_id),
        native_session_id = ${outcome?.upstreamSessionId ?? null}
      where workspace_id = ${workspace.id} and request_id = ${requestId} and reservation_id = ${reservationId}::uuid
        and state = 'dispatching' returning ${columns}`.execute(transaction)
    const row = updated.rows[0]
    if (row) return result(requestId, publicInvocation(row))
    const { rows: [previous] } = await sql<StoredInvocation>`select ${columns} from hep.external_invocations
      where workspace_id = ${workspace.id} and request_id = ${requestId} and reservation_id = ${reservationId}::uuid`.execute(transaction)
    return result(requestId, previous ? publicInvocation(previous) : undefined)
  }))
}

/** 事务先持久化预约。写附带的会话和消息锚点供状态回读，不随重放重新生成。 */
export async function runExternalInvocation(dataRoot: string, urlFile: string, request: ExternalMutationRequest,
  dispatch: (context: DispatchContext) => DispatchResult | Promise<DispatchResult>): Promise<ExternalMutationReceipt> {
  const requestId = request.requestId
  const reservationId = randomUUID()
  const admission = await reserve(dataRoot, urlFile, request, reservationId)
  if (admission.previous) return admission.previous
  const session = admission.session
  let dispatched = false
  try {
    const outcome = await dispatch({ session, messageId: request.messageId, markDispatched() {
      if (dispatched) throw new Error('同一预约只能派发一次')
      dispatched = true
    } })
    if (!dispatched) throw new Error('外接调用没有标记派发')
    if (session && outcome.upstreamSessionId !== session.nativeId) throw new Error('外接响应与已绑定的原生会话不同')
    return await settle(dataRoot, urlFile, requestId, reservationId, { ...outcome, sessionId: session?.id ?? 'external-session-' + randomUUID() })
  } catch (error) {
    if (dispatched) {
      try { return await settle(dataRoot, urlFile, requestId, reservationId) }
      catch { return result(requestId, session ? { state: 'dispatching', sessionId: session.id } : undefined) }
    }
    try {
      await useExternalBusinessAuthority(dataRoot, urlFile, (db, workspace) => sql`delete from hep.external_invocations
        where workspace_id = ${workspace.id} and request_id = ${requestId} and reservation_id = ${reservationId}::uuid
          and state = 'dispatching'`.execute(db))
    } catch { /* 不能确认预约回收时保留原回执，防止重复派发。 */ }
    throw error
  }
}
