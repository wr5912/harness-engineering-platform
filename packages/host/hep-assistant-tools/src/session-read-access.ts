import type { Session, SessionEvent } from '@deepseek-ai/dsh-session'
import { authenticatedPlatformRole } from '@harness-engineering-platform/hep-context/authenticated-peer'
import type { PlatformAuditEvent } from '@harness-engineering-platform/hep-context/platform-web'
import { managementCwdCanWrite, workspaceIdentity, workspaceOwnsManagementCwd } from '@harness-engineering-platform/hep-context/workspace'
import type { Peer } from './assistant-authority.ts'

type Actor = { user: string; peer: Peer }
type ObservedSession = { session: Session; state: { actor_id?: string }; observedEvents?: readonly SessionEvent[] }
type Services = {
  identify(peer: Peer | undefined): Actor
  inspect(id: string, signal: AbortSignal): Promise<ObservedSession>
  canReadExistingManagementHistory?: (peer: Peer) => boolean
  recordAudit?: (event: PlatformAuditEvent) => Promise<void>
}

export type ManagementSessionAccess = 'owner' | 'history' | 'review'
export type SessionScope = {
  signal: AbortSignal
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
  function authorize(cwd: string | undefined, owner: string | undefined, actor: Actor): ManagementSessionAccess | undefined {
    if (owner === actor.user) return managementCwdCanWrite(root, cwd) ? 'owner' : 'history'
    if (!workspaceOwnsManagementCwd(root, cwd)) return
    if (authenticatedPlatformRole(actor.peer) === 'superadmin') return 'review'
    if (!owner && services.canReadExistingManagementHistory?.(actor.peer) === true) return 'history'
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

  async function readTarget(id: string, attachmentId: string | undefined, peer: Peer, signal: AbortSignal) {
    try {
      const { session, state, observedEvents } = await services.inspect(id, signal)
      signal.throwIfAborted()
      const access = authorize(session.header.cwd, state.actor_id, services.identify(peer))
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
    const actor = services.identify(peer)
    const active = signal ? AbortSignal.any([signal, actor.peer.signal]) : actor.peer.signal
    active.throwIfAborted()
    const audited = new Set<string>(), pending = new Set<string>()
    return {
      signal: active,
      async access(id, attachmentId) {
        const access = await readTarget(id, attachmentId, actor.peer, active)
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
  return { authorize, audit, scope }
}
