import type { Context } from '@deepseek-ai/cordis'
import { authenticatedPlatformRole } from '@harness-engineering-platform/hep-context/authenticated-peer'
import { runtimeModule } from '@harness-engineering-platform/hep-context/dsh-runtime'
import type { Peer } from './assistant-authority.ts'
import type { SessionScope } from './session-read-access.ts'

type SessionAddress = { kind: 'session'; sessionId: string } | { kind: 'subagent'; parentSessionId: string }
export type NativeSessionRequest = { sessionId?: string; address?: SessionAddress; requestId?: string;
  content?: readonly unknown[]; activate?: boolean; cwd?: string; query?: string; attachment?: { attachmentId: string } }
type Invocation = { ctx?: { invocation?: { peer?: Peer; request: { namespace: string } } } }
type Invoke = (signal?: AbortSignal) => unknown
type NativeSessionList = Awaited<ReturnType<Context['sessionController']['list']>>
type SessionAccess = {
  nativeSessionScope(peer: Peer | undefined, signal?: AbortSignal, action?: string): SessionScope
  nativeSessionWrite(method: string, request: NativeSessionRequest, signal: AbortSignal | undefined,
    peer: Peer | undefined, invoke: Invoke): Promise<unknown>
}

const writes = new Set(['create', 'prompt', 'cancel', 'updateQueue', 'selectModel', 'rename', 'fork'])
const query = ['list', 'search', 'attachment', 'page', 'events', 'state', 'wait', 'projections']
const streams = new Set(['observeEvent', 'observeProjections', 'observeState', 'follow', 'control'])
const memberReadActions = [...query, ...streams].map(method => `session/${method}`)
const terminalStreams = ['watch', 'retain', 'attach']
const terminalMethods = ['environment', 'shells', 'list', 'create', 'rename', 'handBack', 'close', ...terminalStreams]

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

async function searchSessions(provider: Context['sessionQuery'], query: string, scope: SessionScope) {
  const visible = await provider.listSessions(scope.signal)
  const ids = new Set<(typeof visible)[number]['header']['id']>()
  for (const { header } of visible) {
    scope.signal.throwIfAborted()
    if (!header.cwd || header.origin === 'subagent' || header.origin === 'side') continue
    if (await scope.canRead(header.id)) ids.add(header.id)
  }
  if (!ids.size) return { items: [], hasMore: false }
  // 原生索引按当前主体可见的会话检索，结果上限只计入授权范围内的会话。
  const page = await provider.searchSessions({ query, sessionFilters: [{ kind: 'id', values: [...ids] }],
    eventFilters: [{ kind: 'type', values: ['user/message', 'assistant/message'] }, { kind: 'surface', values: ['current'] }], limit: 20,
  }, { signal: scope.signal })
  const hits = page.items.filter(({ header, bestMatch }) => ids.has(header.id) && bestMatch.sessionId === header.id
    && bestMatch.surface === 'current' && (bestMatch.type === 'user/message' || bestMatch.type === 'assistant/message'))
  const allowed = await scopedItems(hits, hit => hit.header.id, scope)
  const items = allowed.map(({ header, bestMatch }) => ({ sessionId: header.id, snippet: Array.from(bestMatch.snippet).slice(0, 240).join('') }))
  await scope.audit()
  scope.signal.throwIfAborted()
  return { items, hasMore: page.nextCursor !== undefined && items.length === page.items.length }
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

export async function bindNativeSessionAccess(ctx: Context, authorize: SessionAccess) {
  const { RemoteError } = await runtimeModule('@deepseek-ai/dsh-typert-protocol')
  let collectionController: Context['sessionController'] | undefined
  let membersCanRead = false
  let refreshMemberAccess: (() => void) | undefined
  ctx.inject(['sessionController', 'remoteAccess'], child => child.effect(() => {
    const remote = (child as any).remoteAccess
    const dispose = remote.registerPolicy('hep-platform-member', {
      bindings: () => membersCanRead ? [
        { resource: { kind: 'global' }, role: { name: '平台成员会话查询', resource: 'global', actions: memberReadActions } },
      ] : [],
    })
    collectionController = child.sessionController
    refreshMemberAccess = () => remote.invalidate()
    return () => { collectionController = undefined; refreshMemberAccess = undefined; dispose() }
  }))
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
      const memberCollection = method === 'list' && authenticatedPlatformRole(invocation?.peer) === 'member'
      const invoke = (active = signal) => Reflect.apply(original,
        memberCollection && collectionController ? collectionController : this, [request, active])
      if (invocation?.request.namespace !== 'session') return invoke()
      return (async () => {
        try {
          if (writes.has(method)) return await authorize.nativeSessionWrite(method, request, signal, invocation.peer, invoke)
          const scope = authorize.nativeSessionScope(invocation.peer, signal, `session/${method}`)
          if (method !== 'search') return await readSession(method, request, scope, invoke)
          const query = request.query?.trim()
          if (!query || query.length > 500 || query.includes('\0')) throw new RemoteError('gateway/bad-request', '搜索词需为 1 至 500 个字符', {})
          return await searchSessions(ctx.sessionQuery, query, scope)
        } catch (error) { remoteFailure(method, error) }
      })()
    }
  }

  function stream(method: string, original: Function) {
    return async function* (this: Invocation, request: NativeSessionRequest | AbortSignal, signal?: AbortSignal) {
      const invocation = this.ctx?.invocation
      if (invocation?.request.namespace !== 'session') { yield* Reflect.apply(original, this, arguments); return }
      try {
        if (method === 'control') {
          const scope = authorize.nativeSessionScope(invocation.peer, request as AbortSignal, 'session/control')
          const controller = authenticatedPlatformRole(invocation.peer) === 'member' ? collectionController : this
          yield* scopedControl(Reflect.apply(original, controller ?? this, [scope.signal]), scope)
          return
        }
        const scope = authorize.nativeSessionScope(invocation.peer, signal, `session/${method}`)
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
    membersCanRead = true
    refreshMemberAccess?.()
    return () => {
      membersCanRead = false
      refreshMemberAccess?.()
      restore()
    }
  })
}
