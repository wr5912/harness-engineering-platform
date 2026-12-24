import { businessIdentity } from '@harness-engineering-platform/hep-assets/business-identity'
import { CHANNEL } from '@harness-engineering-platform/hep-context/platform-rpc'
import { type Receipt, type InstanceRow, type AgentOption, type SourceOption, type ProviderRegistrationOption, type ModelList, assetState, assetLabels, defaultCreationAccess, type Operation, labels, stateLabels } from './instance-contracts.ts'
import type { ResolvedInstancePageProps, InstancePageState } from './page-state.ts'
import { useMemo, useRef, useEffect } from 'react'
import { background } from '@harness-engineering-platform/hep-context/background'
import { withUiRequestTimeout } from '../ui-request.ts'
import { instanceStateSegments, matchesInstanceState, instanceState } from './overview.tsx'
import type { createDetailReader } from './instance-details.tsx'
import { useQueuedRefresh } from '../realtime/refresh.ts'
import { SearchSelect } from '../components/search-select.tsx'
import { LoadingIndicator } from '../components/loading-indicator.tsx'

import type { InstancePageModel } from './client.tsx'
import { DistributionChart } from '../components/overview-charts.tsx'

function businessVersionLabel(source: string, sourceRef?: string) {
  try {
    const { tag } = businessIdentity(source)
    if (tag === undefined) return sourceRef && /^git:[a-f0-9]{40}$/.test(sourceRef) ? `Git 提交 ${sourceRef.slice(4)}` : '当前工作树'
    if (!tag) return '来源标识无效'
    return /^[a-f0-9]{40}$/.test(tag) ? `Git 提交 ${tag}` : `Git 标签 ${tag}`
  } catch {
    return '来源标识无效'
  }
}

type CreateInstanceCallOptions = Pick<ResolvedInstancePageProps, 'rpc'>

export function createInstanceCall(input: CreateInstanceCallOptions) {
  const {
    rpc,
  } = input
  async function call<T>(endpoint: string, payload: unknown): Promise<T> {
    const result = await rpc.call(CHANNEL, `instances/${endpoint}`, payload)
    if (!result.ok) {
      const details = result.error.details as NonNullable<Receipt['error']>['details']
      throw Object.assign(new Error(details?.stage === 'candidate-assets'
        ? `${result.error.message}；失败阶段：来源资产预检；路径：${details.path}；${details.reason}；${details.next_action}` : result.error.message), { code: result.error.code })
    }
    return result.value as T
  }

  return {
    call,
  }
}

type UseCatalogLabelsOptions = Pick<InstancePageState, 'sources' | 'agents'>

export function useCatalogLabels(input: UseCatalogLabelsOptions) {
  const {
    sources, agents,
  } = input
  const sourceById = useMemo(() => new Map(sources.map(item => [item.source_id, item])), [sources])

  const isSdk = (item: InstanceRow) => item.profile === 'sdk' || sourceById.get(item.source_id || '')?.profile === 'sdk'

  const agentName = (id?: string) => agents.find(item => item.id === id)?.name || id || '未记录智能体'

  const versionLabel = (sourceId?: string, sourceRef?: string) => {
    const source = sourceById.get(sourceId || '')
    if (sourceId?.startsWith('business:')) return source?.variant_name || businessVersionLabel(sourceId, sourceRef)
    const id = source?.experiment_id || sourceId
    const number = id?.match(/-(\d{3})(?:-[mf])?(?:-r[0-9a-f]{12})?$/)?.[1]
    return number ? `研究快照 v${number}` : id || '未记录来源'
  }

  const sourceLabel = (id?: string, sourceRef?: string) => {
    if (!id) return '未记录来源'
    const source = sourceById.get(id)
    const version = id.startsWith('business:') ? versionLabel(id, sourceRef) : source?.experiment_id || id
    return source ? `${agentName(source.agent_id)} · ${version}` : version
  }

  return {
    sourceById, isSdk, agentName, versionLabel, sourceLabel,
  }
}

