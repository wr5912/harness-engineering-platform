import { randomUUID } from 'node:crypto'
import { performance } from 'node:perf_hooks'
import { isDeepStrictEqual } from 'node:util'
import { isPermissionAuditEvent, type AgentInstanceStatus, type BusinessContext, type ControlEvent, type ControlSnapshot,
  type InstanceBinding, type ReplicaBatch, type ReplicaObservation, type ReplicaSynchronization, type RiskFact, type SessionBinding } from '../contracts/contract.ts'
import { REPLICA_BATCH_BYTES } from '../contracts/runtime-replica.ts'
import { businessPermissionAuditStore } from '../contracts/runtime-control-state.ts'
import { digest, error, future, iso, type State } from './runtime-control-helpers.ts'
import { riskMeaning, validRiskFact } from './runtime-control-policy.ts'

export function matchesReplicaEventBinding(event: ControlEvent, binding: InstanceBinding): boolean {
  const scope = event.scope
  return event.sourceDigest === binding.sourceDigest && scope?.workspaceId === binding.workspaceId
    && scope.agentId === binding.agentId && scope.instanceId === binding.instanceId && scope.runtimeGeneration === binding.runtimeGeneration
}

function validEventScope(event: ControlEvent, binding: InstanceBinding) {
  return !event.scope || !Object.entries(event.scope).some(([key, value]) => !['workspaceId', 'agentId', 'subjectId', 'instanceId', 'runtimeGeneration', 'sessionId', 'serverId'].includes(key)
    || typeof value !== 'string' || value.length > 500 || key !== 'serverId' && value !== (key === 'subjectId' ? event.subjectId : key === 'sessionId' ? event.sessionId : binding[key as keyof InstanceBinding]))
}

function canonicalProviderOrigin(provider: string): boolean {
  try { const url = new URL(provider); return ['http:', 'https:'].includes(url.protocol) && url.origin === provider }
  catch { return false }
}

function validEventAuthorization(authorization: ControlEvent['authorization']) {
  if (!authorization) return true
  return ['third-party', 'local-provider', 'manual-fallback', 'manual'].includes(authorization.source)
    && ['allow', 'deny', 'confirm'].includes(authorization.decision)
    && Object.keys(authorization).every(key => ['source', 'decision', 'policyVersion', 'reason', 'expiresAt', 'provider'].includes(key))
    && [authorization.policyVersion, authorization.reason, authorization.expiresAt, authorization.provider].every(value => value === undefined || typeof value === 'string' && value.length <= 1500)
    && (authorization.expiresAt === undefined || Number.isFinite(Date.parse(authorization.expiresAt)))
    && (authorization.provider === undefined || canonicalProviderOrigin(authorization.provider))
}

export abstract class RuntimeControlReplica {
  abstract readonly assetRoot: string
  protected abstract state: State
  protected abstract readonly postgresAuthority: boolean
  abstract agentStatus(instanceId: string): AgentInstanceStatus
  abstract updateRisk(fact: RiskFact): boolean
  protected abstract persist(): void
  protected abstract cancelRestricted(): void

  protected leases = new Map<string, { snapshot: ControlSnapshot; receivedAt: number }>()
  protected requiredSnapshots = new Set<string>()
  private issued = new Map<string, ControlSnapshot>()
  protected acknowledgements = new Map<string, { restrictionVersion: number; leaseId: string; at: string }>()
  protected synchronizations = new Map<string, { lastSuccessAt?: string; lastAttemptAt: string; lastError?: string }>()
  protected replicaTransfers = new Map<string, { id: string; at: number; signed: boolean; parts: Array<ReplicaObservation | undefined> }>()
  protected completedReplicaTransfers = new Map<string, { id: string; signed: boolean; digests: string[]; auditEventIds?: string[] }>()
  private replicaAuditPending = new Set<string>()
  protected replicaObservedAt = new Map<string, string>()

