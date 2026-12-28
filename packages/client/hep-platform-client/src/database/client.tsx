import { useEffect, useId, useMemo, useRef, useState, type KeyboardEvent } from 'react'
import { background } from '@harness-engineering-platform/hep-context/background'
import { LoadingIndicator } from '../components/loading-indicator.tsx'
import { SearchSelect } from '../components/search-select.tsx'
import {
  CHANNEL, type DatabaseCatalog, type DatabaseColumn, type DatabaseExecuteResult, type DatabaseQueryResult,
  type DatabaseRelation, type DatabaseRowsRequest, type DatabaseRowsResult, type PlatformPageProps,
} from '@harness-engineering-platform/hep-context/platform-rpc'
import { databaseTheme } from './style.ts'

type Rpc = PlatformPageProps['rpc']
type DatabaseEndpoint = 'catalog' | 'columns' | 'rows' | 'query'
type ReadResult<T> = { status: 'ready'; value: T } | { status: 'error'; message: string }
type ReadState<T> = { status: 'idle' | 'loading' } | ReadResult<T>

const catalogRequest = {}
const pageSize = 50
const maximumOffset = 1_000_000
const tabs = [{ id: 'browse', label: '数据浏览' }, { id: 'query', label: 'SQL 查询' }] as const
type Tab = typeof tabs[number]['id']

async function readDatabase<T>(rpc: Rpc, endpoint: DatabaseEndpoint, payload: object, signal: AbortSignal): Promise<ReadResult<T>> {
  try {
    const deadline = AbortSignal.timeout(10_000)
    const response = await rpc.call(CHANNEL, `database/${endpoint}`, payload, AbortSignal.any([signal, deadline]))
    return response.ok ? { status: 'ready', value: response.value as T } : { status: 'error', message: response.error.message }
  } catch {
    return { status: 'error', message: '数据库请求未完成，请检查连接后重试。' }
  }
}

function useDatabaseRead<T>(rpc: Rpc, endpoint: Exclude<DatabaseEndpoint, 'query'>, payload: object | null, revision: number): ReadState<T> {
  const [completed, setCompleted] = useState<{ rpc: Rpc; payload: object; revision: number; result: ReadResult<T> }>()
  useEffect(() => {
    if (!payload) return
    const controller = new AbortController()
    background('database/read', async () => {
      const result = await readDatabase<T>(rpc, endpoint, payload, controller.signal)
      if (!controller.signal.aborted) setCompleted({ rpc, payload, revision, result })
    }, { signal: controller.signal })
    return () => controller.abort()
  }, [rpc, endpoint, payload, revision])
  if (!payload) return { status: 'idle' }
  if (completed?.rpc === rpc && completed.payload === payload && completed.revision === revision) return completed.result
  return { status: 'loading' }
}

function relationKey(relation: DatabaseRelation) { return JSON.stringify([relation.schema, relation.name]) }

function DatabaseError({ message, retry }: { message: string; retry?: () => void }) {
  return <div className="harness-db-feedback">
    <p role="alert">{message}</p>
    {retry && <button type="button" onClick={retry}>重试</button>}
  </div>
}

