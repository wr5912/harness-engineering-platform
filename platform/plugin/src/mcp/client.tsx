import { GeneratedCodeBrowser } from '../components/generated-code-browser.tsx'
import { useEffect, useRef, useState } from 'react'
import { useCallback } from 'react'
import { createPortal } from 'react-dom'
import { Menu, MenuItemButton } from '@deepseek-ai/dsh-client-ui-primitives'
import { Manager } from 'harness-mcp-manager-client'
import { copyText } from '../../../../plugins/mcp-manager/clipboard.ts'
import { completeArgumentTemplate, omitUnfilledArguments } from '../../../../plugins/mcp-manager/parameter-schema.ts'
import { SearchSelect } from '../components/search-select.tsx'
import { DetailDrawer } from '../components/detail-drawer.tsx'
import { LoadingIndicator } from '../components/loading-indicator.tsx'
import { CompositionCanvas } from './graph-canvas.tsx'
import { CompositionPanel, useCompositionFullscreen, useCompositionNarrow } from './composition-workbench.tsx'
import { PasswordInput } from './components.tsx'
import { CHANNEL, type PlatformNavigation, type PlatformPageProps } from '../protocol.ts'
import { navigationHash } from '../navigation.ts'
import type { CompositionConfig, CompositionEntry } from './compositions.ts'
import type { ContractStatus } from '../../../mcp/contracts.mts'
import { compositionQueries } from './definition.ts'
import type { McpConfigurationView } from './store.ts'
import type { PlatformUpdates } from '../realtime/client.ts'
import { useQueuedRefresh } from '../realtime/refresh.ts'
import { compositionTestInput, isThreatComposition, ThreatConfigurationFields, ThreatRunResult, threatEditorStyle } from './threat-editor.tsx'
import { background } from '../background.ts'
import { withUiRequestTimeout } from '../ui-request.ts'

type LivePageProps = { updates?: PlatformUpdates; onContext?(context: Record<string, unknown>): void }
type NavigationProps = { target?: PlatformNavigation; onNavigate?(target: PlatformNavigation): void; active?: boolean }
type CompositionAttempt = { execution_id: string; selection_key: string; asset: string; payload: any; state: 'running' | 'unknown' | 'responded'; run_ids?: string[]; message?: string }
type PublicationReceipt = { versionId: string; revision: string; wasRecorded: boolean; state: 'pending' | 'confirmed' | 'observed'; reviewable?: boolean }
type PublicationReceipts = Record<string, PublicationReceipt>
type PublicationPreview = { candidateVersionId: string; candidateDigest: string; version: { implementationDigest: string } }
type ConfigurationState = { status: 'loading' | 'unavailable' | 'ready'; revision?: string; value?: McpConfigurationView['value']; error?: string }
const runQueryTools = compositionQueries.filter(tool => tool.toolName === 'get_composition_run' || tool.toolName === 'get_composition_artifact')
const showAllMcpIds = () => true
const hideJourneyTestIds = (id?: string) => !id?.startsWith('journey-test-')
const compositionTestExample = { scope: { assetIds: [123] } }
const versionDigest = /^[0-9a-f]{64}$/

function defaultCompositionVersion(entry: CompositionEntry) {
  if (entry.draft) return { version: 'draft' as const, versionId: undefined, config: entry.draft }
  if (entry.published) return { version: 'published' as const, versionId: entry.publishedVersionId, config: entry.published }
  const latest = entry.versions?.at(-1)
  if (latest) return { version: 'published' as const, versionId: latest.versionId, config: latest.config }
}

function publicationStorageKey(value: { workspace_id?: string }) {
  return `hep:mcp-publications:${document.baseURI}:${value.workspace_id ?? 'legacy'}`
}

function savedPublications(key: string): PublicationReceipts {
  try {
    const values = JSON.parse(sessionStorage.getItem(key) ?? '{}')
    return Object.fromEntries(Object.entries(values as PublicationReceipts).filter(([id, item]) =>
      /^[a-z0-9-]{1,80}$/.test(id) && item && versionDigest.test(item.versionId) && typeof item.wasRecorded === 'boolean' && typeof item.revision === 'string'
      && ['pending', 'confirmed', 'observed'].includes(item.state)))
  } catch { return {} }
}

function recoverPublications(receipts: PublicationReceipts, entries: CompositionEntry[], checked: boolean) {
  const recovered: PublicationReceipts = {}
  for (const [id, receipt] of Object.entries(receipts)) {
    if (receipt.state !== 'pending') continue
    const entry = entries.find(item => item.id === id)
    if (entry?.publishedVersionId === receipt.versionId || !receipt.wasRecorded && entry?.versions?.some(version => version.versionId === receipt.versionId)) {
      recovered[id] = { ...receipt, state: 'observed' }
      continue
    }
    const reviewable = Boolean(entry?.draft && checked)
    if (reviewable !== Boolean(receipt.reviewable)) recovered[id] = { ...receipt, reviewable }
  }
  return Object.keys(recovered).length ? { ...receipts, ...recovered } : receipts
}

async function readPublicationPreview(rpc: PlatformPageProps['rpc'], payload: Record<string, unknown>, current: any): Promise<PublicationPreview> {
  let dry = current
  if (dry?.mode !== 'dry' || dry.previewRevision !== payload.revision || !dry.candidateVersionId) {
    const preview = await withUiRequestTimeout(rpc.call(CHANNEL, 'mcp/dryRunComposition', payload), '候选发布版本读取')
    if (!preview.ok) throw new Error(preview.error.message)
    dry = preview.value
  }
  if (!versionDigest.test(dry?.candidateVersionId) || !versionDigest.test(dry?.candidateDigest)
    || !versionDigest.test(dry?.version?.implementationDigest)) throw new Error('未取得完整的候选发布版本，请刷新后重新预览。')
  return dry
}

async function requestPublication(rpc: PlatformPageProps['rpc'], payload: Record<string, unknown>) {
  const response = await rpc.call(CHANNEL, 'mcp/publishComposition', payload)
  if (!response.ok && ['aborted', 'module_request_failed'].includes(response.error.code)) throw new Error(response.error.message)
  return response
}

function transportDetail(error: unknown) {
  if (error instanceof Error && error.message) return error.message
  if (typeof error === 'string' && error) return error
  return '运行时未提供错误详情，请查看平台日志'
}

const tabs = [
  { id: 'servers', title: '服务列表' },
  { id: 'groups', title: '工具与资源分组' },
  { id: 'connection', title: '服务与分组 MCP 调试' },
  { id: 'composition', title: '工具组合编排' },
] as const