  protected checkLease(context: BusinessContext): void {
    const id = context.scope.instanceId!
    if (!this.requiredSnapshots.has(id)) return
    const lease = this.leases.get(id)
    if (!lease || lease.snapshot.runtimeGeneration !== context.scope.runtimeGeneration
      || performance.now() - lease.receivedAt >= Math.min(2000, lease.snapshot.leaseMs)
      || lease.snapshot.restrictionVersion !== this.state.restrictionVersion) return error('control_snapshot_expired', 503)
  }
  protected initializePermissionAudit(binding: InstanceBinding): string[] {
    return this.state.pendingPermissionAudit ??= this.state.events
      .filter(event => event.sessionId && isPermissionAuditEvent(event) && matchesReplicaEventBinding(event, binding))
      .map(event => event.id)
  }
  protected trimLocalEvents(): void {
    const keepFrom = this.state.events.length - 1000
    if (keepFrom <= 0) return
    const pending = new Set(this.state.pendingPermissionAudit)
    this.state.events = this.state.events.filter((event, index) => index >= keepFrom || pending.has(event.id))
  }
  exportReplicaState(binding: InstanceBinding, signed = false): ReplicaObservation {
    if (digest(this.state.instances[binding.instanceId]) !== digest(binding) || !this.requiredSnapshots.has(binding.instanceId)) return error('replica_binding_invalid')
    const sessions = Object.values(this.state.sessions).filter(session => Object.entries(binding).every(([key, value]) => session[key as keyof InstanceBinding] === value))
    const ids = new Set(sessions.map(session => session.sessionId))
    const facts = Object.values(this.state.localRiskFacts).filter(fact => fact.scope.workspaceId === binding.workspaceId
      && fact.scope.agentId === binding.agentId && fact.scope.instanceId === binding.instanceId
      && fact.scope.runtimeGeneration === binding.runtimeGeneration && (!fact.scope.sessionId || ids.has(fact.scope.sessionId)))
    const current = this.state.events.filter(event => !!event.sessionId && ids.has(event.sessionId)
      && matchesReplicaEventBinding(event, binding))
    let events = current.slice(-50)
    if (signed) {
      const pending = new Set(this.initializePermissionAudit(binding))
      const oldest = current.filter(event => pending.has(event.id)).slice(0, 50)
      const visible = new Set([...oldest, ...events])
      events = current.filter(event => visible.has(event))
    }
    return structuredClone({ binding, sessions, riskFacts: facts, events })
  }
  acknowledgePermissionAudit(binding: InstanceBinding, sentEvents: readonly ControlEvent[], auditEventIds: string[]): void {
    if (!this.requiredSnapshots.has(binding.instanceId)
      || digest(this.state.instances[binding.instanceId]) !== digest(binding)) return error('replica_binding_invalid')
    const sent = new Set(sentEvents.filter(event => isPermissionAuditEvent(event) && matchesReplicaEventBinding(event, binding)).map(event => event.id))
    if (!Array.isArray(auditEventIds) || auditEventIds.length > sent.size || new Set(auditEventIds).size !== auditEventIds.length
      || auditEventIds.some(id => !sent.has(id))) return error('replica_audit_receipt_invalid')
    const previous = this.state.pendingPermissionAudit
    if (!auditEventIds.length || !previous) return
    const events = this.state.events
    const acknowledged = new Set(auditEventIds)
    this.state.pendingPermissionAudit = previous.filter(id => !acknowledged.has(id))
    this.trimLocalEvents()
    try { this.persist() } catch (cause) {
      this.state.pendingPermissionAudit = previous
      this.state.events = events
      throw cause
    }
  }
  importReplicaBatch(binding: InstanceBinding, batch: ReplicaBatch, signed = false): ReplicaSynchronization | Promise<ReplicaSynchronization> {
    if (signed && this.replicaAuditPending.has(binding.instanceId)) return error('replica_audit_busy', 503)
    if (!batch || typeof batch.id !== 'string' || !/^[a-f0-9-]{36}$/.test(batch.id)
      || !Number.isSafeInteger(batch.count) || batch.count < 1 || batch.count > 256
      || !Number.isSafeInteger(batch.index) || batch.index < 0 || batch.index >= batch.count
      || !batch.observation || digest(batch.observation.binding) !== digest(binding)
      || !Array.isArray(batch.observation.sessions) || !Array.isArray(batch.observation.riskFacts) || !Array.isArray(batch.observation.events)
      || Buffer.byteLength(JSON.stringify(batch.observation)) > REPLICA_BATCH_BYTES) return error('replica_batch_invalid')
    const completed = this.completedReplicaTransfers.get(binding.instanceId)
    if (completed?.id === batch.id) {
      if (completed.signed !== signed || completed.digests.length !== batch.count
        || completed.digests[batch.index] !== digest(batch.observation)) return error('replica_batch_conflict')
      return this.replicaSynchronization(batch, true, completed.auditEventIds)
    }
    let transfer = this.replicaTransfers.get(binding.instanceId)
    if (!transfer || transfer.id !== batch.id || Date.now() - transfer.at > 60_000) {
      transfer = { id: batch.id, at: Date.now(), signed, parts: new Array(batch.count) }
      this.replicaTransfers.set(binding.instanceId, transfer)
    }
    if (transfer.signed !== signed || transfer.parts.length !== batch.count) return error('replica_batch_conflict')
    const previous = transfer.parts[batch.index]
    if (previous && digest(previous) !== digest(batch.observation)) return error('replica_batch_conflict')
    transfer.parts[batch.index] = structuredClone(batch.observation)
    if (Array.from(transfer.parts).some(part => !part)) return this.replicaSynchronization(batch, false)
    const parts = transfer.parts as ReplicaObservation[]
    const observation = { binding, sessions: parts.flatMap(part => part.sessions),
      riskFacts: parts.flatMap(part => part.riskFacts), events: parts.flatMap(part => part.events) }
    const complete = (auditEventIds?: string[]) => {
      this.completedReplicaTransfers.set(binding.instanceId, { id: batch.id, signed, digests: parts.map(part => digest(part)), auditEventIds })
      if (this.replicaTransfers.get(binding.instanceId) === transfer) this.replicaTransfers.delete(binding.instanceId)
      return this.replicaSynchronization(batch, true, auditEventIds)
    }
    if (signed && this.postgresAuthority) return this.importSignedReplicaState(binding, observation).then(complete)
    this.importReplicaState(binding, observation)
    return complete()
  }
  private replicaSynchronization(batch: ReplicaBatch, complete: boolean, auditEventIds?: string[]): ReplicaSynchronization {
    return { id: batch.id, index: batch.index, complete, ...(auditEventIds?.length ? { auditEventIds: [...auditEventIds] } : {}) }
  }
  async importSignedReplicaState(binding: InstanceBinding, observation: ReplicaObservation): Promise<string[] | undefined> {
    const events = this.postgresAuthority && Array.isArray(observation?.events)
      ? observation.events.filter(event => matchesReplicaEventBinding(event, binding)) : []
    let auditEventIds: string[] | undefined
    if (events.length) {
      if (this.replicaAuditPending.has(binding.instanceId)) return error('replica_audit_busy', 503)
      this.validateReplicaState(binding, observation)
      this.replicaAuditPending.add(binding.instanceId)
      try {
        const { store, url } = await businessPermissionAuditStore()
        auditEventIds = await store.appendReplicaPermissionAudit(this.assetRoot, url, binding, events)
      } catch (cause) {
        if ((cause as { code?: string })?.code === 'replica_audit_conflict') return error('replica_audit_conflict', 409)
        return error('postgres_unavailable', 503, '数据服务不可用，尚未确认业务审计同步')
      } finally { this.replicaAuditPending.delete(binding.instanceId) }
    }
    this.importReplicaState(binding, observation)
    return auditEventIds
  }

