import { createRequire } from 'node:module'
import { hostname } from 'node:os'
import { randomUUID } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { programRoot, workspaceIdentity } from '../plugin/src/workspace.ts'
import { evaluationDatabase } from './evaluation-registration.mts'
import { withReadStore, type UseReadStore } from './read-pool.mts'
import type { createStore } from './store.mts'
import { appendAuditEvent } from './audit.mts'
import type { FeedbackResolution, FeedbackTurn } from '../plugin/src/business-control/native-feedback.ts'

const { sql } = createRequire(new URL('../plugin/package.json', import.meta.url))('kysely') as typeof import('../plugin/node_modules/kysely/dist/index.js')
type Store = ReturnType<typeof createStore>
type Workspace = ReturnType<typeof workspaceIdentity>

export type FeedbackState = 'received' | 'pending-review' | 'accepted' | 'rejected' | 'retryable'
export type FeedbackRating = 'positive' | 'negative'
export type FeedbackCaseLink = 'evidence' | 'amended'

export interface FeedbackRecordInput {
  idempotency_key: string
  agent_id: string
  source_id: string
  source_digest: string
  instance_id: string
  runtime_generation: string
  session_id: string
  message_id: string
  selected_turn_ids: string[]
  rating: FeedbackRating
  category?: string
  note?: string
  native_version: string
  native_created_at?: number
  native_updated_at?: number
  turn_evidence?: FeedbackTurn[]
  tool_evidence_digest?: string
  user_resolution?: FeedbackResolution
}

export interface FeedbackRecord extends FeedbackRecordInput {
  id: string
  state: FeedbackState
  created_at: string
  updated_at: string
  applied_case_id?: string
  case_link_kind?: FeedbackCaseLink
}

export interface FeedbackListFilter {
  agent_id?: string
  feedback_id?: string
  case_id?: string
  case_association?: 'linked' | 'unlinked'
  instance_id?: string
  rating?: FeedbackRating
  state?: FeedbackState | 'missing'
  after?: string
  limit?: number
}

export type FeedbackReceiveResult = { status: 'received' | 'duplicate'; feedback: FeedbackRecord }
export type FeedbackTraceArchive = { body: string; sha256: string }
export interface FeedbackCaseDraft {
  title: string
  conditions: string
  inputs: string[]
  expected_behavior: string
  basis: string
}

export interface FeedbackCaseInclusion {
  caseId: string
  kind: FeedbackCaseLink | 'created'
  baseSha256: string | null
  previewSha256: string
  inputSha256: string
}

export interface FeedbackStore {
  receive(input: FeedbackRecordInput, trace?: FeedbackTraceArchive): Promise<FeedbackReceiveResult>
  get(id: string): Promise<FeedbackRecord | undefined>
  trace(id: string): Promise<FeedbackTraceArchive | undefined>
  list(filter?: FeedbackListFilter): Promise<FeedbackRecord[]>
  instances(agentId: string): Promise<string[]>
  caseDraft(id: string): Promise<FeedbackCaseDraft | undefined>
  saveCaseDraft(id: string, sourceDigest: string, draft: FeedbackCaseDraft): Promise<boolean>
  markPendingReview(id: string): Promise<FeedbackRecord | undefined>
  reject(id: string): Promise<FeedbackRecord | undefined>
  remove(id: string, checkCase: (record: FeedbackRecord) => Promise<void>): Promise<'deleted' | 'linked' | 'in-flight' | 'missing'>
  caseInclusion(id: string, agentId: string): Promise<FeedbackCaseInclusion | undefined>
  applyCase<T extends { ok: boolean }>(id: string, intent: FeedbackCaseInclusion,
    apply: (record: FeedbackRecord, persist: () => Promise<boolean>) => Promise<T>): Promise<T | undefined>
}

type FeedbackRow = Omit<FeedbackRecord, 'selected_turn_ids' | 'turn_evidence' | 'created_at' | 'updated_at'> & {
  selected_turn_ids: unknown
  turn_evidence: unknown
  created_at: Date
  updated_at: Date
  case_inclusion?: FeedbackCaseInclusion | null
}