export function McpPage({ rpc, updates, onContext, target, onNavigate, active = true }: PlatformPageProps & LivePageProps & NavigationProps) {
  const [state, setState] = useState<any>({ status: 'loading' })
  const [page, setPage] = useState<string>(tabs.some(tab => tab.id === target?.tab) ? target!.tab! : 'servers')
  const [toolbarTarget, setToolbarTarget] = useState<HTMLDivElement | null>(null)
  const [connectionTestTarget, setConnectionTestTarget] = useState<HTMLDivElement | null>(null)
  const [publishedService, setPublishedService] = useState<any>(null)
  const [contractStatuses, setContractStatuses] = useState<Record<string, ContractStatus>>({})
  const updateCatalog = (value: { publishedService?: unknown; connections?: { id: string; contract?: ContractStatus }[] }) => {
    setPublishedService(value.publishedService ?? null)
    setContractStatuses(Object.fromEntries((value.connections ?? []).flatMap(({ id, contract }) => contract ? [[id, contract]] : [])))
    setServiceError('')
  }
  const [serviceError, setServiceError] = useState('')
  const [showJourneyTests, setShowJourneyTests] = useState(false)
  const isVisibleMcpId = showJourneyTests ? showAllMcpIds : hideJourneyTestIds
  const managerRoot = useRef<HTMLDivElement>(null)
  const lastServer = useRef<string | undefined>(target?.server_id)
  const lastGroup = useRef<string | undefined>(target?.group_id)
  const locatedServer = useRef('')
  const lastComposition = useRef<{ composition_id: string; version?: 'draft' | 'published'; version_id?: string } | null>(null)
  const compositionContext = useCallback((context: Record<string, unknown>) => {
    if (typeof context.composition_id === 'string') lastComposition.current = {
      composition_id: context.composition_id,
      ...(context.version === 'draft' || context.version === 'published' ? { version: context.version } : {}),
      ...(typeof context.version_id === 'string' ? { version_id: context.version_id } : {}),
    }
    onContext?.(context)
  }, [onContext])
  const [serviceLoaded, setServiceLoaded] = useState(false)
  useEffect(() => {
    if (active && target?.page === 'mcp' && tabs.some(tab => tab.id === target.tab)) setPage(target.tab!)
  }, [active, target?.page, target?.tab])
  const refreshConfiguration = useQueuedRefresh(active, async () => {
    await Promise.allSettled([
      withUiRequestTimeout(rpc.call(CHANNEL, 'mcp/configuration', {}), 'MCP 数据配置读取').then(response => {
        setState(response.ok ? { status: 'ready', writable: true, ...(response.value as object) }
          : (previous: any) => previous.status === 'ready' ? { ...previous, error: response.error.message }
            : { status: 'unavailable', error: response.error.message })
      }).catch(error => setState((previous: any) => previous.status === 'ready'
        ? { ...previous, error: `读取 MCP 数据配置失败：${transportDetail(error)}` }
        : { status: 'unavailable', error: `读取 MCP 数据配置失败：${transportDetail(error)}` })),
      page === 'composition' ? Promise.resolve() : withUiRequestTimeout(rpc.call(CHANNEL, 'mcp/list', {}), 'MCP 服务目录读取').then(response => {
        if (response.ok) updateCatalog(response.value as Parameters<typeof updateCatalog>[0])
        else setServiceError(response.error.message)
      }).catch(error => setServiceError(`读取已发布组合服务失败：${transportDetail(error)}`)).finally(() => setServiceLoaded(true)),
    ])
  })
  useEffect(() => { background('mcp/client/refreshConfiguration', refreshConfiguration) }, [rpc])
  useEffect(() => updates?.subscribe(() => {
    if (updates.getSnapshot().domains.includes('mcp')) background('mcp/client/refreshConfiguration', refreshConfiguration)
  }), [updates])
  useEffect(() => {
    if (active && page !== 'composition') onContext?.({ page: 'mcp', tab: page, server_id: target?.server_id, group_id: target?.group_id })
  }, [active, page, target?.server_id, target?.group_id, onContext])
  const servers = state.status === 'ready' ? [...(state.value?.servers ?? []), ...(publishedService ? [publishedService] : [])] : []
  const missingServer = active && page !== 'composition' && target?.server_id && isVisibleMcpId(target.server_id) && serviceLoaded && state.status === 'ready' && !servers.some((server: any) => server.id === target.server_id)
  useEffect(() => {
    if (!active || page !== 'servers' || !target?.server_id) { locatedServer.current = ''; return }
    if (state.status !== 'ready' || !isVisibleMcpId(target.server_id) || !servers.some((server: any) => server.id === target.server_id) || locatedServer.current === target.server_id) return
    const root = managerRoot.current
    if (!root) return
    const locate = () => {
      const item = [...root.querySelectorAll<HTMLButtonElement>('.mcp-list-item')].find(button => button.dataset.serverId === target.server_id)
      const detail = root.querySelector<HTMLElement>('.mcp-layout > .mcp-card:not(.mcp-sidebar)')
      if (item?.getAttribute('aria-current') !== 'true' || !detail) return false
      locatedServer.current = target.server_id!
      detail.tabIndex = -1
      detail.scrollIntoView({ block: 'start' })
      detail.focus({ preventScroll: true })
      return true
    }
    const observer = new MutationObserver(() => { if (locate()) observer.disconnect() })
    observer.observe(root, { childList: true, subtree: true, attributes: true, attributeFilter: ['aria-current'] })
    const frame = requestAnimationFrame(() => { if (locate()) observer.disconnect() })
    return () => { if (typeof cancelAnimationFrame === 'function') cancelAnimationFrame(frame); observer.disconnect() }
  }, [active, page, target?.server_id, state.status, state.revision, publishedService, isVisibleMcpId])
  function selectTab(next: string) {
    setPage(next)
    if (active) onNavigate?.({ page: 'mcp', tab: next,
      ...(next === 'composition' ? target?.composition_id ? { composition_id: target.composition_id, version: target.version, version_id: target.version_id } : lastComposition.current ?? {} : {}),
      ...(next !== 'composition' ? target?.group_id || lastGroup.current ? { group_id: target?.group_id ?? lastGroup.current } : { server_id: target?.server_id ?? lastServer.current } : {}) })
  }
  return <main className="harness-mcp-page" aria-label="MCP 管理">
    <header className="harness-page-heading harness-mcp-page-heading">
      <h1>MCP 管理</h1>
      <div className="harness-mcp-heading-actions" ref={setConnectionTestTarget}>
        <label className="harness-mcp-test-visibility"><input type="checkbox" role="switch" checked={showJourneyTests} onChange={event => setShowJourneyTests(event.target.checked)} />显示旅程测试配置</label>
        <button type="button" className="harness-primary" disabled={state.status !== 'ready'} onClick={() => { selectTab('servers'); requestAnimationFrame(() => managerRoot.current?.querySelector<HTMLButtonElement>('.mcp-service-layout .mcp-add')?.click()) }}>＋ 接入服务</button>
      </div>
    </header>
    <div className="harness-mcp-module-toolbar">
      <nav className="harness-mcp-toolbar harness-mcp-tabs" aria-label="MCP 工作区">{tabs.map(tab => <button key={tab.id} type="button" aria-current={page === tab.id ? 'page' : undefined} onClick={() => selectTab(tab.id)}>{tab.title}</button>)}</nav>
      {page === 'groups' && <div className="harness-mcp-actions harness-mcp-group-actions" ref={setToolbarTarget} />}
    </div>
    {page !== 'groups' && <div className="harness-mcp-actions harness-mcp-save-actions" ref={setToolbarTarget} />}
    {state.error && <p role="alert">{state.error}</p>}
    {state.status === 'loading' && page !== 'composition' && <LoadingIndicator label="读取 MCP 配置" block />}
    {serviceError && <p role="alert">{serviceError}</p>}
    {missingServer && <p role="alert">服务 ID <code>{target.server_id}</code> 不存在。请选择其他服务，或检查此链接。</p>}
    <div ref={managerRoot} hidden={page === 'composition'}>
      {target?.server_id && isVisibleMcpId(target.server_id) && page === 'servers' && <button type="button" className="harness-mcp-return" onClick={() => {
        const item = managerRoot.current?.querySelector<HTMLElement>('.mcp-sidebar [aria-current="true"]')
        item?.scrollIntoView({ block: 'nearest' }); item?.focus()
      }}>返回服务列表</button>}
      {state.status === 'ready' && <Manager view={page} active={active && serviceLoaded} connectionTestTarget={connectionTestTarget} onValidationError={() => selectTab('servers')} publishedService={publishedService} isVisibleMcpId={isVisibleMcpId} selectedServerId={target?.server_id} selectedGroupId={target?.group_id} PasswordInput={PasswordInput} SearchSelect={SearchSelect} renderToolbar={(control, container) => createPortal(control, container)} onOpenView={(view, serverId, groupId) => {
      lastServer.current = serverId
      lastGroup.current = groupId
      setPage(view)
      if (active) onNavigate?.({ page: 'mcp', tab: view, server_id: serverId, group_id: groupId })
    }} onSelectGroupId={group_id => {
      lastGroup.current = group_id
      lastServer.current = undefined
      if (active) onNavigate?.({ page: 'mcp', tab: page, group_id })
    }} onSelectServerId={server_id => {
      lastGroup.current = undefined
      lastServer.current = server_id
      if (active) onNavigate?.({ page: 'mcp', tab: page, ...(server_id ? { server_id } : {}) })
      if (server_id && page === 'servers') requestAnimationFrame(() => {
        const detail = managerRoot.current?.querySelector<HTMLElement>('.mcp-layout > .mcp-card:not(.mcp-sidebar)')
        if (detail) { detail.tabIndex = -1; detail.scrollIntoView({ block: 'start' }); detail.focus() }
      })
    }} toolbarTarget={page === 'composition' ? null : toolbarTarget} form={{ state: { ...state, contractStatuses }, acceptContract: async (serverId, digest) => {
      const response = await rpc.call(CHANNEL, 'mcp/acceptContract', { serverId, digest })
      await refreshConfiguration()
      if (response.ok) updates?.invalidate(['mcp'])
      return response
    } }} write={async (ops, revision) => {
      try {
        const response = await rpc.call(CHANNEL, 'mcp/saveConfiguration', { ops, revision })
        if (response.ok) {
          setState({ status: 'ready', writable: true, ...(response.value as object) })
          updates?.invalidate(['mcp'])
        }
        return response
      } catch { return { ok: false, error: { message: 'MCP 数据配置保存失败，请检查连接后重试。' } } }
    }} />}</div>
    <div hidden={page !== 'composition'}><CompositionPage rpc={rpc} configuration={state} isVisibleMcpId={isVisibleMcpId} updates={updates} active={active && page === 'composition'} target={target} onNavigate={onNavigate} onContext={compositionContext} onCatalogChange={value => { updateCatalog(value); setServiceLoaded(true) }} /></div>
  </main>
}