type CreateCatalogReadsOptions = Pick<InstancePageState,
  'sourceReadBusy' | 'sourceRequest' | 'setSourceLoading' | 'setAgents' | 'setSources' |
    'setBusinessGatewayAvailable' | 'setBusinessHttpsAvailable' | 'setProviderRegistrations' |
    'setSourcesLoaded' | 'setSourceError' | 'modelReadBusy' | 'modelRequest' | 'models' |
    'setModelLoading' | 'setModels' | 'setModelError'
> &
  Pick<ResolvedInstancePageProps, 'rpc'> &
  Pick<ReturnType<typeof createInstanceCall>, 'call'>

export function createCatalogReads(input: CreateCatalogReadsOptions) {
  const {
    sourceReadBusy, sourceRequest, setSourceLoading, rpc, setAgents, call, setSources,
    setBusinessGatewayAvailable, setBusinessHttpsAvailable, setProviderRegistrations,
    setSourcesLoaded, setSourceError, modelReadBusy, modelRequest, models, setModelLoading,
    setModels, setModelError,
  } = input
  async function loadSources() {
    if (sourceReadBusy.current) return
    sourceReadBusy.current = true
    const request = ++sourceRequest.current
    setSourceLoading(true)
    background('实例来源名称读取', async () => {
      const result = await withUiRequestTimeout(rpc.call(CHANNEL, 'agents/identity', {}), '智能体目录读取')
      if (request === sourceRequest.current && result.ok) setAgents((result.value as { agents: AgentOption[] }).agents)
    })
    try {
      const value = await withUiRequestTimeout(call<{ sources: SourceOption[]; business_gateway_available?: boolean; business_https_available?: boolean; provider_registrations?: ProviderRegistrationOption[] }>('sources', {}), '来源读取')
      if (request !== sourceRequest.current) return
      setSources(value.sources)
      setBusinessGatewayAvailable(value.business_gateway_available === true)
      setBusinessHttpsAvailable(value.business_https_available === true)
      setProviderRegistrations(value.provider_registrations ?? [])
      setSourcesLoaded(true)
      setSourceError('')
    } catch (error) {
      if (request === sourceRequest.current) setSourceError((error as Error).message)
    } finally {
      sourceReadBusy.current = false
      setSourceLoading(false)
    }
  }

  async function loadModels(showIndicator = true) {
    if (modelReadBusy.current) return
    modelReadBusy.current = true
    const request = ++modelRequest.current
    const blocking = showIndicator && !models
    if (blocking) setModelLoading(true)
    try {
      const result = await withUiRequestTimeout(rpc.call(CHANNEL, 'models/list', {}), '模型目录读取')
      if (!result.ok) throw new Error(result.error.message)
      if (request === modelRequest.current) { setModels(result.value as ModelList); setModelError('') }
    } catch (err) {
      if (request === modelRequest.current) setModelError((err as Error).message)
    } finally {
      modelReadBusy.current = false
      if (blocking) setModelLoading(false)
    }
  }

  return {
    loadSources, loadModels,
  }
}

type UseInstanceSelectionOptions = Pick<InstancePageState, 'instances' | 'sourceFilter' | 'assetFilter' | 'query' | 'filter' | 'selected'>

export function useInstanceSelection(input: UseInstanceSelectionOptions) {
  const {
    instances, sourceFilter, assetFilter, query, filter, selected,
  } = input
  const scopedInstances = useMemo(() => instances.filter(item => (!sourceFilter || item.source_id === sourceFilter)
    && (assetFilter === 'all' || assetState(item) === assetFilter)
    && `${item.name} ${item.agent_id ?? ''} ${item.source_id ?? ''}`.toLowerCase().includes(query.toLowerCase())), [instances, query, sourceFilter, assetFilter])

  const stateSegments = useMemo(() => instanceStateSegments(scopedInstances), [scopedInstances])

  const visible = useMemo(() => scopedInstances.filter(item => matchesInstanceState(item.state, filter)), [scopedInstances, filter])

  const visibleSelected = visible.filter(item => selected.has(item.name)).length

  const selectedNames = [...selected]

  const missingSelections = selectedNames.filter(name => !instances.some(item => item.name === name))

  return {
    scopedInstances, stateSegments, visible, visibleSelected, selectedNames, missingSelections,
  }
}