  private validateReplicaState(binding: InstanceBinding, observation: ReplicaObservation) {
    if (this.requiredSnapshots.size || digest(this.state.instances[binding.instanceId]) !== digest(binding)
      || !observation || digest(observation.binding) !== digest(binding) || !Array.isArray(observation.sessions)
      || !Array.isArray(observation.riskFacts) || !Array.isArray(observation.events)
      || observation.sessions.length > 10000 || observation.riskFacts.length > 5000 || observation.events.length > 1000) return error('replica_observation_invalid')
    const sessions = this.validateReplicaSessions(binding, observation.sessions)
    this.validateReplicaRisk(binding, observation.riskFacts, sessions)
    this.validateReplicaEvents(binding, observation.events, sessions)
    return sessions
  }

  private validateReplicaSessions(binding: InstanceBinding, observed: SessionBinding[]) {
    const sessions = new Map<string, SessionBinding>()
    for (const session of observed) {
      if (!session.sessionId || sessions.has(session.sessionId) || ['__proto__', 'constructor', 'prototype'].includes(session.sessionId)
        || Object.entries(binding).some(([key, value]) => session[key as keyof InstanceBinding] !== value)
        || (session.parentSessionId !== undefined && (typeof session.parentSessionId !== 'string' || !session.parentSessionId
          || session.parentSessionId === session.sessionId))
        || session.subject?.kind !== 'human' || session.subjectId !== session.subject.id || !session.subject.identitySource
        || !session.identity || session.identity.evidence.externalSubject !== session.subjectId
        || session.identity.evidence.issuer !== session.subject.identitySource) return error('replica_session_invalid')
      const previous = this.state.sessions[session.sessionId]
      if (previous && (Object.entries(binding).some(([key, value]) => previous[key as keyof InstanceBinding] !== value)
        || previous.subjectId !== session.subjectId || previous.subject?.kind !== session.subject.kind
        || previous.subject.identitySource !== session.subject.identitySource
        || previous.parentSessionId !== session.parentSessionId)) return error('replica_session_conflict')
      sessions.set(session.sessionId, session)
    }
    for (const session of sessions.values()) if (session.parentSessionId) {
      const parent = sessions.get(session.parentSessionId)
      if (!parent || parent.parentSessionId || parent.subjectId !== session.subjectId
        || parent.subject.identitySource !== session.subject.identitySource)
        return error('replica_session_invalid')
    }
    return sessions
  }

