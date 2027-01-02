import type { Context } from '@deepseek-ai/cordis'
import type { ProjectionHandle } from '@deepseek-ai/dsh-session-projection'
import { pluginRecordOf } from '@deepseek-ai/dsh-session-store'
import type {} from '@deepseek-ai/dsh-working-directory'
import { authenticatedMemberIsDeveloper, authenticatedMemberSubject, type PlatformMemberPrincipal } from '@harness-engineering-platform/hep-context/authenticated-peer'
import { runtimeModule } from '@harness-engineering-platform/hep-context/dsh-runtime'
import { isManagerTaskId } from '@harness-engineering-platform/hep-context/manager-task-files'
import type { Peer } from './assistant-authority.ts'
import { recordType, type AssistantState } from './assistant-projection.ts'
import type { SessionScope } from './session-read-access.ts'

type SessionAddress = { kind: 'session'; sessionId: string } | { kind: 'subagent'; parentSessionId: string }
export type NativeSessionRequest = { sessionId?: string; address?: SessionAddress; requestId?: string;
  content?: readonly unknown[]; activate?: boolean; cwd?: string; query?: string; attachment?: { attachmentId: string } }
type Invocation = { ctx?: { invocation?: { peer?: Peer; request: { namespace: string } } } }
type Invoke = (signal?: AbortSignal) => unknown
type NativeSessionList = Awaited<ReturnType<Context['sessionController']['list']>>
type SessionAccess = {
  ready: Promise<ProjectionHandle<AssistantState>>
  nativeSessionOwner(cwd: string | undefined, state: AssistantState): string | undefined
  nativeSessionScope(peer: Peer | undefined, signal?: AbortSignal, action?: string): SessionScope
  nativeSessionWrite(method: string, request: NativeSessionRequest, signal: AbortSignal | undefined,
    peer: Peer | undefined, invoke: Invoke): Promise<unknown>
}

const writes = new Set(['create', 'prompt', 'cancel', 'updateQueue', 'selectModel', 'rename', 'fork'])
const query = ['list', 'attachment', 'page', 'events', 'state', 'wait', 'projections']
const streams = new Set(['observeEvent', 'observeProjections', 'observeState', 'follow', 'control', 'searchStream'])
const memberQuery = { name: '平台成员会话查询', resource: 'global', actions: ['session/list', 'session/searchStream', 'session/control'] }
const memberRead = { name: '平台成员本人会话', resource: 'session',
  actions: [...query, ...streams].map(method => `session/${method}`).filter(action => !memberQuery.actions.includes(action)) }
const terminalStreams = ['watch', 'retain', 'attach']
const terminalMethods = ['environment', 'shells', 'list', 'create', 'rename', 'handBack', 'close', ...terminalStreams]
const developerQuery = { ...memberQuery, name: '平台开发者会话入口', actions: [...memberQuery.actions, 'session/create', 'models/catalog',
  ...['changeRequestStates', 'providerHosts', 'hostReadiness', 'reviewLists', 'reviewCount', 'reviewChangeRequest',
    'reviewDescription', 'reviewActivity', 'reviewChecks', 'reviewThreads', 'reviewDiff', 'reviewCommits', 'reviewText']
    .map(action => 'forgePanel/' + action)] }
const developerSession = { ...memberRead, name: '平台开发者本人会话',
  actions: [...memberRead.actions, ...Array.from(writes, method => `session/${method}`).filter(action => action !== 'session/create'),
    ...terminalMethods.map(action => 'terminal/' + action),
    ...['follow', 'diffBases', 'localDiff', 'localCommits', 'localText', 'track', 'dismiss'].map(action => 'forgePanel/' + action)] }

function sessionTarget(request: NativeSessionRequest) {
  if (request.address?.kind === 'subagent') return request.address.parentSessionId
  return request.address?.sessionId ?? request.sessionId
}

function denied() {
  return Object.assign(new Error('该管理会话未授权给当前用户'), { code: 'forbidden' })
}

async function requireTarget(request: NativeSessionRequest, scope: SessionScope, method?: string) {
  const attachment = method === 'attachment'
  const id = attachment ? request.sessionId : sessionTarget(request)
  const attachmentId = attachment ? request.attachment?.attachmentId : undefined
  if (attachment && (typeof attachmentId !== 'string' || !attachmentId)) throw denied()
  const access = id && await scope.access(id, attachmentId)
  if (!access) throw denied()
  return access
}

function terminalSession(target: string | { session?: { header: { id: string; parentSession?: string; origin?: string } } }) {
  if (typeof target === 'string') return target
  const header = target?.session?.header
  return header?.origin === 'subagent' ? header.parentSession : header?.id
}

