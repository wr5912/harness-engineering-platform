import { hostname } from 'node:os'
import { workspaceIdentity } from '@harness-engineering-platform/hep-context/workspace'
import { sql, withReadStore, type createStore, type UseReadStore } from './postgres-store.ts'

type Store = ReturnType<typeof createStore>
type Workspace = ReturnType<typeof workspaceIdentity>
type Json = Record<string, unknown>
export type EvaluationRunRow = { run_key: string; agent_id: string; status: string; harness_commit: string | null;
  started_at: Date | null; finished_at: Date | null; pinned: boolean; manifest: Json; dataset_ref: Json; summary: Json }
export type EvaluationImportReceipt = { source_digest: string; row_count: number; activated_at: Date | null }
export type RecentEvaluationRun = { id: string; agent_id: string; experiment_id: string; status: string | null;
  created_at: string | null; finished_at: string | null; effective_verdict: string | null }

export function evaluationKey(workspace: Workspace, name: string): string {
  return workspace.id + ':' + name
}

export async function assertEvaluationOwner(db: Store, workspace: Workspace) {
  const { rows: [actual] } = await sql<{ root: string; host: string }>`select root, host from hep.workspaces where id = ${workspace.id}`.execute(db)
  if (actual?.root !== workspace.root || actual.host !== hostname()) throw new Error('评测数据工作区与 PostgreSQL 归属不一致')
}

export async function evaluationImportReceipt(db: Store, workspace: Workspace) {
  return (await sql<EvaluationImportReceipt>`select source_digest, row_count, activated_at from hep.domain_imports
    where workspace_id = ${workspace.id} and domain = 'evaluation'`.execute(db)).rows[0]
}

export async function assertEvaluationActive(db: Store, workspace: Workspace) {
  await assertEvaluationOwner(db, workspace)
  if (!(await evaluationImportReceipt(db, workspace))?.activated_at) throw new Error('评测数据库尚未完成迁移和对账')
}

export async function selectedEvaluationRuns(db: Store, workspace: Workspace) {
  return (await sql<EvaluationRunRow>`select run_key, agent_id, status, harness_commit, started_at, finished_at, pinned, manifest, dataset_ref, summary
    from hep.runs where workspace_id = ${workspace.id} order by run_key`.execute(db)).rows
}

export async function evaluationInventory(dataRoot: string, file: string) {
  const workspace = workspaceIdentity(dataRoot)
  return withReadStore(file, async db => {
    await assertEvaluationActive(db, workspace)
    return (await selectedEvaluationRuns(db, workspace)).map(run => ({ id: run.run_key, experiment_id: String(run.manifest.source_id),
      path: 'evolution/runs/' + run.run_key }))
  })
}

export async function recentEvaluationRuns(dataRoot: string, file: string, agents: string[], limit: number, read: UseReadStore = withReadStore) {
  const workspace = workspaceIdentity(dataRoot)
  return read(file, async db => {
    await assertEvaluationActive(db, workspace)
    return (await sql<RecentEvaluationRun>`select run_key as id, agent_id, manifest->>'source_id' as experiment_id, status,
    manifest->>'created_at' as created_at, manifest->>'finished_at' as finished_at,
    case when status = 'completed' then coalesce(summary->>'effective_verdict',
      summary->>'machine_overall_verdict', summary->>'overall_verdict') end as effective_verdict
    from hep.runs where workspace_id = ${workspace.id} and agent_id = any(${agents}::text[])
    order by coalesce(manifest->>'created_at', '') collate "C" desc, array_position(${agents}::text[], agent_id),
      (manifest->>'source_id') collate "C", run_key collate "C" limit ${limit}`.execute(db)).rows
  })
}
