import { createRequire } from 'node:module'
import type { DatabaseRelationRef } from '../plugin/src/protocol.ts'

const require = createRequire(new URL('../plugin/package.json', import.meta.url))
const functions = new Set([
  'abs', 'avg', 'btrim', 'count', 'date_part', 'date_trunc', 'dense_rank', 'extract', 'lag', 'lead',
  'length', 'lower', 'ltrim', 'max', 'min', 'now', 'rank', 'replace', 'round', 'row_number', 'rtrim',
  'substring', 'sum', 'upper',
])
const types = new Set([
  'bool', 'bpchar', 'date', 'float4', 'float8', 'int2', 'int4', 'int8', 'interval', 'json', 'jsonb',
  'numeric', 'text', 'time', 'timestamp', 'timestamptz', 'timetz', 'uuid', 'varchar',
])
const timeValues = new Set([
  'SVFOP_CURRENT_DATE', 'SVFOP_CURRENT_TIME', 'SVFOP_CURRENT_TIME_N',
  'SVFOP_CURRENT_TIMESTAMP', 'SVFOP_CURRENT_TIMESTAMP_N',
  'SVFOP_LOCALTIME', 'SVFOP_LOCALTIME_N', 'SVFOP_LOCALTIMESTAMP', 'SVFOP_LOCALTIMESTAMP_N',
])
const expressions = new Set([
  'A_ArrayExpr', 'A_Const', 'A_Indices', 'A_Indirection', 'A_Star', 'Alias', 'BitString', 'BoolExpr',
  'Boolean', 'BooleanTest', 'CaseExpr', 'CaseWhen', 'CoalesceExpr', 'ColumnRef', 'Float', 'GroupingSet',
  'Integer', 'JoinExpr', 'List', 'MinMaxExpr', 'NullTest', 'RangeSubselect', 'ResTarget', 'RowExpr',
  'String', 'WindowDef',
])
const selectFields = new Set([
  'distinctClause', 'targetList', 'fromClause', 'whereClause', 'groupClause', 'groupDistinct', 'havingClause',
  'windowClause', 'valuesLists', 'sortClause', 'limitOffset', 'limitCount', 'limitOption', 'op', 'all',
  'withClause', 'larg', 'rarg',
])
const mutationSchema = 'hep'
const columnTypes = new Set([...types, 'bigserial', 'bit', 'bytea', 'cidr', 'inet', 'macaddr', 'serial', 'smallserial', 'varbit'])
const constraintTypes = new Set([
  'CONSTR_NULL', 'CONSTR_NOTNULL', 'CONSTR_DEFAULT', 'CONSTR_IDENTITY', 'CONSTR_GENERATED', 'CONSTR_CHECK',
  'CONSTR_PRIMARY', 'CONSTR_UNIQUE', 'CONSTR_FOREIGN', 'CONSTR_ATTR_DEFERRABLE', 'CONSTR_ATTR_NOT_DEFERRABLE',
  'CONSTR_ATTR_DEFERRED', 'CONSTR_ATTR_IMMEDIATE',
])
const alterTypes = new Set([
  'AT_AddColumn', 'AT_DropColumn', 'AT_ColumnDefault', 'AT_SetNotNull', 'AT_DropNotNull',
  'AT_AlterColumnType', 'AT_AddConstraint', 'AT_DropConstraint', 'AT_ValidateConstraint',
])
type MutationOperation = 'insert' | 'update' | 'delete' | 'create' | 'alter' | 'drop'
type Mutation = { operation: MutationOperation; targetNames: string[] }
const mutationStatements = new Map<string, { operation: MutationOperation; fields: ReadonlySet<string> }>([
  ['InsertStmt', { operation: 'insert', fields: new Set(['relation', 'cols', 'selectStmt', 'onConflictClause', 'withClause', 'override']) }],
  ['UpdateStmt', { operation: 'update', fields: new Set(['relation', 'targetList', 'whereClause', 'fromClause', 'withClause']) }],
  ['DeleteStmt', { operation: 'delete', fields: new Set(['relation', 'usingClause', 'whereClause', 'withClause']) }],
])
const createFields = new Set(['relation', 'tableElts', 'oncommit', 'if_not_exists', 'accessMethod'])

