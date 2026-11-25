import { createRequire } from 'node:module'
import { hostname } from 'node:os'
import { randomUUID } from 'node:crypto'
import { programRoot, workspaceIdentity } from '../plugin/src/workspace.ts'
import { evaluationDatabase } from './evaluation-registration.mts'
import { createStore, readDatabaseUrl } from './store.mts'

const { sql } = createRequire(new URL('../plugin/package.json', import.meta.url))('kysely') as typeof import('../plugin/node_modules/kysely/dist/index.js')
type Store = ReturnType<typeof createStore>
type Workspace = ReturnType<typeof workspaceIdentity>

export type FeedbackState = 'received' | 'pending-review' | 'accepted' | 'rejected' | 'retryable'
export type FeedbackRating = 'positive' | 'negative'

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
}

export interface FeedbackRecord extends FeedbackRecordInput {
  id: string
  state: FeedbackState
  created_at: string
  updated_at: string
}

export interface FeedbackListFilter {
  agent_id?: string
  instance_id?: string
  state?: FeedbackState
}

export type FeedbackReceiveResult = { status: 'received' | 'duplicate'; feedback: FeedbackRecord }
export interface FeedbackStore {
  receive(input: FeedbackRecordInput): Promise<FeedbackReceiveResult>
  get(id: string): Promise<FeedbackRecord | undefined>
  list(filter?: FeedbackListFilter): Promise<FeedbackRecord[]>
  markPendingReview(id: string): Promise<FeedbackRecord | undefined>
}

type FeedbackRow = Omit<FeedbackRecord, 'selected_turn_ids' | 'created_at' | 'updated_at'> & {
  selected_turn_ids: unknown
  created_at: Date
  updated_at: Date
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
    state: row.state,
    created_at: row.created_at.toISOString(),
    updated_at: row.updated_at.toISOString(),
  }
}

function equivalentInput(record: FeedbackRecord, input: FeedbackRecordInput): boolean {
  const fields: (keyof FeedbackRecordInput)[] = ['idempotency_key', 'agent_id', 'source_id', 'source_digest', 'instance_id',
    'runtime_generation', 'session_id', 'message_id', 'selected_turn_ids', 'rating', 'category', 'note', 'native_version',
    'native_created_at', 'native_updated_at']
  return fields.every(field => JSON.stringify(record[field]) === JSON.stringify(input[field]))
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

/** 反馈只进入结构化事实表，永远不改写业务仓中的 evaluation.md。 */
export function createFeedbackStore(dataRoot: string, urlFile = evaluationDatabase(programRoot())): FeedbackStore | undefined {
  if (!urlFile) return undefined
  const workspace = workspaceIdentity(dataRoot)
  async function use<T>(action: (db: Store) => Promise<T>): Promise<T> {
    const db = createStore(readDatabaseUrl(urlFile!))
    try { return await action(db) } finally { await db.destroy() }
  }
  return {
    receive(input) {
      return use(db => db.transaction().execute(async transaction => {
        await assertWorkspace(transaction, workspace)
        await sql`select pg_advisory_xact_lock(hashtextextended(${workspace.id + ':feedback:' + input.idempotency_key}, 0))`.execute(transaction)
        const { rows: [prior] } = await sql<FeedbackRow>`select id, idempotency_key, agent_id, source_id, source_digest, instance_id,
          runtime_generation, session_id, message_id, selected_turn_ids, rating, category, note, native_version,
          native_created_at, native_updated_at, state, created_at, updated_at from hep.feedback_records
          where workspace_id = ${workspace.id} and idempotency_key = ${input.idempotency_key}`.execute(transaction)
        if (prior) {
          const feedback = rowValue(prior)
          if (!equivalentInput(feedback, input)) conflictError()
          return { status: 'duplicate' as const, feedback }
        }
        const id = 'feedback-' + randomUUID()
        await sql`insert into hep.feedback_records (id, workspace_id, idempotency_key, agent_id, source_id, source_digest,
          instance_id, runtime_generation, session_id, message_id, selected_turn_ids, rating, category, note, native_version,
          native_created_at, native_updated_at) values (${id}, ${workspace.id}, ${input.idempotency_key}, ${input.agent_id},
          ${input.source_id}, ${input.source_digest}, ${input.instance_id}, ${input.runtime_generation}, ${input.session_id},
          ${input.message_id}, ${JSON.stringify(input.selected_turn_ids)}::jsonb, ${input.rating}, ${input.category ?? null},
          ${input.note ?? null}, ${input.native_version}, ${input.native_created_at ?? null}, ${input.native_updated_at ?? null})`.execute(transaction)
        const { rows: [created] } = await sql<FeedbackRow>`select id, idempotency_key, agent_id, source_id, source_digest, instance_id,
          runtime_generation, session_id, message_id, selected_turn_ids, rating, category, note, native_version,
          native_created_at, native_updated_at, state, created_at, updated_at from hep.feedback_records
          where workspace_id = ${workspace.id} and id = ${id}`.execute(transaction)
        return { status: 'received' as const, feedback: rowValue(created) }
      }))
    },
    get(id) {
      return use(async db => {
        await assertWorkspace(db, workspace)
        const { rows: [row] } = await sql<FeedbackRow>`select id, idempotency_key, agent_id, source_id, source_digest, instance_id,
          runtime_generation, session_id, message_id, selected_turn_ids, rating, category, note, native_version,
          native_created_at, native_updated_at, state, created_at, updated_at from hep.feedback_records
          where workspace_id = ${workspace.id} and id = ${id}`.execute(db)
        return row ? rowValue(row) : undefined
      })
    },
    markPendingReview(id) {
      return use(async db => db.transaction().execute(async transaction => {
        await assertWorkspace(transaction, workspace)
        await sql`update hep.feedback_records set state = 'pending-review', updated_at = now()
          where workspace_id = ${workspace.id} and id = ${id} and state = 'received'`.execute(transaction)
        const { rows: [row] } = await sql<FeedbackRow>`select id, idempotency_key, agent_id, source_id, source_digest, instance_id,
          runtime_generation, session_id, message_id, selected_turn_ids, rating, category, note, native_version,
          native_created_at, native_updated_at, state, created_at, updated_at from hep.feedback_records
          where workspace_id = ${workspace.id} and id = ${id}`.execute(transaction)
        return row ? rowValue(row) : undefined
      }))
    },
    list(filter = {}) {
      return use(async db => {
        await assertWorkspace(db, workspace)
        const { rows } = await sql<FeedbackRow>`select id, idempotency_key, agent_id, source_id, source_digest, instance_id,
          runtime_generation, session_id, message_id, selected_turn_ids, rating, category, note, native_version,
          native_created_at, native_updated_at, state, created_at, updated_at from hep.feedback_records
          where workspace_id = ${workspace.id}
          ${filter.agent_id ? sql`and agent_id = ${filter.agent_id}` : sql``}
          ${filter.instance_id ? sql`and instance_id = ${filter.instance_id}` : sql``}
          ${filter.state ? sql`and state = ${filter.state}` : sql``}
          order by created_at desc, id desc`.execute(db)
        return rows.map(rowValue)
      })
    },
  }
}
