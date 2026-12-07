import { createHash } from 'node:crypto'
import { readFileSync, readdirSync, statSync } from 'node:fs'
import { createRequire } from 'node:module'
import { isAbsolute } from 'node:path'
import { hostname } from 'node:os'
import { loadEnvironment } from '../env/config.mts'
import { defaultProgramRoot } from '../paths.mts'

const require = createRequire(new URL('../plugin/package.json', import.meta.url))
const { Kysely, PostgresDialect, sql } = require('kysely') as typeof import('../plugin/node_modules/kysely/dist/index.js')
const { Migrator } = require('kysely/migration') as typeof import('../plugin/node_modules/kysely/dist/migration/index.js')
const { Pool } = require('pg')
const migrationsDir = new URL('./migrations/', import.meta.url)

export type StoreStatus = {
  state: 'unconfigured' | 'unreachable' | 'schema_mismatch' | 'ready'
  expected: string[]
  applied?: string[]
}

type Revision = { name: string; sha256: string }
type Store = InstanceType<typeof Kysely>

export function databaseUrlFile(root = defaultProgramRoot()): string | undefined {
  const value = loadEnvironment({ root }).HEP_DATABASE_URL_FILE.value
  return typeof value === 'string' && value ? value : undefined
}

export { sql }

/** 将领域查询限定到当前主机上登记的工作区标识和根目录。 */
export function registeredWorkspaceScope(workspace: { id: string; root: string }) {
  return sql`select id from hep.workspaces where id = ${workspace.id} and root = ${workspace.root} and host = ${hostname()}`
}

export function readDatabaseUrl(file: string): string {
  if (!isAbsolute(file)) throw new Error('数据库凭据文件必须指定绝对路径')
  try {
    const stat = statSync(file)
    if (!stat.isFile() || stat.mode & 0o077) throw new Error()
    const value = readFileSync(file, 'utf8').trim()
    const url = new URL(value)
    if (!['postgres:', 'postgresql:'].includes(url.protocol) || url.hash || url.pathname.length < 2
      || (!url.hostname && !url.searchParams.get('host'))) throw new Error()
    return value
  } catch {
    throw new Error('数据库凭据须为权限 0600 的 PostgreSQL 连接文件')
  }
}

export function createStore(connectionString: string, reusable = false): Store {
  const pool = new Pool({
    connectionString, max: 4, connectionTimeoutMillis: reusable ? 4000 : 2000, idleTimeoutMillis: 10000,
    allowExitOnIdle: reusable,
    statement_timeout: 30000, application_name: 'hep',
  })
  // 业务代码可能在已借出的连接上等待文件操作。此时 pg 会单独发出 error，
  // 随后的查询仍会被拒绝，pg-pool 在归还时淘汰已断开的连接。
  pool.on('connect', (client: NodeJS.EventEmitter) => client.on('error', () => {}))
  pool.on('error', () => { /* 已断开的空闲连接由 pg 淘汰，下一次操作重新连接。 */ })
  return new Kysely({ dialect: new PostgresDialect({ pool }) })
}

function migrations() {
  return readdirSync(migrationsDir).filter(file => /^\d{4}_[a-z0-9_]+\.sql$/.test(file)).sort().map(file => {
    const source = readFileSync(new URL(file, migrationsDir), 'utf8')
    return { name: file.slice(0, -4), source, sha256: createHash('sha256').update(source).digest('hex') }
  })
}

async function installedRevisions(db: Store): Promise<Revision[]> {
  const exists = await sql<{ table: string | null }>`select to_regclass('hep.schema_revisions') as "table"`.execute(db)
  if (!exists.rows[0]?.table) return []
  return (await sql<Revision>`select name, sha256 from hep.schema_revisions order by name`.execute(db)).rows
}

export async function inspectStoreSchema(db: Store, expected = migrations()): Promise<StoreStatus> {
  const actual = await installedRevisions(db)
  const ready = actual.length === expected.length && actual.every((item, i) => item.name === expected[i].name && item.sha256 === expected[i].sha256)
  return { state: ready ? 'ready' : 'schema_mismatch', expected: expected.map(item => item.name), applied: actual.map(item => item.name) }
}

export function createStoreSchemaInspector() {
  const expected = migrations()
  return (db: Store) => inspectStoreSchema(db, expected)
}

export async function inspectStore(file = databaseUrlFile()): Promise<StoreStatus> {
  const expected = migrations()
  const names = expected.map(item => item.name)
  if (!file) return { state: 'unconfigured', expected: names }
  const db = createStore(readDatabaseUrl(file))
  try {
    return await inspectStoreSchema(db, expected)
  } catch {
    return { state: 'unreachable', expected: names }
  } finally {
    await db.destroy()
  }
}

export async function migrateStore(file: string): Promise<string[]> {
  const db = createStore(readDatabaseUrl(file))
  try {
    const expected = migrations()
    const previous = await installedRevisions(db)
    if (!previous.every((item, i) => item.name === expected[i]?.name && item.sha256 === expected[i].sha256)) {
      throw new Error('数据库已应用的迁移顺序或校验和与程序不一致')
    }
    const provider = {
      getMigrations: async () => Object.fromEntries(expected.map(item => [item.name, {
        up: async (migrationDb: Store) => {
          await sql.raw(item.source).execute(migrationDb)
          await sql`insert into hep.schema_revisions (name, sha256) values (${item.name}, ${item.sha256})`.execute(migrationDb)
        },
      }])),
    }
    const migrator = new Migrator({ db, provider, migrationTableSchema: 'hep' })
    const result = await migrator.migrateToLatest()
    if (result.error) throw new Error('数据库迁移失败，请核对数据库连通性、迁移角色和 schema', { cause: result.error })
    const actual = await installedRevisions(db)
    if (actual.length !== expected.length || !actual.every((item, i) => item.name === expected[i].name && item.sha256 === expected[i].sha256)) {
      throw new Error('数据库迁移结果与程序校验和不一致')
    }
    return result.results?.map(item => item.migrationName) ?? []
  } finally {
    await db.destroy()
  }
}
