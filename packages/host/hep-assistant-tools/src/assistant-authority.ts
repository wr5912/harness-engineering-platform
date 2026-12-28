import { AsyncLocalStorage } from 'node:async_hooks'
import { authenticatedDeveloper } from '@harness-engineering-platform/hep-context/authenticated-peer'
import { randomUUID } from 'node:crypto'
import type { ConnectionRpcHandler } from '@deepseek-ai/dsh-client-connection'
import type { MessageSource } from '@deepseek-ai/dsh-llm'
import type { SessionEvent } from '@deepseek-ai/dsh-session'

export type Peer = Parameters<ConnectionRpcHandler>[3]
type Actor = { user: string; peer: Peer; signal: AbortSignal }
type Admission = { owner: string; peer: Peer; contextId: string; eventCount: number; lifetime: AbortController }

function nativeRequestId(source: MessageSource) {
  if ((source.kind === 'user' || source.kind === 'retry') && 'rpcId' in source) return source.rpcId
}

export function nativePromptWasAccepted(events: readonly SessionEvent[], requestId: string) {
  return events.some(event => event.type === 'user/message' && nativeRequestId(event.data.source) === requestId
    || event.type === 'agent/inbox/spliced' && event.data.inserted.some(message => nativeRequestId(message.source) === requestId))
}

// DSH 也以 user/message 注入首轮上下文。只跳过已知生产者的纯上下文，其他输入必须重新核验委托。
function injectedContext(source: { kind: string; form?: unknown }) {
  if ('rpcId' in source || 'principal' in source) return false
  switch (source.kind) {
    case 'agent-instructions': return source.form === 'instructions'
    case 'skill-catalog': return source.form === 'catalog'
    case 'runtime-context': return source.form === 'snapshot' || source.form === undefined
    case 'time-context': return source.form === 'snapshot'
    default: return false
  }
}

function currentUserInput(events: readonly SessionEvent[]) {
  const start = events.findLastIndex(event => event.type === 'turn/end') + 1
  const index = events.findLastIndex(event => event.type === 'user/message' && !injectedContext(event.data.source))
  const event = events[index]
  return { index, source: index >= start && event?.type === 'user/message' ? event.data.source : undefined }
}

function forbidden(message: string): never {
  throw Object.assign(new Error(message), { code: 'forbidden' })
}

export function createAssistantAuthority(resolveUser: (peer: Peer) => string | undefined) {
  const active = new AsyncLocalStorage<Actor>()
  const sessions = new Map<string, Map<string, Admission>>()

  function identify(peer: Peer | undefined) {
    if (!peer?.signal || peer.signal.aborted || peer.principal?.kind !== 'owner' && !authenticatedDeveloper(peer)) {
      forbidden('管理操作须由已认证的管理身份发起')
    }
    const user = resolveUser(peer)
    if (!user) forbidden('无法核对管理请求的发起人')
    return { user, peer, signal: peer.signal }
  }

  function current(): Actor {
    const actor = active.getStore()
    if (!actor || actor.signal.aborted || identify(actor.peer).user !== actor.user) forbidden('管理请求的授权已失效')
    return actor
  }

  function reserveTurn(sessionId: string, contextId: string, events: readonly SessionEvent[], requestId: string = randomUUID()) {
    const actor = current()
    // 原生入口对重复请求返回原回执。历史输入不能借此获得新的工具授权。
    if (nativePromptWasAccepted(events, requestId)) return requestId
    // 每个会话的新任务收回此前工具委托。调用者可查询既有结果。
    retainTask(sessionId, contextId)
    let admitted = sessions.get(sessionId)
    if (!admitted) sessions.set(sessionId, admitted = new Map())
    if (!admitted.has(requestId)) admitted.set(requestId, { owner: actor.user, peer: actor.peer, contextId,
      eventCount: events.length, lifetime: new AbortController() })
    return requestId
  }

  function admitTool(sessionId: string, contextId: string, owner: string | undefined, events: readonly SessionEvent[]) {
    const { index, source } = currentUserInput(events)
    const requestId = source && nativeRequestId(source)
    const grant = requestId && sessions.get(sessionId)?.get(requestId)
    if (!owner || source && 'principal' in source && source.principal
      && source.principal.kind !== 'owner' && source.principal.kind !== grant?.peer.principal.kind
      || !grant || index < grant.eventCount || grant.contextId !== contextId || grant.owner !== owner) {
      forbidden('工具调用缺少当前管理会话、任务和输入的授权，请通过平台助手提交任务')
    }
    const actor = identify(grant.peer)
    if (actor.user !== grant.owner) forbidden('工具调用的实际发起人已变更')
    return { ...actor, signal: AbortSignal.any([actor.signal, grant.lifetime.signal]) }
  }

  function discard(sessionId: string, requestId: string, admitted = sessions.get(sessionId)) {
    const admission = admitted?.get(requestId)
    if (!admitted || !admission) return
    admitted.delete(requestId)
    if (admitted.size === 0) sessions.delete(sessionId)
    admission.lifetime.abort()
  }

  function retainTask(sessionId: string, contextId: string) {
    const admitted = sessions.get(sessionId)
    if (!admitted) return
    for (const [key, lease] of admitted) if (lease.contextId !== contextId) discard(sessionId, key, admitted)
  }

  function revokeTurn(sessionId: string, events: readonly SessionEvent[]) {
    const admitted = sessions.get(sessionId)
    if (!admitted) return
    const start = events.findLastIndex(event => event.type === 'turn/end') + 1
    for (const event of events.slice(start)) {
      const requestId = event.type === 'user/message' ? nativeRequestId(event.data.source) : undefined
      if (requestId) discard(sessionId, requestId, admitted)
    }
  }

  return { current, identify, reserveTurn, retainTask, revokeTurn,
    discardUnaccepted(sessionId: string, requestId: string, events: readonly SessionEvent[]) {
      if (!nativePromptWasAccepted(events, requestId)) discard(sessionId, requestId)
    },
    finishTurn(sessionId: string, events: readonly SessionEvent[]) {
      revokeTurn(sessionId, events.slice(0, -1))
    },
    runRequest<T>(peer: Peer | undefined, execute: () => T) { return active.run(identify(peer), execute) },
    runTool<T>(sessionId: string, contextId: string, owner: string | undefined, events: readonly SessionEvent[], execute: () => T) {
      return active.run(admitTool(sessionId, contextId, owner, events), execute)
    },
    dispose() {
      const admissions = [...sessions.values()].flatMap(turns => [...turns.values()])
      sessions.clear()
      for (const admission of admissions) admission.lifetime.abort()
      active.disable()
    },
  }
}
