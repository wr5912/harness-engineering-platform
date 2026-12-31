import type { Context } from '@deepseek-ai/cordis'
import type { ISessions, SessionReference } from '@deepseek-ai/dsh-api-session-controller/client'
import type { ClientConnectionRpc } from '@deepseek-ai/dsh-client-connection/client'
import type { PropsRenderFactories, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'
import { CHANNEL } from '@harness-engineering-platform/hep-context/platform-rpc'
import type { RepositoryChoice, RepositorySnapshot } from '@harness-engineering-platform/hep-assistant-tools/repositories'
import { background } from '@harness-engineering-platform/hep-context/background'
import type { CompositionDevelopmentView } from './composition-development.tsx'

type SessionId = Parameters<ISessions['binding']>[0]
export type AssistantContext = Record<string, unknown>

declare module '@deepseek-ai/dsh-api-session-controller/client' {
  interface SessionReferenceSourceMap { harnessAssistant: unknown }
}
declare module '@deepseek-ai/dsh-client-ui-slots' {
  interface SlotMap {
    'harness.assistant.conversation': { kind: 'single'; scope: 'session-maybe' }
  }
}

const submissionRequestId = () => globalThis.crypto?.randomUUID?.() ?? 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, marker => {
  const value = Math.floor(Math.random() * 16)
  return (marker === 'x' ? value : value & 3 | 8).toString(16)
})
type PendingSubmission = { root: string; sessionId: SessionId; requestId: string; task?: string; context: AssistantContext }
class RejectedNotice extends Error {}

interface AssistantSnapshot {
  sessionId?: SessionId
  reference?: SessionReference
  platformContext?: boolean
  busy: boolean
  error: string
  repositories: RepositoryChoice[]
  repositoryId?: string
  repositoriesError?: string
  repositoriesLoading?: boolean
  pendingSubmission?: { sessionId: SessionId; requestId: string }
  statusError?: string
  status?: { repository?: RepositorySnapshot; task_context?: Record<string, any>; running?: boolean; composition_development?: CompositionDevelopmentView; proposals?: { id: string; state: 'awaiting_confirmation' | 'running' | 'completed' | 'failed' | 'cancelled' | 'unknown'; domain: string; action: string; input?: Record<string, any>; error?: string; continuation?: string }[] }
}

type AssistantSessionServices = Pick<Context, 'uiSession' | 'uiWorkspace'> & { sessions: ISessions }

class AssistantClient {
  private snapshot: AssistantSnapshot = { busy: false, error: '', repositories: [] }
  private readonly listeners = new Set<() => void>()
  private readonly subscriptions: (() => void)[]
  private storage: Storage | undefined
  private storageUnavailable = false
  private pending: PendingSubmission | undefined
  private context: AssistantContext = { page: 'home' }
  private generation = 0
  private viewRevision = 0
  private refreshGeneration = 0
  private contextPending = false
  private contextSyncing = false
  private selecting = false
  private disposed = false
  private repositoryRequest = 0
  private repositoryRoot: string | undefined
  private refreshing: Promise<void> | undefined
  private refreshPending = false

  constructor(
    private readonly ctx: AssistantSessionServices,
    private readonly rpc: ClientConnectionRpc,
    private readonly getRoot: () => string | undefined,
    private readonly getLegacyRoots: () => string[],
  ) {
    try { this.storage = typeof sessionStorage === 'undefined' ? undefined : sessionStorage }
    catch { this.storageUnavailable = true }
    this.subscriptions = [ctx.uiSession.adapter.current.subscribe(this.restore), ctx.sessions.list.subscribe(this.restore)]
  }

  subscribe = (listener: () => void) => { this.listeners.add(listener); return () => this.listeners.delete(listener) }
  getSnapshot = () => this.snapshot

  private publish(patch: Partial<AssistantSnapshot>) {
    this.snapshot = { ...this.snapshot, ...patch }
    this.listeners.forEach(listener => listener())
  }

  private pendingKey() { return `harness-platform:assistant-submission:v1:${this.getRoot() ?? ''}` }

