import { createRequire } from 'node:module'
import type { Socket } from 'node:net'
import { loadEnvironment } from '../env/config.mts'
import { readDatabaseUrl } from './store.mts'

const require = createRequire(new URL('../plugin/package.json', import.meta.url))
type Query = string | {
  text: string
  values?: readonly unknown[]
  queryMode?: 'extended'
  rowMode?: 'array'
  types?: { getTypeParser: () => (value: string) => string }
}
export interface DatabaseBrowserClient {
  host: string
  port: number
  user: string
  database: string
  connection: { stream: Socket }
  on(event: 'error', listener: () => void): void
  connect(): Promise<void>
  end(): Promise<void>
  query<Row>(query: Query, values?: readonly unknown[]): Promise<{
    fields: { name: string }[]; rows: Row[]; command: string; rowCount: number | null
  }>
}

const { Client } = require('pg') as { Client: new (options: Record<string, unknown>) => DatabaseBrowserClient }
const responseLimit = 1024 * 1024
const transportLimit = 2 * responseLimit
const operationTimeout = 3000
let activeConnections = 0

export class DatabaseBrowserError extends Error {
  readonly code: string

  constructor(code: string, message: string) {
    super(message)
    this.code = code
  }
}

export const databaseBrowserResponseLimit = responseLimit

function clientForBrowser(root: string) {
  const env = loadEnvironment({ root })
  const source = env.HEP_DATABASE_URL_FILE.value
  const reader = env.HEP_DATABASE_BROWSER_URL_FILE.value
  if (typeof source !== 'string' || !source || typeof reader !== 'string' || !reader) {
    throw new DatabaseBrowserError('database_unconfigured', '请为平台 PostgreSQL 配置数据库浏览专用账号和连接凭据文件。')
  }
  try {
    const app = new Client({ connectionString: readDatabaseUrl(source) })
    const client = new Client({
      connectionString: readDatabaseUrl(reader), application_name: 'hep-database-browser', connectionTimeoutMillis: 2000,
    })
    const host = (value: string) => value.startsWith('/') ? value : value.toLowerCase()
    if (host(app.host) === host(client.host) && app.port === client.port && app.database === client.database
      && app.user !== client.user) return client
  } catch { /* 统一返回配置问题，隐藏连接地址与凭据。 */ }
  throw new DatabaseBrowserError('database_config_invalid', '请使用权限为 0600 的凭据文件和平台同库的浏览专用账号。')
}

type TransactionMode = 'read' | 'write'
type TransactionPhase = 'open' | 'committing' | 'settled'
type DatabaseCapabilities = { writable: boolean }

async function startTransaction(client: DatabaseBrowserClient, mode: TransactionMode): Promise<DatabaseCapabilities> {
  await client.query(mode === 'write'
    ? 'begin isolation level repeatable read read write'
    : 'begin isolation level repeatable read read only')
  await client.query(`set local statement_timeout = '3s'; set local lock_timeout = '500ms';
    set local idle_in_transaction_session_timeout = '3s'; set local search_path = pg_catalog;
    set local standard_conforming_strings = on`)
  const { rows } = await client.query<DatabaseCapabilities & { dedicated: boolean }>(`with table_rights as (
      select n.nspname, c.relkind, pg_has_role(c.relowner, 'USAGE')
        or has_table_privilege(c.oid, 'INSERT,UPDATE,DELETE')
        or has_any_column_privilege(c.oid, 'INSERT,UPDATE') as can_edit,
        has_table_privilege(c.oid, 'TRUNCATE,TRIGGER') as can_modify
      from pg_class c join pg_namespace n on n.oid = c.relnamespace
      where c.relkind in ('r','p','v','m','f')
        and left(n.nspname, 3) <> 'pg_' and n.nspname <> 'information_schema'
    )
    select
    current_user = session_user and current_user::text = $1 and current_database() = $2
    and not has_database_privilege(current_database(), 'CREATE')
    and not exists (
      select 1 from pg_roles role where pg_has_role(current_user, role.oid, 'MEMBER')
      and (role.rolsuper or role.rolcreaterole or role.rolcreatedb or role.rolreplication or role.rolbypassrls
        or role.rolname = 'hep_app' or left(role.rolname, 3) = 'pg_')
    ) and not exists (
      select 1 from pg_namespace where nspname not in ('hep','information_schema')
        and left(nspname, 3) <> 'pg_' and has_schema_privilege(oid, 'CREATE')
    ) and not exists (
      select 1 from table_rights where nspname <> 'hep' and (can_edit or can_modify)
    ) as dedicated,
    exists (
      select 1 from pg_namespace where nspname = 'hep' and has_schema_privilege(oid, 'USAGE')
        and (has_schema_privilege(oid, 'CREATE') or exists (
          select 1 from table_rights where nspname = 'hep' and relkind in ('r','p') and can_edit
        ))
    ) as writable`, [client.user, client.database])
  if (!rows[0]?.dedicated) throw new DatabaseBrowserError('database_config_invalid', '请使用专用数据库账号，写权限须限定在 hep Schema 内。')
  const { writable } = rows[0]
  if (mode === 'write' && !writable) throw new DatabaseBrowserError('database_write_disabled', '当前数据库账号只有读取权限。')
  return { writable }
}

