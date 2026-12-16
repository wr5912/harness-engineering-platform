import { createHash, randomUUID } from 'node:crypto'
import { workspaceIdentity } from '@harness-engineering-platform/hep-context/workspace'
import { databaseUrlFile, registeredWorkspaceScope, sql, withReadStore, type UseReadStore } from './postgres-store.ts'

type Row = { binding_text: string; binding_sha256: string; job_id: string; admitted_at: Date | null }
export interface TrainingRequestRepository {
  get(id: string): Promise<Row | undefined>
  prepare(id: string, binding: string): Promise<Row>
  admit(id: string, digest: string): Promise<boolean>
  freezeArtifact(id: string, name: string, receipt: Record<string, unknown>): Promise<void>
}
export function trainingRequestRepository(dataRoot: string, file = databaseUrlFile(), use: UseReadStore = withReadStore): TrainingRequestRepository {
  if (!file) throw Object.assign(new Error('训练任务需要已登记的 PostgreSQL 工作区。'), { code: 'postgres_unconfigured' })
  const scope = registeredWorkspaceScope(workspaceIdentity(dataRoot))
  const get = (id: string) => use(file, async db => (await sql<Row>`select binding_text, binding_sha256, job_id, admitted_at from hep.compute_training_requests
    where workspace_id in (${scope}) and request_id = ${id}`.execute(db)).rows[0])
  return {
    get,
    async prepare(id, binding) {
      const digest = createHash('sha256').update(binding).digest('hex')
      await use(file, db => sql`insert into hep.compute_training_requests(workspace_id, request_id, binding_text, binding_sha256, job_id)
        select id, ${id}, ${binding}, ${digest}, ${randomUUID()}::uuid from (${scope}) as workspace
        on conflict (workspace_id, request_id) do nothing`.execute(db))
      const row = await get(id)
      if (!row) throw new Error('TRAINING_WORKSPACE_NOT_REGISTERED')
      if (row.binding_text !== binding || row.binding_sha256 !== digest) throw new Error('TRAINING_REQUEST_INPUT_CONFLICT')
      return row
    },
    admit(id, digest) {
      return use(file, async db => {
        const claim = await sql`update hep.compute_training_requests set admitted_at=now() where workspace_id in (${scope})
          and request_id=${id} and binding_sha256=${digest} and admitted_at is null returning job_id`.execute(db)
        return claim.rows.length === 1
      })
    },
    async freezeArtifact(id, name, receipt) {
      await use(file, db => db.transaction().execute(async tx => {
        const body = JSON.stringify(receipt)
        await sql`insert into hep.compute_training_artifacts(workspace_id, request_id, name, receipt)
          select workspace_id, request_id, ${name}, ${body}::jsonb from hep.compute_training_requests
          where workspace_id in (${scope}) and request_id=${id} and job_id=${receipt.job_id}::uuid and admitted_at is not null
          on conflict (workspace_id, request_id, name) do nothing`.execute(tx)
        const match = await sql`select 1 from hep.compute_training_artifacts where workspace_id in (${scope})
          and request_id=${id} and name=${name} and receipt=${body}::jsonb`.execute(tx)
        if (!match.rows.length) throw new Error('TRAINING_ARTIFACT_CHANGED')
      }))
    },
  }
}