  private validateReplicaRisk(binding: InstanceBinding, observed: RiskFact[], sessions: Map<string, SessionBinding>) {
    const subjects = new Set([...sessions.values()].map(session => session.subjectId))
    const factIds = new Set<string>()
    for (const fact of observed) {
      if (!validRiskFact(fact) || factIds.has(fact.id) || fact.scope.workspaceId !== binding.workspaceId || fact.scope.agentId !== binding.agentId
        || fact.scope.instanceId !== binding.instanceId || fact.scope.runtimeGeneration !== binding.runtimeGeneration
        || !fact.scope.subjectId || !subjects.has(fact.scope.subjectId)
        || (fact.scope.sessionId && sessions.get(fact.scope.sessionId)?.subjectId !== fact.scope.subjectId)) return error('replica_risk_scope_invalid')
      const previous = this.state.riskFacts[fact.id]
      if (previous && previous.version === fact.version && riskMeaning(previous) !== riskMeaning(fact)) return error('risk_fact_version_conflict')
      factIds.add(fact.id)
    }
  }

  private validateReplicaEvents(binding: InstanceBinding, observed: ControlEvent[], sessions: Map<string, SessionBinding>) {
    const eventIds = new Set<string>()
    for (const event of observed) {
      if (!event.id || eventIds.has(event.id) || !event.sessionId || !sessions.has(event.sessionId) || event.subjectId !== sessions.get(event.sessionId)!.subjectId
        || !['allowed', 'denied', 'completed', 'cancelled', 'unknown', 'applied'].includes(event.outcome)
        || !Number.isSafeInteger(event.restrictionVersion)
        || (event.sourceDigest !== undefined && event.sourceDigest !== binding.sourceDigest)
        || !validEventScope(event, binding)
        || !validEventAuthorization(event.authorization)) return error('replica_event_invalid')
      eventIds.add(event.id)
    }
  }

