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
  }
}