function RelationDirectory({ relations, selected, onSelect }: {
  relations: DatabaseRelation[]; selected: string; onSelect: (key: string) => void
}) {
  const [search, setSearch] = useState('')
  const needle = search.trim().toLocaleLowerCase()
  const schemas = new Map<string, DatabaseRelation[]>()
  for (const relation of relations) {
    if (!`${relation.schema}.${relation.name}`.toLocaleLowerCase().includes(needle)) continue
    const group = schemas.get(relation.schema) ?? []
    group.push(relation)
    schemas.set(relation.schema, group)
  }
  return <>
    <nav className="harness-card harness-db-directory" aria-label="数据库对象">
      <label>对象目录<input type="search" aria-label="搜索表或视图" placeholder="搜索表或视图" value={search} onChange={event => setSearch(event.target.value)} /></label>
      <div className="harness-db-directory-list">
        {Array.from(schemas, ([schema, objects]) => <section key={schema}>
          <h2>{schema}</h2>
          <ul>{objects.map(relation => {
            const key = relationKey(relation)
            return <li key={key}><button type="button" aria-pressed={key === selected} onClick={() => onSelect(key)}>
              <span>{relation.name}</span>{relation.kind === 'view' && <small>视图</small>}
            </button></li>
          })}</ul>
        </section>)}
        {!schemas.size && <p className="harness-db-muted" role="status">没有匹配的表或视图。</p>}
      </div>
    </nav>
    <div className="harness-db-compact-directory">
      <SearchSelect label="数据库对象" placeholder="选择表或视图" value={selected} onChange={onSelect}
        options={relations.map(relation => ({ value: relationKey(relation), label: `${relation.schema}.${relation.name}`,
          description: relation.kind === 'view' ? '视图' : undefined }))} />
    </div>
  </>
}

function ResultTable({ fields, rows, label, sort, onSort }: {
  fields: string[]; rows: (string | null)[][]; label: string
  sort?: DatabaseRowsRequest['sort']; onSort?: (field: string) => void
}) {
  return <div className="harness-table-scroll harness-db-table" role="region" aria-label={label} tabIndex={0}>
    <table><thead><tr>{fields.map((field, index) => {
      const order = sort?.column === field ? sort.direction : undefined
      return <th key={index} scope="col" aria-sort={order === 'asc' ? 'ascending' : order === 'desc' ? 'descending' : undefined}>
        {onSort ? <button type="button" onClick={() => onSort(field)}>{field}{order && <span aria-hidden="true">{order === 'asc' ? ' ↑' : ' ↓'}</span>}</button> : field}
      </th>
    })}</tr></thead>
      <tbody>{rows.map((row, index) => <tr key={index}>{row.map((value, cell) => <td key={cell}>
        {value === null ? <span className="harness-db-muted">NULL</span> : value.length > 512
          ? <details><summary>{value.slice(0, 128)}… 查看完整值</summary><div>{value}</div></details> : value}
      </td>)}</tr>)}</tbody>
    </table>
  </div>
}

function ColumnTable({ columns }: { columns: DatabaseColumn[] }) {
  if (!columns.length) return <p className="harness-db-muted" role="status">此对象没有可显示的字段。</p>
  return <div className="harness-table-scroll harness-db-table" role="region" aria-label="字段结构" tabIndex={0}>
    <table><thead><tr>{['字段名', '类型', '可空', '主键'].map(label => <th key={label} scope="col">{label}</th>)}</tr></thead>
      <tbody>{columns.map(column => <tr key={column.name}>
        <td>{column.name}</td><td>{column.type}</td><td>{column.nullable ? '是' : '否'}</td><td>{column.primaryKey ? '是' : '否'}</td>
      </tr>)}</tbody>
    </table>
  </div>
}

