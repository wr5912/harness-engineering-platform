import { createHash } from 'node:crypto'
import { createRequire } from 'node:module'
import { hostname } from 'node:os'
import { workspaceIdentity } from '../plugin/src/workspace.ts'
import { withReadStore, type UseReadStore } from './read-pool.mts'
import { databaseUrlFile } from './store.mts'

const { sql } = createRequire(new URL('../plugin/package.json', import.meta.url))('kysely') as typeof import('../plugin/node_modules/kysely/dist/index.js')
export type EngineeringRecord = { operation_id: string; plan_text: string; plan_sha256: string; applying_at: Date | null; applied_at: Date | null }
export function engineeringRepository(dataRoot: string, file = databaseUrlFile(), use: UseReadStore = withReadStore) {
  if (!file) throw Object.assign(new Error('工程操作需要已登记的 PostgreSQL 工作区。'), { code: 'postgres_unconfigured' })
  const workspace = workspaceIdentity(dataRoot)
  const scope = sql`select id from hep.workspaces where id=${workspace.id} and root=${workspace.root} and host=${hostname()}`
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
