import { createRequire } from 'node:module'
import { hostname } from 'node:os'
import { appendAuditEvent } from './audit.mts'
import { createStore, readDatabaseUrl } from './store.mts'

const { sql } = createRequire(new URL('../plugin/package.json', import.meta.url))('kysely') as typeof import('../plugin/node_modules/kysely/dist/index.js')

/** 校验安装身份，并在同一事务内更新数据根归属及审计。 */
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