function RelationView({ rpc, relation, active }: PlatformPageProps & { relation: DatabaseRelation; active: boolean }) {
  const [showColumns, setShowColumns] = useState(false)
  const [revision, setRevision] = useState(0)
  const [page, setPage] = useState(0)
  const [sort, setSort] = useState<DatabaseRowsRequest['sort']>()
  const [filter, setFilter] = useState<DatabaseRowsRequest['filter']>()
  const [filterColumn, setFilterColumn] = useState('')
  const [filterText, setFilterText] = useState('')
  const identity = useMemo(() => ({ schema: relation.schema, name: relation.name }), [relation.schema, relation.name])
  const rowsRequest: DatabaseRowsRequest = useMemo(() => ({ ...identity, offset: page * pageSize, limit: pageSize, sort, filter }), [identity, page, sort, filter])
  const columns = useDatabaseRead<{ columns: DatabaseColumn[] }>(rpc, 'columns', active ? identity : null, revision)
  const result = useDatabaseRead<DatabaseRowsResult>(rpc, 'rows', active && !showColumns ? rowsRequest : null, revision)
  const fields = result.status === 'ready' ? result.value.fields : columns.status === 'ready' ? columns.value.columns.map(column => column.name) : []
  const selectedColumn = fields.includes(filterColumn) ? filterColumn : fields[0] ?? ''
  const refresh = () => setRevision(value => value + 1)
  const moreRows = result.status === 'ready' && result.value.hasMore
  const pageLimit = (page + 1) * pageSize > maximumOffset

  return <article className="harness-card harness-db-panel">
    <header className="harness-db-heading">
      <h2>{relation.schema}.{relation.name}</h2>
      <div className="harness-db-actions">
        <button type="button" aria-pressed={showColumns} onClick={() => setShowColumns(value => !value)}>字段结构</button>
        <button type="button" onClick={refresh}>刷新</button>
      </div>
    </header>
    {showColumns ? <>
      {columns.status === 'loading' && <LoadingIndicator label="读取字段结构" block />}
      {columns.status === 'error' && <DatabaseError message={columns.message} retry={refresh} />}
      {columns.status === 'ready' && <ColumnTable columns={columns.value.columns} />}
    </> : <>
      {fields.length > 0 && <form className="harness-db-filter" onSubmit={event => {
        event.preventDefault()
        if (!selectedColumn || !filterText) return
        setFilter({ column: selectedColumn, value: filterText })
        setPage(0)
      }}>
        <label>筛选字段<select aria-label="筛选字段" value={selectedColumn} onChange={event => setFilterColumn(event.target.value)}>
          {fields.map(field => <option key={field} value={field}>{field}</option>)}
        </select></label>
        <label>包含文本<input type="search" maxLength={256} placeholder="输入筛选值" value={filterText} onChange={event => setFilterText(event.target.value)} /></label>
        <div className="harness-db-actions">
          <button type="submit" disabled={!selectedColumn || !filterText}>筛选</button>
          {filter && <button type="button" onClick={() => { setFilter(undefined); setFilterText(''); setPage(0) }}>清除筛选</button>}
        </div>
      </form>}
      {result.status === 'loading' && <LoadingIndicator label="读取表数据" block />}
      {result.status === 'error' && <DatabaseError message={result.message} retry={refresh} />}
      {fields.length > 0 && result.status !== 'error' && <ResultTable fields={fields} rows={result.status === 'ready' ? result.value.rows : []} label="表数据" sort={sort} onSort={column => {
          setSort({ column, direction: sort?.column === column && sort.direction === 'asc' ? 'desc' : 'asc' })
          setPage(0)
      }} />}
      {result.status === 'ready' && !result.value.rows.length && <p className="harness-db-muted" role="status">{filter ? '没有符合筛选条件的数据。' : '此页没有数据。'}</p>}
      <footer className="harness-db-pagination">
        <span role="status" className="harness-db-muted">
          第 {page + 1} 页{result.status === 'ready' ? ` · ${result.value.rows.length} 行` : ''}{moreRows && pageLimit && ' · 已到分页上限，可筛选以缩小范围'}
        </span>
        <div className="harness-db-actions">
          <button type="button" disabled={page === 0} onClick={() => setPage(value => Math.max(0, value - 1))}>上一页</button>
          <button type="button" disabled={!moreRows || pageLimit} onClick={() => setPage(value => value + 1)}>下一页</button>
        </div>
      </footer>
    </>}
  </article>
}

type SqlMode = 'query' | 'execute'
type SqlState =
  | { status: 'idle' | 'loading' | 'cancelled' | 'unknown' }
  | { status: 'error'; message: string }
  | { status: 'queried'; value: DatabaseQueryResult }
  | { status: 'committed'; value: DatabaseExecuteResult }

