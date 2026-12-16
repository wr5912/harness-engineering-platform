import { hostname } from 'node:os'
import { appendAuditEvent } from './audit.ts'
import { createStore, readDatabaseUrl, sql } from './postgres-store.ts'

export async function relocatePostgresWorkspace(urlFile: string, id: string, from: string, to: string, apply = false) {
  const db = createStore(readDatabaseUrl(urlFile))
  try {
    return await db.transaction().execute(async transaction => {
      const { rows: [owner] } = await sql<{ root: string; host: string }>`select root, host from hep.workspaces
        where id = ${id} for update`.execute(transaction)
      if (!owner || owner.host !== hostname() || ![from, to].includes(owner.root)) {
        throw new Error('PostgreSQL 工作区登记与迁移源、目标或当前主机不一致')
      }
      if (!apply || owner.root === to) return
      await sql`update hep.workspaces set root = ${to} where id = ${id}`.execute(transaction)
      await appendAuditEvent(transaction, id, { actor: 'local-operator', action: 'relocate', objectKind: 'postgres-workspace',
        objectId: id, outcome: 'succeeded', detail: { from, to } })
    })
  } finally { await db.destroy() }
}
