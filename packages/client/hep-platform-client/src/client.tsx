import { NoticeArea, SessionNotices } from './assistant/notices.tsx'
import { useCallback, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore, type CSSProperties } from 'react'
import { createPortal } from 'react-dom'
import type { Context } from '@deepseek-ai/cordis'
import type { ConnectionHandle } from '@deepseek-ai/dsh-client-connection/client'
import type { ISessions } from '@deepseek-ai/dsh-api-session-controller/client'
import type {} from '@deepseek-ai/dsh-api-remotes/client'
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client'
import type { PropsRenderSlots, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'
import type { HeroBrandMarkOwnerProps } from '@deepseek-ai/dsh-client-ui-conversation/client'
import type {} from '@deepseek-ai/dsh-client-ui-workspace/client'
import type { SidebarBrandMarkOwnerProps } from '@deepseek-ai/dsh-client-ui-sidebar/client'
import type { SettingsLauncherOwnerProps, SettingsOnboardingOwnerProps } from '@deepseek-ai/dsh-client-ui-settings/client'
import type {} from '@deepseek-ai/dsh-client-ui-settings-models/client'
import { background } from '@harness-engineering-platform/hep-context/background'
import type { ModuleStatus, PlatformModuleId } from '@harness-engineering-platform/hep-context/module-state'
import { CHANNEL, DATABASE_BROWSER_NAMESPACE, type DatabaseBrowserSettings, type PageId, type PlatformNavigation, type PlatformPageProps } from '@harness-engineering-platform/hep-context/platform-rpc'
import { navigationHash, readNavigation } from '@harness-engineering-platform/hep-web/navigation'
import { createPlatformUpdates, PLATFORM_EVENT_CURSOR, type PlatformEventCursor, type PlatformUpdates } from '@harness-engineering-platform/hep-web/realtime'
import { createCatalog, type Catalog } from './catalog.ts'
import { ModuleStatusPage } from './modules/client.tsx'
import { HomePage } from './home.tsx'
import { AgentsPage } from './agents/client.tsx'
import { EvaluationPage } from './evaluation/client.tsx'
import { InstancesPage } from './instances/client.tsx'
import { McpPage } from './mcp/client.tsx'
import { BusinessControlPage } from './business-control/ui.tsx'
import { platformTheme } from './theme.ts'
import { bindNewConversation, prepareConversation } from './conversation.ts'
import { AssistantConversation, createAssistant, type Assistant, type AssistantContext } from './assistant/client.tsx'
import { ModelsSettingsFooter } from './models/client.tsx'
import { LOGIN_THEME_DRAFT, PlatformLogo, ThemeIcon } from '@harness-engineering-platform/hep-web/appearance'
import { BrandingSettingsRow, useBranding, type BrandingForm } from './branding.tsx'
import { BRANDING_NAMESPACE, DEFAULT_BRANDING, type BrandingSettings } from '@harness-engineering-platform/hep-branding/defaults'
import { DatabasePage } from './database/client.tsx'
import { MemberWorkspace, useWorkspaceAccount, type WorkspaceAccount } from './member-workspace.tsx'
import { DeveloperTools } from './developer-tools.tsx'
import { DatabaseSettingsRow, useDatabaseSettings, type DatabaseSettingsForm } from './database/settings.tsx'
import { BusinessRepositorySettingsRow } from './business-repository-settings.tsx'
import { PlatformUpdateSettingsRow } from './platform-update-settings.tsx'
import { WorkspaceFileSearch } from './assistant/workspace-file-search.tsx'
import { AssistantRepositoryPicker } from './assistant/repository-sync.tsx'
import { DeploymentNotifications } from './deployment/notifications.tsx'
import { registerRemoteAccessCard } from './remote-access-card.tsx'
import type { GatewayAssistantBridge } from './business-control/window.tsx'

export const name = 'hep-platform-client'
export const inject = ['connection', 'remote', 'remote.fileReferences', 'slots', 'layout', 'workspaces', 'uiWorkspace', 'uiSession', 'sessions', 'conversation', 'sidebarRight', 'theme', 'configForms']
type ThemeScheme = 'light' | 'dark'
type ThemeControls = { getScheme: () => ThemeScheme; setScheme: (scheme: ThemeScheme) => void; subscribe: (listener: () => void) => () => void }
type ThemeChangeSource = { on(event: 'theme/change', listener: () => void): void }
type ClientContext = Omit<Context, 'connection' | 'sessions'> & { connection: ConnectionHandle; sessions: ISessions; theme: { getTheme(): { active: { colorScheme: ThemeScheme } }; setTheme(scheme: ThemeScheme): void; overrideTokens(source: string, tokens: Record<string, { light: string; dark: string }>): () => void } }
export const nativeThemeOverrides = {
  '--dsw-alias-bg-base': { light: 'var(--dsw-static-neutral-bluish-00)', dark: 'var(--hep-bg)' },
  '--dsw-alias-bg-layer-1': { light: 'var(--dsw-static-neutral-bluish-00)', dark: 'var(--hep-surface)' },
  '--dsw-alias-bg-layer-2': { light: 'var(--dsw-static-neutral-bluish-00)', dark: 'var(--hep-surface-muted)' },
  '--dsw-alias-bg-layer-3': { light: 'var(--dsw-static-neutral-bluish-00)', dark: 'var(--hep-surface-hover)' },
  '--dsw-alias-bg-module-platform': { light: 'var(--dsw-static-neutral-bluish-60)', dark: 'var(--hep-surface-muted)' },
  '--dsw-alias-bg-overlay': { light: 'var(--dsw-static-neutral-bluish-150)', dark: 'var(--hep-surface-hover)' },
  '--dsw-alias-bg-mask-1': { light: 'rgba(0, 0, 0, 0.24)', dark: 'var(--hep-backdrop)' },
  '--dsw-alias-border-l1': { light: 'rgba(0, 0, 0, 0.04)', dark: 'color-mix(in srgb,var(--hep-border) 65%,transparent)' },
  '--dsw-alias-border-l2': { light: 'rgba(0, 0, 0, 0.1)', dark: 'var(--hep-border)' },
  '--dsw-alias-border-l2-darkmode-thin': { light: 'rgba(0, 0, 0, 0.1)', dark: 'var(--hep-border)' },
  '--dsw-alias-border-l3': { light: 'rgba(0, 0, 0, 0.12)', dark: 'var(--hep-border)' },
  '--dsw-alias-border-l4': { light: 'rgba(0, 0, 0, 0.16)', dark: 'color-mix(in srgb,var(--hep-link) 35%,var(--hep-border))' },
  '--dsw-alias-label-primary': { light: 'var(--dsw-static-neutral-bluish-1000)', dark: 'var(--hep-text)' },
  '--dsw-alias-label-primary-dimmed': { light: 'var(--dsw-static-neutral-bluish-950)', dark: 'var(--hep-text)' },
  '--dsw-alias-label-secondary': { light: 'var(--dsw-static-neutral-bluish-700)', dark: 'var(--hep-muted)' },
  '--dsw-alias-label-tertiary': { light: 'var(--dsw-static-neutral-bluish-600)', dark: 'var(--hep-muted)' },
  '--dsw-alias-label-caption': { light: 'var(--dsw-static-neutral-bluish-400)', dark: 'var(--hep-muted)' },
  '--dsw-alias-link': { light: 'var(--dsw-static-deepseek-500)', dark: 'var(--hep-link)' },
  '--dsw-alias-brand-primary': { light: 'var(--dsw-static-neutral-bluish-1000)', dark: 'var(--hep-brand)' },
  '--dsw-alias-brand-text': { light: 'var(--dsw-static-neutral-bluish-1000)', dark: 'var(--hep-text)' },
  '--dsw-alias-button-primary-fill': { light: 'var(--dsw-alias-brand-primary)', dark: 'var(--hep-primary)' },
  '--dsw-alias-button-primary-hover': { light: 'var(--dsw-static-neutral-bluish-750)', dark: 'var(--hep-primary-hover)' },
  '--dsw-alias-button-info-fill': { light: 'var(--dsw-static-deepseek-500)', dark: 'var(--hep-primary)' },
  '--dsw-alias-button-info-hover': { light: 'var(--dsw-static-deepseek-400)', dark: 'var(--hep-primary-hover)' },
  '--dsw-alias-button-elevated-fill': { light: 'var(--dsw-static-neutral-bluish-00)', dark: 'var(--hep-surface)' },
  '--dsw-alias-button-floating-fill': { light: 'var(--dsw-static-neutral-bluish-00)', dark: 'var(--hep-surface)' },
  '--dsw-alias-button-floating-hover': { light: 'var(--dsw-static-neutral-bluish-75)', dark: 'var(--hep-surface-hover)' },
  '--dsw-alias-button-ghost-active-fill': { light: 'var(--dsw-static-neutral-bluish-100)', dark: 'var(--hep-primary-soft)' },
  '--dsw-alias-button-ghost-active-hover': { light: 'var(--dsw-static-neutral-bluish-150)', dark: 'var(--hep-surface-hover)' },
  '--dsw-alias-interactive-bg-active': { light: 'rgba(38, 49, 72, 0.1)', dark: 'var(--hep-primary-soft)' },
  '--dsw-alias-interactive-bg-hover-accent': { light: 'rgba(38, 49, 72, 0.14)', dark: 'var(--hep-surface-hover)' },
  '--dsw-alias-interactive-bg-hover-solid': { light: 'var(--dsw-static-neutral-bluish-75)', dark: 'var(--hep-surface-hover)' },
  '--dsw-alias-interactive-bg-hover': { light: 'rgba(38, 49, 72, 0.06)', dark: 'var(--hep-surface-hover)' },
  '--dsw-alias-markdown-code-block': { light: 'var(--dsw-static-neutral-bluish-50)', dark: 'var(--hep-control-bg)' },
  '--dsw-alias-markdown-code-block-banner': { light: 'var(--dsw-static-neutral-bluish-50)', dark: 'var(--hep-surface-muted)' },
  '--dsw-alias-markdown-inline-code': { light: 'var(--dsw-static-neutral-50)', dark: 'var(--hep-surface-hover)' },
  '--dsw-alias-markdown-tag': { light: 'var(--dsw-static-neutral-bluish-75)', dark: 'var(--hep-primary-soft)' },
  '--dsw-alias-state-business-primary': { light: 'var(--dsw-static-deepseek-500)', dark: 'var(--hep-link)' },
  '--dsw-alias-state-business-tertiary': { light: 'var(--dsw-static-deepseek-100)', dark: 'var(--hep-primary-soft)' },
  '--dsw-alias-state-error-primary': { light: 'var(--dsw-static-red-600)', dark: 'var(--hep-danger)' },
  '--dsw-alias-state-success-primary': { light: 'var(--dsw-static-green-500)', dark: 'var(--hep-success)' },
  '--dsw-alias-state-warn-primary': { light: 'var(--dsw-static-amber-500)', dark: 'var(--hep-warning)' },
  '--dsw-alias-state-idle-primary': { light: 'var(--dsw-static-neutral-300)', dark: 'var(--hep-muted)' },
  '--dsw-menu-surface-fill': { light: 'rgba(248, 249, 250, 0.58)', dark: 'var(--hep-surface)' },
  '--dsw-specific-input-major': { light: 'var(--dsw-static-neutral-bluish-00)', dark: 'var(--hep-control-bg)' },
  '--dsw-specific-selector': { light: 'var(--dsw-static-neutral-bluish-60)', dark: 'var(--hep-surface-muted)' },
  '--dsw-specific-sidebar-fill': { light: 'var(--dsw-static-neutral-bluish-50)', dark: 'var(--hep-surface)' },
  '--dsw-specific-sidebar-nav-item-active': { light: 'var(--dsw-static-neutral-bluish-100)', dark: 'var(--hep-primary-soft)' },
  '--dsw-specific-sidebar-nav-item-active-accent': { light: 'var(--dsw-static-deepseek-100)', dark: 'var(--hep-primary-soft)' },
  '--dsw-specific-sidebar-nav-item-hover': { light: 'var(--dsw-static-neutral-bluish-75)', dark: 'var(--hep-surface-hover)' },
  '--dsw-specific-bubble': { light: 'var(--dsw-static-deepseek-50)', dark: 'color-mix(in srgb,var(--hep-violet) 13%,var(--hep-surface))' },
  '--dsw-specific-bubble-highlight': { light: 'var(--dsw-static-deepseek-200)', dark: 'color-mix(in srgb,var(--hep-violet) 24%,var(--hep-surface))' },
}
const basePages: { id: PageId; label: string }[] = [
  { id: 'home', label: '首页' }, { id: 'conversations', label: '管理对话' }, { id: 'agents', label: '智能体管理' },
  { id: 'evaluation', label: '评测中心' },
  { id: 'instances', label: '实例管理' }, { id: 'gateway', label: '统一网关' }, { id: 'mcp', label: 'MCP 管理' }, { id: 'modules', label: '模块状态' },
]
const pagesWithDatabase = [...basePages, { id: 'database' as const, label: '数据库' }]
const homeTarget: PlatformNavigation = { page: 'home' }

const pageModules: Partial<Record<PageId, PlatformModuleId>> = {
  agents: 'business', instances: 'business', gateway: 'gateway', evaluation: 'evaluation', mcp: 'mcp',
}

type IdentityRows = {
  agents: { id: string; name?: string }[]
  experiments: { id: string; agent_id: string; change?: { variant_name?: string } }[]
}

function agentLabel(id: string, rows: IdentityRows | null) {
  const name = rows?.agents.find(agent => agent.id === id)?.name?.trim()
  if (!name || name === id) return id
  return rows!.agents.some(agent => agent.id !== id && agent.name?.trim() === name) ? `${name}（${id}）` : name
}

function versionNumber(id: string) { return /-(\d{3}(?:-[mf])?)(?:-r[0-9a-f]{12})?$/.exec(id)?.[1] }

function versionLabel(id: string, agentId: string | undefined, rows: IdentityRows | null) {
  const version = rows?.experiments.find(item => item.id === id && (!agentId || item.agent_id === agentId))
  if (!version) return id
  const number = versionNumber(id)
  const name = version.change?.variant_name?.trim()
  const repeated = number && rows!.experiments.some(item => item.id !== id && item.agent_id === version.agent_id && versionNumber(item.id) === number)
  return `${name || (number ? `版本 ${number}` : id)}${name && number ? ` · 版本 ${number}` : ''}${repeated ? ` · ${id.slice(-6)}` : ''}`
}

function sourceLabel(source: string, agentId: string | undefined, rows: IdentityRows | null) {
  return source.startsWith('experiment:') ? versionLabel(source.slice('experiment:'.length), agentId, rows) : source
}

type PlatformProps = PlatformPageProps & PropsRuntime<'shell.overlay'> & PropsRenderSlots<'harness.assistant.conversation'> & {
  catalog: Catalog
  assistant: Assistant
  sessions: ISessions
  updates: PlatformUpdates
  theme: ThemeControls
  brandingForm: BrandingForm
  databaseSettingsForm: DatabaseSettingsForm
  setSettingsLauncherTarget: (element: HTMLElement | null) => void
  enterConversation: (sidebarCollapsed?: boolean) => void
  showNativeConversation: (visible: boolean, afterHidden?: () => void) => void
}

function PlatformPage({ account, catalog, rpc, assistant, updates, theme, brandingForm, databaseSettingsForm, enterConversation, showNativeConversation, SessionProvider, renderSlot, useSessionStatus, sessions }: PlatformProps & { account: WorkspaceAccount }) {
  const branding = useBranding(brandingForm).value?.branding ?? DEFAULT_BRANDING
  useEffect(() => { document.title = branding.name }, [branding.name])
  const databaseSettings = useDatabaseSettings(databaseSettingsForm)
  const databaseEnabled = databaseSettings.status === 'ready' && databaseSettings.value?.databaseBrowserEnabled === true
  const pages = databaseEnabled ? pagesWithDatabase : basePages
  const [requestedTarget, setTarget] = useState<PlatformNavigation>(() => readNavigation(window.location.hash))
  const databaseDenied = requestedTarget.page === 'database' && !databaseEnabled
  const target = databaseDenied ? homeTarget : requestedTarget
  const page = target.page
  const mountedPages = useRef(new Set<PageId>([page]))
  mountedPages.current.add(page)
  const [open, setOpen] = useState(false)
  const [assistantReturnAction, setAssistantReturnAction] = useState<Parameters<NonNullable<GatewayAssistantBridge['onAssistantReturnChange']>>[0]>(null)
  const onAssistantReturnChange = useCallback<NonNullable<GatewayAssistantBridge['onAssistantReturnChange']>>(action => setAssistantReturnAction(action), [])
  useEffect(() => { setAssistantReturnAction(null) }, [page])
  const [assistantWidth, setAssistantWidth] = useState(400)
  const resizeStart = useRef<{ x: number; width: number } | null>(null)
  const [nativeMode, setNativeMode] = useState(false)
  const [unread, setUnread] = useState(false)
  const [modules, setModules] = useState<{ rows?: ModuleStatus[]; error?: string }>({})
  useEffect(() => {
    let active = true
    let timer: ReturnType<typeof setTimeout>
    const refresh = async () => {
      try {
        const result = await rpc.call(CHANNEL, 'modules', {})
        if (!active) return
        if (result.ok) setModules({ rows: result.value as ModuleStatus[] })
        else setModules(previous => ({ ...previous, error: result.error.message }))
      } catch {
        if (active) setModules(previous => ({ ...previous, error: '暂时无法读取模块状态' }))
      } finally {
        if (active) timer = setTimeout(() => { background('周期读取模块状态', refresh) }, 5000)
      }
    }
    background('读取模块状态', refresh)
    return () => { active = false; clearTimeout(timer) }
  }, [rpc])
  const [identityRows, setIdentityRows] = useState<IdentityRows | null>(null)
  const [accountMenuOpen, setAccountMenuOpen] = useState(false)
  const themeScheme = useSyncExternalStore(theme.subscribe, theme.getScheme)
  const accountMenu = useRef<HTMLDivElement>(null)
  const closeAssistant = useRef<HTMLButtonElement>(null)
  const toggleAssistant = useRef<HTMLButtonElement>(null)
  const previousPage = useRef<PageId>('agents')
  useEffect(() => {
    if (page === 'database') previousPage.current = page
    if (databaseSettings.status === 'loading' || databaseEnabled) return
    if (previousPage.current === 'database') previousPage.current = 'home'
    if (!databaseDenied) return
    setTarget(homeTarget)
    window.history.replaceState(null, '', navigationHash(homeTarget))
  }, [page, databaseSettings.status, databaseEnabled, databaseDenied])
  const previousRunning = useRef(false)
  const frame = useRef<HTMLDivElement>(null)
  const conversation = useRef<HTMLDivElement>(null)
  const nativeLayoutActive = useRef(false)
  const collapseOnEntry = useRef(true)
  const activePage = useRef(page)
  activePage.current = page
  useLayoutEffect(() => {
    if (page === 'conversations') return
    const content = frame.current?.querySelector<HTMLElement>('.harness-content')
    if (content) content.scrollTop = 0
  }, [page])
  useEffect(() => { setAccountMenuOpen(false) }, [page])
  useEffect(() => {
    if (!accountMenuOpen) return
    const closeOutside = (event: PointerEvent) => { if (!accountMenu.current?.contains(event.target as Node)) setAccountMenuOpen(false) }
    document.addEventListener('pointerdown', closeOutside)
    return () => document.removeEventListener('pointerdown', closeOutside)
  }, [accountMenuOpen])
  const contexts = useRef<Record<string, AssistantContext>>({})
  const assistantState = useSyncExternalStore(assistant.subscribe, assistant.getSnapshot)
  const assets = useSyncExternalStore(catalog.subscribe, catalog.getSnapshot).inventory
  useEffect(() => { if (assets?.root) background('刷新管理助手工作区', () => assistant.refreshRepositories()) }, [assistant, assets?.root])
  useEffect(() => { assistant.restore() }, [assistant, assets?.root])
  const status = useSessionStatus(value => assistantState.sessionId ? value.get(assistantState.sessionId) : undefined)
  const navigate = useCallback((next: PageId | PlatformNavigation) => {
    const { replace, ...requested } = typeof next === 'string' ? { page: next } : next
    const destination = requested.page === 'database' && !databaseEnabled ? homeTarget : requested
    if (destination.page === 'conversations') { enterConversation(); assistant.reveal() }
    else if (destination.page !== 'home') previousPage.current = destination.page
    setTarget(destination)
    if (window.location.hash !== navigationHash(destination)) window.history[replace ? 'replaceState' : 'pushState'](null, '', navigationHash(destination))
  }, [assistant, databaseEnabled, enterConversation])
  useEffect(() => {
    const restore = () => setTarget(readNavigation(window.location.hash))
    window.addEventListener('hashchange', restore)
    window.addEventListener('popstate', restore)
    return () => { window.removeEventListener('hashchange', restore); window.removeEventListener('popstate', restore) }
  }, [])
  const onContext = useCallback((context: AssistantContext) => {
    const contextPage = String(context.page ?? activePage.current)
    contexts.current[contextPage] = context
    if (contextPage === activePage.current) assistant.updateContext(context)
  }, [assistant])
  const newAssistantTask = (context?: AssistantContext) => {
    if (assistantState.pendingSubmission && !window.confirm('上一任务的受理结果仍待核对。新建会保留原会话，但可能重复办理同一任务，仍要继续？')) return
    void assistant.startNewTask(context).catch(() => {})
  }
  const onAssistant = async (task: string, context: AssistantContext) => {
    setOpen(true)
    await assistant.create(task, context)
  }
  useEffect(() => { assistant.updateContext(contexts.current[page] ?? { page }) }, [assistant, page])
  useLayoutEffect(() => {
    nativeLayoutActive.current = true
    const layer = frame.current!.closest<HTMLElement>('[data-shell-overlay]')!
    const underneath = [...layer.parentElement!.children].filter(element => element !== layer) as HTMLElement[]
    const previous = underneath.map(element => ({ element, hidden: element.hidden, inert: element.inert, display: element.style.display }))
    underneath.forEach(element => { element.hidden = true; element.inert = true; element.style.display = 'none' })
    return () => {
      nativeLayoutActive.current = false
      previous.forEach(({ element, hidden, inert, display }) => { element.hidden = hidden; element.inert = inert; element.style.display = display })
    }
  }, [])
  const full = page === 'conversations'
  useLayoutEffect(() => {
    if (full) { setNativeMode(true); showNativeConversation(true) }
    else showNativeConversation(false, () => { setNativeMode(false) })
    return () => { showNativeConversation(false) }
  }, [full, showNativeConversation])
  useLayoutEffect(() => {
    if (!full) return
    const layer = frame.current!.closest<HTMLElement>('[data-shell-overlay]')!
    const nativeFrame = layer.parentElement!
    if (collapseOnEntry.current) {
      collapseOnEntry.current = false
      enterConversation(nativeFrame.hasAttribute('data-sidebar-collapsed'))
    }
    const elements = [...nativeFrame.children].filter(element => element !== layer) as HTMLElement[]
    const previous = elements.map(element => ({ element, hidden: element.hidden, inert: element.inert, display: element.style.display }))
    elements.forEach(element => { element.hidden = false; element.inert = false; element.style.display = '' })
    nativeFrame.classList.add('harness-conversation-frame')
    const position = () => {
      const bounds = conversation.current!.getBoundingClientRect()
      const parent = nativeFrame.getBoundingClientRect()
      nativeFrame.style.setProperty('--harness-conversation-top', `${bounds.top - parent.top}px`)
      nativeFrame.style.setProperty('--harness-conversation-left', `${bounds.left - parent.left}px`)
    }
    const observer = new ResizeObserver(position)
    observer.observe(frame.current!)
    observer.observe(conversation.current!)
    position()
    return () => {
      observer.disconnect()
      nativeFrame.classList.remove('harness-conversation-frame')
      nativeFrame.style.removeProperty('--harness-conversation-top')
      nativeFrame.style.removeProperty('--harness-conversation-left')
      if (nativeLayoutActive.current) previous.forEach(({ element, hidden, inert, display }) => { element.hidden = hidden; element.inert = inert; element.style.display = display })
    }
  }, [full, enterConversation])
  const failedModule = (id: PageId) => modules.rows?.find(item => item.id === pageModules[id] && item.state === 'failed')
  const pageFailure = failedModule(page)
  const navButton = (item: typeof pages[number]) => {
    const failure = failedModule(item.id)
    return <button key={item.id} type="button" aria-current={page === item.id ? 'page' : undefined}
      aria-disabled={failure ? true : undefined} title={failure ? [failure.reason, failure.recover].filter(Boolean).join(' · ') : undefined}
      onClick={() => { if (!failure) navigate(item.id) }}>{item.label}</button>
  }
  const navigation = <nav className="harness-nav" aria-label="平台导航">
    {pages.map(navButton)}
  </nav>
  const visible = page !== 'home' && (open || full)
  const floating = visible && !full && !nativeMode
  const toggleAssistantOpen = () => { if (full) { setOpen(true); navigate(previousPage.current) } else setOpen(value => !value) }
  const taskContext = assistantState.status?.task_context
  const fixed = taskContext?.agent_id ? { agent_id: String(taskContext.agent_id), instance_name: taskContext.instance_name as string | undefined, source: taskContext.source_id ?? (taskContext.experiment_id ? `experiment:${taskContext.experiment_id}` : undefined) } : undefined
  const needsIdentity = Boolean(target.agent_id || target.experiment_id || target.source_id || fixed?.agent_id)
  useEffect(() => {
    if (!floating || !needsIdentity) { setIdentityRows(null); return }
    let active = true
    let request = 0
    const refresh = () => {
      const current = ++request
      setIdentityRows(null)
      void rpc.call(CHANNEL, 'agents/list', { view: 'catalog' }).then(result => {
        if (!active || current !== request) return
        const value = result.ok ? result.value as Partial<IdentityRows> : null
        setIdentityRows(value && Array.isArray(value.agents) && Array.isArray(value.experiments)
          ? { agents: value.agents, experiments: value.experiments } : null)
      }).catch(() => { if (active && current === request) setIdentityRows(null) })
    }
    const dispose = updates.subscribe(() => {
      if (updates.getSnapshot().domains.some(domain => domain === 'agents' || domain === 'catalog')) refresh()
    })
    refresh()
    return () => { active = false; dispose() }
  }, [floating, needsIdentity, rpc, updates])
  useEffect(() => { if (floating) closeAssistant.current?.focus() }, [floating])
  useEffect(() => {
    if (visible) setUnread(false)
    else if (previousRunning.current && status?.running === false) setUnread(true)
    previousRunning.current = status?.running ?? false
  }, [visible, status?.running, assistantState.sessionId])
  const waiting = assistantState.status?.proposals?.some(item => item.state === 'awaiting_confirmation')
  const statusLabel = waiting ? '待确认' : status?.pendingInteraction ? '待回复' : status?.running ? '运行中' : unread || status?.completionUnread ? '有新结果' : 'AI 助手'
  const viewedSource = target.source_id ?? (target.experiment_id ? `experiment:${target.experiment_id}` : undefined)
  const viewedObject = [pages.find(item => item.id === page)?.label,
    target.agent_id && agentLabel(target.agent_id, identityRows),
    target.experiment_id && versionLabel(target.experiment_id, target.agent_id, identityRows),
    target.instance_name && `实例 ${target.instance_name}`,
    target.source_id && target.source_id !== `experiment:${target.experiment_id}` && `来源 ${sourceLabel(target.source_id, target.agent_id, identityRows)}`,
    target.server_id && `服务 ${target.server_id}`, target.composition_id && `组合 ${target.composition_id}`,
    target.version_id && `组合版本 ${target.version_id}`,
    target.run_id && `Run ${target.run_id}`, target.case_id && `用例 ${target.case_id}`].filter(Boolean).join(' · ')
  const fixedObject = fixed ? [agentLabel(fixed.agent_id, identityRows),
    fixed.source && sourceLabel(fixed.source, fixed.agent_id, identityRows),
    fixed.instance_name && `实例 ${fixed.instance_name}`].filter(Boolean).join(' · ') : ''
  const sameObject = Boolean(fixed && target.agent_id === fixed.agent_id
    && (viewedSource ?? '') === (fixed.source ?? '')
    && (target.instance_name ?? '') === (fixed.instance_name ?? '')
    && !target.server_id && !target.composition_id && !target.version_id && !target.job_id && !target.run_id && !target.case_id)
  const hasViewedObject = Boolean(target.agent_id || target.experiment_id || target.instance_name || target.source_id
    || target.server_id || target.composition_id || target.version_id || target.job_id || target.run_id || target.case_id)
  const fixedExperiment = fixed?.source?.startsWith('experiment:') ? fixed.source.slice('experiment:'.length) : undefined
  const fixedTarget: PlatformNavigation | null = fixed ? fixed.instance_name
    ? { page: 'instances', instance_name: fixed.instance_name, agent_id: fixed.agent_id, ...(fixed.source ? { source_id: fixed.source } : {}),
      ...(taskContext?.workflow === 'feedback-analysis' ? {
        feedback_id: taskContext.feedback_id as string, runtime_generation: taskContext.runtime_generation as string,
      } : {}) }
    : { page: 'agents', agent_id: fixed.agent_id, ...(fixedExperiment ? { experiment_id: fixedExperiment } : {}), tab: 'overview' } : null
  const viewedIds = [
    ['Agent ID', target.agent_id], ['版本 ID', target.experiment_id], ['实例名', target.instance_name], ['来源 ID', target.source_id],
    ['服务 ID', target.server_id], ['组合 ID', target.composition_id], ['组合版本 ID', target.version_id],
    ['Run ID', target.run_id], ['用例 ID', target.case_id],
  ].filter((item): item is [string, string] => Boolean(item[1]))
  const fixedIds = fixed ? [['Agent ID', fixed.agent_id], ['来源 ID', fixed.source], ['实例名', fixed.instance_name]]
    .filter((item): item is [string, string] => Boolean(item[1])) : []
  return <div ref={frame} className="harness-platform" data-page={page} data-assistant-open={floating || undefined}>
    <style>{platformTheme}</style>
    <header className="harness-topbar"><a className="harness-brand" href={navigationHash({ page: 'home' })} aria-label={`返回 ${branding.name}首页`} onClick={event => { event.preventDefault(); navigate('home') }}><PlatformLogo size={38}/><span><strong title={branding.name}>{branding.name}</strong>{branding.subtitle && <small title={branding.subtitle}>{branding.subtitle}</small>}</span></a>
      {navigation}
      <span className="harness-current-module" aria-label={`当前模块：${pages.find(item => item.id === page)?.label}`}>{pages.find(item => item.id === page)?.label}</span>
      <DeploymentNotifications rpc={rpc} updates={updates} agentName={id => agentLabel(id, identityRows)}/>
      <button type="button" className="harness-theme-toggle" aria-label={themeScheme === 'dark' ? '切换到浅色主题' : '切换到深色主题'} title={themeScheme === 'dark' ? '切换到浅色主题' : '切换到深色主题'} onClick={() => theme.setScheme(themeScheme === 'dark' ? 'light' : 'dark')}><ThemeIcon scheme={themeScheme}/></button>
      {page !== 'home' && <button ref={toggleAssistant} type="button" className="harness-assistant-toggle" aria-expanded={visible} aria-label={visible ? '收起 AI 助手' : `打开 AI 助手${statusLabel === 'AI 助手' ? '' : `，${statusLabel}`}`} title={statusLabel === 'AI 助手' ? '平台 AI 助手' : `AI 助手 · ${statusLabel}`} data-status={waiting || status?.pendingInteraction ? 'waiting' : status?.running ? 'running' : unread || status?.completionUnread ? 'unread' : undefined} onClick={toggleAssistantOpen}><AssistantIcon/></button>}
      <div ref={accountMenu} className="harness-account" title={account.error ?? account.username ?? undefined} onKeyDown={event => { if (event.key === 'Escape') { setAccountMenuOpen(false); accountMenu.current?.querySelector<HTMLButtonElement>('.harness-account-toggle')?.focus() } }}>
        <button type="button" className="harness-account-toggle" aria-label="平台菜单" aria-expanded={accountMenuOpen} aria-controls="harness-account-actions" onClick={() => setAccountMenuOpen(value => !value)}><span className="harness-avatar">{account.username ? Array.from(account.username)[0].toLocaleUpperCase() : '…'}</span><span className="harness-account-menu-label">{full ? '账号' : account.username || '账号'}</span><span className="harness-menu-icon" aria-hidden="true">☰</span></button>
        <div id="harness-account-actions" className="harness-account-actions" data-open={accountMenuOpen || undefined} onClick={event => { if ((event.target as HTMLElement).closest('button')) setAccountMenuOpen(false) }}><nav className="harness-menu-navigation" aria-label="移动平台导航">{pages.map(navButton)}</nav><span className="harness-avatar">{account.username ? Array.from(account.username)[0].toLocaleUpperCase() : '…'}</span><span className="harness-account-name">{account.error ? '账号暂不可读' : account.username || '读取账号中…'}</span><span id="harness-settings"/><a href={new URL('account', document.baseURI).href}>账号设置</a><form method="post" action={new URL('logout', document.baseURI).href}><button type="submit">退出登录</button></form></div>
      </div>
    </header>
    {page !== 'home' && page !== 'conversations' && <button type="button" className="harness-assistant-launch" aria-expanded={visible} aria-label={visible ? '收起 AI 助手' : `打开 AI 助手${statusLabel === 'AI 助手' ? '' : `，${statusLabel}`}`} title={statusLabel === 'AI 助手' ? '平台 AI 助手' : `AI 助手 · ${statusLabel}`} data-status={waiting || status?.pendingInteraction ? 'waiting' : status?.running ? 'running' : unread || status?.completionUnread ? 'unread' : undefined} onClick={toggleAssistantOpen}><AssistantIcon/></button>}
    <NoticeArea rpc={rpc} assistant={assistant} navigate={navigate} sessions={sessions} updates={updates} workspace={assets?.workspace?.id}>
      <div className="harness-content">
        {(page === 'modules' || pageFailure) && <ModuleStatusPage rows={modules.rows} error={modules.error} failure={pageFailure} />}
        {mountedPages.current.has('home') && <div hidden={page !== 'home'}><HomePage active={page === 'home'} catalog={catalog} account={account} rpc={rpc} updates={updates} sessions={sessions} assistant={assistant} navigate={navigate} startConversation={async (_root, prompt, context) => { await assistant.create(prompt, context ?? { page: 'home' }); collapseOnEntry.current = true }} /></div>}
        {mountedPages.current.has('agents') && <div hidden={page !== 'agents' || Boolean(pageFailure)}><AgentsPage rpc={rpc} updates={updates} onAssistant={onAssistant} onContext={onContext} target={target} onNavigate={navigate} active={page === 'agents'} /></div>}
        {mountedPages.current.has('evaluation') && <div hidden={page !== 'evaluation' || Boolean(pageFailure)}><EvaluationPage rpc={rpc} updates={updates} onAssistant={onAssistant} onContext={onContext} target={target} onNavigate={navigate} active={page === 'evaluation'} /></div>}
        {mountedPages.current.has('instances') && <div hidden={page !== 'instances' || Boolean(pageFailure)}><InstancesPage rpc={rpc} updates={updates} onContext={onContext} target={target} onNavigate={navigate} active={page === 'instances'} /></div>}
        <div hidden={page !== 'gateway' || Boolean(pageFailure)}><BusinessControlPage rpc={rpc} updates={updates} active={page === 'gateway'} target={target} onNavigate={navigate} assistantVisible={floating} onAssistantVisibilityChange={setOpen} onAssistantReturnChange={onAssistantReturnChange} /></div>
        {mountedPages.current.has('mcp') && <div hidden={page !== 'mcp' || Boolean(pageFailure)}><McpPage rpc={rpc} updates={updates} onContext={onContext} target={target} onNavigate={navigate} active={page === 'mcp'} /></div>}
        {page === 'database' && <DatabasePage rpc={rpc}/>}
        <SessionNotices full={full}/>
        <div ref={conversation} className="harness-conversation-viewport" hidden={!full}/>
        <section className="harness-assistant harness-assistant-floating" hidden={!floating} aria-label="平台 AI 助手" style={{ '--hep-assistant-width': `${assistantWidth}px` } as CSSProperties}>
          <div className="hep-assistant-resize" role="separator" tabIndex={0} aria-label="调整助手宽度" aria-orientation="vertical" aria-valuemin={360} aria-valuemax={560} aria-valuenow={assistantWidth}
            onPointerDown={event => { resizeStart.current = { x: event.clientX, width: assistantWidth }; event.currentTarget.setPointerCapture(event.pointerId); event.preventDefault() }}
            onPointerMove={event => { const start = resizeStart.current; if (start) setAssistantWidth(Math.max(360, Math.min(560, start.width + start.x - event.clientX))) }}
            onPointerUp={() => { resizeStart.current = null }} onLostPointerCapture={() => { resizeStart.current = null }}
            onKeyDown={event => { if (['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) { event.preventDefault(); setAssistantWidth(width => event.key === 'Home' ? 360 : event.key === 'End' ? 560 : Math.max(360, Math.min(560, width + (event.key === 'ArrowLeft' ? 20 : -20)))) } }}/>
          <header className="harness-assistant-heading"><div><strong>平台 AI 助手</strong><small role="status">{assistantState.busy ? '正在准备会话…' : statusLabel}</small></div><div>
            {page === 'gateway' && assistantReturnAction && <button type="button" onClick={() => { setAssistantReturnAction(null); assistantReturnAction.onReturn() }}>{assistantReturnAction.label}</button>}
            <button title="新建独立任务会话" disabled={assistantState.busy} onClick={() => newAssistantTask()}>新任务</button>
            <button title="在管理对话中展开" onClick={() => navigate('conversations')}>展开</button>
            <button ref={closeAssistant} title="收起助手" onClick={() => { setOpen(false); requestAnimationFrame(() => toggleAssistant.current?.focus()) }}>收起</button>
          </div></header>
          <div className="harness-assistant-context">
            <AssistantRepositoryPicker rpc={rpc} repositories={assistantState.repositories} repositoryId={assistantState.repositoryId}
              busy={assistantState.busy} sessionId={assistantState.sessionId} development={assistantState.status?.composition_development}
              disabled={assistantState.busy || Boolean(assistantState.sessionId)}
              onSelect={assistant.selectRepository} onApplied={assistant.refreshRepositories} refresh={assistant.refresh}/>
            <div className="harness-assistant-context-row"><span>{sameObject ? '当前查看与任务对象' : '当前查看'}：<strong>{viewedObject}</strong></span><a href={navigationHash(target)} onClick={event => { event.preventDefault(); setOpen(false); navigate(target) }}>定位当前对象</a></div>
            {fixedObject && !sameObject && <div className="harness-assistant-context-row"><span>原任务固定对象：<strong>{fixedObject}</strong></span>{fixedTarget && <a href={navigationHash(fixedTarget)} onClick={event => { event.preventDefault(); setOpen(false); navigate(fixedTarget) }}>查看任务对象</a>}</div>}
            {fixedObject && !sameObject && hasViewedObject && <button type="button" disabled={assistantState.busy} onClick={() => newAssistantTask({ ...target, page })}>以当前对象新建任务</button>}
            {(viewedIds.length > 0 || fixedIds.length > 0) && <details className="harness-assistant-context-ids"><summary>查看完整对象 ID</summary><dl>{viewedIds.map(([label, value]) => <div key={`viewed-${label}`}><dt>当前查看 · {label}</dt><dd><code>{value}</code></dd></div>)}{!sameObject && fixedIds.map(([label, value]) => <div key={`fixed-${label}`}><dt>任务对象 · {label}</dt><dd><code>{value}</code></dd></div>)}</dl></details>}
          </div>
          <SessionNotices full={false} floating={floating}/>
          {assistantState.sessionId && assistantState.platformContext === false && <p className="harness-assistant-scope">当前为其他工作区会话。平台操作请使用“新任务”。</p>}
          {assistantState.error && <p className="harness-assistant-error" role="alert">{assistantState.error}</p>}
          {assistantState.pendingSubmission && <div className="harness-assistant-scope" role="status">任务受理结果待核对。<button type="button" disabled={assistantState.busy} onClick={() => { background('核对原任务', () => assistant.recoverSubmission()) }}>核对原任务</button><button type="button" disabled={assistantState.busy} onClick={() => void assistant.retrySubmission().catch(() => {})}>重试原提交</button></div>}
          <div className="harness-assistant-workspace">
            <div className="harness-assistant-chat">
              {floating && assistantState.reference ? <SessionProvider session={assistantState.reference} empty={() => <p role="status">正在连接会话…</p>}>{renderSlot('harness.assistant.conversation', {})}</SessionProvider> : <div className="harness-assistant-empty"><PlatformLogo size={48}/><h2>开始新的平台任务</h2><p>管理智能体版本、评测、实例和 MCP。</p><button className="harness-primary" disabled={assistantState.busy} onClick={() => newAssistantTask()}>新建任务会话</button></div>}
            </div></div>
        </section>
      </div>
    </NoticeArea></div>
}

function PlatformSite(props: PlatformProps) {
  const account = useWorkspaceAccount(props.rpc)
  const role = account?.role
  const { catalog, updates, setSettingsLauncherTarget } = props
  useLayoutEffect(() => {
    if (!role || role === 'member' || role === 'developer') return
    setSettingsLauncherTarget(document.getElementById('harness-settings'))
    return () => setSettingsLauncherTarget(null)
  }, [role, setSettingsLauncherTarget])
  useEffect(() => {
    if (!role || role === 'member' || role === 'developer') return
    background('读取平台资产', () => catalog.refresh())
    return updates.start()
  }, [catalog, role, updates])
  if (!account) return <p role="status">正在读取账号…</p>
  if (role === 'member' || role === 'developer') return <MemberWorkspace enterConversation={props.enterConversation}
    showNativeConversation={props.showNativeConversation} developerTools={role === 'developer' ? <DeveloperTools rpc={props.rpc}/> : undefined}/>
  return <PlatformPage {...props} account={account}/>
}

function AssistantIcon() {
  return <svg className="harness-assistant-icon" viewBox="0 0 48 48" aria-hidden="true" focusable="false">
    <path d="M7 15.5 24 6 41 15.5 24 25Z" fill="#8be4ff"/>
    <path d="M7 15.5v18L24 43V25Z" fill="#0075ca"/>
    <path d="M24 25v18l17-9.5v-18Z" fill="#2ec5ff"/>
    <path d="M18 20h13a6 6 0 0 1 6 6v6a6 6 0 0 1-6 6h-5l-6 5v-5h-2a6 6 0 0 1-6-6v-6a6 6 0 0 1 6-6Z" fill="#fff"/>
    <path d="M20 27v3m10-3v3" fill="none" stroke="#0075ca" strokeWidth="3" strokeLinecap="round"/>
    <path d="m36 3 1.8 5.2L43 10l-5.2 1.8L36 17l-1.8-5.2L29 10l5.2-1.8Z" fill="#0075ca" stroke="#fff" strokeWidth="2.5" strokeLinejoin="round" paintOrder="stroke"/>
  </svg>
}

function ConversationWelcome({ size }: HeroBrandMarkOwnerProps) {
  return <span className="harness-conversation-welcome"><PlatformLogo size={size}/><span>开始管理与改进智能体</span></span>
}

function NativeConversationHidden({ onReady }: { onReady: () => void }) {
  useLayoutEffect(onReady, [onReady])
  return null
}

function createSettingsLauncherTarget() {
  // 两个插槽独立挂载，原生设置启动时平台账号仍可能在加载。
  let element: HTMLElement | null = null
  const listeners = new Set<() => void>()
  return {
    getSnapshot: () => element,
    subscribe(listener: () => void) {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
    setElement(node: HTMLElement | null) {
      if (element === node) return
      element = node
      listeners.forEach(listener => listener())
    },
  }
}

type SettingsLauncherTarget = ReturnType<typeof createSettingsLauncherTarget>

function PlatformSettings({ openSettings, settingsOpen, settingsShortcut, launcherTarget }: SettingsLauncherOwnerProps & { launcherTarget: SettingsLauncherTarget }) {
  const target = useSyncExternalStore(launcherTarget.subscribe, launcherTarget.getSnapshot)
  return target && createPortal(<button type="button" aria-haspopup="dialog" aria-expanded={settingsOpen}
    aria-keyshortcuts={settingsShortcut?.aria} onClick={() => openSettings()}>设置</button>, target)
}

function registerPlatformSettings(ctx: ClientContext, databaseSettingsForm: DatabaseSettingsForm, modelChanges: Parameters<typeof ModelsSettingsFooter>[0]['changes'], launcherTarget: SettingsLauncherTarget) {
  ctx.slots.inject('settings.launcher', () => ctx.slots.register({ name: 'settings.launcher', priority: -1, inject: () => ({ launcherTarget }) }, PlatformSettings))
  ctx.slots.inject('settings.general.item', () => ctx.slots.register({ name: 'settings.general.item', id: 'platform-branding', order: 20,
    inject: () => ({ form: ctx.configForms.get<BrandingSettings>(BRANDING_NAMESPACE), describe: ctx.configForms.describe() }) }, BrandingSettingsRow))
  ctx.slots.inject('settings.general.item', () => ctx.slots.register({ name: 'settings.general.item', id: 'platform-database-browser', order: 21,
    inject: () => ({ form: databaseSettingsForm }) }, DatabaseSettingsRow))
  ctx.slots.inject('settings.general.item', () => ctx.slots.register({ name: 'settings.general.item', id: 'platform-business-repository', order: 22,
    inject: () => ({ rpc: ctx.connection.rpc }) }, BusinessRepositorySettingsRow))
  ctx.slots.inject('settings.general.item', () => ctx.slots.register({ name: 'settings.general.item', id: 'platform-software-update', order: 23,
    inject: () => ({ rpc: ctx.connection.rpc }) }, PlatformUpdateSettingsRow))
  ctx.slots.inject('settings.models.footer', () => ctx.slots.register({ name: 'settings.models.footer', id: 'harness-model-sharing', order: 20,
    inject: () => ({ rpc: ctx.connection.rpc, changes: modelChanges }) }, ModelsSettingsFooter))
}

export function apply(ctx: ClientContext) {
  try { sessionStorage.removeItem(LOGIN_THEME_DRAFT) } catch {}
  registerRemoteAccessCard(ctx)
  ctx.effect(() => ctx.theme.overrideTokens('harness-platform-dark', nativeThemeOverrides))
  ctx.effect(() => bindNewConversation(ctx))
  let modelRevision = 0
  const modelListeners = new Set<() => void>()
  const modelChanges = { getSnapshot: () => modelRevision,
    subscribe: (listener: () => void) => { modelListeners.add(listener); return () => { modelListeners.delete(listener) } } }
  ctx.effect(() => {
    const changed = () => { modelRevision++; modelListeners.forEach(listener => listener()) }
    const disposers = [ctx.remote.$on('settings/document-updated', changed), ctx.remote.$on('credentials/record-updated', changed),
      ctx.remote.$on('credentials/reference-updated', changed),
      ctx.remote.$on('llm/adapters-updated', changed), ctx.on('connection/reset', changed)]
    return () => disposers.forEach(dispose => dispose())
  })
  const themeListeners = new Set<() => void>()
  const themeEvents = ctx as unknown as ThemeChangeSource
  themeEvents.on('theme/change', () => themeListeners.forEach(listener => listener()))
  const theme: ThemeControls = { getScheme: () => ctx.theme.getTheme().active.colorScheme,
    setScheme: scheme => ctx.theme.setTheme(scheme), subscribe: listener => { themeListeners.add(listener); return () => themeListeners.delete(listener) } }
  ctx.effect(() => ctx.slots.inject('settings.onboarding', () => ctx.slots.register({
    name: 'settings.onboarding', id: 'welcome-notice', order: -100, priority: -1,
  }, ({ complete }: SettingsOnboardingOwnerProps) => {
    useEffect(() => { complete() }, [complete])
    return null
  })))
  const initialCursor = (globalThis as { [PLATFORM_EVENT_CURSOR]?: PlatformEventCursor })[PLATFORM_EVENT_CURSOR]
  const updates = createPlatformUpdates(ctx.connection, { initialCursor })
  const databaseSettingsForm = ctx.configForms.get<DatabaseBrowserSettings>(DATABASE_BROWSER_NAMESPACE)
  const launcherTarget = createSettingsLauncherTarget()
  const catalog = createCatalog(ctx.connection.rpc, updates)
  ctx.effect(() => () => catalog.dispose())
  const assistant = createAssistant(ctx, ctx.connection.rpc, () => catalog.getSnapshot().inventory?.root,
    () => catalog.getSnapshot().inventory?.workspace?.managementRoots ?? catalog.getSnapshot().inventory?.workspace?.legacyRoots ?? [])
  ctx.effect(() => () => assistant.dispose())
  ctx.effect(() => updates.subscribe(() => { if (updates.getSnapshot().domains.includes('assistant')) background('刷新管理助手', () => assistant.refresh()) }))
  ctx.on('connection/reset', () => {
    background('重连后读取平台资产', () => catalog.refresh())
    background('恢复管理助手连接', () => assistant.reconnect())
  })
  let nativeReady = false
  let nativeVisible = false
  let nativeHidden = false
  let afterNativeHidden: (() => void) | undefined
  let suppressNative: (() => void) | undefined
  const showNativeConversation = (visible: boolean, afterHidden?: () => void) => {
    nativeVisible = visible
    afterNativeHidden = afterHidden
    if (visible) { nativeHidden = false; suppressNative?.(); suppressNative = undefined }
    else if (nativeReady && !suppressNative) suppressNative = ctx.slots.register({
      name: 'main.conversation', priority: -100,
      inject: () => ({ onReady: () => { if (!nativeVisible) { nativeHidden = true; afterNativeHidden?.() } } }),
    }, NativeConversationHidden)
    if (!visible && nativeHidden) afterNativeHidden?.()
  }
  ctx.slots.inject('main.conversation', () => {
    nativeReady = true
    showNativeConversation(nativeVisible)
    return () => { nativeReady = false; nativeHidden = false; afterNativeHidden = undefined; suppressNative?.(); suppressNative = undefined }
  })
  ctx.slots.inject('shell.overlay', () => ctx.slots.register({
    name: 'shell.overlay', id: 'harness-platform', order: -100,
    children: { 'harness.assistant.conversation': { kind: 'single', scope: 'session-maybe' } },
    inject: () => ({ catalog, assistant, sessions: ctx.sessions, updates, theme, brandingForm: ctx.configForms.get<BrandingSettings>(BRANDING_NAMESPACE), databaseSettingsForm, setSettingsLauncherTarget: launcherTarget.setElement, rpc: ctx.connection.rpc, enterConversation: (sidebarCollapsed?: boolean) => prepareConversation(ctx.layout, sidebarCollapsed), showNativeConversation }),
  }, PlatformSite))
  ctx.slots.inject('harness.assistant.conversation', () => ctx.slots.register({ name: 'harness.assistant.conversation' }, AssistantConversation))
  registerPlatformSettings(ctx, databaseSettingsForm, modelChanges, launcherTarget)
  ctx.slots.inject('sidebar.brand.mark', () => ctx.slots.register({ name: 'sidebar.brand.mark', priority: -1 }, ({ size }: SidebarBrandMarkOwnerProps) => <PlatformLogo size={size}/>))
  ctx.slots.inject('sidebar.brand.name', () => ctx.slots.register({ name: 'sidebar.brand.name', priority: -1 }, () => <span>管理对话</span>))
  ctx.slots.inject('conversation.hero.brand.mark', () => ctx.slots.register({ name: 'conversation.hero.brand.mark', priority: -1 }, ConversationWelcome))
  const listFiles: Context['remote']['fileReferences']['list'] = (sessionId, query, signal) => ctx.remote.fileReferences.list(sessionId, query, signal)
  ctx.slots.inject('sidebar.right.tab.files.actions', () => ctx.slots.register({ name: 'sidebar.right.tab.files.actions', id: 'harness-file-search',
    inject: () => ({ listFiles, sidebar: ctx.sidebarRight }),
  }, props => <WorkspaceFileSearch key={`${props.sessionId}:${props.absolutePath}`} {...props}/>))
}
