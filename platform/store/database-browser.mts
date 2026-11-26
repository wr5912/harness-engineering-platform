import type {
  DatabaseCatalog, DatabaseColumn, DatabaseExecuteResult, DatabaseQueryResult,
  DatabaseRelation, DatabaseRelationRef, DatabaseRowsRequest, DatabaseRowsResult,
} from '../plugin/src/protocol.ts'
import { inspectDatabaseWriteSql, supportsDatabaseSql } from './database-browser-query.mts'
import { DatabaseBrowserError, databaseBrowserResponseLimit, withDatabaseBrowser, type DatabaseBrowserClient } from './database-browser-connection.mts'

export { DatabaseBrowserError }

const queryLimit = 200
const textTypes = { getTypeParser: () => (value: string) => value }
type Cell = string | null
type VisibleRelation = DatabaseRelation & { oid: string }
type ColumnDetails = DatabaseColumn & { primaryOrder: number | null; sortable: boolean }

function invalidRequest(): never {
  throw new DatabaseBrowserError('invalid_request', '数据库查询参数无效。')
}

function payloadObject(payload: unknown, keys: readonly string[]): Record<string, unknown> {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)
    || Object.keys(payload).some(key => !keys.includes(key))) invalidRequest()
  return payload as Record<string, unknown>
}

function identifier(value: unknown): string {
  if (typeof value !== 'string' || !value || value.length > 255 || value.includes('\0')) invalidRequest()
  return value
}

function integer(value: unknown, fallback: number, min: number, max: number): number {
  if (value === undefined) return fallback
  if (typeof value !== 'number' || !Number.isInteger(value) || value < min || value > max) invalidRequest()
  return value
}

function readRowsRequest(payload: unknown): Required<Pick<DatabaseRowsRequest, 'limit' | 'offset'>> & DatabaseRowsRequest {
  const input = payloadObject(payload, ['schema', 'name', 'limit', 'offset', 'sort', 'filter'])
  const sort = input.sort === undefined ? undefined : payloadObject(input.sort, ['column', 'direction'])
  const filter = input.filter === undefined ? undefined : payloadObject(input.filter, ['column', 'value'])
  if (sort && sort.direction !== 'asc' && sort.direction !== 'desc') invalidRequest()
  if (filter && (typeof filter.value !== 'string' || filter.value.length > 256 || filter.value.includes('\0'))) invalidRequest()
  return {
    schema: identifier(input.schema), name: identifier(input.name),
    limit: integer(input.limit, 50, 1, 100), offset: integer(input.offset, 0, 0, 1_000_000),
    sort: sort ? { column: identifier(sort.column), direction: sort.direction as 'asc' | 'desc' } : undefined,
    filter: filter ? { column: identifier(filter.column), value: filter.value as string } : undefined,
  }
}

async function visibleRelations(client: DatabaseBrowserClient): Promise<VisibleRelation[]> {
  const { rows } = await client.query<VisibleRelation>(`select c.oid::text, n.nspname as schema, c.relname as name,
    case c.relkind when 'v' then 'view' when 'm' then 'view' else 'table' end as kind
    from pg_class c join pg_namespace n on n.oid = c.relnamespace
    where c.relkind in ('r','p','v','m') and c.relpersistence <> 't'
      and left(n.nspname, 3) <> 'pg_' and n.nspname <> 'information_schema'
      and has_schema_privilege(n.oid, 'USAGE') and has_table_privilege(c.oid, 'SELECT')
    order by n.nspname, c.relname`)
  return rows
}

async function visibleRelation(client: DatabaseBrowserClient, ref: DatabaseRelationRef) {
  const relation = (await visibleRelations(client)).find(candidate => candidate.schema === ref.schema && candidate.name === ref.name)
  if (relation) return relation
  throw new DatabaseBrowserError('database_relation_unavailable', '对象已变更或当前账号没有读取权限，请刷新对象目录。')
}