export async function bindNativeTerminalAccess(ctx: Context, authorize: Pick<SessionAccess, 'nativeSessionScope'>) {
  const { RemoteError } = await runtimeModule('@deepseek-ai/dsh-typert-protocol')
  ctx.inject(['terminalController'], child => child.effect(() => {
    const controller = Reflect.get(child, 'terminalController')
    return wrapNativeMethods(controller, terminalMethods, (method, original) => {
      async function verify(receiver: Invocation, args: unknown[]) {
        const invocation = receiver.ctx?.invocation
        if (invocation?.request.namespace !== 'terminal') return
        try {
          const scope = authorize.nativeSessionScope(invocation.peer, undefined, `terminal/${method}`)
          const session = terminalSession(args[0] as Parameters<typeof terminalSession>[0])
          if (!session || await scope.access(session) !== 'owner') throw denied()
          scope.signal.throwIfAborted()
        } catch (error) {
          if ((error as { code?: string }).code !== 'forbidden') throw error
          throw new RemoteError('remote-access/denied', (error as Error).message,
            { action: `terminal/${method}`, reason: 'session-owner-required' })
        }
      }
      if (terminalStreams.includes(method)) return async function* (this: Invocation, ...args: unknown[]) {
        await verify(this, args)
        yield* Reflect.apply(original, this, args)
      }
      return async function (this: Invocation, ...args: unknown[]) {
        await verify(this, args)
        return Reflect.apply(original, this, args)
      }
    })
  }))
}

async function scopedItems<T>(items: readonly T[], id: (item: T) => string, scope: SessionScope): Promise<T[]> {
  const allowed: T[] = []
  for (const item of items) {
    scope.signal.throwIfAborted()
    if (await scope.access(id(item))) allowed.push(item)
  }
  return allowed
}

// 更新和迁移使用原生列表核对在途任务及会话留存，只需要这些状态字段。
function maintenanceSummary({ sessionId, running, origin, projections }: NativeSessionList['items'][number]) {
  const activity = projections?.values.harnessPlatformAssistant
  if (!activity) return { sessionId, running, origin }
  const { workspace_id, running_proposals, pending_submissions } = activity
  return { sessionId, running, origin, projections: { values: {
    harnessPlatformAssistant: { workspace_id, running_proposals, pending_submissions },
  } } }
}

async function readSession(method: string, request: NativeSessionRequest, scope: SessionScope, invoke: Invoke) {
  if (method !== 'list') {
    await requireTarget(request, scope, method)
    await scope.audit()
    return invoke(scope.signal)
  }
  const result = await invoke(scope.signal) as NativeSessionList
  const items = await scopedItems(result.items, item => item.sessionId, scope)
  if (scope.maintenance) return { items: items.map(maintenanceSummary) }
  await scope.audit()
  return { ...result, items }
}

type SearchFrame = ReturnType<Context['sessionController']['searchStream']> extends AsyncIterable<infer T> ? T : never
type SearchRequest = Parameters<Context['sessionController']['searchStream']>[0]

async function searchPage(frames: AsyncIterable<SearchFrame>, scope: SessionScope, seen: Set<NonNullable<SearchRequest['seen']>[number]>) {
  const hits: Extract<SearchFrame, { type: 'matches' }>['items'][number][] = []
  let filtered = false
  for await (const frame of frames) {
    scope.signal.throwIfAborted()
    if (frame.type === 'done') return { hits, filtered, completion: frame }
    const fresh = frame.items.filter(item => !seen.has(item.sessionId))
    for (const item of fresh) seen.add(item.sessionId)
    const allowed = await scopedItems(fresh, item => item.sessionId, scope)
    filtered ||= allowed.length < fresh.length
    hits.push(...allowed)
  }
  throw new Error('原生会话检索未返回结束状态')
}

async function* scopedSearch(request: SearchRequest, scope: SessionScope,
  open: (request: SearchRequest) => AsyncIterable<SearchFrame>, remember: (ids: string[]) => void) {
  const seen = new Set(request.seen)
  let remaining = request.expanded ? 100 : 20
  let next = request
  let excluded = false
  // 其他账号的高排名匹配可能占满原生窗口。通过原生分页继续读取，
  // 让已授权的会话使用当前开发者的结果额度。
  for (let attempt = 0; attempt < 8; attempt++) {
    const before = seen.size
    const { hits, filtered, completion } = await searchPage(open(next), scope, seen)
    excluded ||= filtered
    const items = hits.slice(0, remaining)
    if (items.length) {
      await scope.audit()
      scope.signal.throwIfAborted()
      remember(items.map(item => item.sessionId))
      remaining -= items.length
      yield { type: 'matches', items }
    }
    if (hits.length > items.length || !completion.hasMore || !excluded || seen.size === before || attempt === 7 || seen.size > 1024) {
      yield { ...completion, hasMore: hits.length > items.length || completion.hasMore && !excluded }
      return
    }
    next = { ...request, seen: [...seen], expanded: true, continuation: true }
  }
}