type CreateSdkNavigationOptions = Pick<InstancePageState, 'setError' | 'setSdkTarget' | 'setSdkOpen'>

export function createSdkNavigation(input: CreateSdkNavigationOptions) {
  const {
    setError, setSdkTarget, setSdkOpen,
  } = input
  function openSdk(item: Pick<InstanceRow, 'name' | 'source_id' | 'agent_id'>, tab: 'debug' | 'guide' = 'debug', initialEnrollment = false) {
    if (!item.source_id || !item.agent_id) { setError('实例没有完整的 SDK 来源，请刷新登记后重试。'); return }
    setSdkTarget({ source: item.source_id, agentId: item.agent_id, label: `${item.agent_id} · ${item.name || '新 SDK 实例'}`, ...(item.name ? { initialInstance: item.name } : {}), tab, initialEnrollment })
    setSdkOpen(true)
  }

  return {
    openSdk,
  }
}

type CreateListReaderOptions = Pick<ReturnType<typeof createInstanceCall>, 'call'> &
  Pick<InstancePageState,
  'listRequest' | 'setWorkspaceId' | 'setInstances' | 'setListLoaded' | 'setLastListAt' |
    'setRefreshError' | 'detailName' | 'detailScope' | 'detailRequest' | 'embedRequest' |
    'setDetailLoading' | 'setDetail' | 'setDetailNotice' | 'setLogs' | 'setLogsError' |
    'setEmbedUrl' | 'setEmbedMessage' | 'currentListRead' | 'foregroundListReads' |
    'setLoading' | 'setError' | 'instanceInvalidation'
> &
  Pick<ReturnType<typeof createDetailReader>, 'openDetail'>

export function createListReader(input: CreateListReaderOptions) {
  const {
    call, listRequest, setWorkspaceId, setInstances, setListLoaded, setLastListAt,
    setRefreshError, detailName, detailScope, openDetail, detailRequest, embedRequest,
    setDetailLoading, setDetail, setDetailNotice, setLogs, setLogsError, setEmbedUrl,
    setEmbedMessage, currentListRead, foregroundListReads, setLoading, setError,
    instanceInvalidation,
  } = input
  async function readInstanceList(request: number) {
    try {
      const { instances: rows, workspace_id: workspace } = await withUiRequestTimeout(
        call<{ instances: InstanceRow[]; workspace_id: string }>('list', {}), '实例列表读取')
      if (request !== listRequest.current) return undefined
      if (workspace) setWorkspaceId(workspace)
      setInstances(rows)
      setListLoaded(true)
      setLastListAt(new Date().toLocaleString())
      setRefreshError('')
      if (detailName.current) {
        const name = detailName.current
        if (detailScope.current.feedback_id || detailScope.current.runtime_generation || rows.some(item => item.name === name)) {
          background('instances/client/list-detail', () => openDetail(name, true))
        } else {
          detailRequest.current++
          embedRequest.current++
          setDetailLoading(false)
          setDetail(current => current ? { ...current, instance: { ...current.instance, state: 'unknown' } } : current)
          setDetailNotice(`实例“${detailName.current}”不存在或已移除。请返回列表核对当前登记，或重新读取。`)
          setLogs('')
          setLogsError('')
          setEmbedUrl('')
          setEmbedMessage('')
        }
      }
      return rows
    } catch (err) {
      if (request === listRequest.current) setRefreshError((err as Error).message)
      return undefined
    } finally {
      if (currentListRead.current?.request === request) currentListRead.current = null
    }
  }

  async function refresh({ quiet = false, afterMutation = false } = {}) {
    if (!quiet) {
      foregroundListReads.current++
      setLoading(true)
      setError('')
    }
    try {
      if (afterMutation) await currentListRead.current?.promise
      const revision = instanceInvalidation.current
      const rows = await sharedInstanceList()
      return afterMutation && revision !== instanceInvalidation.current ? await sharedInstanceList() : rows
    } finally {
      if (!quiet) {
        foregroundListReads.current = Math.max(0, foregroundListReads.current - 1)
        if (!foregroundListReads.current) setLoading(false)
      }
    }
  }

  function sharedInstanceList() {
    if (!currentListRead.current) {
      const request = ++listRequest.current
      currentListRead.current = { request, promise: readInstanceList(request) }
    }
    return currentListRead.current.promise
  }

  return {
    refresh,
  }
}