const writeErrors = new Map([
  ['database_write_disabled', '当前数据库账号未获写入权限。'],
  ['database_sql_unsupported', '该写入语句无法执行，请核对支持的 SQL 和表名。'],
  ['database_relation_unavailable', '无法访问目标表，请核对表名和数据库权限。'],
  ['database_query_failed', '数据库拒绝了本次变更，请核对 SQL 和表约束。'],
  ['database_execute_failed', '数据库拒绝了本次变更，请核对 SQL 和表约束。'],
  ['database_timeout', '数据库执行超时，本次变更未提交。'],
  ['database_busy', '数据库请求繁忙，请稍后提交。'],
  ['database_unavailable', '数据库暂不可用，本次变更未提交。'],
  ['database_unconfigured', '数据库连接尚未配置。'],
  ['database_config_invalid', '数据库连接配置无效。'],
  ['invalid_request', 'SQL 请求不符合执行要求。'],
  ['forbidden', '请登录平台后再执行。'],
])

function isExecuteResult(value: unknown): value is DatabaseExecuteResult {
  if (!value || typeof value !== 'object' || !('command' in value) || !('affectedRows' in value)) return false
  return typeof value.command === 'string' && /^(INSERT|UPDATE|DELETE|CREATE(?: TABLE)?|ALTER(?: TABLE)?|DROP(?: TABLE)?)$/.test(value.command)
    && (value.affectedRows === null || typeof value.affectedRows === 'number' && Number.isSafeInteger(value.affectedRows) && value.affectedRows >= 0)
}

async function executeDatabase(rpc: Rpc, sql: string, signal: AbortSignal): Promise<SqlState> {
  try {
    const deadline = AbortSignal.timeout(10_000)
    const response = await rpc.call(CHANNEL, 'database/execute', { sql }, AbortSignal.any([signal, deadline]))
    if (response.ok) return isExecuteResult(response.value) ? { status: 'committed', value: response.value } : { status: 'unknown' }
    const message = writeErrors.get(response.error.code)
    return message ? { status: 'error', message } : { status: 'unknown' }
  } catch {
    return { status: 'unknown' }
  }
}

function useSqlOperation(rpc: Rpc, active: boolean, available: boolean, onCommit: () => void) {
  const [outputs, setOutputs] = useState<Record<SqlMode, SqlState>>({ query: { status: 'idle' }, execute: { status: 'idle' } })
  const request = useRef<{ controller: AbortController; mode: SqlMode } | null>(null)
  const currentRpc = useRef(rpc)
  const settle = (mode: SqlMode, state: SqlState) => setOutputs(previous => ({ ...previous, [mode]: state }))

  function cancelQuery() {
    const current = request.current
    if (current?.mode !== 'query') return
    request.current = null
    current.controller.abort()
    settle('query', { status: 'cancelled' })
  }

  useEffect(() => {
    if (!active || !available) cancelQuery()
    if (!available) setOutputs(previous => previous.query.status === 'queried' ? { ...previous, query: { status: 'idle' } } : previous)
  }, [active, available])
  useEffect(() => {
    if (currentRpc.current === rpc) return
    const previous = request.current
    currentRpc.current = rpc
    request.current = null
    previous?.controller.abort()
    setOutputs(outputs => ({ query: { status: 'idle' }, execute: previous?.mode === 'execute' ? { status: 'unknown' } : outputs.execute }))
  }, [rpc])
  useEffect(() => () => { request.current?.controller.abort(); request.current = null }, [])

  async function run(mode: SqlMode, sql: string) {
    if (request.current) return
    const operation = { controller: new AbortController(), mode }
    request.current = operation
    settle(mode, { status: 'loading' })
    const signal = operation.controller.signal
    const result = mode === 'query'
      ? await readDatabase<DatabaseQueryResult>(rpc, 'query', { sql }, signal)
        .then(result => result.status === 'ready' ? { status: 'queried' as const, value: result.value } : result)
      : await executeDatabase(rpc, sql, signal)
    if (request.current !== operation) return
    request.current = null
    settle(mode, result)
    if (result.status === 'committed') onCommit()
  }

  return { outputs, run, cancelQuery, clear: (mode: SqlMode) => settle(mode, { status: 'idle' }) }
}