  private pendingForRoot() {
    const root = this.getRoot()
    if (this.pending?.root !== root) this.pending = undefined
    if (!this.pending && root && this.storage) {
      try {
        const saved = JSON.parse(this.storage.getItem(this.pendingKey()) ?? 'null')
        if (saved?.root === root && typeof saved.sessionId === 'string' && typeof saved.requestId === 'string' && saved.context && typeof saved.context === 'object') this.pending = saved
      } catch {}
    }
    return this.pending
  }

  private savePending(value: PendingSubmission) {
    this.pending = value
    this.publish({ pendingSubmission: { sessionId: value.sessionId, requestId: value.requestId } })
    try {
      if (this.storageUnavailable) throw new Error('storage unavailable')
      if (this.storage) {
        const text = JSON.stringify(value), key = this.pendingKey()
        this.storage.setItem(key, text)
        if (this.storage.getItem(key) !== text) throw new Error('storage readback mismatch')
      }
    } catch { throw new Error('无法保存任务恢复信息，请检查浏览器存储后重试。') }
  }

  private clearPending(value: PendingSubmission) {
    if (this.pending?.requestId !== value.requestId || this.getRoot() !== value.root) return
    if (this.storage) {
      try {
        const key = this.pendingKey()
        if (JSON.parse(this.storage.getItem(key) ?? 'null')?.requestId === value.requestId) this.storage.removeItem(key)
      } catch {}
    }
    this.pending = undefined
    this.publish({ pendingSubmission: undefined })
  }

  private isProjectSession(sessionId: SessionId) {
    const root = this.getRoot()
    const cwd = this.ctx.sessions.list.getSnapshot().byId[sessionId]?.cwd
    const currentRepository = this.snapshot.status?.repository?.workspace
    return Boolean(root && cwd && (cwd === currentRepository
      || [root, ...this.getLegacyRoots(), ...this.snapshot.repositories.map(item => item.workspace)].includes(cwd)))
  }

  refreshRepositories = async () => {
    const request = ++this.repositoryRequest, root = this.getRoot()
    const currentRequest = () => !this.disposed && request === this.repositoryRequest && root === this.getRoot()
    this.publish({ repositoriesLoading: true, repositoriesError: '' })
    try {
      const response = await this.rpc.call(CHANNEL, 'assistant/repositories', {})
      if (!currentRequest()) return
      if (!response.ok) throw new Error(response.error.message)
      const { repositories, default_repository_id: defaultId } = response.value as { repositories: RepositoryChoice[]; default_repository_id: string }
      if (!Array.isArray(repositories) || !repositories.some(item => this.isTaskRepository(item, defaultId))) {
        throw new Error('仓库目录缺少可用的默认工作区')
      }
      const currentId = this.repositoryRoot === root ? this.snapshot.repositoryId : undefined
      const repositoryId = repositories.find(item => this.isTaskRepository(item, currentId))?.id ?? defaultId
      this.repositoryRoot = root
      this.publish({ repositories, repositoryId, repositoriesLoading: false })
      this.restore()
    } catch (error) {
      if (currentRequest()) this.publish({ repositoriesLoading: false, repositoriesError: error instanceof Error ? error.message : '目标仓库读取失败' })
    }
  }

  private isTaskRepository(item: RepositoryChoice, id: string | undefined) {
    return item.id === id && item.available && !item.sync_only
  }

  selectRepository = (id: string) => {
    if (this.snapshot.busy) throw new Error('任务正在准备或核对，请等待当前回执。')
    if (this.repositoryRoot !== this.getRoot() || !this.snapshot.repositories.some(item => this.isTaskRepository(item, id))) {
      throw new Error('目标仓库不可用，请刷新核对。')
    }
    this.publish({ repositoryId: id })
  }

  private async refreshOnce() {
    const { sessionId, platformContext } = this.snapshot
    if (!sessionId || platformContext === false || this.disposed) return
    const current = this.generation, request = ++this.refreshGeneration
    const currentRequest = () => !this.disposed && current === this.generation && request === this.refreshGeneration
    try {
      const response = await this.rpc.call(CHANNEL, 'assistant/status', { session_id: sessionId })
      if (!currentRequest()) return
      if (!response.ok) throw new Error(response.error.message)
      this.publish({ status: response.value as AssistantSnapshot['status'], statusError: '' })
    } catch {
      if (currentRequest()) this.publish({ statusError: '操作状态读取失败，当前显示上次结果；请重试核对。' })
    }
  }