type UseListRefreshOptions = Pick<ResolvedInstancePageProps, 'active' | 'updates'> &
  Pick<InstancePageState,
  'instanceView' | 'listLoaded' | 'detailName' | 'instanceInvalidation' |
    'operationLifetime' | 'currentListRead' | 'listRequest' | 'detailRequest' |
    'sourceRequest' | 'sourceRunRequest' | 'modelRequest' | 'creationAccess' | 'instanceModelEdit'
> &
  Pick<ReturnType<typeof createListReader>, 'refresh'> &
  Pick<ReturnType<typeof createCatalogReads>, 'loadSources' | 'loadModels'> &
  Pick<ReturnType<typeof createDetailReader>, 'openDetail'>

export function useListRefresh(input: UseListRefreshOptions) {
  const {
    active, instanceView, refresh, listLoaded, loadSources, loadModels, detailName, openDetail, creationAccess, instanceModelEdit,
    updates, instanceInvalidation, operationLifetime, currentListRead, listRequest,
    detailRequest, sourceRequest, sourceRunRequest, modelRequest,
  } = input
  const changedDomains = useRef(new Set<string>(['agents', 'catalog']))

  const refreshChanged = useQueuedRefresh(active && instanceView === 'managed', async () => {
    const domains = [...changedDomains.current]
    changedDomains.current.clear()
    const reads: Promise<unknown>[] = []
    if (!domains.length || domains.includes('instances')) reads.push(refresh({ quiet: listLoaded }))
    if (domains.some(domain => ['agents', 'catalog'].includes(domain))) {
      reads.push(loadSources())
      if (creationAccess || detailName.current || instanceModelEdit) reads.push(loadModels(false))
      if (detailName.current && !domains.includes('instances')) reads.push(openDetail(detailName.current, true))
    }
    await Promise.allSettled(reads)
  })

  const refreshChangedRef = useRef(refreshChanged)

  refreshChangedRef.current = refreshChanged

  const creating = creationAccess !== null
  const selectedInstance = detailName.current
  useEffect(() => {
    if (active && instanceView === 'managed' && (creating || selectedInstance)) background('读取实例页面模型目录', loadModels)
  }, [active, instanceView, creating, selectedInstance])

  useEffect(() => {
    if (!active || instanceView !== 'managed') return
    changedDomains.current.add('instances')
    background('instances/client/initial', () => refreshChangedRef.current())
    if (typeof document === 'undefined') return
    const check = () => {
      if (document.visibilityState !== 'visible') return
      changedDomains.current.add('instances')
      background('instances/client/current', () => refreshChangedRef.current())
    }
    const timer = window.setInterval(check, 30_000)
    window.addEventListener('focus', check)
    document.addEventListener('visibilitychange', check)
    return () => {
      window.clearInterval(timer)
      window.removeEventListener('focus', check)
      document.removeEventListener('visibilitychange', check)
    }
  }, [active, instanceView])

  useEffect(() => updates?.subscribe(() => {
    const domains = updates.getSnapshot().domains.filter(domain => ['instances', 'agents', 'catalog'].includes(domain))
    if (!domains.length) return
    if (domains.includes('instances')) instanceInvalidation.current++
    for (const domain of domains) changedDomains.current.add(domain)
    background('instances/client/refreshChanged', refreshChanged)
  }), [updates])

  useEffect(() => {
    operationLifetime.current = new AbortController()
    return () => { operationLifetime.current?.abort(); currentListRead.current = null; listRequest.current++; detailRequest.current++; sourceRequest.current++; sourceRunRequest.current++; modelRequest.current++ }
  }, [])

  return {
    refreshChanged,
  }
}

