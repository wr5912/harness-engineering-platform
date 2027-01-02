import { createHash } from 'node:crypto'
import { readFileSync, readdirSync } from 'node:fs'
import { createRequire } from 'node:module'
import { hostname } from 'node:os'
import { loadEnvironment } from '@harness-engineering-platform/hep-context/environment'
import { defaultProgramRoot } from '@harness-engineering-platform/hep-context/paths'
import { readDatabaseUrl } from './postgres-credentials.ts'

const require = createRequire(import.meta.url)
const { Kysely, PostgresDialect, sql } = require('kysely') as typeof import('kysely')
const { Migrator } = require('kysely/migration') as typeof import('kysely/migration')
const { Client, Pool } = require('pg')
const migrationsDir = new URL('../resources/migrations/', import.meta.url)

export type StoreStatus = {
  state: 'unconfigured' | 'unreachable' | 'schema_mismatch' | 'ready'
  expected: string[]
  applied?: string[]
}

type Revision = { name: string; sha256: string }
type Store = InstanceType<typeof Kysely>
export type UseReadStore = <T>(file: string, read: (store: Store) => Promise<T>) => Promise<T>

export function databaseUrlFile(root = defaultProgramRoot()): string | undefined {
  const value = loadEnvironment({ root }).HEP_DATABASE_URL_FILE.value
  return typeof value === 'string' && value ? value : undefined
}

export { readDatabaseUrl, sql }

export function postgresConnectionParameters(connectionString: string) {
  const { connectionParameters } = new Client({ connectionString }) as { connectionParameters: {
    host: string; port: number; database: string; user: string; password: string | null
    ssl: boolean | null | { rejectUnauthorized?: boolean; ca?: unknown; cert?: unknown; key?: unknown }
  } }
  const { host, port, database, user, password, ssl } = connectionParameters
  if (!host || !port || !database || !user || (ssl && typeof ssl === 'object' && (ssl.ca || ssl.cert || ssl.key))) {
    throw new Error('PostgreSQL 客户端无法使用一致的连接身份或 TLS 配置')
  }
  return { host, port: String(port), database, user, password: password ?? '',
    sslMode: !ssl ? 'disable' : typeof ssl === 'object' && ssl.rejectUnauthorized === false ? 'require' : 'verify-full' }
}

export function registeredWorkspaceScope(workspace: { id: string; root: string }) {
  return sql`select id from hep.workspaces where id = ${workspace.id} and root = ${workspace.root} and host = ${hostname()}`
}

export function createStore(connectionString: string, reusable = false): Store {
  const pool = new Pool({
    connectionString, max: 4, connectionTimeoutMillis: reusable ? 4000 : 2000, idleTimeoutMillis: 10000,
    allowExitOnIdle: reusable,
    statement_timeout: 30000, application_name: 'hep',
  })
  pool.on('connect', (client: NodeJS.EventEmitter) => client.on('error', () => {}))
  pool.on('error', () => {})
  return new Kysely({ dialect: new PostgresDialect({ pool }) })
}

export const withReadStore: UseReadStore = async (file, read) => {
  const store = createStore(readDatabaseUrl(file))
  try { return await read(store) } finally { await store.destroy() }
}

export function hasRegisteredWorkspaces(file: string): Promise<boolean> {
  return withReadStore(file, async db => (await sql`select id from hep.workspaces limit 1`.execute(db)).rows.length > 0)
}

function migrations() {
  return readdirSync(migrationsDir).filter(file => /^\d{4}_[a-z0-9_]+\.sql$/.test(file)).sort().map(file => {
    const source = readFileSync(new URL(file, migrationsDir), 'utf8')
    return { name: file.slice(0, -4), source, sha256: createHash('sha256').update(source).digest('hex') }
  })
}

export function expectedStoreRevisions(): Revision[] {
  return migrations().map(({ name, sha256 }) => ({ name, sha256 }))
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