  refresh = (): Promise<void> => {
    this.refreshPending = true
    if (this.refreshing) return this.refreshing
    this.refreshing = (async () => {
      while (this.refreshPending && !this.disposed) { this.refreshPending = false; await this.refreshOnce() }
    })().finally(() => { this.refreshing = undefined })
    return this.refreshing
  }

  private async syncContext() {
    this.contextPending = true
    if (this.contextSyncing) return
    this.contextSyncing = true
    try {
      while (this.contextPending && !this.disposed) {
        this.contextPending = false
        const { sessionId, platformContext } = this.snapshot
        if (sessionId && platformContext !== false) await this.sendContext(sessionId, this.context)
      }
    } finally { this.contextSyncing = false }
  }

  private async sendContext(sessionId: SessionId, next: AssistantContext) {
    try {
      const response = await this.rpc.call(CHANNEL, 'assistant/context', { session_id: sessionId, context: next })
      if (!response.ok && this.snapshot.sessionId === sessionId && this.context === next) this.publish({ error: response.error.message })
    } catch {
      if (this.snapshot.sessionId === sessionId && this.context === next) this.publish({ error: '页面上下文同步失败，请检查连接。' })
    }
  }

  select = async (sessionId: SessionId, navigate = true) => {
    if (this.snapshot.sessionId === sessionId && this.snapshot.reference) {
      await this.showSession(sessionId, navigate)
      return
    }
    const current = ++this.generation
    const active = () => current === this.generation && !this.disposed
    this.selecting = true
    try {
      const reference = this.ctx.sessions.retain(sessionId, { source: 'harnessAssistant' })
      this.snapshot.reference?.release()
      this.publish({ sessionId, reference, platformContext: navigate || this.isProjectSession(sessionId), status: undefined, statusError: '', error: '' })
      background('assistant/client/syncContext', () => this.syncContext())
      await reference.ready
      if (active()) await this.showSession(sessionId, navigate)
    } catch (error) {
      if (active()) this.publish({ error: error instanceof Error ? error.message : '无法读取助手会话，请重试。' })
      if (navigate) throw error
    } finally { if (current === this.generation) this.selecting = false }
  }

  private async showSession(sessionId: SessionId, navigate: boolean) {
    if (navigate) this.ctx.uiWorkspace.openSession(sessionId)
    await this.refresh()
  }

  restore = () => {
    if (this.disposed || this.selecting || this.snapshot.busy) return
    this.restorePending()
    const sessionId = this.ctx.uiSession.adapter.current.getSnapshot().key as SessionId | undefined
    if (!sessionId && this.snapshot.sessionId) {
      this.generation++
      this.snapshot.reference?.release()
      this.publish({ sessionId: undefined, reference: undefined, platformContext: false, status: undefined, statusError: '', error: '' })
    }
    if (sessionId && this.snapshot.sessionId !== sessionId) background('assistant/client/select', () => this.select(sessionId, false))
    else if (sessionId && this.snapshot.platformContext !== this.isProjectSession(sessionId)) {
      this.publish({ platformContext: this.isProjectSession(sessionId), status: undefined, statusError: '' })
      background('assistant/client/syncContext', () => this.syncContext())
      background('assistant/client/refresh', this.refresh)
    }
  }

  private restorePending() {
    const saved = this.pendingForRoot()
    if (!saved && this.snapshot.pendingSubmission) this.publish({ pendingSubmission: undefined })
    if (saved && this.snapshot.pendingSubmission?.requestId !== saved.requestId) {
      this.publish({ pendingSubmission: { sessionId: saved.sessionId, requestId: saved.requestId }, error: '有一项任务的受理结果待核对，请恢复原提交。' })
    }
  }