type InstanceListFiltersProps = { view: Pick<InstancePageModel,
  'detailName' | 'query' | 'setQuery' | 'filter' | 'setFilter' | 'sourceFilter' |
    'setSourceFilter' | 'onNavigate' | 'sources' | 'agentName' | 'assetFilter' |
    'setAssetFilter' | 'refresh' | 'loading' | 'listLoaded' | 'creationAccess' | 'busy' |
    'createOpener' | 'loadSources' | 'setCreationAccess' |
    'missingRuntimeImageNotice' | 'refreshError' | 'scopedInstances' | 'stateSegments' |
    'lastListAt'
> }

export function InstanceListFilters({ view }: InstanceListFiltersProps) {
  const {
    detailName, query, setQuery, filter, setFilter, sourceFilter, setSourceFilter, onNavigate,
    sources, agentName, assetFilter, setAssetFilter, refresh, loading, listLoaded,
    creationAccess, busy, createOpener, loadSources, setCreationAccess,
    missingRuntimeImageNotice, refreshError, scopedInstances, stateSegments, lastListAt,
  } = view
  return (
      <section aria-label="实例筛选" className="instance-filter-panel" hidden={Boolean(detailName.current)}>
        <div className="instance-filter-row">
          <label className="instance-search-field">搜索<input aria-label="搜索实例" placeholder="搜索实例名或智能体 ID" value={query} onChange={event => setQuery(event.target.value)} className="instance-field-input" /></label>
          <label className="instance-filter-field">状态<select aria-label="状态筛选" value={filter} onChange={event => setFilter(event.target.value)} className="instance-field-input">
            <option value="existing">现有容器</option><option value="all">全部登记</option>
            <option value="running">运行中</option><option value="stopped">已停止</option>
            <option value="completed">执行完成</option>
            <option value="absent">无容器（仅登记）</option><option value="failed">异常</option><option value="unknown">状态未知</option>
          </select></label>
          <label className="instance-filter-field">登记来源<SearchSelect label="实例登记来源筛选" value={sourceFilter} onChange={value => { setSourceFilter(value); if (!value) onNavigate?.({ page: 'instances' }) }} options={[{ value: '', label: '全部来源' }, ...sources.map(source => ({ value: source.source_id, label: source.variant_name || source.experiment_id, description: source.variant_name ? `${agentName(source.agent_id)} · ${source.experiment_id}` : agentName(source.agent_id) }))]} /></label>
          <label className="instance-filter-field">资产生效<select aria-label="资产生效筛选" value={assetFilter} onChange={event => setAssetFilter(event.target.value)} className="instance-field-input"><option value="all">全部资产状态</option>{Object.entries(assetLabels).map(([value, label]) => <option key={value} value={value}>{label}</option>)}</select></label>
          <button type="button" className="instance-clear-filter" onClick={() => { setQuery(''); setFilter('existing'); setSourceFilter(''); setAssetFilter('all'); onNavigate?.({ page: 'instances' }) }}>清除筛选</button>
          <div className="instance-toolbar-actions"><button type="button" onClick={() => { background('instances/client/manual-refresh', refresh) }} disabled={loading} className="instance-button">刷新列表{loading && listLoaded ? <LoadingIndicator label="读取实例列表" /> : null}</button>
        <button type="button" className="harness-primary" aria-haspopup="dialog" aria-expanded={Boolean(creationAccess)} aria-controls="instance-create" disabled={busy} onClick={event => { createOpener.current = event.currentTarget; background('instances/client/refresh', () => refresh({ quiet: true })); background('instances/client/loadSources', loadSources); setCreationAccess(defaultCreationAccess) }}>新建实例</button></div>
        </div>
        {!creationAccess && missingRuntimeImageNotice}
        {listLoaded && <div className="instance-state-overview" aria-busy={loading}><DistributionChart title="实例状态分布" description={`${refreshError ? '上次观察；当前状态待核对。' : ''}当前搜索、来源与资产筛选下共 ${scopedInstances.length} 项登记；状态仅筛选下方列表。`} variant="bars" totalLabel="项登记" emptyText="当前搜索、来源与资产筛选范围没有实例登记。"
          segments={stateSegments} selectedKey={filter} onSelect={key => setFilter(current => current === key ? 'all' : key)} /></div>}
        <div className="instance-filter-summary"><span>{lastListAt ? `${refreshError ? '上次成功观察' : '观察于'} ${lastListAt}${refreshError ? ' · 当前状态待核对' : ''}` : loading ? '' : '实例状态尚未读取'}</span></div>
      </section>
  )
}