type ControlFrame = { type: 'projection'; sessionId: string } | { type: 'baseline'; value: { projections: Record<string, unknown> } }

async function* scopedControl(source: AsyncIterable<ControlFrame>, scope: SessionScope) {
  for await (const frame of source) {
    scope.signal.throwIfAborted()
    if (frame.type === 'baseline') {
      const projections = Object.fromEntries(await scopedItems(Object.entries(frame.value.projections), ([id]) => id, scope))
      await scope.audit()
      yield { ...frame, value: { ...frame.value, projections } }
    } else if (await scope.access(frame.sessionId)) {
      await scope.audit()
      yield frame
    }
  }
}

type SessionMethodWrapper = (method: string, original: Function) => Function

function wrapNativeMethods(controller: object, methods: Iterable<string>, wrap: SessionMethodWrapper) {
  const originals = new Map<string, PropertyDescriptor | undefined>()
  for (const method of methods) {
    const original = Reflect.get(controller, method)
    if (typeof original !== 'function') continue
    originals.set(method, Object.getOwnPropertyDescriptor(controller, method))
    Object.defineProperty(controller, method, { configurable: true, value: wrap(method, original) })
  }
  return () => {
    for (const [method, descriptor] of originals) {
      if (descriptor) Object.defineProperty(controller, method, descriptor)
      else Reflect.deleteProperty(controller, method)
    }
  }
}

function memberSessionIndex(ctx: Context, authorize: SessionAccess, projection: ProjectionHandle<AssistantState>,
  invalidate: (principal: PlatformMemberPrincipal) => void) {
  // DSH 在调用控制器之前同步解析资源。索引只存原生投影核定的归属，
  // 具体查阅仍由 requireTarget 逐次核对工作区、持久记录和附件引用。
  const byMember = new Map<string, Set<string>>()
  const owners = new Map<string, string>()
  function remember(id: string, subject?: string) {
    const previous = owners.get(id)
    if (previous === subject) return
    if (previous) {
      const ids = byMember.get(previous)!
      ids.delete(id)
      if (!ids.size) byMember.delete(previous)
      owners.delete(id)
      invalidate({ kind: 'hep-platform-member', subject: previous })
    }
    if (subject) {
      const ids = byMember.get(subject) ?? new Set<string>()
      ids.add(id)
      byMember.set(subject, ids)
      owners.set(id, subject)
      invalidate({ kind: 'hep-platform-member', subject })
    }
  }
  function discover(peer: Peer | undefined, ids: string[]) {
    const principal = peer?.principal
    if (principal?.kind !== 'hep-platform-member' || !authenticatedMemberSubject(principal)) return
    for (const id of ids) remember(id, principal.subject)
  }
  function rememberLive(session: ReturnType<Context['sessions']['list']>[number]) {
    remember(session.id, authorize.nativeSessionOwner(session.header.cwd, projection.stateOf(session)))
  }
  ctx.on('session/created', rememberLive)
  ctx.on('session/event', (session, event) => {
    if (pluginRecordOf(event)?.type === recordType) rememberLive(session)
  })
  for (const session of ctx.sessions.list()) rememberLive(session)
  return {
    discover, remember,
    bindings(subject: string, developer: boolean) {
      return Array.from(byMember.get(subject) ?? [], id => ({ resource: { kind: 'session', id },
        role: developer ? developerSession : memberRead }))
    },
    clear() { owners.clear(); byMember.clear() },
  }
}

function bindMemberReadPolicy(ctx: Context, authorize: SessionAccess, projection: ProjectionHandle<AssistantState>) {
  let collectionController: Context['sessionController'] | undefined
  let membersCanRead = false
  let refreshMemberAccess: ((principal?: PlatformMemberPrincipal) => void) | undefined
  const index = memberSessionIndex(ctx, authorize, projection, principal => refreshMemberAccess?.(principal))
  ctx.inject(['sessionController', 'remoteAccess'], child => child.effect(() => {
    const remote = (child as any).remoteAccess
    const dispose = remote.registerPolicy('hep-platform-member', {
      bindings(principal: PlatformMemberPrincipal) {
        const subject = membersCanRead && authenticatedMemberSubject(principal)
        if (!subject) return []
        const developer = authenticatedMemberIsDeveloper(principal)
        return [{ resource: { kind: 'global' }, role: developer ? developerQuery : memberQuery }, ...index.bindings(subject, developer)]
      },
    })
    collectionController = child.sessionController
    refreshMemberAccess = principal => remote.invalidate(principal)
    return () => { collectionController = undefined; refreshMemberAccess = undefined; dispose() }
  }))
  return {
    discover: index.discover,
    get controller() { return collectionController },
    rememberHistory(id: string, cwd: string, state: AssistantState) {
      if (membersCanRead && state.session_id === id) index.remember(id, authorize.nativeSessionOwner(cwd, state))
    },
    enable() {
      membersCanRead = true
      refreshMemberAccess?.()
      return () => {
        membersCanRead = false
        refreshMemberAccess?.()
        index.clear()
      }
    },
  }
}