function object(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined
}

function identifiers(parts: unknown): unknown[] | undefined {
  if (!Array.isArray(parts)) return
  return parts.map(part => object(object(part)?.String)?.sval)
}

function builtinName(parts: unknown): string | undefined {
  const names = identifiers(parts)
  if (!names) return
  const name = names.at(-1)
  if (typeof name === 'string' && (names.length === 1 || (names.length === 2 && names[0] === 'pg_catalog'))) return name
}

function supportedExpression(key: string, body: Record<string, unknown> | undefined): boolean {
  switch (key) {
    case 'FuncCall': return functions.has(builtinName(body?.funcname) ?? '')
    case 'TypeCast': return types.has(builtinName(object(body?.typeName)?.names) ?? '')
    case 'SQLValueFunction': return typeof body?.op === 'string' && timeValues.has(body.op)
    case 'A_Expr': return !body?.name || !!builtinName(body.name)
    case 'SortBy': return !body?.useOp || !!builtinName(body.useOp)
    case 'SubLink': return !body?.operName || !!builtinName(body.operName)
    // Protobuf 的节点标签使用大写，普通属性使用小写。
    default: return !/^[A-Z]/.test(key) || expressions.has(key)
  }
}

function mutationRelationName(value: unknown): string | undefined {
  const relation = object(value)
  if (relation?.schemaname === mutationSchema && typeof relation.relname === 'string'
    && !relation.catalogname && relation.relpersistence === 'p') return relation.relname
}

function mutationExpression(key: string, body: Record<string, unknown> | undefined): boolean {
  if (!body) return false
  switch (key) {
    case 'SetToDefault':
    case 'MultiAssignRef': return true
    case 'IndexElem': return !body.collation && !body.opclass && !body.opclassopts
    case 'ColumnDef':
      return columnTypes.has(builtinName(object(body.typeName)?.names) ?? '')
        && !body.collClause && !body.collOid
    case 'Constraint':
      return typeof body.contype === 'string' && constraintTypes.has(body.contype)
        && (body.pktable === undefined || !!mutationRelationName(body.pktable))
        && !body.indexspace && !body.access_method
    case 'AlterTableCmd':
      return typeof body.subtype === 'string' && alterTypes.has(body.subtype) && body.behavior === 'DROP_RESTRICT'
    default: return false
  }
}

type NodeValidator = (value: unknown, scope: ReadonlySet<string>, depth: number) => boolean

function queryValidator(allowed: (schema: string, name: string) => boolean, allowMutationExpressions = false) {
  function cteNames(value: unknown, scope: ReadonlySet<string>, depth: number): ReadonlySet<string> | undefined {
    if (value === undefined) return scope
    const withClause = object(value)
    if (!withClause || withClause.recursive || !Array.isArray(withClause.ctes)) return
    const names = new Set(scope)
    for (const item of withClause.ctes) {
      const cte = object(object(item)?.CommonTableExpr)
      // 普通 CTE 的正文只能引用上层或此前已声明的 CTE。
      if (!cte || typeof cte.ctename !== 'string' || cte.search_clause || cte.cycle_clause
        || !node(cte.ctequery, names, depth + 1)) return
      names.add(cte.ctename)
    }
    return names
  }

  function select(value: unknown, scope: ReadonlySet<string>, depth: number): boolean {
    const stmt = object(value)
    if (!stmt || depth > 80 || Object.keys(stmt).some(key => !selectFields.has(key))) return false
    const names = cteNames(stmt.withClause, scope, depth)
    if (!names) return false
    return Object.entries(stmt).every(([key, child]) => {
      if (key === 'withClause') return true
      if (key === 'larg' || key === 'rarg') return select(child, names, depth + 1)
      return node(child, names, depth + 1)
    })
  }

  function node(value: unknown, scope: ReadonlySet<string>, depth: number): boolean {
    if (depth > 80) return false
    if (Array.isArray(value)) return value.every(child => node(child, scope, depth + 1))
    const record = object(value)
    if (!record) return true
    return Object.entries(record).every(([key, child]) => {
      if (key === 'SelectStmt') return select(child, scope, depth + 1)
      const body = object(child)
      if (key === 'RangeVar') {
        return !!body && !body.catalogname && typeof body.relname === 'string'
          && (typeof body.schemaname === 'string' ? allowed(body.schemaname, body.relname) : scope.has(body.relname))
      }
      const supported = supportedExpression(key, body) || (allowMutationExpressions && mutationExpression(key, body))
      return supported && node(child, scope, depth + 1)
    })
  }

  return { select, cteNames, node }
}