type InstanceListProps = { view: Pick<InstancePageModel,
  'lastListAt' | 'refreshError' | 'loading' | 'detailName' | 'selectedNames' | 'selected' |
    'visibleSelected' | 'busy' | 'missingSelections' | 'prepare' | 'setSelected' | 'error' |
    'actionDialog' | 'listLoaded' | 'refreshChanged' | 'listSection' | 'visible' | 'detail' |
    'agentName' | 'versionLabel' | 'sourceById' | 'isSdk' | 'openSdk' | 'opening' |
    'openWeb' | 'openDetail' | 'detailLoading' | 'loadRuntimeImages' | 'instances'
> }

function InstanceBatchActions({ view }: { view: Pick<InstancePageModel, 'detailName' | 'selectedNames' | 'selected' | 'visibleSelected' | 'busy' | 'missingSelections' | 'prepare' | 'setSelected'> }) {
  const { detailName, selectedNames, selected, visibleSelected, busy, missingSelections, prepare, setSelected } = view
  return (
    <div aria-label="批量操作" className="instance-batch-bar" hidden={Boolean(detailName.current)}>
      {selectedNames.length ? <>
        <strong>已选择 {selected.size} 个</strong>
        {selected.size > visibleSelected && <span className="instance-muted">其中 {selected.size - visibleSelected} 个不在当前列表</span>}
        {(['start', 'stop', 'restart', 'reload', 'delete'] as Operation[]).map(operation => <button key={operation} type="button" disabled={busy || missingSelections.length > 0}
          onClick={() => prepare(operation, selectedNames)} className="instance-button">{labels[operation]}</button>)}
        <button type="button" disabled={busy} onClick={() => setSelected(new Set())} className="instance-button">取消选择</button>
        {missingSelections.length > 0 && <span role="status" className="instance-selection-notice">{missingSelections.length} 个所选登记已不存在。<button type="button" onClick={() => setSelected(current => new Set([...current].filter(name => !missingSelections.includes(name))))}>清除失效选择</button></span>}
      </> : <strong>勾选实例后可批量操作</strong>}</div>
  )
}

function webAccessHints(item: InstanceRow) {
  if (item.state !== 'running') return { title: '实例运行后可访问', note: '实例运行后可访问' }
  if (item.business_gateway) {
    const anonymous = item.access_mode === 'anonymous'
    const role = item.identity_mode === 'development' ? '开发调试' : '对外服务'
    const title = anonymous ? '经业务网关打开；无需登录' : '经业务网关打开；需要业务用户登录'
    const note = item.port ? [role, '经统一网关', anonymous ? '无需登录' : '需个人登录'].join(' · ') : '未记录端口'
    return { title, note }
  }
  const title = item.lan_access ? '在新标签页打开' : '仅宿主机浏览器可访问'
  if (!item.port) return { title, note: '未记录端口' }
  return { title, note: item.lan_access ? undefined : '仅宿主机' }
}