function restoreNativeWorkingDirectory(ctx: Context) {
  const previousHostPrefix = 'hep-manager-'
  ctx.inject(['workingDirectory'], child => {
    child.on('agent/created', async ({ agent, signal }) => {
      const previous = child.workingDirectory.host(agent.session)
      // 续接时按 DSH 会话协议将已退役的宿主选择迁回本机。
      if (previous?.id.startsWith(previousHostPrefix) && isManagerTaskId(previous.id.slice(previousHostPrefix.length))) {
        await child.workingDirectory.setHost(agent, null, signal)
      }
    })
  })
}

export async function bindNativeSessionAccess(ctx: Context, authorize: SessionAccess) {
  const { RemoteError } = await runtimeModule('@deepseek-ai/dsh-typert-protocol')
  const members = bindMemberReadPolicy(ctx, authorize, await authorize.ready)
  restoreNativeWorkingDirectory(ctx)
  function remoteFailure(method: string, error: unknown): never {
    if ((error as { code?: string })?.code === 'forbidden') {
      throw new RemoteError('remote-access/denied', (error as Error).message, { action: `session/${method}`, reason: 'session-owner-required' })
    }
    throw error
  }

  function unary(method: string, original: Function) {
    return function (this: Invocation, request: NativeSessionRequest, signal?: AbortSignal) {
      const invocation = this.ctx?.invocation
      // 成员查询由当前传输层按持久会话主体过滤，原生列表在可信上下文读取。
      const memberCollection = method === 'list' && invocation?.peer?.principal.kind === 'hep-platform-member'
      const invoke = (active = signal) => Reflect.apply(original,
        memberCollection && members.controller ? members.controller : this, [request, active])
      if (invocation?.request.namespace !== 'session') return invoke()
      return (async () => {
        try {
          if (writes.has(method)) return await authorize.nativeSessionWrite(method, request, signal, invocation.peer, invoke)
          const scope = authorize.nativeSessionScope(invocation.peer, signal, `session/${method}`)
          if (method === 'list') {
            const result = await readSession(method, request, scope, invoke) as NativeSessionList
            members.discover(invocation.peer, result.items.map(item => item.sessionId))
            return result
          }
          return await readSession(method, request, scope, invoke)
        } catch (error) { remoteFailure(method, error) }
      })()
    }
  }

  function stream(method: string, original: Function) {
    return async function* (this: Invocation, request: NativeSessionRequest | AbortSignal, signal?: AbortSignal) {
      const invocation = this.ctx?.invocation
      if (invocation?.request.namespace !== 'session') { yield* Reflect.apply(original, this, arguments); return }
      const peer = invocation.peer
      const remember = (ids: string[]) => members.discover(peer, ids)
      const controller = peer?.principal.kind === 'hep-platform-member' ? members.controller ?? this : this
      try {
        if (method === 'control') {
          const scope = authorize.nativeSessionScope(peer, request as AbortSignal, 'session/control')
          for await (const frame of scopedControl(Reflect.apply(original, controller, [scope.signal]), scope)) {
            remember(frame.type === 'baseline' ? Object.keys(frame.value.projections) : [frame.sessionId])
            yield frame
          }
          return
        }
        const scope = authorize.nativeSessionScope(peer, signal, `session/${method}`)
        if (method === 'searchStream') {
          const input = request as SearchRequest
          const query = input.query?.trim()
          if (!query || query.length > 500 || query.includes('\0')) throw new RemoteError('gateway/bad-request', '搜索词需为 1 至 500 个字符', {})
          yield* scopedSearch({ ...input, query }, scope, page => Reflect.apply(original, controller, [page, scope.signal]), remember)
          return
        }
        const access = await requireTarget(request as NativeSessionRequest, scope)
        await scope.audit()
        const input = method === 'follow' && access !== 'owner' ? { ...request, activate: false } : request
        for await (const frame of Reflect.apply(original, this, [input, scope.signal])) {
          scope.signal.throwIfAborted()
          yield frame
        }
      } catch (error) { remoteFailure(method, error) }
    }
  }

  ctx.effect(() => {
    const restore = wrapNativeMethods(ctx.sessionController, [...writes, ...query, ...streams],
      (method, original) => streams.has(method) ? stream(method, original) : unary(method, original))
    const disable = members.enable()
    return () => {
      disable()
      restore()
    }
  })
  return members.rememberHistory
}
