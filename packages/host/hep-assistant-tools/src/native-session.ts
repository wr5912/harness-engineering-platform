import type { Context } from '@deepseek-ai/cordis'
import { authenticatedPlatformRole } from '@harness-engineering-platform/hep-context/authenticated-peer'
import { runtimeModule } from '@harness-engineering-platform/hep-context/dsh-runtime'
import type { Peer } from './assistant-authority.ts'
import type { SessionScope } from './session-read-access.ts'

type SessionAddress = { kind: 'session'; sessionId: string } | { kind: 'subagent'; parentSessionId: string }
export type NativeSessionRequest = { sessionId?: string; address?: SessionAddress; requestId?: string;
  content?: readonly unknown[]; activate?: boolean; cwd?: string; attachment?: { attachmentId: string } }
type Invocation = { ctx?: { invocation?: { peer?: Peer; request: { namespace: string } } } }
type Invoke = (signal?: AbortSignal) => unknown
type SessionAccess = {
  nativeSessionScope(peer: Peer | undefined, signal?: AbortSignal, action?: string): SessionScope
  nativeSessionWrite(method: string, request: NativeSessionRequest, signal: AbortSignal | undefined,
    peer: Peer | undefined, invoke: Invoke): Promise<unknown>
}

const writes = new Set(['create', 'prompt', 'cancel', 'updateQueue', 'selectModel', 'rename', 'fork'])
const query = ['list', 'search', 'attachment', 'page', 'events', 'state', 'wait', 'projections']
const streams = new Set(['observeEvent', 'observeProjections', 'observeState', 'follow', 'control'])
const memberReadActions = [...query, ...streams].map(method => `session/${method}`)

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

async function scopedItems<T>(items: readonly T[], id: (item: T) => string, scope: SessionScope): Promise<T[]> {
  const allowed: T[] = []
  for (const item of items) {
    scope.signal.throwIfAborted()
    if (await scope.access(id(item))) allowed.push(item)
  }
  return allowed
}

async function readSession(method: string, request: NativeSessionRequest, scope: SessionScope, invoke: Invoke) {
  if (method !== 'list' && method !== 'search') {
    await requireTarget(request, scope, method)
    await scope.audit()
    return invoke(scope.signal)
  }
  const result = await invoke(scope.signal) as { items: readonly { sessionId: string }[]; hasMore?: boolean }
  const items = await scopedItems(result.items, item => item.sessionId, scope)
  await scope.audit()
  return { ...result, items, ...(method === 'search' && { hasMore: result.hasMore && items.length === result.items.length }) }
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
      const memberCollection = (method === 'list' || method === 'search') && authenticatedPlatformRole(invocation?.peer) === 'member'
      const invoke = (active = signal) => Reflect.apply(original,
        memberCollection && collectionController ? collectionController : this, [request, active])
      if (invocation?.request.namespace !== 'session') return invoke()
      return (async () => {
        try {
          if (writes.has(method)) return await authorize.nativeSessionWrite(method, request, signal, invocation.peer, invoke)
          return await readSession(method, request, authorize.nativeSessionScope(invocation.peer, signal, `session/${method}`), invoke)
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
    const controller = ctx.sessionController
    const originals = new Map<string, PropertyDescriptor | undefined>()
    for (const method of [...writes, ...query, ...streams]) {
      const original = Reflect.get(controller, method)
      if (typeof original !== 'function') continue
      originals.set(method, Object.getOwnPropertyDescriptor(controller, method))
      Object.defineProperty(controller, method, { configurable: true, value: streams.has(method) ? stream(method, original) : unary(method, original) })
    }
    membersCanRead = true
    refreshMemberAccess?.()
    return () => {
      membersCanRead = false
      refreshMemberAccess?.()
      for (const [method, descriptor] of originals) {
        if (descriptor) Object.defineProperty(controller, method, descriptor)
        else Reflect.deleteProperty(controller, method)
      }
    }
  })
}
