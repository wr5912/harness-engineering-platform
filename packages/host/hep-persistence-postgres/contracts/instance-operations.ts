import { createHash } from 'node:crypto'
import { workspaceIdentity } from '@harness-engineering-platform/hep-context/workspace'
import type { assertInstanceAuthority } from './instance-database.ts'
import type { UseReadStore } from './postgres-store.ts'
import type { PostgresStore } from './raw-store.ts'

export type InstanceOperation = 'create' | 'start' | 'stop' | 'restart' | 'reload' | 'delete'

export interface InstanceActionReceipt {
  operation_id?: string
  name: string
  operation: InstanceOperation | string
  ok: boolean
  status?: 'success' | 'failed' | 'unknown' | 'not_dispatched'
  value?: unknown
  error?: { code: string, message: string, details?: unknown }
  requested_source_id?: string
  access_url?: string
}

type OperationStore = Pick<PostgresStore, 'sql'>
  & { assertInstanceAuthority: typeof assertInstanceAuthority }

export type InstanceOperationRecord = {
  operation_id: string; workspace_id: string; name: string; operation: InstanceOperation
  state: 'queued' | 'running' | 'responded' | 'unknown'; created_at: string; updated_at: string
  result?: InstanceActionReceipt; message?: string
}
export type StoredInstanceOperation = InstanceOperationRecord & { request_sha256: string }
type OperationRow = Omit<StoredInstanceOperation, 'created_at' | 'updated_at' | 'message' | 'result'> & {
  created_at: Date; updated_at: Date; message: string | null; result: InstanceActionReceipt | null
}
type RequestKey = Pick<StoredInstanceOperation, 'operation_id' | 'name' | 'operation' | 'request_sha256'>
export type OperationOutcome = { state: 'responded'; result: InstanceActionReceipt } | { state: 'unknown'; message: string }
export interface InstanceOperationRepository {
  read(id: string): Promise<StoredInstanceOperation | undefined>
  accept(request: RequestKey): Promise<{ accepted: boolean; record: StoredInstanceOperation }>
  claim(id: string, attempt: string): Promise<boolean>
  finish(id: string, attempt: string, outcome: OperationOutcome): Promise<boolean>
  adopt(history: readonly StoredInstanceOperation[]): Promise<void>
}

function record({ created_at, updated_at, message, result, ...identity }: OperationRow): StoredInstanceOperation {
  return { ...identity, created_at: created_at.toISOString(), updated_at: updated_at.toISOString(),
    ...(message === null ? {} : { message }), ...(result === null ? {} : { result }) }
}

export function instanceOperationRepository(dataRoot: string, file: string, use: UseReadStore,
  { sql, assertInstanceAuthority }: OperationStore): InstanceOperationRepository {
  const columns = sql`operation_id, workspace_id, name, operation, request_sha256, state, created_at, updated_at, result, message`
  const workspace = workspaceIdentity(dataRoot)
  const database = <T,>(operation: (db: ReturnType<PostgresStore['createStore']>) => Promise<T>) => use(file, async db => {
    await assertInstanceAuthority(db, workspace)
    return operation(db)
  })
  const byId = (id: string) => sql<OperationRow>`select ${columns} from hep.instance_operations
    where workspace_id = ${workspace.id} and operation_id = ${id}::uuid`
  return {
    read: id => database(async db => {
      const row = (await byId(id).execute(db)).rows[0]
      return row && record(row)
    }),
    accept: request => database(db => db.transaction().execute(async transaction => {
      const { operation_id, name, operation, request_sha256 } = request
      const inserted = (await sql<OperationRow>`insert into hep.instance_operations
        (workspace_id, operation_id, name, operation, request_sha256, state)
        values (${workspace.id}, ${operation_id}::uuid, ${name}, ${operation}, ${request_sha256}, 'queued')
        on conflict (workspace_id, operation_id) do nothing returning ${columns}`.execute(transaction)).rows[0]
      const row = inserted ?? (await byId(operation_id).execute(transaction)).rows[0]
      if (!row) throw new Error('未能回读实例操作的受理记录')
      return { accepted: !!inserted, record: record(row) }
    })),
    claim: (id, attempt) => database(async db => (await sql`update hep.instance_operations
      set state = 'running', attempt_id = ${attempt}::uuid, updated_at = now()
      where workspace_id = ${workspace.id} and operation_id = ${id}::uuid and state = 'queued' and attempt_id is null
      returning operation_id`.execute(db)).rows.length === 1),
    finish: (id, attempt, outcome) => database(async db => (await sql`update hep.instance_operations
      set state = ${outcome.state}, result = ${outcome.state === 'responded' ? JSON.stringify(outcome.result) : null}::jsonb,
        message = ${outcome.state === 'unknown' ? outcome.message : null}, updated_at = now()
      where workspace_id = ${workspace.id} and operation_id = ${id}::uuid and state = 'running' and attempt_id = ${attempt}::uuid
      returning operation_id`.execute(db)).rows.length === 1),
    async adopt(history) {
      if (history.some(row => row.workspace_id !== workspace.id || !['responded', 'unknown'].includes(row.state))) {
        throw new Error('历史操作回执的工作区或状态不适合切换')
      }
      const serialized = JSON.stringify(history)
      const legacy_sha256 = createHash('sha256').update(serialized).digest('hex')
      const conflict = () => Object.assign(new Error('实例操作回执的旧来源已变化或与同 ID 的 PostgreSQL 记录冲突'), { code: 'operation_cutover_conflict' })
      await database(db => db.transaction().execute(async transaction => {
        const inserted = (await sql`insert into hep.instance_operation_cutovers (workspace_id, legacy_sha256)
          values (${workspace.id}, ${legacy_sha256}) on conflict (workspace_id) do nothing returning workspace_id`.execute(transaction)).rows.length
        if (!inserted) {
          if (!history.length) return
          const current = (await sql<{ legacy_sha256: string }>`select legacy_sha256 from hep.instance_operation_cutovers
            where workspace_id = ${workspace.id}`.execute(transaction)).rows[0]
          if (current?.legacy_sha256 !== legacy_sha256) throw conflict()
          return
        }
        if (!history.length) return
        const incoming = sql`jsonb_to_recordset(${serialized}::jsonb) as legacy(operation_id uuid,
          name text, operation text, request_sha256 text, state text, created_at timestamptz, updated_at timestamptz, result jsonb, message text)`
        await sql`insert into hep.instance_operations
          (workspace_id, operation_id, name, operation, request_sha256, state, created_at, updated_at, result, message)
          select ${workspace.id}, legacy.* from ${incoming} on conflict (workspace_id, operation_id) do nothing`.execute(transaction)
        const conflicts = await sql`select legacy.operation_id from ${incoming} left join hep.instance_operations saved
          on saved.workspace_id = ${workspace.id} and saved.operation_id = legacy.operation_id
          where (saved.name, saved.operation, saved.request_sha256, saved.state, saved.created_at, saved.updated_at, saved.result, saved.message)
            is distinct from (legacy.name, legacy.operation, legacy.request_sha256, legacy.state, legacy.created_at, legacy.updated_at, legacy.result, legacy.message)
          limit 1`.execute(transaction)
        if (conflicts.rows.length) throw conflict()
      }))
    },
  }
}