function CompositionPage({ rpc, configuration, onCatalogChange, updates, onContext, active, target, onNavigate, isVisibleMcpId = hideJourneyTestIds }: PlatformPageProps & LivePageProps & NavigationProps & { configuration: ConfigurationState; active: boolean; isVisibleMcpId?(id?: string): boolean; onCatalogChange(value: any): void }) {
  const [data, setData] = useState<any>(null)
  const [selection, setSelection] = useState<{ id: string; version: 'draft' | 'published'; versionId?: string } | null>(null)
  const [editorDraft, setEditor] = useState<{ id?: string; revision: string; value: CompositionConfig } | null>(null)
  const hiddenEditor = Boolean(editorDraft && !isVisibleMcpId(editorDraft.id))
  const editor = hiddenEditor ? null : editorDraft
  const [recoveryDraft, setRecoveryDraft] = useState<{ id?: string; revision: string; value: CompositionConfig } | null>(null)
  const [conflictDetected, setConflictDetected] = useState(false)
  const [mappingValid, setMappingValid] = useState(true)
  useEffect(() => { setMappingValid(true) }, [editor?.id, editor?.value.kind])
  const [testInputDraft, setTestInputDraft] = useState<{ selectionKey: string; value: string } | null>(null)
  const [continuedRun, setContinuedRun] = useState<{ selectionKey: string; runId: string } | null>(null)
  const [rawResult, setResult] = useState<any>(null)
  const [error, setError] = useState('')
  const [catalogError, setCatalogError] = useState('')
  const [notice, setNotice] = useState('')
  const [publications, setPublications] = useState<PublicationReceipts>({})
  const publicationBook = useRef<{ key: string; receipts: PublicationReceipts }>({ key: '', receipts: {} })
  const publicationRequests = useRef(new Set<string>())
  const [busy, setBusy] = useState(false)
  const [catalogLoading, setCatalogLoading] = useState(true)
  const [pendingAction, setPendingAction] = useState('')
  const [attempt, setAttempt] = useState<CompositionAttempt | null>(null)
  const [recoveredRuns, setRecoveredRuns] = useState<any[]>([])
  const [selectedNode, setSelectedNode] = useState('getAsset')
  const [frozenGraph, setFrozenGraph] = useState<{ key: string; graph?: any; error?: string } | null>(null)
  const [subflows, setSubflows] = useState<{ title: string; graph: any }[]>([])
  const [parents, setParents] = useState<NonNullable<typeof selection>[]>([])
  const [preview, setPreview] = useState<'config' | 'source' | null>(null)
  const previewRef = useRef<HTMLDivElement>(null)
  const moreRef = useRef<HTMLButtonElement>(null)
  useEffect(() => { if (!preview) return; previewRef.current?.focus(); return () => moreRef.current?.focus() }, [preview])
  useEffect(() => { setPreview(null) }, [target?.composition_id, target?.version, target?.version_id])
  const requestId = useRef(0)
  const actionId = useRef(0)
  const detailRef = useRef<HTMLElement>(null)
  const { fullscreen, setFullscreen } = useCompositionFullscreen(detailRef, active)
  const narrow = useCompositionNarrow()
  const [listOpen, setListOpen] = useState(true)
  const [nodeOpen, setNodeOpen] = useState(false)
  const [testOpen, setTestOpen] = useState(false)
  const [moreOpen, setMoreOpen] = useState(false)
  const locatedComposition = useRef('')
  type SchemaView = { inputSchema?: Record<string, unknown>; bindingError?: string }
  const allEntries: (Omit<CompositionEntry, 'versions'> & SchemaView & { versions?: (NonNullable<CompositionEntry['versions']>[number] & SchemaView)[];
    draftInputSchema?: Record<string, unknown>; draftBindingError?: string; reviewTools?: { service: string; tool: string }[] })[] = data?.compositions ?? []
  const entries = allEntries.filter(item => isVisibleMcpId(item.id))
  const listItems = entries.flatMap(item => {
    const fallback = defaultCompositionVersion(item)
    return fallback ? [{ item, ...fallback }] : []
  })
  const requestedEntry = allEntries.find(item => item.id === target?.composition_id)
  const requestedDefault = !target?.version && !target?.version_id && requestedEntry ? defaultCompositionVersion(requestedEntry) : undefined
  const routeVersion = target?.version ?? requestedDefault?.version ?? 'published'
  const routeVersionId = target?.version_id || requestedDefault?.versionId
  const routeMatchesSelection = !target?.composition_id || target.composition_id === selection?.id
    && routeVersion === selection.version && routeVersionId === selection.versionId
  const result = routeMatchesSelection ? rawResult : null
  useEffect(() => {
    if (routeMatchesSelection) return
    actionId.current++
    setResult(null); setError(''); setNotice(''); setBusy(false)
  }, [target?.composition_id, routeVersion, routeVersionId])
  useEffect(() => updates?.subscribe(() => {
    if (updates.getSnapshot().domains.includes('mcp')) background('mcp/client/refreshCatalog', refreshCatalog)
  }), [updates])
  useEffect(() => {
    if (!editorDraft && !recoveryDraft) return
    const protect = (event: BeforeUnloadEvent) => { event.preventDefault(); event.returnValue = '' }
    window.addEventListener('beforeunload', protect)
    return () => window.removeEventListener('beforeunload', protect)
  }, [editorDraft, recoveryDraft])
  useEffect(() => {
    if (active) onContext?.({ page: 'mcp', tab: 'composition', composition_id: selection?.id, version: selection?.version, version_id: selection?.versionId })
  }, [active, selection, onContext])
  useEffect(() => {
    if (!active || target?.page !== 'mcp' || target.tab !== 'composition' || !target.composition_id) return
    if (!target.version && !target.version_id && !data) return
    const next = { id: target.composition_id, version: routeVersion, versionId: routeVersionId }
    setSelection(current => current?.id === next.id && current.version === next.version && current.versionId === next.versionId ? current : next)
  }, [active, data, target?.page, target?.tab, target?.composition_id, routeVersion, routeVersionId])
  useEffect(() => {
    if (active && selection && !target?.composition_id) onNavigate?.({ page: 'mcp', tab: 'composition', composition_id: selection.id,
      version: selection.version, ...(selection.versionId ? { version_id: selection.versionId } : {}), replace: true })
  }, [active, selection, target?.composition_id, onNavigate])
  const hiddenSelection = !isVisibleMcpId(selection?.id)
  const entry = entries.find(item => item.id === selection?.id)
  const reviewTools = selection?.version === 'draft' ? entry?.reviewTools ?? [] : []
  const frozenVersion = selection?.versionId && selection.version === 'published' ? entry?.versions?.find(item => item.versionId === selection.versionId) : undefined
  const config = selection && (selection.version === 'draft' ? entry?.draft : selection.versionId ? frozenVersion?.config : entry?.published)
  useEffect(() => {
    if (!active || target?.page !== 'mcp' || target.tab !== 'composition') { locatedComposition.current = ''; return }
    if (!target.composition_id || !data || hiddenSelection || !selection || !routeMatchesSelection) return
    const routeKey = `${target.composition_id}:${selection.version}:${selection.versionId ?? ''}`
    if (locatedComposition.current === routeKey) return
    const frame = requestAnimationFrame(() => {
      if (!detailRef.current) return
      locatedComposition.current = routeKey
      detailRef.current.scrollIntoView({ block: 'start' })
      detailRef.current.focus({ preventScroll: true })
    })
    return () => { if (typeof cancelAnimationFrame === 'function') cancelAnimationFrame(frame) }
  }, [active, target?.page, target?.tab, target?.composition_id, data, selection, hiddenSelection, routeMatchesSelection])
  const historical = !hiddenSelection && selection?.version === 'published' && Boolean(selection.versionId) && selection.versionId !== entry?.publishedVersionId
  const selectionKey = selection ? `${selection.id}:${selection.version}:${selection.versionId ?? ''}` : ''
  const publication = selection && publications[selection.id]
  const checkingPublication = publication?.state === 'pending'
  useEffect(() => { setSubflows([]); setSelectedNode(''); setNodeOpen(false); setMoreOpen(false) }, [selectionKey])
  useEffect(() => { if (!active || editor) { setNodeOpen(false); setTestOpen(false); setMoreOpen(false) } }, [active, Boolean(editor)])
  useEffect(() => {
    if (!historical || !selection) { setFrozenGraph(null); return }
    let cancelled = false
    setFrozenGraph({ key: selectionKey })
    void rpc.call(CHANNEL, 'mcp/compositionGraph', { compositionId: selection.id, versionId: selection.versionId }).then(response => {
      if (!cancelled) setFrozenGraph(response.ok ? { key: selectionKey, graph: response.value } : { key: selectionKey, error: response.error.message })
    }).catch(() => { if (!cancelled) setFrozenGraph({ key: selectionKey, error: '无法读取此固定版本的流程图，请刷新重试。' }) })
    return () => { cancelled = true }
  }, [historical, selectionKey, data?.revision])
  const currentSelection = useRef(selectionKey)
  currentSelection.current = selectionKey
  const storageKey = `hep:mcp-composition-executions:${document.baseURI}:${data?.workspace_id ?? 'legacy'}`
  const unresolved = attempt?.selection_key === selectionKey && attempt.state !== 'responded'
  function remembered() {
    try { return JSON.parse(sessionStorage.getItem(storageKey) || '{}') as Record<string, CompositionAttempt> } catch { return {} }
  }
  function remember(value: CompositionAttempt | null, key = selectionKey) {
    try {
      const values = remembered()
      if (value) values[key] = { execution_id: value.execution_id, selection_key: value.selection_key, asset: value.asset, payload: value.payload, state: 'unknown' }
      else delete values[key]
      sessionStorage.setItem(storageKey, JSON.stringify(values))
      return true
    } catch { return false }
  }
  function acceptReceipt(value: any, original: CompositionAttempt) {
    const next = { ...original, state: value.state as CompositionAttempt['state'], run_ids: value.run_ids ?? [], message: value.message }
    setAttempt(next)
    setResult(value.state === 'responded' ? value.result : null)
  }
  async function recover(original = attempt, restoring = false) {
    if (!original || busy && !restoring) return
    const id = ++actionId.current
    setBusy(true); setPendingAction('compositionExecution'); setError('')
    try {
      const response = await rpc.call(CHANNEL, 'mcp/compositionExecution', { execution_id: original.execution_id })
      if (id !== actionId.current || currentSelection.current !== original.selection_key) return
      if (!response.ok) { setAttempt({ ...original, state: 'unknown', message: response.error.message }); return }
      acceptReceipt(response.value, original)
    } catch { if (id === actionId.current) setAttempt({ ...original, state: 'unknown', message: '暂时无法读取原执行回执；输入和执行标识已保留，请稍后继续核对。' }) }
    finally { if (id === actionId.current) { setBusy(false); setPendingAction('') } }
  }
  useEffect(() => {
    if (!selectionKey || !data) return
    const saved = remembered()[selectionKey]
    setAttempt(saved ?? null); setRecoveredRuns([])
    setTestInputDraft(saved && continuedRun?.selectionKey !== selectionKey ? { selectionKey, value: saved.asset } : null)
    if (saved) { setResult(null); background('mcp/client/recover', () => recover(saved, true)) }
  }, [selectionKey, data?.workspace_id, Boolean(data)])
  const threat = isThreatComposition(config)
  const workflow = Boolean(config?.workflow)
  const currentSchema = data?.extension?.workflows?.find((item: any) => item.id === config?.workflow)?.inputSchema
  const inputSchema: Record<string, unknown> | undefined = selection?.version === 'draft'
    ? entry?.draftInputSchema ?? (entry?.draftBindingError ? undefined : currentSchema)
    : frozenVersion?.inputSchema ?? (historical || entry?.bindingError ? undefined : entry?.inputSchema ?? (config?.flowDigest ? undefined : currentSchema))
  const continuedRunId = continuedRun?.selectionKey === selectionKey ? continuedRun.runId : undefined
  const asset = testInputDraft?.selectionKey === selectionKey ? testInputDraft.value
    : continuedRunId ?? (workflow && inputSchema ? completeArgumentTemplate(inputSchema, compositionTestExample) : '')
  function setAsset(value: string) { setTestInputDraft({ selectionKey, value }) }
  let testInput: Record<string, unknown> = {}, inputError = ''
  try {
    const input = workflow ? JSON.parse(asset || '{}') : compositionTestInput(config || undefined, asset)
    if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error()
    testInput = workflow && inputSchema ? omitUnfilledArguments(inputSchema, input) : input
  } catch { inputError = '请输入有效的 JSON 对象' }
  const allConnections = data?.connections ?? []
  const registeredConnections = allConnections.filter((item: any) => isVisibleMcpId(item.id))
  const connections = registeredConnections.filter((item: any) => item.kind === 'openapi')
  const extensionReady = config?.flow ? Boolean(data?.extension?.flow) : workflow ? Boolean(inputSchema) : config?.kind ? Boolean(data?.extension?.stages) : true
  const upstream = extensionReady && config && (config.kind === 'threat-stage'
    ? [config.bindings?.socConnectionId, config.bindings?.reportConnectionId].every(id => allConnections.some((item: any) => item.id === id))
    : workflow ? Object.values(config.connections ?? {}).every(id => allConnections.some((item: any) => item.id === id)) : config.kind === 'composite' ? config.steps?.every(step => allEntries.find(item => item.id === step.compositionId)?.versions?.some(version => version.versionId === step.versionId))
      : [config.connectionId, ...(config.flow ? [config.alertsConnectionId] : [])].every(id => allConnections.some((item: any) => item.id === id && item.kind === 'openapi')))
  const rootGraph = result?.graph ?? (historical ? frozenGraph?.key === selectionKey ? frozenGraph.graph : undefined : selection && data?.compositions.find((item: any) => item.id === selection.id)?.graphs?.[selection.version])
  const graph = subflows.at(-1)?.graph ?? rootGraph
  const nodes = graph?.nodes ?? []
  const node = nodes.find((item: any) => item.id === selectedNode) ?? nodes[0]
  const trace = result?.result?.trace?.find((item: any) => node && ((node.step && item.step === node.step) || item.step === node.id || item.stage === node.operationId))

  const run = result?.result
  const nextStage = result?.ok === true && config?.kind === 'threat-stage' && run?.run_id && ['completed', 'skipped'].includes(run.phase_status)
    ? config.stage === 'collect' ? run.status === 'completed' ? 'writeback' : run.route === 'five_source' ? 'infer' : null
      : config.stage === 'infer' ? 'writeback' : config.stage === 'writeback' && run.status === 'completed' ? 'report' : null
    : null
  const continuations = nextStage ? entries.flatMap(item => {
    const version = selection?.version === 'draft' && item.draft ? 'draft' as const : 'published' as const
    const next = item[version]
    return next?.kind === 'threat-stage' && next.stage === nextStage && next.bindings?.socConnectionId === config?.bindings?.socConnectionId && next.bindings?.reportConnectionId === config?.bindings?.reportConnectionId
      ? [{ entry: item, version, config: next }] : []
  }) : []
  const carriedRun = continuedRunId === asset ? continuedRunId : null

  function storePublications(key: string, receipts: PublicationReceipts) {
    publicationBook.current = { key, receipts }
    setPublications(receipts)
    try { sessionStorage.setItem(key, JSON.stringify(receipts)) }
    catch { /* 会话存储不可用时继续在本页保留回执。 */ }
  }

  function accept(value: any, checked = false) {
    const key = publicationStorageKey(value)
    const receipts = publicationBook.current.key === key ? publicationBook.current.receipts : savedPublications(key)
    const recovered = recoverPublications(receipts, value.compositions, checked)
    if (publicationBook.current.key !== key || recovered !== receipts) storePublications(key, recovered)
    setCatalogLoading(false)
    setCatalogError('')
    setData(value)
    onCatalogChange(value)
    setSelection(current => {
      if (current || target?.composition_id) return current
      for (const item of value.compositions as CompositionEntry[]) {
        if (!isVisibleMcpId(item.id)) continue
        const fallback = defaultCompositionVersion(item)
        if (fallback) return { id: item.id, version: fallback.version, versionId: fallback.versionId }
      }
      return null
    })
  }
  const refreshCatalog = useQueuedRefresh(active, async () => {
    const id = ++requestId.current
    setCatalogLoading(true)
    try {
      const response = await withUiRequestTimeout(rpc.call(CHANNEL, 'mcp/list', {}), 'MCP 编排目录读取')
      if (id !== requestId.current) return
      if (response.ok) { accept(response.value, true); setConflictDetected(false) }
      else setCatalogError(response.error.message)
    } catch (error) { if (id === requestId.current) setCatalogError(transportDetail(error)) }
    finally { if (id === requestId.current) setCatalogLoading(false) }
  })
  useEffect(() => { background('mcp/client/refreshCatalog', refreshCatalog); return () => { requestId.current++ } }, [rpc, configuration.status, configuration.revision])

  function select(item: CompositionEntry, version: 'draft' | 'published', versionId?: string, focus = true, preserveParents = false) {
    if (!preserveParents) setParents([])
    const next = { id: item.id, version, ...(versionId ? { versionId } : {}) }
    if (focus && selection?.id === next.id && selection.version === next.version && selection.versionId === next.versionId) {
      requestAnimationFrame(() => { detailRef.current?.scrollIntoView({ block: 'start' }); detailRef.current?.focus() })
      return
    }
    actionId.current++
    setSelection(next); setResult(null); setError(''); setNotice(''); setTestInputDraft(null); setContinuedRun(null); setBusy(false)
    if (active) onNavigate?.({ page: 'mcp', tab: 'composition', composition_id: item.id, version, ...(versionId ? { version_id: versionId } : {}) })
    if (focus) requestAnimationFrame(() => { detailRef.current?.scrollIntoView({ block: 'start' }); detailRef.current?.focus() })
  }
  function exportDraft(value: CompositionConfig, download: boolean, label = '草稿') {
    const content = JSON.stringify(value, null, 2)
    if (!download) {
      void copyText(content).then(() => setNotice(`${label}已复制。`)).catch(() => setError(`无法自动复制，请下载${label}。`))
      return
    }
    const url = URL.createObjectURL(new Blob([content], { type: 'application/json' }))
    const link = document.createElement('a')
    link.href = url; link.download = `mcp-composition-${entry?.id || 'draft'}-${selection?.version || 'draft'}.json`; link.click()
    setTimeout(() => URL.revokeObjectURL(url), 0)
  }
  async function action(endpoint: string, payload: any) {
    if (busy) return
    const id = ++actionId.current
    setBusy(true); setPendingAction(endpoint); setResult(null); setError(''); setNotice('')
    try {
      const response = await rpc.call(CHANNEL, `mcp/${endpoint}`, payload)
      if (id !== actionId.current) return
      if (!response.ok) {
        setError(response.error.message)
        if (endpoint === 'saveCompositionDraft' && /变化|冲突|版本/.test(response.error.message)) {
          setConflictDetected(true)
          try {
            const latest = await rpc.call(CHANNEL, 'mcp/list', {})
            if (id === actionId.current && latest.ok) accept(latest.value)
          } catch { /* 保留原冲突信息与本地草稿，由用户手动重试读取。 */ }
        }
        return
      }
      const value = response.value as any
      if (endpoint === 'saveCompositionDraft') {
        requestId.current++
        const saved = editor?.id ? value.compositions.find((item: CompositionEntry) => item.id === editor.id) : value.compositions.at(-1)
        accept(value); setEditor(null); setRecoveryDraft(null); setConflictDetected(false); select(saved, 'draft', undefined, false)
      } else if (['withdrawComposition', 'deleteComposition'].includes(endpoint)) {
        accept(value); setSelection(null)
        setNotice(endpoint === 'withdrawComposition' ? '已下架，新调用已停止；已有记录保留。' : '已删除编排及其源码、文档和发布包；历史运行记录保留。')
      } else setResult(endpoint === 'dryRunComposition' ? { ...value, previewRevision: payload.revision } : value)
      if (['saveCompositionDraft', 'withdrawComposition', 'deleteComposition'].includes(endpoint)) updates?.invalidate(['mcp'])
    } catch (error) { if (id === actionId.current) setError(`组合操作未完成：${transportDetail(error)}`) }
    finally { if (id === actionId.current) { setBusy(false); setPendingAction('') } }
  }
  const selectedPayload = { compositionId: entry?.id, version: selection?.version, ...(selection?.versionId ? { versionId: selection.versionId } : {}), revision: data?.revision, input: testInput }
  function restorePublication(key: string, compositionId: string, pending: PublicationReceipt, previous?: PublicationReceipt) {
    const receipts = { ...publicationBook.current.receipts }
    const latest = receipts[compositionId]
    if (latest?.state !== 'pending' || latest.versionId !== pending.versionId || latest.revision !== pending.revision) return
    if (previous) receipts[compositionId] = previous
    else delete receipts[compositionId]
    storePublications(key, receipts)
  }

  function readPublishedCatalog(value: any, request: number) {
    if (request !== requestId.current) {
      background('mcp/client/refreshCatalog', refreshCatalog)
      return
    }
    if (value.catalogRefreshError) {
      setCatalogLoading(false)
      setCatalogError(value.catalogRefreshError)
    } else accept(value)
  }

  async function publish() {
    const key = publicationBook.current.key
    const requestKey = `${key}:${entry?.id}`
    if (!entry || !data || busy || publicationBook.current.receipts[entry.id]?.state === 'pending' || publicationRequests.current.has(requestKey)) return
    const compositionId = entry.id
    publicationRequests.current.add(requestKey)
    const id = ++actionId.current
    const payload = selectedPayload
    setBusy(true); setPendingAction('publishComposition'); setError(''); setNotice('')
    let dispatched = false
    try {
      const dry = await readPublicationPreview(rpc, payload, result)
      if (id !== actionId.current || currentSelection.current !== selectionKey || publicationBook.current.key !== key) return

      const receipt: PublicationReceipt = {
        versionId: dry.candidateVersionId, revision: data.revision, state: 'pending',
        wasRecorded: entry.publishedVersionId === dry.candidateVersionId || Boolean(entry.versions?.some(version => version.versionId === dry.candidateVersionId)),
      }
      const previous = publicationBook.current.receipts[compositionId]
      storePublications(key, { ...publicationBook.current.receipts, [compositionId]: receipt })
      const catalogRequest = ++requestId.current
      setCatalogLoading(false)
      dispatched = true
      const response = await requestPublication(rpc, {
        ...payload, expectedVersionId: receipt.versionId, expectedCandidateDigest: dry.candidateDigest, expectedImplementationDigest: dry.version.implementationDigest,
      })
      if (publicationBook.current.key !== key) return
      if (!response.ok) {
        restorePublication(key, compositionId, receipt, previous)
        if (id === actionId.current) setError(response.error.message)
        return
      }
      const value = response.value as any
      if (value.publication?.compositionId !== compositionId || value.publication?.versionId !== receipt.versionId) {
        background('mcp/client/refreshCatalog', refreshCatalog)
        return
      }
      storePublications(key, { ...publicationBook.current.receipts, [compositionId]: { ...receipt, state: 'confirmed' } })
      readPublishedCatalog(value, catalogRequest)
      if (id === actionId.current) setResult(value.dry)
      updates?.invalidate(['mcp'])
    } catch (error) {
      if (!dispatched && id === actionId.current) setError(`发布前预检失败：${transportDetail(error)}`)
      else if (dispatched && publicationBook.current.key === key) background('mcp/client/refreshCatalog', refreshCatalog)
    } finally {
      publicationRequests.current.delete(requestKey)
      if (id === actionId.current) { setBusy(false); setPendingAction('') }
    }
  }

  function createDraft() {
    if (!data) return
    setError(''); setNotice('')
    setEditor({ revision: data.revision, value: { toolName: '', title: '', description: '', connectionId: '' } })
  }
  async function execute() {
    if (busy || unresolved) return
    const executionId = `graph-${globalThis.crypto?.randomUUID?.() ?? `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`}`
    const original: CompositionAttempt = { execution_id: executionId, selection_key: selectionKey, asset, payload: { ...selectedPayload, execution: { execution_id: executionId } }, state: 'running' }
    if (!remember(original)) { setError('无法保存本次执行身份，尚未派发；请允许浏览器会话存储后重试。'); return }
    const id = ++actionId.current
    setAttempt(original); setBusy(true); setPendingAction('executeComposition'); setResult(null); setRecoveredRuns([]); setError('')
    try {
      const response = await rpc.call(CHANNEL, 'mcp/executeComposition', original.payload)
      if (id !== actionId.current || currentSelection.current !== original.selection_key) return
      if (!response.ok) { remember(null, original.selection_key); setAttempt(null); setError(response.error.message); return }
      const value = response.value as any
      acceptReceipt(value.execution_receipt ?? { state: 'responded', result: value }, original)
    } catch (error) { if (id === actionId.current) setAttempt({ ...original, state: 'unknown', message: `未收到执行回执（传输原因：${transportDetail(error)}），远端可能已经执行。请核对原请求，平台不会自动再次执行。` }) }
    finally { if (id === actionId.current) { setBusy(false); setPendingAction('') } }
  }
  async function readOriginalRun(runId: string) {
    const id = ++actionId.current
    setBusy(true); setError('')
    try {
      const response = await rpc.call(CHANNEL, 'mcp/compositionRun', { run_id: runId })
      if (id !== actionId.current) return
      if (!response.ok) throw new Error(response.error.message)
      setRecoveredRuns(previous => [...previous.filter(run => run.run_id !== runId), response.value])
    } catch (error) { if (id === actionId.current) setError(error instanceof Error ? error.message : '无法读取原运行') }
    finally { if (id === actionId.current) setBusy(false) }
  }
  const conflict = Boolean(editor && data && (conflictDetected || editor.revision !== data.revision))
  const missingConnection = Boolean(editor && !editor.value.kind && (!editor.value.connectionId || editor.value.flow && !editor.value.alertsConnectionId))
  const publicationTarget: PlatformNavigation | undefined = publication && selection
    ? { page: 'mcp', tab: 'composition', composition_id: selection.id, version: 'published', version_id: publication.versionId }
    : undefined
  const canPreparePublication = Boolean(checkingPublication && publication?.reviewable && selection?.version === 'draft' && entry?.draft
    && !publicationRequests.current.has(`${publicationBook.current.key}:${entry.id}`) && !catalogError && !catalogLoading && !busy)

  function repreparePublication() {
    if (!canPreparePublication || !selection) return
    const { key, receipts } = publicationBook.current
    if (receipts[selection.id]?.state !== 'pending' || !receipts[selection.id].reviewable) return
    const next = { ...receipts }
    delete next[selection.id]
    storePublications(key, next)
    setResult(null); setError(''); setTestOpen(true)
    setNotice(publication?.revision === data.revision
      ? '原发布结果仍待核对。目录仍为原修订，请核对输入后重新预览。'
      : '原发布结果仍待核对。目录修订已变化，请核对当前草稿和输入后重新预览。')
  }
  const versionOptions = entry ? [
    ...(entry.draft ? [{ value: 'draft', label: '草稿', group: '草稿' }] : []),
    ...(entry.published ? [{ value: entry.publishedVersionId ?? 'published', label: '当前发布版本', description: entry.publishedVersionId, group: '已发布' }] : []),
    ...(entry.versions ?? []).filter(version => !entry.published || version.versionId !== entry.publishedVersionId).map(version => ({ value: version.versionId, label: `历史版本 ${version.versionId.slice(0, 12)}`, description: `${version.versionId} · ${version.publishedAt ?? '发布时间未记录'}`, group: '历史版本' })),
  ] : []
  const viewingDraft = selection?.version === 'draft'
  const versionStatus = viewingDraft
    ? entry?.published ? '正在查看草稿 · 已有发布版本' : '草稿尚未发布'
    : historical ? '历史发布版本，只读查看' : '当前版本已发布'
  const published = entry?.published
  const service = data?.publishedService
  const serviceHasTool = published && service?.tools?.names?.includes(published.toolName)
  const bindings = published && service && configuration.value?.groups
    ? (configuration.value.groups as { id: string; members: { serverId: string; names: string[] }[] }[]).flatMap(group => {
      if (!isVisibleMcpId(group.id)) return []
      const member = group.members.find(item => item.serverId === service.id && item.names.includes(published.toolName))
      return member ? [{ id: group.id, missing: published.engine === 'lfx' ? runQueryTools.filter(tool => !member.names.includes(tool.toolName)) : [] }] : []
    })
    : undefined
  const groupNotice = !published || configuration.status === 'loading' ? ''
    : configuration.error || !bindings ? '分组配置暂不可用'
      : !serviceHasTool ? '当前发布工具暂不可用'
        : bindings.length === 0 ? '当前发布工具未加入分组'
          : bindings.some(binding => binding.missing.length > 0) ? '部分分组缺少查询工具' : ''
  const groupStatus = !published ? '发布后可加入分组'
    : configuration.status === 'loading' ? '正在读取分组配置'
      : groupNotice || '已加入分组'
  const dependencyNotice = !extensionReady || upstream ? ''
    : config?.kind === 'composite' ? '固定子版本未就绪'
      : '依赖连接未接入'
  const testStatus = busy && pendingAction !== 'list' ? '正在处理…'
    : unresolved ? attempt?.state === 'running' ? '原请求正在执行，等待回执' : '结果待核对'
      : result?.mode === 'dry' ? 'dry 校验通过，未请求上游'
        : result ? result.ok === false ? '最近执行失败' : workflow || threat ? '已收到执行回执，详情中核对运行状态' : '最近执行成功' : '尚无测试结果'
  return <div className="harness-composition-workspace" data-list-open={listOpen} data-fullscreen={fullscreen}>
    <style>{threatEditorStyle}</style>
    <nav className="harness-card harness-composition-sidebar" aria-label="工具编排列表">
      <h2>工具组合编排{data && (catalogLoading || busy && pendingAction === 'list') && <LoadingIndicator label="刷新编排目录" />}</h2><div className="harness-mcp-actions"><button className="harness-primary" type="button" disabled={busy || !!editorDraft || !data} onClick={createDraft}>新建编排</button>
        <button type="button" disabled={busy || !!editorDraft} onClick={() => { background('mcp/client/refreshCatalog', refreshCatalog) }}>刷新</button></div>
      <section aria-label="全部编排"><h3>{data ? `全部编排（${listItems.length}）` : '全部编排'}</h3>
        {!data ? null : listItems.length ? <ul>{listItems.map(({ item, config: value, version, versionId }) =>
          <li key={item.id}><button type="button" disabled={busy || !!editorDraft} aria-current={selection?.id === item.id ? 'true' : undefined} onClick={() => select(item, version, versionId)}>
            <span>{value.title}</span><small>{value.toolName}</small>
            <span className="harness-composition-status">{item.published && <span data-state="published">已发布</span>}{item.draft && <span data-state="draft">有草稿</span>}{!item.published && !item.draft && <span>仅历史版本</span>}</span>
          </button></li>
        )}</ul> : <p>暂无编排</p>}
      </section>
    </nav>
    <section ref={detailRef} tabIndex={-1} className="harness-card harness-composition-detail" aria-label="组合编排详情" role={fullscreen ? 'dialog' : undefined} aria-modal={fullscreen ? true : undefined}>
      {narrow && <div className="harness-composition-mobile-picker"><SearchSelect label="选择编排" value={selection?.id ?? ''} disabled={busy || !!editorDraft} options={listItems.map(({ item, config }) => ({ value: item.id, label: config.title, description: config.toolName }))} onChange={id => { const row = listItems.find(({ item }) => item.id === id); if (row) select(row.item, row.version, row.versionId, false) }}/><button type="button" disabled={busy || !!editorDraft || !data} onClick={createDraft}>新建编排</button><button type="button" disabled={busy || !!editorDraft} onClick={() => { background('mcp/client/refreshCatalog', refreshCatalog) }}>刷新</button></div>}
      <div className="harness-composition-topbar">
        <button type="button" className="harness-composition-list-toggle" aria-expanded={listOpen && !fullscreen} disabled={fullscreen} onClick={() => setListOpen(!listOpen)}>{listOpen ? '收起列表' : '展开列表'}</button>
        <h2>{editor ? (editor.id ? '编辑草稿' : '新建编排') : config?.title ?? '工具组合编排'}</h2>
        {!editor && config && <>
          <SearchSelect className="harness-composition-version" label="编排版本" value={selection?.version === 'draft' ? 'draft' : selection?.versionId ?? entry?.publishedVersionId ?? 'published'} options={versionOptions} disabled={busy} onChange={value => select(entry!, value === 'draft' ? 'draft' : 'published', value === 'draft' || value === 'published' ? undefined : value, false)}/>
          {entry && (entry.draft || entry.published) && <button type="button" disabled={busy || hiddenEditor} onClick={() => { setEditor({ id: entry.id, revision: data.revision, value: { ...(entry.draft ?? config) } }); setResult(null); setError('') }}>{entry.draft ? '继续编辑草稿' : '编辑'}</button>}
          <Menu open={moreOpen} onClose={() => setMoreOpen(false)} portal align="end" anchor={<button ref={moreRef} type="button" aria-haspopup="menu" aria-expanded={moreOpen} onClick={() => setMoreOpen(!moreOpen)}>更多</button>}>
            <MenuItemButton onSelect={() => { setMoreOpen(false); setPreview('config') }}>查看配置</MenuItemButton>
            <MenuItemButton onSelect={() => { setMoreOpen(false); setPreview('source') }}>查看编排代码</MenuItemButton>
            {entry?.published && <MenuItemButton disabled={busy} separatorBefore onSelect={() => { setMoreOpen(false); background('mcp/client/action', () => action('withdrawComposition', { compositionId: entry.id, revision: data.revision })) }}>下架工具</MenuItemButton>}
            <MenuItemButton disabled={busy} danger onSelect={() => { setMoreOpen(false); if (window.confirm(`删除编排“${config.title}”（${entry?.id}）及其源码、文档和发布包？历史运行记录保留。`)) background('mcp/client/action', () => action('deleteComposition', { compositionId: entry?.id, revision: data.revision })) }}>删除编排</MenuItemButton>
          </Menu>
        </>}
        <button type="button" className="harness-composition-fullscreen-toggle" aria-pressed={fullscreen} onClick={() => setFullscreen(!fullscreen)}>{fullscreen ? '退出全屏' : '全屏'}</button>
      </div>
      {error && !hiddenSelection && !hiddenEditor && <p role="alert">{error}</p>}
      {catalogError && <p role="alert">读取编排目录失败：{catalogError}。{data && '当前显示上次读取的目录。'} <button type="button" disabled={catalogLoading} onClick={() => { background('mcp/client/refreshCatalog', refreshCatalog) }}>重新读取目录</button></p>}
      {notice && !hiddenSelection && !hiddenEditor && <p role="status">{notice}</p>}
      {!hiddenSelection && publication && publicationTarget && <section className="harness-composition-recovery" aria-label="编排发布回执">
        <p role="status">{checkingPublication ? busy && pendingAction === 'publishComposition' ? '正在发布…' : '发布结果待核对' : publication.state === 'confirmed' ? '编排已发布' : '已核对到发布版本'} · <code>{publicationTarget.composition_id}</code></p>
        <p>版本 ID：<code>{publication.versionId}</code></p>
        {checkingPublication
          ? <div className="harness-mcp-actions"><button type="button" disabled={busy || catalogLoading} onClick={() => { background('mcp/client/refreshCatalog', refreshCatalog) }}>核对发布版本</button>
            {canPreparePublication && <button type="button" onClick={repreparePublication}>按当前草稿重新准备</button>}</div>
          : <a href={navigationHash(publicationTarget)}>查看发布版本</a>}
      </section>}
      {busy && pendingAction !== 'list' && <p role="status">正在处理…</p>}
      {hiddenEditor && <p role="status">旅程测试草稿已保留。打开“显示旅程测试配置”继续编辑。</p>}
      {config && !extensionReady && <p role="alert">此编排依赖的业务扩展尚未装载。已有目录保持可读，请先启用工作区的 DSH 扩展。</p>}
      {conflict && <section className="harness-composition-conflict" role="alert"><h3>编排目录版本冲突</h3><p>当前编辑基于版本 <code>{editor?.revision.slice(0, 12)}</code>，页面已读取的目录版本为 <code>{data?.revision?.slice(0, 12)}</code>。本地草稿仍在编辑器中；请先取回草稿，再读取最新内容并手工重应用修改。</p>
        <div className="harness-mcp-actions"><button type="button" onClick={() => exportDraft(editor!.value, false)}>复制本地草稿</button><button type="button" onClick={() => exportDraft(editor!.value, true)}>下载本地草稿</button><button type="button" disabled={busy} onClick={() => { background('mcp/client/refreshCatalog', refreshCatalog) }}>读取最新目录</button>{data && editor?.revision !== data.revision && <button type="button" onClick={() => {
          const latest = entries.find(item => item.id === editor!.id)
          const latestConfig = latest?.draft ?? latest?.published
          setRecoveryDraft(editor); setEditor(latestConfig ? { id: latest?.id, revision: data.revision, value: structuredClone(latestConfig) } : null)
          setConflictDetected(false); setNotice(latestConfig ? '已装载最新内容。保留的本地草稿可复制或下载，请手工重应用修改后保存。' : latest ? '原编排仅有历史版本；本地草稿仍可复制或下载。' : '原编排已不存在；本地草稿仍可复制或下载。')
        }}>以最新版本继续编辑</button>}</div>
      </section>}
      {recoveryDraft && isVisibleMcpId(recoveryDraft.id) && <section className="harness-composition-conflict" role="status"><h3>保留的本地草稿</h3><p>原草稿基于版本 <code>{recoveryDraft.revision.slice(0, 12)}</code>；重新读取目录后请逐项核对并手工重应用。刷新页面前请复制或下载。</p><div className="harness-mcp-actions"><button type="button" onClick={() => exportDraft(recoveryDraft.value, false)}>复制保留草稿</button><button type="button" onClick={() => exportDraft(recoveryDraft.value, true)}>下载保留草稿</button><button type="button" onClick={() => setRecoveryDraft(null)}>放弃保留草稿</button></div></section>}
      {!config && !editor ? !data ? catalogLoading && !catalogError && <LoadingIndicator label="读取编排目录" block /> : publication && !hiddenSelection ? null : <div className="harness-composition-empty"><svg width="36" height="36" viewBox="0 0 32 32" fill="none" stroke="currentColor" strokeWidth="1.5" aria-hidden="true"><rect x="3" y="12" width="8" height="8" rx="2"/><rect x="21" y="3" width="8" height="8" rx="2"/><rect x="21" y="21" width="8" height="8" rx="2"/><path d="M11 16h5V7h5m-5 9v9h5"/></svg><h3>{hiddenSelection ? '旅程测试编排已隐藏' : selection ? '重新选择工具组合' : '从一组工具开始编排'}</h3><p>{hiddenSelection ? '打开“显示旅程测试配置”查看编排。' : selection ? `所选编排 ${selection.id} 的${selection.version === 'draft' ? '草稿' : selection.versionId ? `发布版本 ${selection.versionId}` : '当前发布版本'}已不存在，请重新选择。` : '在左侧选择一个工具组合，或点击“新建编排”开始。'}</p></div> : <>
        {editor ? <form onSubmit={event => { event.preventDefault(); if (!mappingValid || missingConnection || conflict) return; background('mcp/client/action', () => action('saveCompositionDraft', { compositionId: editor.id, revision: editor.revision, draft: editor.value })) }} className="harness-composition-editor">
          <label>编排标题<input required maxLength={80} value={editor.value.title} onChange={event => setEditor({ ...editor, value: { ...editor.value, title: event.target.value } })} /></label>
          <label>工具名称<input required maxLength={64} pattern="[A-Za-z0-9_.\-]+" value={editor.value.toolName} onChange={event => setEditor({ ...editor, value: { ...editor.value, toolName: event.target.value } })} /></label>
          <label className="harness-mcp-wide">工具说明<textarea maxLength={500} value={editor.value.description} onChange={event => setEditor({ ...editor, value: { ...editor.value, description: event.target.value } })} /></label>
          {editor.value.kind === 'workflow' ? <fieldset><legend>代码工作流连接</legend><p>工作流：<code>{editor.value.workflow}</code>。输入及输出以实际 Schema 为准。</p>{Object.entries(editor.value.connections ?? {}).map(([key, connection]) => <label key={key}>{key}<select required value={connection} onChange={event => setEditor({ ...editor, value: { ...editor.value, connections: { ...editor.value.connections, [key]: event.target.value } } })}><option value="">请选择连接</option>{registeredConnections.map((item: any) => <option key={item.id} value={item.id}>{item.name || item.id}</option>)}</select></label>)}</fieldset> : isThreatComposition(editor.value) ? <ThreatConfigurationFields rpc={rpc} active={active} identity={`${editor.id ?? 'new'}:${editor.revision}`} onValidityChange={setMappingValid} value={editor.value} change={value => setEditor({ ...editor, value })} compositionId={editor.id} connections={registeredConnections} entries={entries}/> : <><label>接口流程<select value={editor.value.flow ?? ''} onChange={event => setEditor({ ...editor, value: { ...editor.value, flow: event.target.value === 'soc-asset-alerts' ? 'soc-asset-alerts' : undefined, alertsConnectionId: event.target.value ? editor.value.alertsConnectionId ?? '' : undefined } })}>
            <option value="">get_asset → list_alerts</option>{(data?.extension?.flow || editor.value.flow) && <option value="soc-asset-alerts">SOC 资产详情 → 近 30 天告警分组</option>}
          </select></label>
          <label>{editor.value.flow ? '资产 OpenAPI 服务器' : 'OpenAPI 服务器'}<select required value={editor.value.connectionId} onChange={event => setEditor({ ...editor, value: { ...editor.value, connectionId: event.target.value } })}>
            <option value="">请选择服务器</option>{editor.value.connectionId && !connections.some((item: any) => item.id === editor.value.connectionId) && <option value={editor.value.connectionId}>{editor.value.connectionId}（尚未接入）</option>}
            {connections.map((item: any) => <option key={item.id} value={item.id}>{item.name || item.id}（{item.id}）</option>)}
          </select></label>
          {editor.value.flow && <label>告警 OpenAPI 服务器<select required value={editor.value.alertsConnectionId ?? ''} onChange={event => setEditor({ ...editor, value: { ...editor.value, alertsConnectionId: event.target.value } })}>
            <option value="">请选择服务器</option>{editor.value.alertsConnectionId && !connections.some((item: any) => item.id === editor.value.alertsConnectionId) && <option value={editor.value.alertsConnectionId}>{editor.value.alertsConnectionId}（尚未接入）</option>}
            {connections.map((item: any) => <option key={item.id} value={item.id}>{item.name || item.id}（{item.id}）</option>)}
          </select></label>}</>}
          {missingConnection && <p role="status">请选择所需的 OpenAPI 服务器后保存草稿。</p>}
          <div className="harness-mcp-actions"><button className="harness-primary" disabled={busy || conflict || !mappingValid || missingConnection} type="submit">保存草稿</button><button disabled={busy || !mappingValid} type="button" onClick={() => { setRecoveryDraft(editor); setEditor(null); setNotice('草稿已暂存于当前页面。刷新或关闭前请复制或下载，继续编辑时请手工核对最新目录。') }}>暂存并返回详情</button></div>
          <p>草稿保存到仓库编排目录；已发布版本继续供 MCP 调用。</p>
        </form> : <div className="harness-composition-summary">
          {(dependencyNotice || groupNotice) && <div className="harness-composition-notices">
            {dependencyNotice && <span>{dependencyNotice}</span>}
            {groupNotice && <span>{groupNotice}</span>}
          </div>}
          <DetailDrawer title="编排资料" trigger="资料" active={active} identity={selectionKey}>
            <h3>{config?.title}</h3><p>{config?.description}</p>
            <dl className="harness-fields"><div><dt>版本状态</dt><dd>{versionStatus}</dd></div>
              {viewingDraft && entry?.published && <div><dt>当前发布版本 ID</dt><dd><code>{entry.publishedVersionId ?? '未提供'}</code></dd></div>}
              {selection?.version === 'published' && <div><dt>版本 ID</dt><dd><code>{selection.versionId ?? entry?.publishedVersionId ?? '未提供'}</code><button type="button" onClick={() => void copyText(selection.versionId ?? entry?.publishedVersionId ?? '').then(() => setNotice('版本 ID 已复制。')).catch(() => setError('无法自动复制，请从资料中手动复制版本 ID。'))}>复制版本 ID</button></dd></div>}
              <div><dt>{viewingDraft && entry?.published ? '当前版本发布时间' : '发布时间'}</dt><dd>{historical ? frozenVersion?.publishedAt ?? '未记录' : entry?.published ? entry.published.publishedAt ?? '未记录' : '未发布'}</dd></div>
              <div><dt>工具</dt><dd><code>{config?.toolName}</code></dd></div>
              <div><dt>依赖登记</dt><dd>{!extensionReady ? '业务扩展尚未装载' : dependencyNotice || '已登记'}</dd></div>
              <div><dt>当前发布工具的分组</dt><dd>{groupStatus}{!configuration.error && bindings && bindings.length > 0 && <ul>{bindings.map(binding => <li key={binding.id}>
                {onNavigate ? <button type="button" onClick={() => onNavigate({ page: 'mcp', tab: 'groups', group_id: binding.id })}>{binding.id}</button> : <code>{binding.id}</code>}
                {binding.missing.length > 0 ? <> · 缺少 {binding.missing.map(tool => <code key={tool.toolName}> {tool.toolName}</code>)}</>
                  : published?.engine === 'lfx' && ' · 已配置运行查询和报告读取'}
              </li>)}</ul>}</dd></div>
              <div><dt>工作流与连接</dt><dd>{config?.kind === 'threat-stage' ? <>SOC：<code>{config.bindings?.socConnectionId}</code> · 报告：<code>{config.bindings?.reportConnectionId}</code></> : workflow ? <><code>{config?.workflow}</code><pre>{JSON.stringify(config?.connections, null, 2)}</pre></> : config?.kind === 'composite' ? '调用画布中的固定子组合版本' : <><code>{config?.connectionId}</code>{config?.flow && <> → <code>{config.alertsConnectionId}</code></>}</>}</dd></div>
            </dl><h3>调用与发布说明</h3><p>平台管理调试入口 <code>{new URL('api/harness-platform/mcp', document.baseURI).href}</code> 仅列出并执行已发布版本。业务调用从各自分组发现工具。分组状态来自已保存的选择，实际调用结果需单独验证。</p>
          </DetailDrawer>
        </div>}
        {!editor && <div className="harness-composition-layout" data-node-open={nodeOpen}><div className="harness-composition-graph">
          {parents.length > 0 && <button type="button" disabled={busy} onClick={() => { const parent = parents.at(-1)!, owner = entries.find(item => item.id === parent.id); if (owner) { setParents(parents.slice(0, -1)); select(owner, parent.version, parent.versionId, false, true) } }}>返回上级编排</button>}
          {subflows.length > 0 && <p><button type="button" onClick={() => { setSubflows(subflows.slice(0, -1)); setSelectedNode(''); setNodeOpen(false) }}>返回上层流程</button> · {subflows.map(item => item.title).join(' / ')}</p>}
          {historical && frozenGraph?.key === selectionKey && frozenGraph.error && <p role="alert">{frozenGraph.error}</p>}
          <CompositionCanvas graph={graph} selected={node?.id} onSelect={id => { setSelectedNode(id); setNodeOpen(true) }} identity={`${selectionKey}:${subflows.map(item => item.title).join('/')}`}/>
        </div><CompositionPanel drawer={narrow} title="编排节点详情" open={nodeOpen && active} onClose={() => setNodeOpen(false)} className="harness-composition-node-panel"><div className="harness-composition-panel-body">{node && <><h3>{node.id === '__start__' ? '开始' : node.id === '__end__' ? '结束' : node.title}</h3><p>{node.operationId ? <>工具：<code>{node.operationId}</code></> : node.id === '__start__' ? '流程开始' : node.id === '__end__' ? '流程结束' : '流程节点'}</p><p>状态：{result?.mode === 'dry' ? 'dry 未执行节点' : trace?.status ?? (workflow && result?.result?.run_id ? '请在运行记录中查看步骤结果' : '尚未执行')}</p>
          {node.description && <p>{node.description}</p>}
          {node.subgraph && <button type="button" onClick={() => { setSubflows([...subflows, { title: node.title, graph: node.subgraph }]); setSelectedNode(''); setNodeOpen(false) }}>展开批量步骤</button>}
          {node.compositionId && node.versionId && <><p>子编排：<code>{node.compositionId}</code><br/>固定版本：<code>{node.versionId}</code></p><button type="button" disabled={busy || !entries.some(item => item.id === node.compositionId && item.versions?.some(version => version.versionId === node.versionId))} onClick={() => { const child = entries.find(item => item.id === node.compositionId); if (child && selection) { setParents([...parents, selection]); select(child, 'published', node.versionId, false, true) } }}>进入子编排</button></>}
          {(node.operationId || node.input) && <><h4>输入映射</h4><dl className="harness-fields">{Object.entries(node.input ?? {}).map(([key, value]) => <div key={key}><dt>{key}</dt><dd>{typeof value === 'object' ? JSON.stringify(value) : String(value)}</dd></div>)}</dl>
          {trace?.mappedArguments && <pre className="harness-asset-content">{JSON.stringify(trace.mappedArguments, null, 2)}</pre>}
          <h4>输出：{node.output}</h4><pre className="harness-asset-content">{result?.result ? JSON.stringify(config?.kind === 'threat-stage' ? result.result : result.result.stepValues?.[node.output] ?? result.result[node.output], null, 2) : '尚无执行结果'}</pre>{trace?.reason && <p>{trace.reason}</p>}</>}
        </>}</div></CompositionPanel></div>}
        {!editor && !historical && <div className="harness-composition-test-dock">
          <button type="button" className="harness-composition-test-toggle" aria-expanded={testOpen} onClick={() => setTestOpen(!testOpen)}><strong>测试与运行</strong><span role="status">{testStatus}</span><span>{testOpen ? '收起' : '展开'}</span></button>
          <CompositionPanel drawer title="测试与运行" open={testOpen && active} onClose={() => setTestOpen(false)} className="harness-composition-test-panel"><section className="harness-composition-test"><p>{workflow ? '按明确范围读取事实并生成报告；缺失或失败不代表正常。' : threat ? '实际执行将按已编译流程调用取证、模型或模拟存储；请使用基本运维测试事件。' : '第一步失败或缺少资产 ID 时，第二步停止执行。'}</p>
          {workflow ? <label>执行输入 JSON<textarea aria-label="组合执行输入 JSON" rows={10} disabled={busy} value={asset} onChange={event => { actionId.current++; setAsset(event.target.value); setResult(null) }} />
            <small>未填写的项显示为 null。提交时省略留空的可选项，必填项需补齐。</small>{inputError && <small role="alert">{inputError}</small>}<details><summary>输入 Schema</summary><pre>{JSON.stringify(inputSchema, null, 2)}</pre></details></label> : config?.kind === 'threat-stage' && config.stage !== 'collect' ? <>
            {carriedRun && <p role="status">已带入上一阶段返回的运行：<code>{carriedRun}</code>。核对本阶段后再执行。</p>}
            <DetailDrawer title="按已知运行恢复" trigger={carriedRun ? '更换运行（高级恢复）' : '按已知运行恢复（高级）'} active={active} identity={`${selectionKey}:${subflows.map(item => item.title).join('/')}`}><div className="harness-threat-editor"><p>填写已有阶段返回的运行 ID。关闭窗口后输入仍保留，实际执行仍需在本阶段点击“实际执行组合工具”。</p><label>运行 ID<input aria-label="组合运行 ID" disabled={busy} value={asset} onChange={event => { if (busy) return; actionId.current++; setAsset(event.target.value); setContinuedRun(null); setResult(null) }} placeholder="填写已有阶段返回的 run_id" /></label></div></DetailDrawer>
            {!asset && <p>从上一阶段的实际结果选择“继续”，即可自动带入同一运行；也可按已知运行恢复。</p>}
          </> : <label>{threat ? '事件 ID' : '查询资产'}<input aria-label={threat ? '组合事件 ID' : '组合查询资产'} disabled={busy} value={asset} onChange={event => { if (busy) return; actionId.current++; setAsset(event.target.value); setResult(null) }} placeholder={threat ? 'INC-20261015-000001' : config?.flow ? '资产 ID，如 9106' : '资产 ID、主机名或 IP'} /></label>}
          <div className="harness-mcp-actions"><button type="button" disabled={busy || !asset.trim() || Boolean(inputError)} onClick={() => { background('mcp/client/action', () => action('dryRunComposition', selectedPayload)) }}>测试（dry）</button>
            {selection?.version === 'draft' && <button type="button" disabled={busy || checkingPublication || Boolean(catalogError) || !asset.trim() || Boolean(inputError) || reviewTools.length > 0} onClick={() => { background('mcp/client/publish', publish) }}>发布工具</button>}
            <button type="button" disabled={busy || Boolean(unresolved) || !asset.trim() || Boolean(inputError) || !upstream || !entry?.published && selection?.version === 'published'} onClick={() => { background('mcp/client/execute', execute) }}>实际执行组合工具</button></div>
          {reviewTools.length > 0 && <p role="status">上游工具合同需复核 · {reviewTools.map(item => item.service + '/' + item.tool).join('、')}</p>}
          {attempt?.selection_key === selectionKey && <section className="harness-composition-recovery" aria-label="组合执行回执"><p role="status">{attempt.state === 'responded' ? '已收到原执行回执' : attempt.state === 'running' ? '原请求正在执行，等待回执' : '结果待核对'}</p>{attempt.message && <p>{attempt.message}</p>}<p>执行标识：<code>{attempt.execution_id}</code></p>{attempt.asset !== asset && <p>当前输入已变化，下面核对的仍是原请求：<code>{attempt.asset}</code>。</p>}<button type="button" disabled={busy} onClick={() => { background('mcp/client/recover', recover) }}>核对原请求</button>{attempt.run_ids?.map(runId => <button key={runId} type="button" disabled={busy} onClick={() => { background('mcp/client/readOriginalRun', () => readOriginalRun(runId)) }}>读取原运行 {runId}</button>)}{recoveredRuns.map(run => <ThreatRunResult key={run.run_id} rpc={rpc} execution={{ result: run }} />)}</section>}
          <p>测试及发布前校验均使用 dry，不请求上游。{workflow ? '运行接受后可刷新进度、读取明细和下载报告。' : threat ? '阶段测试不自动补跑其他阶段；完整流程请执行总组合。' : '实际执行会调用两个只读工具。'}</p>
          {result?.mode === 'dry' && <div role="status"><p>dry 校验通过 · 上游请求 {result.upstreamRequests} 次</p>{result.candidateVersionId && <p>候选发布版本：<code>{result.candidateVersionId}</code></p>}<p>{result.checks.join('、')}。未验证：{result.unverified.join('、')}。</p></div>}
          {result && result.mode !== 'dry' && (workflow ? <ThreatRunResult rpc={rpc} execution={result}/> : threat ? <><ThreatRunResult rpc={rpc} execution={result}/>{continuations.length > 0 && <div className="harness-mcp-actions" aria-label="继续当前运行">{continuations.map(next => <button type="button" key={next.entry.id} disabled={busy} onClick={() => { const runId = run.run_id; const versionId = next.version === 'published' ? next.entry.publishedVersionId : undefined; select(next.entry, next.version, versionId); setContinuedRun({ selectionKey: `${next.entry.id}:${next.version}:${versionId ?? ''}`, runId }) }}>继续{nextStage === 'infer' ? '模型研判' : nextStage === 'writeback' ? '结果回写' : '报告保存'} · {next.config.title}（{next.version === 'draft' ? '草稿' : '已发布'}）</button>)}</div>}</> : <div><p role="status">{result.ok ? '组合执行成功' : '组合执行失败'}</p>{result.error && <p role="alert">{result.error.message}</p>}
            {result.result?.alertSummary && <p>近 30 天：{result.result.alertSummary.totalGroups} 个告警分组 · {result.result.alertSummary.totalAlerts} 条告警 · 当前展示 {result.result.alerts.length} 个分组。{result.result.alertSummary.truncated && '上游结果已截断。'}<br/>查询范围：{result.result.alertSummary.from} ～ {result.result.alertSummary.to}</p>}
            <div className="harness-table-scroll"><table className="harness-composition-trace"><thead><tr><th>步骤</th><th>状态</th><th>HTTP</th><th>耗时</th></tr></thead><tbody>{(result.result?.trace ?? []).map((step: any) => <tr key={step.step}><td data-label="步骤">{step.operationId}</td><td data-label="状态">{step.status}</td><td data-label="HTTP">{step.httpStatus ?? '未调用'}</td><td data-label="耗时">{step.durationMs === undefined ? '—' : `${step.durationMs} ms`}</td></tr>)}</tbody></table></div>
            <details><summary>业务结果</summary><pre>{JSON.stringify({ asset: result.result?.asset, alerts: result.result?.alerts, alertSummary: result.result?.alertSummary }, null, 2)}</pre></details><details><summary>执行回执与来源版本</summary><pre>{JSON.stringify({ receipts: result.receipts, version: result.version }, null, 2)}</pre></details></div>)}
          </section></CompositionPanel>
        </div>}
      </>}
      {preview && config && <div className="harness-composition-modal-backdrop" onClick={event => { if (event.target === event.currentTarget) setPreview(null) }}><div ref={previewRef} tabIndex={-1} className="harness-composition-modal" role="dialog" aria-modal="true" aria-label={preview === 'config' ? '查看编排配置' : '查看编排代码'} onKeyDown={event => { if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); setPreview(null) }; if (event.key === 'Tab') { const elements = previewRef.current?.querySelectorAll<HTMLElement>('button:not(:disabled),select:not(:disabled),summary,pre[tabindex],a[href]'); if (!elements?.length) return; const first = elements[0], last = elements[elements.length - 1]; if (event.shiftKey && (document.activeElement === first || document.activeElement === previewRef.current)) { event.preventDefault(); last.focus() } else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first.focus() } } }}>
        <header><h2>{preview === 'config' ? '编排配置' : '编排代码'}</h2><button type="button" onClick={() => setPreview(null)} aria-label="关闭编排预览">×</button></header>
        <div><p>{config?.title} · {historical ? '历史发布版本' : selection?.version === 'published' ? '当前发布版本' : '已保存草稿'}{selection?.version === 'published' && <> · <code>{selection.versionId ?? entry?.publishedVersionId}</code></>}</p>{preview === 'config' ? <pre tabIndex={0}>{JSON.stringify(config, null, 2)}</pre> : <GeneratedCodeBrowser identity={`composition:${selection?.id}:${selection?.version}:${selection?.versionId ?? ''}:${data?.revision ?? ''}`} loadCatalog={async () => {
          const result = await rpc.call(CHANNEL, 'mcp/compositionSource', { selection })
          if (!result.ok) throw new Error(result.error.message)
          return result.value as any
        }} loadFile={async file => {
          const result = await rpc.call(CHANNEL, 'mcp/compositionSource', { selection, path: file.path, expected_sha256: file.sha256 })
          if (!result.ok) throw new Error(result.error.message)
          return result.value as any
        }} />}</div>
        <footer>{preview === 'config' ? <><button type="button" onClick={() => exportDraft(config!, false, '配置')}>复制配置</button><button type="button" onClick={() => exportDraft(config!, true, '配置')}>下载配置</button></> : null}<button type="button" onClick={() => setPreview(null)}>关闭</button></footer>
      </div></div>}
    </section>
  </div>
}