async function relationColumns(client: DatabaseBrowserClient, relation: VisibleRelation) {
  const { rows } = await client.query<ColumnDetails>(`select a.attname as name, format_type(a.atttypid, a.atttypmod) as type,
    not (a.attnotnull or t.typnotnull) as nullable,
    pk.position is not null as "primaryKey", pk.position as "primaryOrder",
    exists (select 1 from pg_opclass op join pg_am am on am.oid = op.opcmethod
      where am.amname = 'btree' and op.opcdefault and op.opcintype = a.atttypid) as sortable
    from pg_attribute a join pg_type t on t.oid = a.atttypid
    left join lateral (
      select k.position::integer as position from pg_index i
      cross join lateral unnest(i.indkey) with ordinality as k(number, position)
      where i.indrelid = a.attrelid and i.indisprimary and k.number = a.attnum and k.position <= i.indnkeyatts
    ) pk on true
    where a.attrelid = $1::oid and a.attnum > 0 and not a.attisdropped order by a.attnum`, [relation.oid])
  return rows
}

// 名称来自授权对象或其字段，值仍通过 pg 参数绑定。
function quote(name: string): string { return '"' + name.replaceAll('"', '""') + '"' }

function bounded<T>(result: T): T {
  if (Buffer.byteLength(JSON.stringify(result)) > databaseBrowserResponseLimit) {
    throw new DatabaseBrowserError('database_result_too_large', '查询结果过大，请减少列数、筛选范围或行数。')
  }
  return result
}

function requiredColumn(columns: readonly ColumnDetails[], name: string): ColumnDetails {
  const column = columns.find(column => column.name === name)
  if (!column) invalidRequest()
  return column
}

async function readRows(client: DatabaseBrowserClient, request: ReturnType<typeof readRowsRequest>): Promise<DatabaseRowsResult> {
  const relation = await visibleRelation(client, request)
  const columns = await relationColumns(client, relation)
  const values: (string | number)[] = [request.limit + 1, request.offset]
  let where = ''
  if (request.filter) {
    const column = requiredColumn(columns, request.filter.column)
    where = ` where strpos(${quote(column.name)}::text, $3) > 0`
    values.push(request.filter.value)
  }
  const primary = columns.filter(column => column.primaryOrder !== null)
    .sort((left, right) => left.primaryOrder! - right.primaryOrder!)
  const order: string[] = []
  if (request.sort) {
    const column = requiredColumn(columns, request.sort.column)
    const type = column.sortable ? '' : '::text'
    order.push(`${quote(column.name)}${type} ${request.sort.direction} nulls last`)
  }
  for (const column of primary) {
    if (column.name !== request.sort?.column) order.push(quote(column.name))
  }
  if (!order.length && columns[0]) order.push(quote(columns[0].name) + (columns[0].sortable ? '' : '::text'))
  // 视图和无主键的表按全部可见值断开排序并列，值完全相同的记录呈现相同内容。
  if (!primary.length) order.push(...columns.map(column => `${quote(column.name)}::text collate "C" nulls last`))
  const sort = order.length ? ` order by ${order.join(', ')}` : ''
  const result = await client.query<Cell[]>({
    text: `select * from ${quote(relation.schema)}.${quote(relation.name)}${where}${sort} limit $1 offset $2`,
    values, rowMode: 'array', types: textTypes,
  })
  return bounded({ fields: result.fields.map(field => field.name), rows: result.rows.slice(0, request.limit), hasMore: result.rows.length > request.limit })
}