function SqlFeedback({ mode, result, available }: { mode: SqlMode; result: SqlState; available: boolean }) {
  if (result.status === 'loading') return <LoadingIndicator label={mode === 'query' ? '正在运行查询' : '正在执行变更'} block />
  if (result.status === 'cancelled') return <p className="harness-db-muted" role="status">已取消查询。</p>
  if (result.status === 'error') return <DatabaseError message={result.message} />
  if (result.status === 'unknown') return <p className="harness-db-uncertain" role="alert">执行结果未确认。请查询数据库核对后，再决定是否重新提交。</p>
  if (result.status === 'committed') return <p role="status">已提交 {result.value.command}
    {result.value.affectedRows !== null && ` · 影响 ${result.value.affectedRows} 行`}</p>
  if (!available || result.status !== 'queried') return null
  return <section className="harness-db-query-result" aria-label="查询结果">
    <div className="harness-db-heading"><h2>查询结果</h2>
      <p role="status" className="harness-db-muted">{result.value.rows.length} 行{result.value.truncated ? ' · 结果已截断' : ''}</p>
    </div>
    <ResultTable fields={result.value.fields} rows={result.value.rows} label="查询结果表" />
    {!result.value.rows.length && <p className="harness-db-muted" role="status">查询未返回数据。</p>}
  </section>
}

function QueryPanel({ rpc, active, available, writable, relation, onCommit }: PlatformPageProps & {
  active: boolean; available: boolean; writable: boolean; relation?: DatabaseRelation; onCommit: () => void
}) {
  const helpId = useId()
  const [mode, setMode] = useState<SqlMode>('query')
  const [drafts, setDrafts] = useState({ query: '', execute: '' })
  const { outputs, run, cancelQuery, clear } = useSqlOperation(rpc, active, available, onCommit)
  const editor = useRef<HTMLTextAreaElement>(null)
  const draft = drafts[mode]
  const write = mode === 'execute'
  const busy = outputs[mode].status === 'loading'
  const canRun = active && available && (!write || writable) && !busy && draft.trim() !== ''

  function edit(value: string) {
    setDrafts(previous => ({ ...previous, [mode]: value }))
    clear(mode)
  }

  function insertRelation() {
    if (!relation || !editor.current) return
    const input = editor.current
    const name = [relation.schema, relation.name].map(part => `"${part.replaceAll('"', '""')}"`).join('.')
    input.setRangeText(name, input.selectionStart, input.selectionEnd, 'end')
    edit(input.value)
    input.focus()
  }

  return <article className="harness-card harness-db-panel">
    <form className="harness-db-query" onSubmit={event => {
      event.preventDefault()
      if (canRun) background('database/sql', () => run(mode, draft))
    }}>
      {(writable || write) && <fieldset aria-label="SQL 模式" className="harness-db-sql-mode" disabled={busy}>
        <label><input type="radio" name={helpId} checked={!write} onChange={() => setMode('query')} />只读查询</label>
        <label><input type="radio" name={helpId} checked={write} disabled={!writable} onChange={() => setMode('execute')} />写入与结构变更</label>
      </fieldset>}
      <label>SQL<textarea ref={editor} aria-describedby={helpId} value={draft} readOnly={busy} rows={6} spellCheck={false}
        autoCapitalize="off" placeholder={write ? undefined : 'SELECT 1'} onChange={event => edit(event.target.value)} /></label>
      <div className="harness-db-heading">
        <p id={helpId} className="harness-db-muted">{write
          ? '支持单条 INSERT、UPDATE、DELETE、CREATE TABLE、ALTER TABLE 或 DROP TABLE。使用 hep.表名指定目标。'
          : '支持单条 SELECT，表名需包含 Schema。'}</p>
        <div className="harness-db-actions">
          {relation && <button type="button" disabled={busy} onClick={insertRelation}>插入表名</button>}
          {busy && !write ? <button type="button" onClick={cancelQuery}>取消查询</button>
            : <button type="submit" className="harness-primary" disabled={!canRun}>{write ? '执行 SQL' : '运行查询'}</button>}
        </div>
      </div>
    </form>
    <SqlFeedback mode={mode} result={outputs[mode]} available={available} />
  </article>
}