  importReplicaState(binding: InstanceBinding, observation: ReplicaObservation): void {
    const sessions = this.validateReplicaState(binding, observation)
    let changed = false
    for (const session of sessions.values()) {
      const previous = this.state.sessions[session.sessionId]
      const { observedAt: _received, ...incoming } = session
      const { observedAt: _stored, ...stored } = previous ?? {}
      if (previous?.identity && Date.parse(previous.identity.evidence.verifiedAt) > Date.parse(incoming.identity!.evidence.verifiedAt)) incoming.identity = previous.identity
      this.replicaObservedAt.set(session.sessionId, iso())
      if (!isDeepStrictEqual(incoming, stored)) {
        this.state.sessions[session.sessionId] = { ...structuredClone(incoming), observedAt: iso() } as SessionBinding
        changed = true
      }
    }
    for (const fact of observation.riskFacts) this.updateRisk(fact)
    const eventIds = new Set(this.state.events.map(event => event.id))
    const newEvents = observation.events.filter(event => !eventIds.has(event.id))
    if (newEvents.length) { this.state.events = [...this.state.events, ...structuredClone(newEvents)].slice(-1000); changed = true }
    if (changed) this.persist()
  }
  requireSnapshot(instanceId: string): void { this.requiredSnapshots.add(instanceId) }
  currentRestrictionVersion(): number { return this.state.restrictionVersion }
  hasAcknowledgedSnapshot(instanceId: string): boolean {
    const ack = this.acknowledgements.get(instanceId)
    return !!ack && ack.restrictionVersion === this.state.restrictionVersion && Date.now() - Date.parse(ack.at) < 2000
  }
  hasCurrentSnapshot(instanceId: string, version: number): boolean {
    const lease = this.leases.get(instanceId)
    return !!lease && Number.isSafeInteger(version) && lease.snapshot.restrictionVersion >= version
      && performance.now() - lease.receivedAt < lease.snapshot.leaseMs
  }
  recordSynchronization(binding: InstanceBinding, lastError?: string): void {
    const previous = this.synchronizations.get(binding.instanceId)
    this.synchronizations.set(binding.instanceId, { lastSuccessAt: lastError ? previous?.lastSuccessAt : iso(), lastAttemptAt: iso(), ...(lastError ? { lastError } : {}) })
  }
  issueSnapshot(instanceId: string): ControlSnapshot {
    const binding = this.state.instances[instanceId]
    if (!binding) return error('instance_unregistered')
    const snapshot: ControlSnapshot = { instanceId, runtimeGeneration: binding.runtimeGeneration, restrictionVersion: this.state.restrictionVersion,
      leaseId: randomUUID(), leaseMs: 2000, issuedAt: iso(), riskFacts: Object.values(this.state.riskFacts), restrictions: Object.values(this.state.restrictions),
      agentStatus: this.agentStatus(instanceId) }
    this.issued.set(snapshot.leaseId, snapshot)
    for (const [id, value] of this.issued) if (Date.now() - Date.parse(value.issuedAt) > 10000) this.issued.delete(id)
    return structuredClone(snapshot)
  }
  acceptSnapshot(snapshot: ControlSnapshot): boolean {
    const binding = this.state.instances[snapshot.instanceId]
    if (!binding || binding.runtimeGeneration !== snapshot.runtimeGeneration || !Number.isSafeInteger(snapshot.restrictionVersion)
      || snapshot.restrictionVersion < this.state.restrictionVersion || snapshot.leaseMs <= 0 || snapshot.leaseMs > 2000
      || !future(new Date(Date.parse(snapshot.issuedAt) + snapshot.leaseMs).toISOString())) return false
    const incoming = Object.fromEntries(snapshot.riskFacts.map(value => [value.id, structuredClone(value)]))
    for (const local of Object.values(this.state.localRiskFacts)) {
      const known = incoming[local.id]
      if (known?.version === local.version && riskMeaning(known) !== riskMeaning(local)) return false
    }
    this.state.restrictionVersion = snapshot.restrictionVersion
    this.state.riskFacts = incoming
    for (const local of Object.values(this.state.localRiskFacts)) {
      const known = incoming[local.id]
      if (known && known.version >= local.version && Date.parse(known.expiresAt) >= Date.parse(local.expiresAt)) delete this.state.localRiskFacts[local.id]
      else if (known && known.version > local.version) delete this.state.localRiskFacts[local.id]
    }
    this.state.restrictions = Object.fromEntries(snapshot.restrictions.map(value => [value.id, structuredClone(value)]))
    this.leases.set(snapshot.instanceId, { snapshot: structuredClone(snapshot),
      receivedAt: performance.now() - Math.max(0, Date.now() - Date.parse(snapshot.issuedAt)) })
    this.persist(); this.cancelRestricted()
    return true
  }
  acknowledge(instanceId: string, restrictionVersion: number, leaseId: string): boolean {
    const snapshot = this.issued.get(leaseId)
    if (!snapshot || snapshot.instanceId !== instanceId || snapshot.restrictionVersion !== restrictionVersion
      || restrictionVersion !== this.state.restrictionVersion || Date.now() - Date.parse(snapshot.issuedAt) >= 2000) return false
    this.acknowledgements.set(instanceId, { restrictionVersion, leaseId, at: iso() })
    return true
  }

}
