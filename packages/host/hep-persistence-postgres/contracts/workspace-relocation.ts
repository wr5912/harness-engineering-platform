import { hostname } from 'node:os'
import { isAbsolute, join, relative } from 'node:path'
import { appendAuditEvent } from './audit.ts'
import { lockInstanceRoutes, type InstanceStore } from './instance-database.ts'
import { createStore, readDatabaseUrl, sql } from './postgres-store.ts'

function rebaseRegistrationPaths(json: string, from: string, to: string) {
  // jsonb 已校验输入。只替换字符串值，让旧登记中的大整数保留原精度。
  return json.replace(/"(?:[^"\\]|\\.)*"(?:\s*:)?/gsu, token => {
    if (token.endsWith(':')) return token
    const value = JSON.parse(token) as string
    if (value !== from && !value.startsWith(from + '/')) return token
    const path = relative(from, value)
    if (isAbsolute(path) || path === '..' || path.startsWith('../')) throw new Error('实例登记引用了超出原数据根的路径')
    return JSON.stringify(join(to, path))
  })
}

async function rebaseInstanceRegistrations(db: InstanceStore, id: string, from: string, to: string) {
  await lockInstanceRoutes(db, { id })
  const { rows } = await sql<{ id: string; payload: string }>`select id, payload::text as payload from hep.instances
    where workspace_id = ${id} and deleted_at is null for update`.execute(db)
  let updated = 0
  for (const row of rows) {
    const payload = rebaseRegistrationPaths(row.payload, from, to)
    if (payload !== row.payload) {
      await sql`update hep.instances set payload = ${payload}::jsonb, updated_at = now() where id = ${row.id}
        and workspace_id = ${id} and deleted_at is null`.execute(db)
      updated++
    }
  }
  return updated
}

export async function relocatePostgresWorkspace(urlFile: string, id: string, from: string, to: string, apply = false,
  { allowUnregistered = false, rewriteInstances = false }: { allowUnregistered?: boolean; rewriteInstances?: boolean } = {}) {
  const db = createStore(readDatabaseUrl(urlFile))
  try {
    return await db.transaction().execute(async transaction => {
      type WorkspaceOwner = { root: string; host: string }
      const lookup = sql<WorkspaceOwner>`select root, host from hep.workspaces where id = ${id}`
      const { rows: [owner] } = await (apply ? sql<WorkspaceOwner>`${lookup} for update` : lookup).execute(transaction)
      if (!owner && allowUnregistered) return false
      if (!owner || owner.host !== hostname() || ![from, to].includes(owner.root)) {
        throw new Error('PostgreSQL 工作区登记与迁移源、目标或当前主机不一致')
      }
      if (!apply) return true
      const rewritten = rewriteInstances && from !== to ? await rebaseInstanceRegistrations(transaction, id, from, to) : 0
      if (owner.root === to && !rewritten) return true
      if (owner.root !== to) await sql`update hep.workspaces set root = ${to} where id = ${id}`.execute(transaction)
      await appendAuditEvent(transaction, id, { actor: 'local-operator', action: 'relocate', objectKind: 'postgres-workspace',
        objectId: id, outcome: 'succeeded', detail: { from, to, rewritten_instances: rewritten } })
      return true
    })
  } finally { await db.destroy() }
}