export function DatabasePage({ rpc }: PlatformPageProps) {
  const id = useId()
  const [tab, setTab] = useState<Tab>('browse')
  const [selected, setSelected] = useState('')
  const [revision, setRevision] = useState(0)
  const catalog = useDatabaseRead<DatabaseCatalog>(rpc, 'catalog', catalogRequest, revision)
  const relations = catalog.status === 'ready' ? catalog.value.relations : []
  const relation = relations.find(item => relationKey(item) === selected)
  const refresh = () => setRevision(value => value + 1)
  useEffect(() => {
    if (catalog.status === 'ready' && !relation) setSelected('')
  }, [catalog.status, relation])

  function switchTab(event: KeyboardEvent<HTMLDivElement>) {
    const index = tabs.findIndex(item => item.id === tab)
    const offsets = { ArrowRight: (index + 1) % tabs.length, ArrowLeft: (index + tabs.length - 1) % tabs.length, Home: 0, End: tabs.length - 1 }
    const next = tabs[offsets[event.key as keyof typeof offsets]]
    if (!next) return
    event.preventDefault()
    setTab(next.id)
    document.getElementById(`${id}-tab-${next.id}`)?.focus()
  }

  return <main className="harness-database-page" aria-labelledby={`${id}-heading`}>
    <style>{databaseTheme}</style>
    <header className="harness-page-heading"><h1 id={`${id}-heading`}>数据库</h1>
      <button type="button" aria-disabled={catalog.status === 'loading'} onClick={() => { if (catalog.status !== 'loading') refresh() }}>刷新目录</button>
    </header>
    <div className="harness-db-tabs" role="tablist" aria-label="数据库工作区" onKeyDown={switchTab}>
      {tabs.map(item => <button key={item.id} type="button" role="tab" id={`${id}-tab-${item.id}`} aria-controls={`${id}-panel-${item.id}`}
        aria-selected={tab === item.id} tabIndex={tab === item.id ? 0 : -1} onClick={() => setTab(item.id)}>{item.label}</button>)}
    </div>
    {catalog.status === 'error' && <DatabaseError message={catalog.message} />}
    {catalog.status === 'loading' && <LoadingIndicator label="读取数据库对象" block />}
    <div className="harness-db-layout" data-with-directory={relations.length > 0 || undefined}>
      {relations.length > 0 && <RelationDirectory relations={relations} selected={relation ? selected : ''} onSelect={setSelected} />}
      <section id={`${id}-panel-browse`} role="tabpanel" aria-labelledby={`${id}-tab-browse`} hidden={tab !== 'browse'}>
        {relation ? <RelationView key={selected} rpc={rpc} relation={relation} active={tab === 'browse'} />
          : catalog.status === 'ready' && <div className="harness-card harness-db-panel">
            <p className="harness-db-muted" role="status">{relations.length ? '选择表或视图以查看数据。' : '当前账号没有获授权的表或视图。'}</p>
          </div>}
      </section>
      <section id={`${id}-panel-query`} role="tabpanel" aria-labelledby={`${id}-tab-query`} hidden={tab !== 'query'}>
        <QueryPanel rpc={rpc} active={tab === 'query'} available={catalog.status === 'ready'}
          writable={catalog.status === 'ready' && catalog.value.writable === true} relation={relation} onCommit={refresh} />
      </section>
    </div>
  </main>
}