async function querySql(client: DatabaseBrowserClient, source: string): Promise<DatabaseQueryResult> {
  if (!(await supportsDatabaseSql(source, await visibleRelations(client)))) {
    throw new DatabaseBrowserError('database_sql_unsupported', '仅支持对已授权对象的单条只读 SELECT。表和视图请使用 Schema 限定名。')
  }
  // 扩展协议再次限制为一条语句，由 PostgreSQL 保证游标留在当前只读事务中。
  await client.query({ text: `declare hep_browser_rows no scroll cursor without hold for ${source}`, queryMode: 'extended' })
  const result = await client.query<Cell[]>({ text: 'fetch forward 201 from hep_browser_rows', rowMode: 'array', types: textTypes })
  const response: DatabaseQueryResult = {
    fields: result.fields.map(field => field.name), rows: [], truncated: result.rows.length > queryLimit,
  }
  let size = Buffer.byteLength(JSON.stringify(response))
  for (const row of result.rows.slice(0, queryLimit)) {
    size += Buffer.byteLength(JSON.stringify(row)) + Number(response.rows.length > 0)
    if (size > databaseBrowserResponseLimit) { response.truncated = true; break }
    response.rows.push(row)
  }
  return bounded(response)
}

function readSql(payload: unknown) {
  const { sql } = payloadObject(payload, ['sql'])
  if (typeof sql !== 'string' || !sql.trim() || Buffer.byteLength(sql) > 16 * 1024 || sql.includes('\0')) invalidRequest()
  return sql
}

async function executeSql(client: DatabaseBrowserClient, source: string): Promise<DatabaseExecuteResult> {
  const plan = await inspectDatabaseWriteSql(source)
  if (!plan) {
    throw new DatabaseBrowserError('database_sql_unsupported', '请输入一条受支持的 INSERT、UPDATE、DELETE、CREATE TABLE、ALTER TABLE 或 DROP TABLE，表名须带 hep Schema。')
  }
  if (plan.operation !== 'create') await checkWriteTargets(client, plan.targetNames)
  // 扩展协议要求恰好一条命令，提交由连接层完成。
  const { command, rowCount } = await client.query<never>({ text: source, queryMode: 'extended' })
  return { command, affectedRows: rowCount }
}

async function checkWriteTargets(client: DatabaseBrowserClient, names: readonly string[]) {
  const { rows } = await client.query<{ allowed: boolean }>(`with recursive targets as (
      select c.oid from pg_class c join pg_namespace n on n.oid = c.relnamespace
      where n.nspname = 'hep' and c.relname::text = any($1::text[])
      union
      select i.inhrelid from pg_inherits i join targets t on t.oid = i.inhparent
    )
    select not exists (
      select 1 from targets t join pg_class c on c.oid = t.oid join pg_namespace n on n.oid = c.relnamespace
      where n.nspname <> 'hep' or c.relkind not in ('r','p')
    ) as allowed`, [names])
  if (!rows[0]?.allowed) {
    throw new DatabaseBrowserError('database_sql_unsupported', '变更目标及其子表须为 hep Schema 中的普通表或分区表。')
  }
}

export async function runDatabaseBrowser(root: string, endpoint: string, payload: unknown, signal: AbortSignal) {
  switch (endpoint) {
    case 'catalog': {
      payloadObject(payload, [])
      return withDatabaseBrowser(root, signal, async (client, { writable }) => bounded<DatabaseCatalog>({
        relations: (await visibleRelations(client)).map(({ schema, name, kind }) => ({ schema, name, kind })),
        writable,
      }))
    }
    case 'columns': {
      const input = payloadObject(payload, ['schema', 'name'])
      const ref = { schema: identifier(input.schema), name: identifier(input.name) }
      return withDatabaseBrowser(root, signal, async client => bounded({
        columns: (await relationColumns(client, await visibleRelation(client, ref)))
          .map(({ name, type, nullable, primaryKey }) => ({ name, type, nullable, primaryKey })),
      }))
    }
    case 'rows': {
      const request = readRowsRequest(payload)
      return withDatabaseBrowser(root, signal, client => readRows(client, request))
    }
    case 'query': {
      const sql = readSql(payload)
      return withDatabaseBrowser(root, signal, client => querySql(client, sql))
    }
    case 'execute': {
      const sql = readSql(payload)
      return withDatabaseBrowser(root, signal, client => executeSql(client, sql), 'write')
    }
    default: throw new DatabaseBrowserError('not_found', '未知的数据库查询操作。')
  }
}