  private async acceptedSubmission(value: PendingSubmission) {
    const response = await this.rpc.call(CHANNEL, 'assistant/status', { session_id: value.sessionId, request_id: value.requestId })
    if (!response.ok) throw new Error(response.error.message)
    const state = (response.value as { submission?: { state: string } }).submission?.state
    if (state === 'rejected') {
      const error = new RejectedNotice('提醒版本或会话任务已变化，请刷新后再继续。')
      this.clearPending(value)
      if (!this.disposed && this.getRoot() === value.root) this.publish({ error: error.message })
      throw error
    }
    return state === 'accepted'
  }

  private async finishSubmission(value: PendingSubmission, generation: number, view: number) {
    this.clearPending(value)
    if (!this.disposed && this.generation === generation && this.viewRevision === view && this.getRoot() === value.root) {
      this.publish({ error: '' })
      await this.select(value.sessionId)
    }
  }

  recoverSubmission = async () => {
    const value = this.pendingForRoot()
    if (!value || this.snapshot.busy || this.disposed) return
    const current = this.generation, view = this.viewRevision
    this.publish({ busy: true, error: '' })
    try {
      const accepted = await this.acceptedSubmission(value)
      if (this.disposed || this.generation !== current || this.getRoot() !== value.root) return
      if (accepted) await this.finishSubmission(value, current, view)
      else this.publish({ error: '原任务尚未确认受理。可继续核对，或重试同一次提交；不会另建会话。' })
    } catch (error) {
      if (!(error instanceof RejectedNotice) && !this.disposed && this.generation === current && this.getRoot() === value.root) {
        this.publish({ error: `任务受理结果仍待核对：${error instanceof Error ? error.message : '连接暂不可用'}` })
      }
    } finally { if (!this.disposed) this.publish({ busy: false }) }
  }

  retrySubmission = () => {
    const value = this.pendingForRoot()
    return value ? this.create(value.task, value.context) : Promise.resolve()
  }

  startNewTask = (nextContext: AssistantContext = this.context) => {
    if (this.snapshot.busy) return Promise.reject(new Error('任务正在准备或核对，请等待当前回执。'))
    const value = this.pendingForRoot()
    if (value) this.clearPending(value)
    return this.create(undefined, nextContext)
  }

  private async prepareSession(root: string) {
    const repository = this.repositoryRoot === root && this.snapshot.repositoryId
    const prepared = await this.rpc.call(CHANNEL, 'assistant/prepare-session', repository ? { repository_id: repository } : {})
    if (!prepared.ok) throw new Error(prepared.error.message)
    const id = (prepared.value as { session_id: SessionId }).session_id
    if (!id) throw new Error('目标仓库未返回会话标识')
    await this.ctx.sessions.refresh()
    return id
  }

  private async newSubmission(root: string, taskContext: AssistantContext, task: string | undefined): Promise<PendingSubmission> {
    const resume = typeof taskContext.session_id === 'string' ? taskContext.session_id as SessionId : undefined
    const sessionId = resume ?? await this.prepareSession(root)
    const plannedId = taskContext.workflow === 'compute-variants' && typeof taskContext.request_id === 'string'
      && /^[A-Za-z0-9_-]{1,120}$/.test(taskContext.request_id) ? taskContext.request_id : undefined
    return { root, sessionId, requestId: plannedId ?? submissionRequestId(), task, context: structuredClone(taskContext) }
  }

  private async submitTask(value: PendingSubmission) {
    const response = await this.rpc.call(CHANNEL, 'assistant/session', {
      task: value.task, context: value.context, session_id: value.sessionId, request_id: value.requestId,
    })
    if (!response.ok) {
      if (response.error.code === 'notice_changed') this.clearPending(value)
      throw new Error(response.error.message)
    }
    const sessionId = (response.value as { session_id: SessionId }).session_id
    if (!sessionId) throw new Error('助手未返回会话标识，请重试。')
    if (sessionId !== value.sessionId) throw new Error('助手返回的会话与已建立的会话不一致，请重试。')
  }

  private async recoverDispatched(value: PendingSubmission, generation: number, view: number) {
    try {
      if (!await this.acceptedSubmission(value)) return false
      await this.finishSubmission(value, generation, view)
      return true
    } catch (error) {
      if (error instanceof RejectedNotice) throw error
      return false
    }
  }

