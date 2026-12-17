import { hostname } from 'node:os'
import { workspaceIdentity } from '@harness-engineering-platform/hep-context/workspace'
import { appendAuditEvent } from './audit.ts'
import { createStore, readDatabaseUrl, sql } from './postgres-store.ts'

type ReceiptContext = { dataRoot: string; scope: string; apply: boolean; candidates: unknown[] }
type Result = { removedBytes: number; failed: unknown[] }

export async function withPostgresGcReceipt<T extends Result>(file: string, context: ReceiptContext, id: string, execute: () => Promise<T>) {
  const db = createStore(readDatabaseUrl(file))
  const { scope, apply, candidates } = context
  const workspace = workspaceIdentity(context.dataRoot)
  const reserve = async () => {
    const owner = (await sql<{ root: string; host: string }>`select root, host from hep.workspaces where id = ${workspace.id}`.execute(db)).rows[0]
    if (owner && (owner.root !== workspace.root || owner.host !== hostname())) throw Error('数据库中的工作区归属与现场不一致')
    await sql`insert into hep.gc_runs (id, scope, dry_run, freed_bytes, items)
      values (${id}, ${scope}, ${!apply}, 0, ${JSON.stringify([{ status: 'started', candidates }])}::jsonb)`.execute(db)
  }
  const finish = (outcome: string, bytes: number, items: unknown[]) => db.transaction().execute(async transaction => {
    await sql`update hep.gc_runs set freed_bytes = ${bytes}, items = ${JSON.stringify(items)}::jsonb where id = ${id}`.execute(transaction)
    await appendAuditEvent(transaction, workspace.id, { actor: 'hep gc', action: 'gc', objectKind: 'workspace', objectId: workspace.id,
      outcome, requestId: id, detail: { scope, dry_run: !apply, freed_bytes: bytes } })
  })
  try {
    try { await reserve() } catch { throw Error('PostgreSQL 无法登记 GC 回执，资源保持原状') }
    let result: T
    try { result = await execute() } catch (error) {
      await finish('failed', 0, [{ status: 'failed', candidates }])
      throw error
    }
    await finish(result.failed.length ? 'partial' : 'success', result.removedBytes, [{ candidates, result }])
    return { ...result, audit: { kind: 'postgres', id } }
  } finally { await db.destroy() }
}
