import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, realpathSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { hostname } from 'node:os'
import { dirname, join } from 'node:path'
import { workspaceLocalPath } from '../paths.mts'
import { workspaceIdentity } from '../plugin/src/workspace.ts'
import { appendAuditEvent } from './audit.mts'
import { createStore, databaseUrlFile, readDatabaseUrl } from './store.mts'

const require = createRequire(new URL('../plugin/package.json', import.meta.url))
const { sql } = require('kysely') as typeof import('../plugin/node_modules/kysely/dist/index.js')
type Audit = { programRoot: string; dataRoot: string; scope: string; apply: boolean; candidates: unknown[] }
type Result = { removedBytes: number; failed: unknown[] }

function localReceipt(dataRoot: string, id: string) {
  const directory = workspaceLocalPath(dataRoot, 'gc-runs')
  for (const path of [dirname(directory), directory]) {
    if (existsSync(path) && realpathSync(path) !== path) throw Error('GC 回执路径须为当前数据根下的实体目录')
  }
  mkdirSync(directory, { recursive: true, mode: 0o700 })
  return join(directory, id + '.jsonl')
}

async function postgresReceipt<T extends Result>(file: string, context: Audit, id: string, execute: () => Promise<T>) {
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

/** 清理前持久化选择记录，后续补记实际结果。 */
export async function withGcAudit<T extends Result>(context: Audit, execute: () => Promise<T>) {
  const id = randomUUID()
  const file = databaseUrlFile(context.programRoot)
  if (file) return postgresReceipt(file, context, id, execute)
  const path = localReceipt(context.dataRoot, id)
  const record = (value: unknown, flag: 'a' | 'wx') => writeFileSync(path, JSON.stringify(value) + '\n', { mode: 0o600, flag })
  record({ id, at: new Date().toISOString(), scope: context.scope, dry_run: !context.apply, candidates: context.candidates }, 'wx')
  try {
    const result = await execute()
    record(result, 'a')
    return { ...result, audit: { kind: 'file', id, path } }
  } catch (error) {
    record({ status: 'failed' }, 'a')
    throw error
  }
}