  private async resumeSubmission(value: PendingSubmission, task: string | undefined, context: AssistantContext, generation: number, view: number) {
    if (value.task !== task || JSON.stringify(value.context) !== JSON.stringify(context)) {
      throw new Error('上一项任务的受理结果待核对，请先恢复原提交。')
    }
    if (!await this.acceptedSubmission(value)) return false
    await this.finishSubmission(value, generation, view)
    return true
  }

  create = async (task?: string, taskContext: AssistantContext = this.context): Promise<void> => {
    if (this.snapshot.busy) throw new Error('任务正在准备或核对，请等待当前回执。')
    const current = this.generation, view = this.viewRevision
    let submission = this.pendingForRoot()
    let dispatched = false
    this.publish({ busy: true, error: '' })
    try {
      if (submission && await this.resumeSubmission(submission, task, taskContext, current, view)) return
      const root = this.getRoot()
      if (!root) throw new Error('项目工作区尚未就绪，请稍后重试。')
      const original = submission ??= await this.newSubmission(root, taskContext, task)
      this.savePending(original)
      await this.ctx.sessions.using(original.sessionId, { source: 'harnessAssistant' }, async () => {
        if (this.disposed || this.getRoot() !== original.root) return
        dispatched = true
        await this.submitTask(original)
        await this.finishSubmission(original, current, view)
      })
    } catch (error) {
      if (submission && dispatched && await this.recoverDispatched(submission, current, view)) return
      if (!this.disposed) this.publish({ error: error instanceof Error ? error.message : '无法创建助手会话。' })
      throw error
    } finally { if (!this.disposed) this.publish({ busy: false }) }
  }

  applySettlement = (sessionId: SessionId, receipt: any) => {
    if (this.disposed || this.snapshot.sessionId !== sessionId || !receipt || !['running', 'completed', 'failed', 'cancelled', 'unknown'].includes(receipt.state)) return
    this.refreshGeneration++
    const id = receipt.id ?? receipt.proposal_id
    const { state, error, continuation } = receipt
    const status = this.snapshot.status
    this.publish({ status: { ...status, proposals: status?.proposals?.map(proposal => proposal.id === id ? { ...proposal, state, error, continuation } : proposal) } })
  }

  reveal = () => { if (this.snapshot.sessionId) this.ctx.uiWorkspace.openSession(this.snapshot.sessionId) }

  updateContext = (next: AssistantContext) => {
    if (JSON.stringify(this.context) === JSON.stringify(next)) return
    this.context = next
    this.viewRevision++
    background('assistant/client/syncContext', () => this.syncContext())
  }

  reconnect = async () => {
    const { sessionId, reference } = this.snapshot
    if (!sessionId || this.disposed) return
    reference?.release()
    this.publish({ reference: undefined })
    await this.select(sessionId, false)
  }

  dispose = () => {
    this.disposed = true
    this.generation++
    this.subscriptions.forEach(dispose => dispose())
    this.snapshot.reference?.release()
    this.listeners.clear()
  }
}

export function createAssistant(ctx: AssistantSessionServices, rpc: ClientConnectionRpc, getRoot: () => string | undefined, getLegacyRoots: () => string[] = () => []) {
  return new AssistantClient(ctx, rpc, getRoot, getLegacyRoots)
}
export type Assistant = ReturnType<typeof createAssistant>

export function AssistantConversation({ useSession, useConversation, renderFactorySlot }: PropsRuntime<'harness.assistant.conversation'> & PropsRenderFactories) {
  const session = useSession(value => value)
  const conversation = useConversation(value => value)
  const active = Boolean(session && (session.running || !session.blank || session.promptAttempted)) || Boolean(conversation?.activeTargets.size)
  const hero = !active
  return renderFactorySlot('conversation.content', {
    variant: 'embedded', phase: hero ? 'hero' : 'active', hero,
    async onWorkspaceSelected() { throw new Error('请在平台助手中选择目标仓库后新建任务会话。') },
  })
}