function commitError(error: unknown) {
  const code = (error as NodeJS.ErrnoException)?.code ?? ''
  // PostgreSQL 已回报完整性约束或事务回滚，可以明确反馈执行失败。
  if (/^(23[0-9A-Z]{3}|40001|40002|40P01)$/.test(code)) {
    return new DatabaseBrowserError('database_execute_failed', '数据库未提交变更，请核对约束或并发操作。')
  }
  return new DatabaseBrowserError('database_execute_unknown', '提交结果未知。请刷新对象目录或查询当前数据，核对后再执行。')
}

function browserError(error: unknown, state: {
  canceled: boolean; overflow: boolean; timedOut: boolean; connected: boolean; mode: TransactionMode
}) {
  const code = (error as NodeJS.ErrnoException)?.code ?? ''
  if (state.canceled) return new DatabaseBrowserError('aborted', '请求已取消。')
  if (state.overflow) return new DatabaseBrowserError('database_result_too_large', '查询结果过大，请减少列数、筛选范围或行数。')
  if (state.timedOut || code === '57014' || code === '55P03') {
    return new DatabaseBrowserError('database_timeout', '数据库查询超时，请缩小范围后重试。')
  }
  if (error instanceof DatabaseBrowserError) return error
  if (!state.connected || code.startsWith('08') || code === 'ECONNRESET' || code === '57P01') {
    return new DatabaseBrowserError('database_unavailable', '数据库暂不可用，请核对连接配置后重试。')
  }
  if (code === '42501' || code === '42P01') {
    return new DatabaseBrowserError('database_relation_unavailable', '对象已变更或当前账号权限不足，请刷新对象目录。')
  }
  if (state.mode === 'write') return new DatabaseBrowserError('database_execute_failed', 'SQL 变更执行失败，请核对字段、类型和约束后重试。')
  return new DatabaseBrowserError('database_query_failed', '查询执行失败，请核对字段、类型和 SQL 后重试。')
}

export async function withDatabaseBrowser<T>(root: string, signal: AbortSignal,
  operation: (client: DatabaseBrowserClient, capabilities: DatabaseCapabilities) => Promise<T>, mode: TransactionMode = 'read') {
  if (signal.aborted) throw new DatabaseBrowserError('aborted', '请求已取消。')
  if (activeConnections >= 2) throw new DatabaseBrowserError('database_busy', '数据库浏览请求较多，请稍后重试。')
  const client = clientForBrowser(root)
  const timeout = AbortSignal.timeout(operationTimeout)
  const stop = AbortSignal.any([signal, timeout])
  const disconnect = () => client.connection.stream.destroy(new Error('数据库浏览连接已结束'))
  let connected = false
  let phase: TransactionPhase = 'open'
  let overflow = false
  let received = 0
  const countBytes = (chunk: Buffer) => {
    received += chunk.length
    if (received > transportLimit && !overflow) {
      overflow = true
      disconnect()
    }
  }
  client.on('error', () => { /* 连接故障由当前操作报告并释放连接。 */ })
  activeConnections++
  stop.addEventListener('abort', disconnect, { once: true })
  try {
    await client.connect()
    connected = true
    // pg 连接完成后使用最终 Socket，TLS 部署也按实际返回字节计数。
    client.connection.stream.prependListener('data', countBytes)
    const capabilities = await startTransaction(client, mode)
    const result = await operation(client, capabilities)
    stop.throwIfAborted()
    if (mode === 'write') {
      phase = 'committing'
      const confirmation = await client.query('commit')
      phase = 'settled'
      if (confirmation.command !== 'COMMIT') throw new DatabaseBrowserError('database_execute_failed', '数据库已回滚变更。')
    }
    return result
  } catch (error) {
    if (phase === 'committing') throw commitError(error)
    throw browserError(error, { canceled: signal.aborted, overflow, timedOut: timeout.aborted, connected, mode })
  } finally {
    try {
      if (connected && phase !== 'settled' && !client.connection.stream.destroyed) await client.query('rollback').catch(() => {})
      await client.end().catch(() => {})
    } finally {
      stop.removeEventListener('abort', disconnect)
      client.connection.stream.removeListener('data', countBytes)
      activeConnections--
    }
  }
}