type InstanceAccessCellProps = {
  view: Pick<InstancePageModel, 'isSdk' | 'openSdk' | 'opening' | 'openWeb' | 'openDetail'>
  item: InstanceRow
}

function InstanceAccessCell({ view, item }: InstanceAccessCellProps) {
  const { isSdk, openSdk, opening, openWeb, openDetail } = view
  if (isSdk(item)) return <td className="instance-list-td" data-label="访问入口">
    <button type="button" onClick={() => openSdk(item)} className="instance-button">SDK 调试</button>
    <div className="instance-muted instance-access-note">官方 TypeScript SDK · 同容器调用</div>
  </td>
  const { title, note } = webAccessHints(item)
  return (
    <td className="instance-list-td" data-label="访问入口">
      <button type="button" disabled={item.state !== 'running' || !item.port || opening.has(item.name)}
        onClick={() => openWeb(item.name)} className="instance-button" title={title}>
        {opening.has(item.name) ? '正在打开…' : '打开 Web'}
      </button>
      <div className="instance-muted instance-access-note">{note}</div>
      {item.business_gateway && (item.access_url ? <button type="button" className="instance-access-address" title={item.access_url} aria-label={`查看 ${item.name} 的完整访问地址`} onClick={event => { background('instances/client/openDetail', () => openDetail(item.name, false, false, event.currentTarget)) }}>{item.access_url}</button> : <div className="instance-muted instance-access-note">网关深链尚未核对</div>)}
    </td>
  )
}

const webInstanceOperations = new Map<string, Operation[]>([
  ['running', ['stop', 'restart', 'reload', 'delete']],
  ['stopped', ['start', 'delete']],
  ['absent', ['start', 'delete']],
  ['failed', ['start', 'stop', 'delete']],
])

function instanceRowOperations(sdk: boolean, state?: string): Operation[] {
  if (sdk) return state === 'running' ? ['stop', 'delete'] : ['delete']
  return webInstanceOperations.get(state ?? '') ?? []
}

function InstanceListRow({ view, item }: { view: Pick<InstancePageModel, 'selected' | 'busy' | 'prepare' | 'setSelected' | 'detail' | 'agentName' | 'versionLabel' | 'sourceById' | 'isSdk' | 'openSdk' | 'opening' | 'openWeb' | 'openDetail' | 'detailLoading' | 'loadRuntimeImages' | 'instances'>; item: InstanceRow }) {
  const { selected, busy, prepare, setSelected, detail, agentName, versionLabel, sourceById, isSdk, openDetail, detailLoading, loadRuntimeImages } = view
  const sdk = isSdk(item)
  return (
    <tr data-current={detail?.instance.name === item.name || undefined} data-selected={selected.has(item.name) || undefined}>
      <td className="instance-list-td instance-selection">
        <input type="checkbox" aria-label={`选择实例 ${item.name}`} checked={selected.has(item.name)}
          onChange={event => setSelected(current => {
            const next = new Set(current)
            if (event.target.checked) next.add(item.name)
            else next.delete(item.name)
            return next
          })} />
      </td>
      <td className="instance-list-td instance-name" data-label="实例 / 智能体"><strong>{item.name}</strong><small>{agentName(item.agent_id)}{agentName(item.agent_id) !== item.agent_id ? ` · ${item.agent_id}` : ''}</small></td>
      <td className="instance-list-td instance-source" data-label="登记来源版本"><strong>{versionLabel(item.source_id, item.source_ref)}</strong><small>{sourceById.get(item.source_id || '')?.experiment_id || item.source_id}</small>{!isSdk(item) && <span className="instance-state-badge" data-state={assetState(item) === 'current' ? 'running' : 'unknown'}>{assetLabels[assetState(item)]}</span>}</td>
      <td className="instance-list-td" data-label="运行状态"><span className="instance-state-badge" data-state={instanceState(item.state)}>{stateLabels[instanceState(item.state)]}</span></td>
      <InstanceAccessCell view={view} item={item} />
      <td className="instance-list-td" data-label="操作"><div className="instance-actions">
        <button type="button" onClick={event => openDetail(item.name, false, false, event?.currentTarget)} disabled={detailLoading} className="instance-button">详情</button>
        {!isSdk(item) && <button type="button" onClick={event => { background('instances/client/openDetail', () => openDetail(item.name, false, false, event.currentTarget)); background('instances/client/loadRuntimeImages', loadRuntimeImages) }} disabled={detailLoading || busy} className="instance-button">切换镜像</button>}
        {instanceRowOperations(sdk, item.state).map(operation =>
          <button type="button" key={operation} disabled={busy} onClick={() => prepare(operation, [item.name])} className="instance-button">{labels[operation]}</button>)}
        {item.state === 'unknown' && <span>观察失败，请刷新</span>}
      </div></td>
    </tr>
  )
}