function rowValue(row: FeedbackRow): FeedbackRecord {
  const selected = Array.isArray(row.selected_turn_ids) ? row.selected_turn_ids : []
  return {
    id: row.id,
    idempotency_key: row.idempotency_key,
    agent_id: row.agent_id,
    source_id: row.source_id,
    source_digest: row.source_digest,
    instance_id: row.instance_id,
    runtime_generation: row.runtime_generation,
    session_id: row.session_id,
    message_id: row.message_id,
    selected_turn_ids: selected.filter((item): item is string => typeof item === 'string'),
    rating: row.rating,
    category: row.category ?? undefined,
    note: row.note ?? undefined,
    native_version: row.native_version,
    native_created_at: row.native_created_at == null ? undefined : Number(row.native_created_at),
    native_updated_at: row.native_updated_at == null ? undefined : Number(row.native_updated_at),
    ...(Array.isArray(row.turn_evidence) ? { turn_evidence: row.turn_evidence as FeedbackTurn[] } : {}),
    tool_evidence_digest: row.tool_evidence_digest ?? undefined,
    user_resolution: row.user_resolution ?? undefined,
    applied_case_id: row.applied_case_id ?? undefined,
    case_link_kind: row.case_link_kind ?? undefined,
    state: row.state,
    created_at: row.created_at.toISOString(),
    updated_at: row.updated_at.toISOString(),
  }
}

function equivalentInput(record: FeedbackRecord, input: FeedbackRecordInput): boolean {
  const fields: (keyof FeedbackRecordInput)[] = ['idempotency_key', 'agent_id', 'source_id', 'source_digest', 'instance_id',
    'session_id', 'message_id', 'selected_turn_ids', 'rating', 'category', 'note', 'native_version',
    'native_created_at', 'native_updated_at', 'turn_evidence', 'tool_evidence_digest', 'user_resolution']
  return fields.every(field => isDeepStrictEqual(record[field], input[field]))
}

async function assertWorkspace(db: Store, workspace: Workspace) {
  await sql`insert into hep.workspaces (id, root, host) values (${workspace.id}, ${workspace.root}, ${hostname()}) on conflict (id) do nothing`.execute(db)
  const { rows: [actual] } = await sql<{ root: string; host: string }>`select root, host from hep.workspaces where id = ${workspace.id}`.execute(db)
  if (actual?.root !== workspace.root || actual.host !== hostname()) {
    throw Object.assign(new Error('反馈数据工作区与 PostgreSQL 归属不一致'), { code: 'feedback_workspace_mismatch' })
  }
}

function conflictError(): never {
  throw Object.assign(new Error('反馈幂等键已用于不同内容'), { code: 'feedback_idempotency_conflict' })
}

