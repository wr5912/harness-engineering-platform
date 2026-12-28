import { createHash } from 'node:crypto'
import { workspaceIdentity } from '@harness-engineering-platform/hep-context/workspace'
import type { UseReadStore } from './postgres-store.ts'
import type { PostgresStore } from './raw-store.ts'

export type EngineeringRecord = { operation_id: string; plan_text: string; plan_sha256: string; applying_at: Date | null; applied_at: Date | null }
type EngineeringStore = Pick<PostgresStore, 'sql' | 'registeredWorkspaceScope'>

export function engineeringRepository(dataRoot: string, file: string | undefined, use: UseReadStore, { sql, registeredWorkspaceScope }: EngineeringStore) {
  if (!file) throw Object.assign(new Error('工程操作需要已登记的 PostgreSQL 工作区。'), { code: 'postgres_unconfigured' })
  const scope = registeredWorkspaceScope(workspaceIdentity(dataRoot))
  async function read(id: string) {
    return use(file!, async db => (await sql<EngineeringRecord>`select operation_id, plan_text, plan_sha256, applying_at, applied_at from hep.engineering_operations
      where workspace_id in (${scope}) and operation_id=${id}`.execute(db)).rows[0])
  }
  return {
    read,
    async prepare(id: string, plan: string) {
      const hash = createHash('sha256').update(plan).digest('hex')
      await use(file, db => sql`insert into hep.engineering_operations(workspace_id, operation_id, plan_text, plan_sha256)
        select id, ${id}, ${plan}, ${hash} from (${scope}) as workspace on conflict(workspace_id,operation_id) do nothing`.execute(db))
      const row = await read(id)
      if (!row) throw new Error('ENGINEERING_WORKSPACE_NOT_REGISTERED')
      if (row.plan_text !== plan || row.plan_sha256 !== hash) throw new Error('ENGINEERING_REQUEST_INPUT_CONFLICT')
      return row
    },
    async mark(id: string, hash: string, phase: 'applying' | 'applied') {
      const column = phase === 'applying' ? sql`applying_at` : sql`applied_at`
      const admitted = phase === 'applied' ? sql`and applying_at is not null` : sql``
      const result = await use(file, db => sql`update hep.engineering_operations set ${column}=coalesce(${column},now()) where workspace_id in (${scope})
        and operation_id=${id} and plan_sha256=${hash} ${admitted} returning operation_id`.execute(db))
      if (!result.rows.length) throw new Error('ENGINEERING_OPERATION_CHANGED')
    },
  }
}
export type EngineeringRepository = ReturnType<typeof engineeringRepository>

export async function openEngineeringRepository(programRoot: string, dataRoot: string): Promise<EngineeringRepository> {
  const store = await import('@harness-engineering-platform/hep-persistence-postgres/postgres-store')
  return engineeringRepository(dataRoot, store.databaseUrlFile(programRoot), store.withReadStore, store)
}
