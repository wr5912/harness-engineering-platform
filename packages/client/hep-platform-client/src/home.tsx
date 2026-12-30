import { HomeNotices, EmptyContinuations } from './assistant/notices.tsx'
import { background } from '@harness-engineering-platform/hep-context/background'
import { useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react'
import type { ISessions } from '@deepseek-ai/dsh-api-session-controller/client'
import { Menu } from '@deepseek-ai/dsh-client-ui-primitives'
import type { Catalog } from './catalog.ts'
import type { PageId, PlatformNavigation, PlatformPageProps } from '@harness-engineering-platform/hep-context/platform-rpc'
import type { RecentRun } from '@harness-engineering-platform/hep-evaluation/runs'
import { CHANNEL } from '@harness-engineering-platform/hep-context/platform-rpc'
import { useQueuedRefresh } from './realtime/refresh.ts'
import { withUiRequestTimeout } from './ui-request.ts'
import type { PlatformUpdates } from '@harness-engineering-platform/hep-web/realtime'
import type { Assistant } from './assistant/client.tsx'
import type { AssistantView } from '@harness-engineering-platform/hep-assistant-tools/assistant-view'
import type { RiskFact } from '@harness-engineering-platform/hep-business-control/contract'
import { PlatformLogo } from '@harness-engineering-platform/hep-web/appearance'
import { HelpTooltip } from './components/help-tooltip.tsx'
import { LoadingIndicator } from './components/loading-indicator.tsx'
import { DistributionChart } from './components/overview-charts.tsx'
import { runExecutionLabel, runOutcomeSegments, runVerdict, runVerdictLabel } from './components/run-overview.ts'
import { evaluationAgentName, evaluationObjectType, evaluationVersionLabel } from './evaluation/object-identity.ts'
import { GENERAL_PLACEHOLDER, HOME_MODES, homeTaskRequest, type HomeMode } from './home-entry.ts'
export { PlatformLogo } from '@harness-engineering-platform/hep-web/appearance'

export type { PageId } from '@harness-engineering-platform/hep-context/platform-rpc'
type Observation<T> = {
  phase: 'pending' | 'ready' | 'error'
  value?: T
  error?: string
}
interface EvaluationExecution {
  run_id: string
  run_created: boolean
  source: string
  experiment_id: string | null
  agent_id: string | null
  status: string
  started_at?: string
  updated_at?: string
  error?: string
}

function riskOverview(phase: 'pending' | 'ready' | 'error', facts: RiskFact[], enabled?: boolean) {
  if (phase === 'pending') return { value: '—', note: '' }
  if (phase === 'error') return { value: '读取失败', note: '进入统一网关重新核对' }
  if (enabled === false) return { value: '自动评估已关闭', note: '按访问策略和人工限制执行' }
  if (enabled !== true) return { value: '评估开关待核对', note: '进入统一网关核对评估配置' }
  if (!facts.length) return { value: '尚无评估', note: '进入统一网关核对当前范围' }
  const active = facts.filter(fact => Date.parse(fact.expiresAt) > Date.now())
  if (!active.length) return { value: '评估已过期', note: `${facts.length} 项历史事实需重新核对` }
  const expired = facts.length - active.length
  const scope = `${active.length} 项有效范围${expired ? `，${expired} 项已过期` : ''}`
  if (active.some(fact => fact.status === 'unknown' || !fact.level || fact.level === 'unknown')) return { value: '结果未知', note: scope }
  if (active.some(fact => fact.level === 'high')) return { value: '存在高风险', note: scope }
  return { value: '已评估', note: `${scope}内未见高风险` }
}
const emptyDrafts = (): Record<HomeMode, string> => ({ general: '', build: '', evaluate: '', improve: '', manage: '' })
function readComposer(key: string): { mode: HomeMode; drafts: Record<HomeMode, string> } {
  const saved = sessionStorage.getItem(key)
  if (!saved) return { mode: 'general', drafts: emptyDrafts() }
  const parsed: unknown = JSON.parse(saved)
  if (!parsed || typeof parsed !== 'object') throw new Error('任务草稿无法读取')
  const value = parsed as Record<string, unknown>
  const source = value.drafts && typeof value.drafts === 'object' ? value.drafts as Record<string, unknown> : value
  const modes = Object.keys(emptyDrafts()) as HomeMode[]
  const mode = modes.includes(value.mode as HomeMode) ? value.mode as HomeMode : 'general'
  const drafts = Object.fromEntries(modes.map(item => [item, typeof source[item] === 'string' ? source[item] : ''])) as Record<HomeMode, string>
  return { mode, drafts }
}
function saveComposer(key: string, mode: HomeMode, drafts: Record<HomeMode, string>) {
  if (mode !== 'general' || Object.values(drafts).some(Boolean)) sessionStorage.setItem(key, JSON.stringify({ mode, drafts }))
  else sessionStorage.removeItem(key)
}
type McpConnections = { connection_count?: number; connections?: unknown[] }

function connectionCount(value: McpConnections): number {
  const count = value.connection_count ?? (Array.isArray(value.connections) ? value.connections.length : undefined)
  if (typeof count !== 'number' || !Number.isSafeInteger(count) || count < 0) throw new Error('连接数量无效')
  return count
}

function ShortcutIcon({ mode }: { mode: Exclude<HomeMode, 'general'> }) {
  return <svg viewBox="0 0 24 24" width="17" height="17" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    {mode === 'build' ? <><path d="m12 2 9 5-9 5-9-5 9-5Zm-9 5v10l9 5 9-5V7M12 12v10"/></> : mode === 'evaluate' ? <><path d="M4 19V5m4 14v-6m4 6V9m4 10v-9m4 9v-4M3 19h18"/></> : mode === 'improve' ? <><path d="m12 2 1.7 6.3L20 10l-6.3 1.7L12 18l-1.7-6.3L4 10l6.3-1.7L12 2ZM19 17l.7 2.3L22 20l-2.3.7L19 23l-.7-2.3L16 20l2.3-.7L19 17Z"/></> : <><rect x="3" y="4" width="18" height="7" rx="2"/><rect x="3" y="13" width="18" height="7" rx="2"/><path d="M7 7.5h.01M7 16.5h.01M11 7.5h7M11 16.5h7"/></>}
  </svg>
}
const sessionActions = [
  { status: 'waiting', tone: 'warning', label: '待确认' },
  { status: 'unknown', tone: 'warning', label: '操作待核对' },
  { status: 'running', tone: 'blue', label: '运行中' },
  { status: 'unknown', tone: 'warning', label: '待处理' },
] as const

function runAction(run: RecentRun) {
  const time = run.finished_at || run.created_at
  const at = time ? new Date(time).toLocaleString() : '时间未记录'
  if (!['completed', 'failed', 'cancelled'].includes(run.status ?? '')) {
    return { at, tone: 'blue', status: run.status ?? 'unknown', label: runExecutionLabel(run.status), action: '查看进度' } as const
  }
  const failed = run.status === 'failed' || run.effective_verdict === 'failed'
  const label = run.status === 'failed' ? '执行失败' : run.effective_verdict === 'failed' ? '结果待处理'
    : run.effective_verdict === 'inconclusive' ? '结论待核实' : '结论待核对'
  return { at, tone: failed ? 'danger' : 'warning', status: failed ? 'failed' : 'unknown', label, action: '查看结果' } as const
}

function ContinueIcon({ kind, tone }: { kind: 'session' | 'job' | 'run'; tone: 'warning' | 'danger' | 'blue' }) {
  return <span className="harness-continue-icon" data-tone={tone} aria-hidden="true"><svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
    {kind === 'session' ? <><path d="M12 3a9 9 0 1 0 9 9 9 9 0 0 0-9-9Z"/><path d="M12 7v5m0 4h.01"/></> : kind === 'job' ? <><circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/></> : <><path d="M4 19V5m0 14h16M8 16v-4m4 4V8m4 8v-6"/></>}
  </svg></span>
}
export function HomePage({ catalog, account, rpc, updates, sessions, assistant, navigate, startConversation, active = true }: PlatformPageProps & { catalog: Catalog; account: { username: string; error?: string }; active?: boolean; updates: PlatformUpdates; sessions: ISessions; assistant: Assistant; navigate: (page: PageId | PlatformNavigation) => void; startConversation: (root: string, prompt: string, context?: Record<string, unknown>) => Promise<void> }) {
  const state = useSyncExternalStore(catalog.subscribe, catalog.getSnapshot)
  const assets = state.inventory
  const example = assets?.home_example
  const workspaceScope = assets ? JSON.stringify([assets.workspace?.id ?? '', assets.root]) : ''
  const exampleKey = example && JSON.stringify([workspaceScope, example.agent_id, example.case_id, example.plugin_id])
  const sessionList = useSyncExternalStore(sessions.list.subscribe, sessions.list.getSnapshot)
  const observedSessions = useRef(new Set<string>())
  const [sessionError, setSessionError] = useState('')
  const [sessionListError, setSessionListError] = useState('')
  const [projectionPending, setProjectionPending] = useState(false)
  const [projectionError, setProjectionError] = useState('')
  const [continueError, setContinueError] = useState('')
  const [jobs, setJobs] = useState<EvaluationExecution[]>([])
  const [jobsLoaded, setJobsLoaded] = useState(false)
  const [jobsObserved, setJobsObserved] = useState(false)
  const [objects, setObjects] = useState<{ scope: string; agents: { id: string; name: string }[] }>()
  const [objectsError, setObjectsError] = useState('')
  const changedDomains = useRef(new Set<string>())
  const homeRequest = useRef(0), currentScope = useRef(workspaceScope)
  currentScope.current = workspaceScope
  const currentPage = useRef({ active, workspaceScope })
  currentPage.current = { active, workspaceScope }
  const [continueMenuOpen, setContinueMenuOpen] = useState(false)
  useEffect(() => {
    const close = () => setContinueMenuOpen(false)
    window.addEventListener('hashchange', close); window.addEventListener('popstate', close)
    return () => { window.removeEventListener('hashchange', close); window.removeEventListener('popstate', close) }
  }, [])
  useEffect(() => { setContinueMenuOpen(false) }, [active, workspaceScope])
  const [runs, setRuns] = useState<RecentRun[]>()
  const [runPhase, setRunPhase] = useState<'pending' | 'ready' | 'error'>('pending')
  const [instances, setInstances] = useState<Observation<{ state: string }[]>>({ phase: 'pending' })
  const [mcp, setMcp] = useState<Observation<number>>({ phase: 'pending' })
  const [riskState, setRiskState] = useState<{ phase: 'pending' | 'ready' | 'error'; facts: RiskFact[]; enabled?: boolean; observed?: boolean }>({ phase: 'pending', facts: [] })
  const [riskExpiryRevision, setRiskExpiryRevision] = useState(0)
  const [runError, setRunError] = useState('')
  const [refresh, setRefresh] = useState(0)
  const [mode, setMode] = useState<HomeMode>('general')
  const [drafts, setDrafts] = useState<Record<HomeMode, string>>(emptyDrafts())
  const [draftScope, setDraftScope] = useState('')
  const [restoredWorkspace, setRestoredWorkspace] = useState('')
  const [draftStatus, setDraftStatus] = useState<'pending' | 'ready' | 'unavailable'>('pending')
  const draftPending = !assets || draftStatus === 'pending' || restoredWorkspace !== workspaceScope
  const prompt = draftPending ? '' : drafts[mode]
  const modeInfo = HOME_MODES.find(item => item.id === mode)
  const promptRef = useRef<HTMLTextAreaElement>(null)
  useEffect(() => {
    if (!assets || !account.username && !account.error) return
    setDraftScope(''); setMode('general'); setDrafts(emptyDrafts()); setRestoredWorkspace(workspaceScope)
    if (!account.username) { setDraftStatus('unavailable'); return }
    const key = `harness-platform:home-drafts:v1:${JSON.stringify([account.username, assets.workspace?.id ?? '', assets.root])}`
    try { const restored = readComposer(key); setMode(restored.mode); setDrafts(restored.drafts); setDraftScope(key); setDraftStatus('ready') }
    catch { setDraftStatus('unavailable') }
  }, [account.username, account.error, workspaceScope])
  function persistComposer(selectedMode: HomeMode, next: Record<HomeMode, string>) {
    if (draftScope) {
      try { saveComposer(draftScope, selectedMode, next) }
      catch { setDraftScope(''); setDraftStatus('unavailable') }
    }
  }
  function replaceDraft(target: HomeMode, value: string, selectedMode = mode) {
    const next = { ...drafts, [target]: value }
    setDrafts(next)
    persistComposer(selectedMode, next)
  }
  function selectMode(next: HomeMode) {
    setMode(next)
    persistComposer(next, drafts)
  }
  useLayoutEffect(() => {
    const input = promptRef.current
    if (!input) return
    const resize = () => {
      input.style.height = 'auto'
      if (input.value) input.style.height = `${Math.min(240, input.scrollHeight)}px`
    }
    resize()
    let width = input.getBoundingClientRect().width
    const observer = new ResizeObserver(() => {
      const current = input.getBoundingClientRect().width
      if (current !== width) { width = current; resize() }
    })
    observer.observe(input)
    return () => observer.disconnect()
  }, [mode, prompt])
  const [exampleOpen, setExampleOpen] = useState(false)
  const [exampleLoading, setExampleLoading] = useState(false)
  const [exampleError, setExampleError] = useState('')
  const [exampleSources, setExampleSources] = useState<{ source: string; name: string; active: boolean; exampleKey?: string }[]>([])
  const [exampleSource, setExampleSource] = useState('')
  const [sending, setSending] = useState(false)
  const [entryError, setEntryError] = useState('')
  useEffect(() => {
    if (!active) return
    if (!refresh && sessions.list.getSnapshot().phase === 'ready') return
    let current = true
    setSessionListError('')
    const failed = '会话列表暂不可读，请重试。'
    const timer = window.setTimeout(() => {
      if (sessions.list.getSnapshot().phase !== 'ready') setSessionListError(failed)
    }, 10_000)
    void sessions.refresh().catch(() => { if (current) setSessionListError(failed) })
    return () => { current = false; window.clearTimeout(timer) }
  }, [sessions, refresh, active])
  useEffect(() => { if (sessionList.phase === 'ready') setSessionListError('') }, [sessionList.phase])
  useEffect(() => {
    observedSessions.current = new Set()
    setProjectionError(''); setProjectionPending(false)
  }, [workspaceScope, refresh, active])
  useEffect(() => {
    if (!active || !assets || projectionPending) return
    const roots = assets.workspace?.managementRoots ?? [assets.root, ...(assets.workspace?.legacyRoots ?? [])]
    const pending = sessionList.ids.filter(id => {
      const row = sessionList.byId[id], projection = sessionList.projectionsBySession?.[id]
      return roots.includes(row?.cwd ?? '') && !row?.blank && !row?.projectionValues?.harnessPlatformAssistant
        && !projection?.values.harnessPlatformAssistant && !observedSessions.current.has(id)
    })
    if (!pending.length) return
    const observed = observedSessions.current
    const scope = workspaceScope
    pending.forEach(id => observedSessions.current.add(id))
    background('读取未缓存的会话任务状态', async () => {
      setProjectionPending(true)
      let failed = false
      const deadline = Date.now() + 10_000
      for (const id of pending) {
        if (observed !== observedSessions.current || currentScope.current !== scope || !currentPage.current.active) return
        const remaining = deadline - Date.now()
        if (remaining <= 0) { failed = true; break }
        try {
          await withUiRequestTimeout(sessions.refreshProjections(id), '会话任务状态读取', remaining)
          if (sessions.list.getSnapshot().projectionsBySession?.[id]?.state === 'error') failed = true
        } catch { failed = true }
      }
      if (observed === observedSessions.current && currentScope.current === scope && currentPage.current.active) {
        setProjectionPending(false)
        if (failed) setProjectionError('部分会话任务状态暂不可读，请刷新重试。')
      }
    })
  }, [sessions, sessionList, workspaceScope, refresh, active, projectionPending])
  const refreshHome = useQueuedRefresh(active && Boolean(workspaceScope), async () => {
    const request = ++homeRequest.current, scope = workspaceScope
    const domains = changedDomains.current
    changedDomains.current = new Set()
    const readEvaluation = domains.has('agents') || domains.has('catalog')
    const current = () => request === homeRequest.current && currentScope.current === scope
    const read = async <T,>(endpoint: string, unavailable: string, accept: (value: T) => void, reject: (message: string) => void) => {
      const signal = AbortSignal.timeout(10_000)
      try {
        const result = await rpc.call(CHANNEL, endpoint, endpoint === 'mcp/list' ? { view: 'connection-count' } : {}, signal)
        if (!current()) return
        if (result.ok) accept(result.value as T)
        else reject(signal.aborted ? unavailable : result.error.message)
      } catch { if (current()) reject(unavailable) }
    }
    const reads: Promise<void>[] = []
    if (readEvaluation) {
      setObjectsError(''); setContinueError(''); setJobsLoaded(false); setRunError(''); setRunPhase('pending')
      reads.push(
        read<{ agents: NonNullable<typeof objects>['agents']; source_catalog?: { errors: Record<string, string> } }>('agents/identity', '无法读取评测对象信息，请刷新重试。', value => {
          setObjects({ scope, agents: value.agents })
          if (Object.keys(value.source_catalog?.errors ?? {}).length) setObjectsError('部分智能体的来源声明无法读取。')
        }, setObjectsError),
        read<{ runs?: EvaluationExecution[]; errors?: { message?: string; path?: string }[] }>('agents/eval/list', '评测任务暂不可读，请重试。', value => {
          setJobs((value.runs ?? []).filter(run => run.run_created && run.run_id)); setJobsObserved(true); setJobsLoaded(true)
          if (value.errors?.length) setContinueError(value.errors.map(item => item.message || `${item.path || '运行状态'}暂不可读`).join('；'))
        }, message => { setContinueError(message); setJobsLoaded(true) }),
        read<RecentRun[]>('home/runs', '无法连接 Run 查询，请刷新重试。', value => { setRuns(value); setRunPhase('ready') },
          message => { setRunError(message); setRunPhase('error') }),
      )
    }
    if (domains.has('instances')) {
      setInstances(previous => ({ phase: 'pending', value: previous.value }))
      reads.push(read<{ instances: { state: string }[] }>('instances/overview', '实例观察超时，请刷新重试。',
        value => setInstances({ phase: 'ready', value: value.instances }),
        error => setInstances(previous => ({ phase: 'error', value: previous.value, error }))))
    }
    if (domains.has('mcp')) {
      setMcp(previous => ({ phase: 'pending', value: previous.value }))
      setRiskState(previous => ({ ...previous, phase: 'pending' }))
      reads.push(
        read<McpConnections>('mcp/list', '无法连接 MCP 查询，请刷新重试。',
          value => setMcp({ phase: 'ready', value: connectionCount(value) }),
          error => setMcp(previous => ({ phase: 'error', value: previous.value, error }))),
        read<{ riskFacts: RiskFact[]; configuration?: { riskAssessment?: { configured?: unknown } } }>('mcp/control/status', '网关风险摘要暂不可读。', value => {
          const enabled = value.configuration?.riskAssessment?.configured
          setRiskState({ phase: 'ready', facts: value.riskFacts, enabled: typeof enabled === 'boolean' ? enabled : undefined, observed: true })
        }, () => setRiskState(previous => ({ ...previous, phase: 'error' }))),
      )
    }
    await Promise.all(reads)
  }, workspaceScope)
  useEffect(() => {
    setRuns(undefined); setRunError(''); setRunPhase('pending'); setJobs([]); setJobsObserved(false); setJobsLoaded(false)
    setObjects(undefined); setObjectsError(''); setInstances({ phase: 'pending' }); setMcp({ phase: 'pending' }); setRiskState({ phase: 'pending', facts: [] })
    return () => { homeRequest.current++ }
  }, [workspaceScope])
  useEffect(() => {
    if (!workspaceScope) return
    for (const domain of ['agents', 'instances', 'mcp']) changedDomains.current.add(domain)
    background('刷新首页', refreshHome)
  }, [workspaceScope, refresh])
  useEffect(() => updates.subscribe(() => {
    const domains = updates.getSnapshot().domains.filter(domain => ['catalog', 'agents', 'instances', 'mcp'].includes(domain))
    if (!domains.length) return
    for (const domain of domains) changedDomains.current.add(domain)
    background('刷新首页', refreshHome)
  }), [updates])
  useEffect(() => {
    if (!active || riskState.enabled !== true || riskState.phase === 'error') return
    const now = Date.now()
    const nextExpiry = riskState.facts.reduce((next, fact) => {
      const expiry = Date.parse(fact.expiresAt)
      return expiry > now && expiry < next ? expiry : next
    }, Infinity)
    if (!Number.isFinite(nextExpiry)) return
    const timer = window.setTimeout(() => setRiskExpiryRevision(value => value + 1), Math.min(nextExpiry - now + 1, 2_147_483_647))
    return () => window.clearTimeout(timer)
  }, [active, riskState.enabled, riskState.phase, riskState.facts, riskExpiryRevision])
  const sessionTasks = assets ? sessionList.ids.flatMap(id => {
    const row = sessionList.byId[id]
    if (!row || !(assets.workspace?.managementRoots ?? [assets.root, ...(assets.workspace?.legacyRoots ?? [])]).includes(row.cwd ?? '')) return []
    const projection = (row.projectionValues?.harnessPlatformAssistant ?? sessionList.projectionsBySession?.[id]?.values.harnessPlatformAssistant) as AssistantView | undefined
    if (!projection || projection.session_id !== id || projection.workspace_id !== assets.workspace?.id) return []
    if (!row.running && !projection.pending_proposals && !projection.unknown_proposals) return []
    const priority = projection.pending_proposals ? 0 : projection.unknown_proposals ? 1 : row.running ? 2 : 3
    return [{ id, row, projection, priority }]
  }).sort((a, b) => a.priority - b.priority || b.row.updatedAt - a.row.updatedAt) : []
  const objectAgents = objects?.scope === workspaceScope ? objects.agents : []
  const agentName = (id: string) => evaluationAgentName(objectAgents, id)
  const objectType = (id: string) => evaluationObjectType(id, [])
  const versionName = evaluationVersionLabel
  const uniqueRuns = (runs ?? []).filter((run, index, rows) => rows.findIndex(item => item.id === run.id) === index)
  const attentionRuns = runPhase !== 'error' ? uniqueRuns.filter(run => run.status === 'failed' || run.status === 'completed' && run.effective_verdict !== 'passed') : []
  const attentionRunIds = new Set(attentionRuns.map(run => run.id))
  const terminalRunIds = new Set(runPhase !== 'error' ? uniqueRuns.filter(run => ['completed', 'failed', 'cancelled'].includes(run.status ?? '')).map(run => run.id) : [])
  const activeRuns: RecentRun[] = jobs.filter(run => !['completed', 'failed', 'cancelled'].includes(run.status) && !terminalRunIds.has(run.run_id) && !attentionRunIds.has(run.run_id)).map(run => {
    const recent = uniqueRuns.find(item => item.id === run.run_id)
    return { ...recent, id: run.run_id, agent_id: run.agent_id || recent?.agent_id || '', experiment_id: run.experiment_id || recent?.experiment_id || '',
      status: run.status, created_at: recent?.created_at || run.started_at || null, finished_at: null }
  })
  const activeRunIds = new Set(activeRuns.map(run => run.id))
  const recentWorkRuns = runPhase !== 'error' ? uniqueRuns.filter(run => !attentionRunIds.has(run.id) && !activeRunIds.has(run.id)).slice(0, 2) : []
  const continuations = [
    ...sessionTasks.map(item => ({ kind: 'session' as const, priority: item.priority, updatedAt: item.row.updatedAt, item })),
    ...activeRuns.map(item => ({ kind: 'run' as const, priority: item.status === 'unknown' ? 1 : 2,
      updatedAt: Date.parse(item.created_at ?? '') || 0, item })),
    ...attentionRuns.map(item => ({ kind: 'run' as const, priority: 1,
      updatedAt: Date.parse(item.finished_at ?? item.created_at ?? '') || 0, item })),
  ].sort((a, b) => a.priority - b.priority || b.updatedAt - a.updatedAt)
  const visibleContinuations = continuations.slice(0, 4)
  const hasSessionContinuations = continuations.some(entry => entry.kind === 'session')
  const hasEvaluationContinuations = continuations.some(entry => entry.kind !== 'session')
  const mixedContinuations = hasSessionContinuations && hasEvaluationContinuations
  useEffect(() => { setContinueMenuOpen(false) }, [mixedContinuations])
  const availableExamples = exampleSources.filter(source => source.exampleKey === exampleKey)
  const selectedExample = availableExamples.find(source => source.source === exampleSource)
  async function enterTask(request: ReturnType<typeof homeTaskRequest>, completed?: () => void) {
    if (!assets) throw new Error('工作区尚未读取完成，请稍后重试。')
    const scope = workspaceScope
    await startConversation(assets.root, request.prompt, request.context)
    if (currentPage.current.workspaceScope !== scope) return
    completed?.()
    if (currentPage.current.active) navigate('conversations')
  }
  async function submitTask() {
    if (sending || draftPending) return
    setEntryError(''); setSending(true)
    try {
      await enterTask(homeTaskRequest(mode, prompt), () => replaceDraft(mode, ''))
    } catch (error) { setEntryError(error instanceof Error ? error.message : '无法开始任务，请重试。') }
    finally { setSending(false) }
  }
  async function showExample() {
    setExampleOpen(value => !value)
    if (exampleOpen || exampleLoading) return
    setExampleLoading(true); setExampleError(''); setExampleSources([]); setExampleSource('')
    try {
      if (!example || !assets?.agents.some(agent => agent.id === example.agent_id)) return
      const result = await rpc.call(CHANNEL, 'agents/tasks/capabilities', { agent_id: example.agent_id })
      if (!result.ok) throw new Error(result.error.message)
      const found = ((result.value as any).sources ?? []).filter((source: any) => source.plugins?.some((plugin: any) => plugin.plugin_ids?.includes(example.plugin_id)))
      const inspected = await Promise.all(found.map(async (source: any) => {
        const detail = await rpc.call(CHANNEL, 'agents/business/detail', { source: source.source })
        if (!detail.ok) throw new Error(detail.error.message)
        const cases = await rpc.call(CHANNEL, 'agents/cases/list', { agent_id: example.agent_id })
        if (!cases.ok) throw new Error(cases.error.message)
        return (cases.value as any).cases?.some((item: any) => item.id === example.case_id)
          ? { source: source.source, name: (detail.value as any).name ?? example.agent_id,
              active: source.source === `business:${example.agent_id}`, exampleKey } : null
      }))
      const ready = inspected.filter(source => source !== null)
      setExampleSources(ready)
      if (ready.length) setExampleSource((ready.find(source => source.active) ?? ready[0]).source)
    } catch (error) { setExampleError(error instanceof Error ? error.message : '示例资产暂时无法读取。') }
    finally { setExampleLoading(false) }
  }
  async function launchExample() {
    if (sending) return
    setSending(true); setExampleError('')
    try {
      if (!example || !selectedExample) throw new Error('请选择实际已安装的示例版本。')
      const result = await rpc.call(CHANNEL, 'agents/business/detail', { source: selectedExample.source })
      if (!result.ok) throw new Error(result.error.message)
      const cases = await rpc.call(CHANNEL, 'agents/cases/list', { agent_id: example.agent_id })
      if (!cases.ok) throw new Error(cases.error.message)
      if (!(cases.value as any).cases?.some((item: any) => item.id === example.case_id)) throw new Error(example.missing_case_message)
      await enterTask({ prompt: example.run_prompt,
        context: { page: 'home', skill: 'task-builder', workflow: 'example', entry_intent: 'example', agent_id: example.agent_id,
          source: selectedExample.source, evaluation_case_ids: [example.case_id], source_kind: example.source_kind } })
    } catch (error) { setExampleSources([]); setExampleSource(''); setExampleError(error instanceof Error ? error.message : '无法开始示例。') }
    finally { setSending(false) }
  }
  const running = instances.value?.filter(item => item.state === 'running').length
  const runningJobs = jobsObserved && !continueError ? jobs.filter(job => ['queued', 'running', 'recovering', 'cancelling'].includes(job.status)).length : undefined
  const totalInstances = instances.value?.length
  const risk = riskOverview(riskState.phase === 'pending' && riskState.observed ? 'ready' : riskState.phase, riskState.facts, riskState.enabled)
  const continueLoading = (sessionList.phase === 'pending' && !sessionListError) || projectionPending || !jobsLoaded || runPhase === 'pending'
  const summaryPending = [instances.phase, mcp.phase, riskState.phase].includes('pending') || !jobsLoaded
  const observationNote = (observation: Observation<unknown>) =>
    observation.phase !== 'ready' && observation.value !== undefined ? '上次读取' : ''
  const fillExampleTask = () => {
    setMode('build')
    replaceDraft('build', example?.build_prompt ?? homeTaskRequest('build', '').prompt, 'build')
    promptRef.current?.scrollIntoView?.({ block: 'center' })
    promptRef.current?.focus()
  }
  const continueAllButton = <button type="button" className="harness-home-view-all" aria-haspopup={mixedContinuations ? 'menu' : undefined} aria-expanded={mixedContinuations ? continueMenuOpen && active : undefined}
    onClick={() => mixedContinuations ? setContinueMenuOpen(open => !open) : navigate(hasSessionContinuations ? 'conversations' : { page: 'evaluation', tab: 'runs' })}
    onKeyDown={event => { if (mixedContinuations && (event.key === 'ArrowDown' || event.key === 'ArrowUp')) { event.preventDefault(); setContinueMenuOpen(true) } }}>查看全部 →</button>
  return <main className="harness-home">
    <section className="harness-hero">
      <h1>用 AI 构建和管理智能体</h1>
      <p className="harness-hero-subtitle">帮助掌握领域知识的团队，把Agent通用执行能力，建设成可验证、可维护、可移交的业务智能体</p>
      <div className="harness-task-composer">
        <form className="harness-entry" aria-busy={draftPending && state.status !== 'error'} onSubmit={event => { event.preventDefault(); background('提交首页任务', submitTask) }}>
          <textarea ref={promptRef} rows={1} aria-label="业务任务" placeholder={mode === 'general' ? GENERAL_PLACEHOLDER : mode === 'build' ? '描述要构建的智能体用途和目标，例如整理模拟资产台账并生成报告。' : mode === 'evaluate' ? '描述要评测的智能体和业务能力，例如评测巡检助手能否完整统计全部设备。' : mode === 'improve' ? '描述希望改进的能力，例如让巡检报告覆盖全部设备。' : '描述要管理的实例或工具，例如核对实例来源或接入 MCP 工具。'} value={prompt} disabled={sending || draftPending}
            onChange={event => replaceDraft(mode, event.target.value)} onKeyDown={event => { if (event.key === 'Enter' && (event.ctrlKey || event.metaKey) && !event.nativeEvent.isComposing) { event.preventDefault(); background('提交首页任务', submitTask) } }}/>
          <div className="harness-entry-footer">
            <HelpTooltip label="任务处理说明" text={mode === 'general' ? '涉及变更时，先展示方案与影响。' : mode === 'build' ? '先了解目标与可复用资产，确认后再构建与验证。' : mode === 'evaluate' ? '先查询智能体和已有测试，确认范围后运行评测。' : mode === 'improve' ? '先核对已有资产和运行记录，按评测结果决定下一步。' : '先核对实例与工具，再确认操作范围。'} portal active={active}/>
            <button className="harness-primary" type="submit" disabled={sending || draftPending || mode === 'general' && !prompt.trim()}>{draftPending && (assets || state.status !== 'error') && <LoadingIndicator label="恢复任务输入" />}{sending ? '正在进入…' : modeInfo?.action ?? '开始任务'}</button>
          </div>
        </form>
        {!draftPending && draftStatus === 'unavailable' && <p role="alert">当前输入无法自动保存；离开或刷新前请复制内容。</p>}
        {mode === 'evaluate' && assets && !assets.agents.length && <p>还没有业务智能体。<button type="button" disabled={draftPending} onClick={() => selectMode('build')}>先构建一个</button></p>}
        {entryError && <p role="alert">{entryError}</p>}
      </div>
      <div className="harness-home-shortcuts"><div className="harness-entry-modes" role="group" aria-label="快捷任务">{HOME_MODES.map(item => <button key={item.id} type="button" aria-pressed={mode === item.id && !draftPending} disabled={sending || draftPending} onClick={() => { selectMode(item.id); setEntryError(''); promptRef.current?.focus() }}><ShortcutIcon mode={item.id}/>{item.label}</button>)}</div>{mode !== 'general' && <button className="harness-free-mode" type="button" title="返回自由咨询" disabled={sending || draftPending} onClick={() => { selectMode('general'); setEntryError(''); promptRef.current?.focus() }}>自由咨询</button>}</div>
    </section>
    {state.status === 'error' && <p role="alert">{state.error}{assets ? ' 保留上次查询结果。' : <button type="button" onClick={() => { background('重试读取工作区', catalog.refresh) }}>重试</button>}</p>}
    {!assets && state.status !== 'error' && <LoadingIndicator label="读取仓库" block />}
    {assets && <div className="harness-home-workspace"><div className="harness-home-primary"><section className="harness-card harness-continue" aria-label="继续处理" aria-busy={continueLoading}>
      <div className="harness-section-heading"><h2>继续处理{continueLoading && continuations.length > 0 && <LoadingIndicator label="更新继续处理事项" />}</h2>{mixedContinuations ? <Menu open={continueMenuOpen && active} anchor={continueAllButton} compact autoFocus align="end" listClassName="harness-home-more-menu" items={[{ id: 'sessions', label: '管理对话' }, { id: 'evaluation', label: '评测记录' }]} onClose={() => setContinueMenuOpen(false)} onSelect={id => { setContinueMenuOpen(false); navigate(id === 'sessions' ? 'conversations' : { page: 'evaluation', tab: 'runs' }) }} /> : continueAllButton}</div>
      <HomeNotices/>
      {sessionError && <p role="alert">{sessionError}</p>}{sessionListError && <p role="alert">{sessionListError}</p>}
      {projectionError && <p role="alert">{projectionError}</p>}
      {continueError && <p role="alert">评测任务：{continueError}</p>}
      {runPhase === 'error' && <p role="alert">最近 Run：{runError}，继续处理暂无法核对全部结果。</p>}
      {continueLoading && !continuations.length && <LoadingIndicator label="读取继续处理事项" block />}
      {!continueLoading && runPhase === 'ready' && !continuations.length && !sessionError && !sessionListError && !projectionError && !continueError && <EmptyContinuations/>}
      <div className="harness-continue-list">
        {visibleContinuations.map(entry => {
          if (entry.kind === 'session') {
            const { id, row, priority } = entry.item
            const { status, tone, label } = sessionActions[priority]
            return <article className="harness-continue-item" key={id}>
          <ContinueIcon kind="session" tone={tone}/>
          <div className="harness-continue-content"><div className="harness-continue-title"><strong>{row.displayTitle}</strong><span className="harness-run-state" data-status={status}>{label}</span></div><small>管理任务 · {new Date(row.updatedAt).toLocaleString()}</small></div>
          <button type="button" onClick={() => { void assistant.select(id).then(() => navigate('conversations')).catch(error => setSessionError(error instanceof Error ? error.message : '无法打开原会话')) }}>继续原会话</button>
            </article>
          }
          if (entry.kind === 'run') {
            const run = entry.item
            const { tone, status, at, label, action } = runAction(run)
            return <article className="harness-continue-item" key={`run/${run.id}`}>
              <ContinueIcon kind="run" tone={tone}/>
              <div className="harness-continue-content"><div className="harness-continue-title"><strong>{agentName(run.agent_id)} · {versionName(run.experiment_id)} · {objectType(run.experiment_id)}评测</strong><span className="harness-run-state" data-status={status}>{label}</span></div>
                <small>最近 Run · {runExecutionLabel(run.status)} · {runVerdictLabel(run.status, run.effective_verdict)} · {at}</small></div>
              <button type="button" onClick={() => navigate({ page: 'evaluation', tab: 'runs', agent_id: run.agent_id, experiment_id: run.experiment_id, run_id: run.id })}>{action}</button>
            </article>
          }

        })}
      </div>
    </section>
      <section className="harness-card harness-recent-work" aria-label="最近评测" aria-busy={runPhase === 'pending'}><div className="harness-section-heading"><h2>最近评测{runPhase === 'pending' && uniqueRuns.length > 0 && <LoadingIndicator label="更新最近评测" />}</h2><button type="button" className="harness-home-view-all" onClick={() => navigate({ page: 'evaluation', tab: 'runs' })}>查看全部 →</button></div>
        {runPhase === 'error' && <p role="alert">{runError}</p>}{runPhase === 'pending' && !uniqueRuns.length && <LoadingIndicator label="读取最近评测" block />}
        {objectsError && <p role="alert">对象信息读取失败：{objectsError} 未确认的对象类型显示为待核对。</p>}
        {runPhase === 'ready' && uniqueRuns.length === 0 && <p>尚无 Run。进入评测中心选择用例并运行评测。</p>}
        {uniqueRuns.length > 0 && <div className="harness-home-run-overview">
          <DistributionChart title="近期评测分布" description={`${runPhase === 'ready' ? '本次读取' : runPhase === 'pending' ? '保留上次读取，更新中' : '上次读取，当前更新失败'} · 当前工作区最近 ${uniqueRuns.length} 条记录，最多 8 条；不代表累计通过率。`} segments={runOutcomeSegments(uniqueRuns)} totalLabel="条记录" />
        </div>}
        {runPhase === 'ready' && uniqueRuns.length > 0 && recentWorkRuns.length === 0 && <p>需处理的最近 Run 已列在上方；暂无其他 Run 记录。</p>}
        {recentWorkRuns.length > 0 && <div className="harness-table-scroll harness-home-run-scroll" role="region" aria-label="最近评测记录" tabIndex={0}><table className="harness-home-run-table"><thead><tr><th>所属智能体</th><th>被测版本</th><th>对象类型</th><th>执行状态</th><th>评测结论</th><th>时间</th><th>操作</th></tr></thead><tbody>{recentWorkRuns.map(run => <tr className="harness-run-row" key={`${run.experiment_id}/${run.id}`}><td data-label="所属智能体"><strong>{agentName(run.agent_id)}</strong></td><td data-label="被测版本" title={run.experiment_id}>{versionName(run.experiment_id)}</td><td data-label="对象类型">{objectType(run.experiment_id)}</td><td data-label="执行状态"><span className="harness-run-state" data-status={run.status ?? 'unknown'}>{runExecutionLabel(run.status)}</span></td><td data-label="评测结论"><span className="harness-run-state" data-status={runVerdict(run.status, run.effective_verdict) ?? 'unknown'}>{runVerdictLabel(run.status, run.effective_verdict)}</span></td><td data-label="时间">{run.finished_at || run.created_at ? new Date(run.finished_at || run.created_at || '').toLocaleString() : '时间未记录'}</td><td data-label="操作"><button className="harness-run-action" type="button" onClick={() => navigate({ page: 'evaluation', tab: 'runs', agent_id: run.agent_id, experiment_id: run.experiment_id, run_id: run.id })}>查看结果</button></td></tr>)}</tbody></table></div>}
    </section></div>
    <aside className="harness-home-secondary"><section className="harness-card harness-workspace-summary" aria-label="工作区概况"><div className="harness-section-heading"><h2>工作区概况</h2><button type="button" aria-busy={summaryPending} onClick={() => { background('刷新工作区', catalog.refresh); setRefresh(value => value + 1) }}>{summaryPending && <LoadingIndicator label="更新工作区概况" />}刷新</button></div><div className="harness-stats">
      {([{ kind: 'number', label: '正在运行的评测', pending: !jobsLoaded && runningJobs === undefined, value: runningJobs, page: { page: 'evaluation', tab: 'runs' }, note: runningJobs === undefined && continueError ? '评测任务读取失败' : '' },
        { kind: 'number', label: '平台托管实例运行中', pending: instances.phase === 'pending' && instances.value === undefined, value: running === undefined ? undefined : `${running} / ${totalInstances}`, page: { page: 'instances' }, note: observationNote(instances) },
        { kind: 'number', label: 'MCP 已登记连接', pending: mcp.phase === 'pending' && mcp.value === undefined, value: mcp.value, page: { page: 'mcp' }, note: observationNote(mcp) },
        { kind: 'status', label: '网关风险评估', pending: riskState.phase === 'pending' && !riskState.observed, value: risk.value, page: { page: 'gateway', tab: 'risk' }, note: riskState.phase === 'pending' && riskState.observed ? `${risk.note} · 上次读取` : risk.note }] as const)
        .map(item => <button type="button" className="harness-stat" data-value-kind={item.value === undefined || item.value === '—' ? 'unknown' : item.kind} key={item.label} onClick={() => navigate(item.page)}><span>{item.label}{item.label === '网关风险评估' && riskState.phase === 'pending' && riskState.observed ? <LoadingIndicator label="更新风险评估" /> : null}</span><strong>{item.pending ? <LoadingIndicator label={`读取${item.label}`} /> : item.value ?? '—'}</strong>{!item.pending && item.note && <small>{item.note}</small>}</button>)}
    </div>{instances.error && <p role="alert">实例观察失败：{instances.error}</p>}{mcp.error && <p role="alert">MCP 查询失败：{mcp.error}</p>}</section>
    <section className="harness-card harness-start-guide" aria-label="开始可验证的任务"><h2>从一个可验证的目标开始</h2>
      <ul className="harness-guide-steps" aria-label="任务准备要点">
        <li>明确任务与交付物</li>
        <li>列出已有资料、数据和所需工具</li>
        <li>给出可核对的验收标准</li>
      </ul>
      <div className="harness-guide-actions"><button type="button" className="harness-guide-action" disabled={draftPending} onClick={fillExampleTask}>填写示例任务 →</button>
      <button className="harness-example-toggle" type="button" aria-expanded={exampleOpen} disabled={!assets || exampleLoading} onClick={() => { background('读取示例', showExample) }}>体验示例 <span aria-hidden="true">→</span></button>
      </div>
      {exampleOpen && <div className="harness-example" aria-label={example?.label ?? '体验示例'}>
        <strong>{example?.title ?? '体验示例'}</strong>
        {example && <p>{example.description}</p>}
        {exampleLoading ? <LoadingIndicator label="核对当前工作区的示例资产" block /> : availableExamples.length ? <>
          {selectedExample && <p>将使用{selectedExample.name}{selectedExample.active ? '（当前启用）' : ''}；开始后将核对服务和实际任务结果。</p>}
          {availableExamples.length > 1 && <details aria-label="可选示例版本"><summary>更换示例版本</summary><label>示例版本
            <select aria-label={example?.version_label ?? '示例版本'} value={exampleSource} onChange={event => setExampleSource(event.target.value)}>
              {availableExamples.map(source => <option key={source.source} value={source.source}>{source.name}{source.active ? ' · 当前启用' : ''}</option>)}
            </select>
          </label></details>}
          <button type="button" disabled={sending || !selectedExample} onClick={() => { background('启动示例', launchExample) }}>开始体验</button>
        </> : exampleError ? <p>暂时无法核对示例资产，请稍后重新打开体验入口。</p> : <>
          <p>{example?.unavailable_message ?? '当前工作区尚未配置体验示例。'}</p>
          <div><button type="button" onClick={() => { fillExampleTask(); setExampleOpen(false) }}>构建一个基础示例</button><button type="button" onClick={() => navigate('agents')}>查看智能体管理</button></div>
        </>}
        {exampleError && <p role="alert">{exampleError}</p>}
      </div>}
    </section></aside>
    </div>}
  </main>
}
