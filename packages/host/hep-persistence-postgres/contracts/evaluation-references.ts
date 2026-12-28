import { hostname } from 'node:os'
import { workspaceIdentity } from '@harness-engineering-platform/hep-context/workspace'
import { evaluationDatabase } from './evaluation-registration.ts'
import { createStore, readDatabaseUrl, sql } from './postgres-store.ts'

export async function postgresRunReferences(programRoot: string, dataRoot: string) {
  const urlFile = evaluationDatabase(programRoot)
  if (!urlFile) return []
  const workspace = workspaceIdentity(dataRoot)
  const db = createStore(readDatabaseUrl(urlFile))
  try {
    const active = (await sql`select workspace.id from hep.workspaces workspace
      join hep.domain_imports imports on imports.workspace_id = workspace.id and imports.domain = 'evaluation'
      where workspace.id = ${workspace.id} and workspace.root = ${workspace.root} and workspace.host = ${hostname()}
        and imports.activated_at is not null`.execute(db)).rows.length > 0
    if (!active) throw Error('无法核对已激活的 PostgreSQL Run 引用')
    const result = await sql<{ value: unknown }>`select jsonb_build_object('manifest', manifest, 'dataset', dataset_ref, 'summary', summary) as value
      from hep.runs where workspace_id = ${workspace.id}
      union all select to_jsonb(artifact.rel_path) from hep.evaluation_run_files file
        join hep.runs run on run.id = file.run_id and run.workspace_id = ${workspace.id}
        join hep.artifacts artifact on artifact.id = file.artifact_id`.execute(db)
    return result.rows.map(row => JSON.stringify(row.value))
  } finally { await db.destroy() }
}