/** 反馈数据和纳入意图由 PostgreSQL 保存，用例文件由业务资产入口维护。 */
export function createFeedbackStore(dataRoot: string, urlFile = evaluationDatabase(programRoot()), useStore: UseReadStore = withReadStore): FeedbackStore | undefined {
  if (!urlFile) return undefined
  const workspace = workspaceIdentity(dataRoot)
  const columns = sql`id, idempotency_key, agent_id, source_id, source_digest, instance_id, runtime_generation, session_id, message_id,
    selected_turn_ids, rating, category, note, native_version, native_created_at, native_updated_at, turn_evidence, tool_evidence_digest,
    user_resolution, applied_case_id, case_link_kind, state, created_at, updated_at`
  async function use<T>(action: (db: Store) => Promise<T>): Promise<T> {
    return useStore(urlFile!, action)
  }
  async function lockFeedback(transaction: Store, id: string) {
    await assertWorkspace(transaction, workspace)
    const { rows: [row] } = await sql<FeedbackRow>`select ${columns}, case_inclusion from hep.feedback_records
      where workspace_id = ${workspace.id} and id = ${id} and deleted_at is null for update`.execute(transaction)
    return row
  }
  return {
    receive(input, trace) {
      return use(db => db.transaction().execute(async transaction => {
        await assertWorkspace(transaction, workspace)
        await sql`select pg_advisory_xact_lock(hashtextextended(${workspace.id + ':feedback:' + input.idempotency_key}, 0))`.execute(transaction)
        const { rows: [prior] } = await sql<FeedbackRow & { deleted_at: Date | null }>`select ${columns}, deleted_at from hep.feedback_records
          where workspace_id = ${workspace.id} and idempotency_key = ${input.idempotency_key}`.execute(transaction)
        if (prior) {
          const feedback = rowValue(prior)
          if (!prior.deleted_at && !equivalentInput(feedback, input)) conflictError()
          return { status: 'duplicate' as const, feedback }
        }
        const id = 'feedback-' + randomUUID()
        await sql`insert into hep.feedback_records (id, workspace_id, idempotency_key, agent_id, source_id, source_digest,
          instance_id, runtime_generation, session_id, message_id, selected_turn_ids, rating, category, note, native_version,
          native_created_at, native_updated_at, turn_evidence, tool_evidence_digest, user_resolution, trace_body, trace_sha256) values (${id}, ${workspace.id}, ${input.idempotency_key}, ${input.agent_id},
          ${input.source_id}, ${input.source_digest}, ${input.instance_id}, ${input.runtime_generation}, ${input.session_id},
          ${input.message_id}, ${JSON.stringify(input.selected_turn_ids)}::jsonb, ${input.rating}, ${input.category ?? null},
          ${input.note ?? null}, ${input.native_version}, ${input.native_created_at ?? null}, ${input.native_updated_at ?? null},
          ${input.turn_evidence ? JSON.stringify(input.turn_evidence) : null}::jsonb, ${input.tool_evidence_digest ?? null}, ${input.user_resolution ?? null},
          ${trace?.body ?? null}, ${trace?.sha256 ?? null})`.execute(transaction)
        const { rows: [created] } = await sql<FeedbackRow>`select ${columns} from hep.feedback_records
          where workspace_id = ${workspace.id} and id = ${id}`.execute(transaction)
        return { status: 'received' as const, feedback: rowValue(created) }
      }))
    },
    async trace(id) {
      return use(async db => {
        await assertWorkspace(db, workspace)
        const { rows: [row] } = await sql<FeedbackTraceArchive>`select trace_body as body, trace_sha256 as sha256
          from hep.feedback_records where workspace_id = ${workspace.id} and id = ${id} and deleted_at is null and trace_body is not null`.execute(db)
        return row
      })
    },
    get(id) {
      return use(async db => {
        await assertWorkspace(db, workspace)
        const { rows: [row] } = await sql<FeedbackRow>`select ${columns} from hep.feedback_records
          where workspace_id = ${workspace.id} and id = ${id} and deleted_at is null`.execute(db)
        return row ? rowValue(row) : undefined
      })
    },
    markPendingReview(id) {
      return use(async db => db.transaction().execute(async transaction => {
        await assertWorkspace(transaction, workspace)
        await sql`update hep.feedback_records set state = 'pending-review', updated_at = now()
          where workspace_id = ${workspace.id} and id = ${id} and deleted_at is null
            and (state = 'received' or (state = 'retryable' and turn_evidence is not null and turn_evidence <> '[]'::jsonb))`.execute(transaction)
        const { rows: [row] } = await sql<FeedbackRow>`select ${columns} from hep.feedback_records
          where workspace_id = ${workspace.id} and id = ${id} and deleted_at is null`.execute(transaction)
        return row ? rowValue(row) : undefined
      }))
    },
    reject(id) {
      return use(async db => {
        await assertWorkspace(db, workspace)
        const { rows: [row] } = await sql<FeedbackRow>`update hep.feedback_records set state = 'rejected', updated_at = now()
          where workspace_id = ${workspace.id} and id = ${id} and deleted_at is null
            and state in ('received', 'pending-review', 'retryable', 'rejected') and case_inclusion is null
          returning ${columns}`.execute(db)
        return row ? rowValue(row) : undefined
      })
    },
    remove(id, checkCase) {
      return use(db => db.transaction().execute(async transaction => {
        const row = await lockFeedback(transaction, id)
        if (!row) return 'missing'
        if (row.applied_case_id || row.state === 'accepted') return 'linked'
        if (row.case_inclusion) return 'in-flight'
        await checkCase(rowValue(row))
        // 保留防重身份与分页位置，清除用户填写的反馈和归档证据。
        await sql`update hep.feedback_records set deleted_at = now(), updated_at = now(), category = null, note = null,
          selected_turn_ids = '[]'::jsonb, turn_evidence = null, tool_evidence_digest = null, user_resolution = null,
          trace_body = null, trace_sha256 = null, case_draft = null
          where workspace_id = ${workspace.id} and id = ${id}`.execute(transaction)
        await appendAuditEvent(transaction, workspace.id, { actor: 'platform-owner', action: 'delete',
          objectKind: 'feedback', objectId: id, outcome: 'removed' })
        return 'deleted'
      }))
    },
    caseInclusion(id, agentId) {
      return use(async db => {
        await assertWorkspace(db, workspace)
        const { rows: [row] } = await sql<{ case_inclusion: FeedbackCaseInclusion | null }>`select case_inclusion from hep.feedback_records
          where workspace_id = ${workspace.id} and id = ${id} and agent_id = ${agentId}
            and state in ('pending-review', 'accepted') and deleted_at is null`.execute(db)
        return row?.case_inclusion ?? undefined
      })
    },
    applyCase(id, intent, apply) {
      const kind = intent.kind === 'created' ? null : intent.kind
      return use(db => db.connection().execute(async connection => {
        await assertWorkspace(connection, workspace)
        const { rows: [target] } = await sql<{ agent_id: string }>`select agent_id from hep.feedback_records
          where workspace_id = ${workspace.id} and id = ${id} and deleted_at is null`.execute(connection)
        if (!target) return undefined
        // 同一智能体的反馈纳入共用评测文件，按文件归属串行。文件操作在数据库事务以外执行。
        const key = `${workspace.id}:feedback-inclusion:${target.agent_id}`
        await sql`select pg_advisory_lock(hashtextextended(${key}, 0))`.execute(connection)
        try {
          const row = await connection.transaction().execute(transaction => lockFeedback(transaction, id))
          if (!row || row.state !== 'pending-review' && !(row.state === 'accepted' && row.applied_case_id === intent.caseId
            && (row.case_link_kind ?? null) === kind)) return undefined
          const stored = row.case_inclusion
          if (stored && (stored.caseId !== intent.caseId || stored.kind !== intent.kind
            || stored.previewSha256 !== intent.previewSha256 || stored.inputSha256 !== intent.inputSha256
            || intent.baseSha256 !== stored.baseSha256 && intent.baseSha256 !== stored.previewSha256)) return undefined
          let reserved = Boolean(stored) || row.state === 'accepted'
          const result = await apply(rowValue(row), async () => {
            if (!reserved) {
              const { rows } = await sql`update hep.feedback_records set case_inclusion = ${JSON.stringify(intent)}::jsonb, updated_at = now()
                where workspace_id = ${workspace.id} and id = ${id} and deleted_at is null
                  and state = 'pending-review' and case_inclusion is null returning id`.execute(connection)
              reserved = rows.length === 1
            }
            return reserved
          })
          if (result.ok && row.state === 'pending-review') {
            if (!reserved) return undefined
            const { rows } = await sql`update hep.feedback_records
              set state = 'accepted', applied_case_id = ${intent.caseId}, case_link_kind = ${kind}, updated_at = now()
              where workspace_id = ${workspace.id} and id = ${id} and deleted_at is null
                and state = 'pending-review' and case_inclusion is not null returning id`.execute(connection)
            if (rows.length !== 1) return undefined
          }
          return result
        } finally {
          await sql`select pg_advisory_unlock(hashtextextended(${key}, 0))`.execute(connection)
        }
      }))
    },
    list(filter = {}) {
      return use(async db => {
        await assertWorkspace(db, workspace)
        const { rows } = await sql<FeedbackRow>`select ${columns} from hep.feedback_records
          where workspace_id = ${workspace.id} and deleted_at is null
          ${filter.agent_id ? sql`and agent_id = ${filter.agent_id}` : sql``}
          ${filter.feedback_id ? sql`and id = ${filter.feedback_id}` : sql``}
          ${filter.case_id ? sql`and applied_case_id = ${filter.case_id}` : sql``}
          ${filter.case_association === 'linked' ? sql`and applied_case_id is not null`
            : filter.case_association === 'unlinked' ? sql`and applied_case_id is null` : sql``}
          ${filter.instance_id ? sql`and instance_id = ${filter.instance_id}` : sql``}
          ${filter.rating ? sql`and rating = ${filter.rating}` : sql``}
          ${filter.state === 'missing' ? sql`and state in ('received', 'pending-review')
            and (turn_evidence is null or turn_evidence = '[]'::jsonb)`
            : filter.state ? sql`and state = ${filter.state}` : sql``}
          ${filter.after ? sql`and (created_at, id) < (
            select created_at, id from hep.feedback_records where workspace_id = ${workspace.id} and id = ${filter.after}
          )` : sql``}
          order by created_at desc, id desc limit ${filter.limit ?? 100}`.execute(db)
        return rows.map(rowValue)
      })
    },
    instances(agentId) {
      return use(async db => {
        await assertWorkspace(db, workspace)
        const { rows } = await sql<{ instance_id: string }>`select distinct instance_id from hep.feedback_records
          where workspace_id = ${workspace.id} and agent_id = ${agentId} and deleted_at is null order by instance_id`.execute(db)
        return rows.map(row => row.instance_id)
      })
    },
    caseDraft(id) {
      return use(async db => {
        await assertWorkspace(db, workspace)
        const { rows: [row] } = await sql<{ case_draft: FeedbackCaseDraft | null }>`select case_draft from hep.feedback_records
          where workspace_id = ${workspace.id} and id = ${id} and deleted_at is null`.execute(db)
        return row?.case_draft ?? undefined
      })
    },
    saveCaseDraft(id, sourceDigest, draft) {
      return use(async db => {
        await assertWorkspace(db, workspace)
        const { rows } = await sql`update hep.feedback_records set case_draft = ${JSON.stringify(draft)}::jsonb
          where workspace_id = ${workspace.id} and id = ${id} and source_digest = ${sourceDigest} and deleted_at is null
            and state in ('received', 'pending-review') and turn_evidence <> '[]'::jsonb and case_inclusion is null
          returning id`.execute(db)
        return rows.length === 1
      })
    },
  }
}
