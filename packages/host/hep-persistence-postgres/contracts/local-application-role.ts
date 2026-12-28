import { createStore, readDatabaseUrl, sql } from './postgres-store.ts'

export async function ensureLocalPostgresApplicationRole(adminUrlFile: string, password: string): Promise<void> {
  if (typeof password !== 'string' || !/^[a-f0-9]{64}$/.test(password)) throw new Error('PostgreSQL 私有凭据文件格式无效')
  const db = createStore(readDatabaseUrl(adminUrlFile))
  try {
    const existing = await sql`select 1 from pg_roles where rolname = 'hep_runtime'`.execute(db)
    if (!existing.rows.length) await sql.raw("CREATE ROLE hep_runtime LOGIN PASSWORD '" + password + "'").execute(db)
    await sql`grant hep_app to hep_runtime`.execute(db)
  } finally {
    await db.destroy()
  }
}
