import { createHash, randomBytes } from 'node:crypto'
import type { NativeMcpBinding } from '@harness-engineering-platform/hep-business-control/runtime-transport'
import type { BusinessContext } from '../contracts/contract.ts'
import type { BusinessControl } from '@harness-engineering-platform/hep-business-control/runtime-control'

type Publication = { targetDigest: string; endpointDigest: string; requiresSelectedGroup?: boolean }
type ReadPublication = (groupId: string) => Publication | undefined
type ResolveSession = (sessionId: string) => BusinessContext | undefined
type Grant = { sessionId: string; subject: string; groupId: string; publication: Publication; expiresAt: number }

const credentialDigest = (credential: string) => createHash('sha256').update(credential).digest('hex')
const bearerCredential = (authorization: unknown) => typeof authorization === 'string' ? /^Bearer ([\w-]{43})$/.exec(authorization)?.[1] : undefined
const subjectBinding = ({ scope, subject, sourceDigest }: BusinessContext) => JSON.stringify([
  scope.workspaceId, scope.agentId, scope.instanceId, scope.runtimeGeneration, scope.sessionId, subject.id, subject.identitySource, sourceDigest,
])

export class BusinessMcpSessions {
  private publication?: ReadPublication
  private readonly grants = new Map<string, Grant>()

  usePublication(read: ReadPublication) {
    this.grants.clear()
    this.publication = read
    return () => {
      if (this.publication !== read) return
      this.publication = undefined
      this.grants.clear()
    }
  }

  issue(claim: BusinessContext, groups: unknown, resolve: ResolveSession, deploymentGroups?: readonly string[]): NativeMcpBinding[] {
    if (!Array.isArray(groups) || groups.length > 64 || groups.some(id => typeof id !== 'string' || !/^[A-Za-z0-9_-]{1,32}$/.test(id))) return []
    const sessionId = claim.scope.sessionId
    if (!sessionId || !this.publication) return []
    const session = resolve(sessionId)
    const subject = subjectBinding(claim)
    if (!session?.identity || !claim.identity || subjectBinding(session) !== subject) return []
    const expiresAt = Math.min(Date.parse(session.identity.expiresAt), Date.parse(session.identity.evidence.expiresAt),
      Date.parse(claim.identity.expiresAt), Date.parse(claim.identity.evidence.expiresAt))
    const now = Date.now()
    if (!Number.isFinite(expiresAt) || expiresAt <= now) return []
    const selected = new Set<string>(groups)
    for (const [key, grant] of this.grants) {
      if (grant.expiresAt <= now || grant.sessionId === sessionId && selected.has(grant.groupId)) this.grants.delete(key)
    }
    const bindings: NativeMcpBinding[] = []
    for (const groupId of selected) {
      const publication = this.publication(groupId)
      if (!publication || publication.requiresSelectedGroup && !deploymentGroups?.includes(groupId)) continue
      const credential = randomBytes(32).toString('base64url')
      this.grants.set(credentialDigest(credential), { sessionId, subject, groupId, publication, expiresAt })
      bindings.push({ groupId, serverName: groupId, credential, expiresAt })
    }
    return bindings
  }

  context(authorization: unknown, groupId: string, request: Pick<Publication, 'targetDigest' | 'endpointDigest'>,
    resolve: ResolveSession): BusinessContext | undefined {
    const credential = bearerCredential(authorization)
    if (!credential) return
    const key = credentialDigest(credential), grant = this.grants.get(key)
    if (!grant || groupId !== grant.groupId) return
    const current = this.publication?.(groupId)
    if (grant.expiresAt <= Date.now() || current?.targetDigest !== grant.publication.targetDigest
      || current.endpointDigest !== grant.publication.endpointDigest) {
      this.grants.delete(key)
      return
    }
    if (request.targetDigest !== current.targetDigest || request.endpointDigest !== current.endpointDigest) return
    try {
      const session = resolve(grant.sessionId)
      if (session && subjectBinding(session) === grant.subject) return session
    } catch (error) {
      this.grants.delete(key)
      throw error
    }
    this.grants.delete(key)
  }

  revoke(authorization: string, groupId: string) {
    const credential = bearerCredential(authorization)
    if (!credential) return
    const key = credentialDigest(credential)
    if (this.grants.get(key)?.groupId === groupId) this.grants.delete(key)
  }
}

const key = Symbol.for('harness-engineering-platform.business-mcp-sessions')
const runtime = globalThis as typeof globalThis & { [key]?: WeakMap<BusinessControl, BusinessMcpSessions> }
const services = runtime[key] ??= new WeakMap<BusinessControl, BusinessMcpSessions>()

export function businessMcpSessions(control: BusinessControl): BusinessMcpSessions {
  let service = services.get(control)
  if (!service) { service = new BusinessMcpSessions(); services.set(control, service) }
  return service
}

export function publishedMcpSession(control: BusinessControl, sessionId: string): BusinessContext | undefined {
  if (!control.enabled()) return
  const context = control.contextForSession(sessionId)
  if (!context || control.isDevelopmentContext(context) || control.isAnonymousInstance(context.scope)) return
  control.assert(context, 'agent:access', [{ kind: 'agent', id: context.scope.agentId }])
  return context
}