function inspectDrop(stmt: Record<string, unknown>): Mutation | undefined {
  if (stmt.removeType !== 'OBJECT_TABLE' || stmt.behavior !== 'DROP_RESTRICT'
    || !Array.isArray(stmt.objects) || stmt.objects.length === 0) return
  const names = stmt.objects.map(value => {
    const parts = identifiers(object(object(value)?.List)?.items)
    if (parts?.length === 2 && parts[0] === mutationSchema && typeof parts[1] === 'string') return parts[1]
  })
  if (names.every(name => typeof name === 'string')) return { operation: 'drop', targetNames: names }
}

function validateStructure(tag: string, stmt: Record<string, unknown>, validateNode: NodeValidator): boolean {
  const scope = new Set<string>()
  switch (tag) {
    case 'CreateStmt':
      return Object.keys(stmt).every(key => createFields.has(key)) && stmt.oncommit === 'ONCOMMIT_NOOP'
        && (stmt.accessMethod === undefined || stmt.accessMethod === 'heap') && validateNode(stmt.tableElts, scope, 0)
    case 'AlterTableStmt':
      return stmt.objtype === 'OBJECT_TABLE' && Array.isArray(stmt.cmds) && stmt.cmds.length > 0
        && validateNode(stmt.cmds, scope, 0)
    case 'RenameStmt':
      return stmt.renameType === 'OBJECT_TABLE' || (stmt.relationType === 'OBJECT_TABLE'
        && (stmt.renameType === 'OBJECT_COLUMN' || stmt.renameType === 'OBJECT_TABCONSTRAINT'))
    default: return false
  }
}

async function parseStatement(source: string): Promise<Record<string, unknown> | undefined> {
  // 保留发布包的相对 WASM 路径，按第一次 SQL 查询加载解析器。
  const { parse } = require('libpg-query') as { parse(sql: string): Promise<{ stmts: { stmt?: unknown }[] }> }
  try {
    const { stmts } = await parse(source)
    if (stmts.length === 1) return object(stmts[0]?.stmt)
  } catch { /* SQL 语法错误由数据库页面统一提示。 */ }
}

export async function supportsDatabaseSql(source: string, relations: readonly DatabaseRelationRef[]): Promise<boolean> {
  const allowed = new Set(relations.map(({ schema, name }) => JSON.stringify([schema, name])))
  const validator = queryValidator((schema, name) => allowed.has(JSON.stringify([schema, name])))
  return validator.select((await parseStatement(source))?.SelectStmt, new Set(), 0)
}

export async function inspectDatabaseWriteSql(source: string): Promise<Mutation | undefined> {
  const statement = await parseStatement(source)
  if (!statement) return
  const entries = Object.entries(statement)
  const first = entries[0]
  if (entries.length !== 1 || !first) return
  const [tag, value] = first
  const stmt = object(value)
  if (!stmt) return
  if (tag === 'DropStmt') return inspectDrop(stmt)
  const name = mutationRelationName(stmt.relation)
  if (!name) return
  const validator = queryValidator(schema => schema === mutationSchema, true)
  const mutation = mutationStatements.get(tag)
  if (!mutation) {
    if (validateStructure(tag, stmt, validator.node)) return { operation: tag === 'CreateStmt' ? 'create' : 'alter', targetNames: [name] }
    return
  }
  if (Object.keys(stmt).some(key => !mutation.fields.has(key))) return
  const scope = validator.cteNames(stmt.withClause, new Set(), 0)
  if (scope && Object.entries(stmt).every(([key, child]) =>
    key === 'relation' || key === 'withClause' || validator.node(child, scope, 0))) {
    return { operation: mutation.operation, targetNames: [name] }
  }
}

export async function supportsDatabaseWriteSql(source: string): Promise<boolean> {
  return (await inspectDatabaseWriteSql(source)) !== undefined
}
