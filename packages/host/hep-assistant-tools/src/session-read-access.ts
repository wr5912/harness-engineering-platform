import type { Session, SessionEvent } from '@deepseek-ai/dsh-session'
import { authenticatedPlatformOperator, authenticatedPlatformRole, authenticatedUser } from '@harness-engineering-platform/hep-context/authenticated-peer'
import type { PlatformAuditEvent } from '@harness-engineering-platform/hep-context/platform-web'
import { managementCwdCanWrite, workspaceIdentity, workspaceOwnsManagementCwd } from '@harness-engineering-platform/hep-context/workspace'
import type { Peer } from './assistant-authority.ts'

type Actor = { user: string; peer: Peer }
type SessionIdentity = { actor_id?: string; workspace_id?: string; repository?: { id?: unknown; workspace?: unknown } }
type ObservedSession = { session: Session; state: SessionIdentity; observedEvents?: readonly SessionEvent[] }
type Services = {
  identify(peer: Peer | undefined): Actor
  inspect(id: string, signal: AbortSignal): Promise<ObservedSession>
  canReadExistingManagementHistory?: (peer: Peer) => boolean
  recordAudit?: (event: PlatformAuditEvent) => Promise<void>
}

export type ManagementSessionAccess = 'owner' | 'history' | 'review'
export type SessionScope = {
  signal: AbortSignal
  maintenance: boolean
  canRead(sessionId: string): Promise<boolean>
  access(sessionId: string, attachmentId?: string): Promise<ManagementSessionAccess | undefined>
  audit(): Promise<void>
}

function messageReferencesImage(message: { content: unknown }, id: string) {
  return Array.isArray(message.content) && message.content.some(part =>
    part?.type === 'image' && part.attachment?.attachmentId === id)
}

function sessionReferencesImage(events: readonly SessionEvent[], id: string) {
  return events.some(event => {
    switch (event.type) {
      case 'user/message': return messageReferencesImage(event.data, id)
      case 'assistant/message':
      case 'tool/result': return messageReferencesImage(event.data.message, id)
      case 'agent/inbox/spliced': return event.data.inserted.some(message => messageReferencesImage(message, id))
      default: return false
    }
  })
}

export function createSessionReadAccess(root: string, services: Services) {
  function belongsToWorkspace(cwd: string | undefined, state: SessionIdentity) {
    return (!state.workspace_id || state.workspace_id === workspaceIdentity(root).id) && workspaceOwnsManagementCwd(root, cwd)
  }

  function authorize(cwd: string | undefined, state: SessionIdentity, actor: Actor): ManagementSessionAccess | undefined {
    if (!belongsToWorkspace(cwd, state)) return
    const role = authenticatedPlatformRole(actor.peer)
    if (state.actor_id === actor.user) return role !== 'member' && managementCwdCanWrite(root, cwd, state.repository) ? 'owner' : 'history'
    if (role === 'superadmin') return 'review'
    if (role !== 'member' && !state.actor_id && services.canReadExistingManagementHistory?.(actor.peer) === true) return 'history'
  }

  function identifyReader(peer?: Peer) {
    if (peer?.principal.kind === 'hep-platform-member' && authenticatedPlatformRole(peer) === 'member') {
      const user = authenticatedUser(peer)
      if (user === peer.principal.subject) return { user, peer }
    }
    return services.identify(peer)
  }

  async function audit(actor: string, action: string, targets: string[], signal: AbortSignal) {
    signal.throwIfAborted()
    try {
      if (!services.recordAudit) throw new Error('审计服务未装载')
      await services.recordAudit({ actor, action, objectKind: 'management-session', outcome: 'allowed',
        objectId: targets.length === 1 ? targets[0]! : workspaceIdentity(root).id, detail: { sessionIds: targets } })
    } catch {
      throw Object.assign(new Error('暂时无法记录跨账号查阅，未返回会话内容'), { code: 'forbidden' })
    }
    signal.throwIfAborted()
  }

  async function readTarget(id: string, attachmentId: string | undefined, peer: Peer, signal: AbortSignal, action?: string) {
    try {
      const { session, state, observedEvents } = await services.inspect(id, signal)
      signal.throwIfAborted()
      if (authenticatedPlatformOperator(peer)) {
        return action === 'session/list' && belongsToWorkspace(session.header.cwd, state) ? 'history' : undefined
      }
      const access = authorize(session.header.cwd, state, identifyReader(peer))
      if (attachmentId && access && !sessionReferencesImage(observedEvents ?? session.snapshotEvents(), attachmentId)) return
      return access
    } catch (error) {
      signal.throwIfAborted()
      if (error instanceof Error && error.name === 'SessionPersistenceNotFoundError') return
      if (['session/not-found', 'not_found'].includes((error as { code?: string })?.code ?? '')) return
      throw error
    }
  }

  function scope(peer: Peer | undefined, signal?: AbortSignal, action?: string): SessionScope {
    const actor = identifyReader(peer)
    const active = signal ? AbortSignal.any([signal, actor.peer.signal]) : actor.peer.signal
    active.throwIfAborted()
    const audited = new Set<string>(), pending = new Set<string>()
    return {
      signal: active,
      maintenance: authenticatedPlatformOperator(actor.peer),
      async canRead(id) { return Boolean(await readTarget(id, undefined, actor.peer, active, action)) },
      async access(id, attachmentId) {
        const access = await readTarget(id, attachmentId, actor.peer, active, action)
        if (access === 'review' && !audited.has(id)) pending.add(id)
        return access
      },
      async audit() {
        if (!pending.size) return
        if (!action) throw new Error('跨账号查阅需要明确的审计动作')
        const targets = [...pending]
        await audit(actor.user, action, targets, active)
        for (const id of targets) {
          pending.delete(id)
          audited.add(id)
        }
      },
    }
  }
  return { authorize, audit, scope, belongsToWorkspace }
}