export function InstanceList({ view }: InstanceListProps) {
  const {
    lastListAt, refreshError, loading, detailName, visibleSelected, setSelected, error,
    actionDialog, listLoaded, refreshChanged, listSection, visible, instances,
  } = view
  return (
    <>
      <InstanceBatchActions view={view} />

      {error && !actionDialog ? <div role="alert" className="instance-error">{error}</div> : null}
      {refreshError && <div role="alert" className="instance-error">实例列表读取失败：{refreshError}。{listLoaded ? `当前显示 ${lastListAt} 读取的列表，实例状态待核对。` : '当前无法确认是否有实例。'} <button type="button" className="instance-button" disabled={loading} onClick={() => { background('instances/client/refreshChanged', refreshChanged) }}>重新读取</button></div>}

      <section ref={listSection} tabIndex={-1} aria-label="实例列表" className="instance-list-panel" hidden={Boolean(detailName.current)}>
        <div className="instance-table-wrap"><table className="instance-table">
          <colgroup><col style={{ width: 44 }}/><col style={{ width: '26%' }}/><col style={{ width: '23%' }}/><col style={{ width: '12%' }}/><col style={{ width: '17%' }}/><col/></colgroup>
          <thead>
            <tr>
              <th className="instance-list-th">
                <input type="checkbox" aria-label="全选当前列表实例" disabled={loading || visible.length === 0}
                  checked={visible.length > 0 && visibleSelected === visible.length}
                  ref={element => { if (element) element.indeterminate = visibleSelected > 0 && visibleSelected < visible.length }}
                  onChange={event => setSelected(current => {
                    const next = new Set(current)
                    for (const item of visible) {
                      if (event.target.checked) next.add(item.name)
                      else next.delete(item.name)
                    }
                    return next
                  })} />
              </th>
              <th className="instance-list-th">实例 / 智能体</th><th className="instance-list-th">登记来源</th>
              <th className="instance-list-th">运行状态</th><th className="instance-list-th">访问入口</th><th className="instance-list-th">操作</th>
            </tr>
          </thead>
          <tbody>
            {visible.map(item => (
              <InstanceListRow key={item.name} view={view} item={item} />
            ))}
            {visible.length === 0 && <tr><td colSpan={6} className="instance-empty-list">{loading && !listLoaded ? <LoadingIndicator label="读取实例列表" block /> : !listLoaded ? '实例列表尚未读取，请重新读取。' : instances.length === 0 ? '暂无实例。点击右上角“新建实例”开始创建。' : '没有符合当前筛选条件的实例。请调整状态或搜索内容。'}</td></tr>}
          </tbody>
        </table></div>
        <div className="instance-list-heading"><span className="instance-muted">{listLoaded ? `共 ${visible.length} 条记录${refreshError ? '（上次读取）' : ''} · 运行状态不代表业务验证通过` : loading ? '—' : '实例状态尚未读取'}</span></div>
      </section>
    </>
  )
}
