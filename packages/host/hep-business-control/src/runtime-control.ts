import { httpProviderIds, type ControlAdapters, type ControlAdapterResolver } from '../contracts/provider-adapter.ts'
import type { ProviderCheck, ProviderCheckResult } from '@harness-engineering-platform/hep-business-control/runtime-transport'
import { AsyncLocalStorage } from 'node:async_hooks'
import { createHash, randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { isDeepStrictEqual } from 'node:util'
import { dirname, join, resolve } from 'node:path'
import { performance } from 'node:perf_hooks'
import { projectBusinessAccess, type RecoverGatewayInstances } from '@harness-engineering-platform/hep-business-control/runtime-address'
import type {
  AccessDecision, AccessRequest, AgentAuthenticationEvidence, AgentInstanceStatus, AuthenticatedIdentity, AuthenticationInput, BusinessAccessConfig, BusinessContext,
  BusinessOperation, ControlEvent, ControlScope, InstanceBinding, OperationKind,
  ResourceRef, Restriction, RiskFact, SessionBinding, SessionTrustFact, ToolPolicyEffect, ToolPolicyWhen, AuthorizationReceipt, BusinessProviderKind, InstanceProviderBindings,
} from '../contracts/contract.ts'
import { isPermissionAuditEvent, isUnrestrictedBusinessAccess, retiredLocalRiskFact, validAgentToolPolicies,
  controlProviderSelection, controlProviderSource, controlIdentityIssuer, type ProviderConfig } from '../contracts/contract.ts'
import { BusinessControlError } from '@harness-engineering-platform/hep-business-control/runtime-error'
import { runtimeHttpAdapters } from '../contracts/provider-factories.ts'
import { businessAuthorityStore, postgresControlModes, programRoot, readBusinessAuthorityProjection,
  resolveBusinessSecretFile, workspaceLocalPath, workspaceStateDirectory, writePlatformServiceRecord, type BusinessAuthoritySnapshot } from '../contracts/runtime-control-state.ts'

import { digest, error, future, iso, matches, noSignal, type State } from './runtime-control-helpers.ts'
import { agentChannelStatus, applyInstanceProviders, gatewayRegistration, kinds, matchesOperationTarget, reportInspectionInput, riskMeaning, trustedUserMatches,
  validRiskFact, riskDenial, inspectionAction, type GatewayRegistration } from './runtime-control-policy.ts'
import { matchesReplicaEventBinding, RuntimeControlReplica } from './runtime-control-replica.ts'
import { RuntimeControlExecution } from './runtime-control-execution.ts'
import { checkRuntimeProvider } from './runtime-control-provider-checks.ts'

export { matchesOperationTarget } from './runtime-control-policy.ts'

export { BusinessControlError } from '@harness-engineering-platform/hep-business-control/runtime-error'

export function sharedInstanceIdentity(binding: Pick<InstanceBinding, 'workspaceId' | 'agentId' | 'instanceId'>): AuthenticatedIdentity {
  const id = `shared-${createHash('sha256').update(JSON.stringify([binding.workspaceId, binding.agentId, binding.instanceId])).digest('base64url')}`
  const expiresAt = new Date(Date.now() + 7 * 86400_000).toISOString()
  return { subject: { id, kind: 'human', identitySource: 'gateway-shared' },
    evidence: { issuer: 'gateway-shared', externalSubject: id, method: 'none', verifiedAt: new Date().toISOString(), expiresAt }, expiresAt }
}

interface Shared {
  contexts: AsyncLocalStorage<BusinessContext>; services: Map<string, BusinessControl>; managers: WeakSet<BusinessContext>
  signedRuntimeSessions: AsyncLocalStorage<boolean>
  signedReadDispatch: AsyncLocalStorage<() => Promise<void>>
  stateRoots: Map<string, string>
}
const symbol = Symbol.for('harness.platform.business-control.v1')
const globals = globalThis as typeof globalThis & { [symbol]?: Shared }
const shared = globals[symbol] ??= { contexts: new AsyncLocalStorage<BusinessContext>(), services: new Map(), managers: new WeakSet(),
  signedRuntimeSessions: new AsyncLocalStorage<boolean>(), signedReadDispatch: new AsyncLocalStorage<() => Promise<void>>(), stateRoots: new Map() }
shared.signedRuntimeSessions ??= new AsyncLocalStorage<boolean>()
shared.signedReadDispatch ??= new AsyncLocalStorage<() => Promise<void>>()
export function currentBusinessContext(): BusinessContext | undefined { return shared.contexts.getStore() }
export function withBusinessContext<T>(context: BusinessContext, fn: () => T): T { return shared.contexts.run(context, fn) }

export function currentSignedReadGuard() { return shared.signedReadDispatch.getStore() }

export function withSignedReadDispatch<T>(assertCurrent: () => Promise<void>, dispatch: () => Promise<T>) {
  return shared.signedReadDispatch.run(assertCurrent, dispatch)
}

export function managementDispatch<T>(assetRoot: string, dispatch: () => Promise<T>): Promise<T> {
  const control = getBusinessControl(assetRoot)
  return currentBusinessContext() ? dispatch() : withBusinessContext(control.managementContext(), dispatch)
}
export function withSignedRuntimeSession<T>(fn: () => T): T { return shared.signedRuntimeSessions.run(true, fn) }
export function getBusinessControl(assetRoot: string, stateRoot?: string, recover?: RecoverGatewayInstances): BusinessControl {
  const root = resolve(assetRoot), selectedStateRoot = stateRoot ?? shared.stateRoots.get(root)
  if (selectedStateRoot && recover) return error('control_state_root_conflict', 503)
  const key = JSON.stringify([root, resolve(selectedStateRoot ?? workspaceLocalPath(root, 'business-control'))])
  let value = shared.services.get(key)
  if (!value) { value = new BusinessControl(root, selectedStateRoot); shared.services.set(key, value) }
  if (value.usesIsolatedState() !== Boolean(selectedStateRoot)) return error('control_state_root_conflict', 503)
  if (recover) value.setGatewayInstanceRecovery(recover)
  return value
}
export function configureBusinessControlStateRoot(assetRoot: string, stateRoot: string): BusinessControl {
  const root = resolve(assetRoot), selected = resolve(stateRoot)
  if ([...shared.services].some(([key, service]) => {
    const [existingRoot, existingState] = JSON.parse(key)
    return existingRoot === root && (existingState !== selected || !service.usesIsolatedState())
  })) {
    return error('control_state_root_conflict', 503)
  }
  const previous = shared.stateRoots.get(root)
  if (previous && previous !== selected) return error('control_state_root_conflict', 503)
  shared.stateRoots.set(root, selected)
  return getBusinessControl(root)
}
export class BusinessControl extends RuntimeControlReplica {
  protected state: State
  private path: string
  private agentAuthentications = new Map<string, { evidence: AgentAuthenticationEvidence; receivedAt: number }>()
  private available = true
  private observedManagedGateway = false
  private runtimeRegistration?: GatewayRegistration
  protected readonly postgresAuthority: boolean
  private readonly postgresInstanceRegistry: boolean
  private readonly isolatedState: boolean
  private authorityReady = false
  private authorityVersion = -1
  private readonly persistedSessions = new Map<string, string>()

  private gatewayInstanceRecovery?: { recover: RecoverGatewayInstances; scoped: boolean }
  private usedScopedGatewayInstanceRecovery = false
  setGatewayInstanceRecovery(recover: RecoverGatewayInstances): void {
    if (this.isolatedState) return error('control_state_root_conflict', 503)
    if (this.gatewayInstanceRecovery && this.gatewayInstanceRecovery.recover !== recover) {
      throw new Error('当前工作区已绑定业务实例目录')
    }
    this.gatewayInstanceRecovery ??= { recover, scoped: false }
  }
  attachGatewayInstanceRecovery(recover: RecoverGatewayInstances): () => void {
    if (this.gatewayInstanceRecovery?.scoped) throw new Error('当前工作区已绑定业务实例目录')
    this.setGatewayInstanceRecovery(recover)
    const attachment = { recover, scoped: true }
    this.gatewayInstanceRecovery = attachment
    this.usedScopedGatewayInstanceRecovery = true
    return () => { if (this.gatewayInstanceRecovery === attachment) this.gatewayInstanceRecovery = undefined }
  }
  projectConfig(value: BusinessAccessConfig): BusinessAccessConfig {
    const requireDirectory = this.postgresInstanceRegistry || this.usedScopedGatewayInstanceRecovery
    const recover = this.gatewayInstanceRecovery?.recover ?? (requireDirectory ? () => [] : undefined)
    return projectBusinessAccess(this.assetRoot, value, { recoverGatewayInstances: recover })
  }

  private runtimeProviders?: ControlAdapterResolver
  attachRuntimeProviders(providers: ControlAdapterResolver) {
    if (this.runtimeProviders) throw new Error('业务运行时控制连接已装载')
    this.runtimeProviders = providers
    return () => { if (this.runtimeProviders === providers) this.runtimeProviders = undefined }
  }
  private hostProviders?: ControlAdapterResolver
  private hostedProviders = false
  attachProviders(registry: ControlAdapterResolver) {
    if (this.hostProviders && this.hostProviders !== registry) throw new Error('当前工作区已绑定控制提供方目录')
    this.hostedProviders = true
    this.hostProviders = registry
    return () => { if (this.hostProviders === registry) this.hostProviders = undefined }
  }
  private provider<K extends BusinessProviderKind>(kind: K, config: ProviderConfig): ControlAdapters[K] {
    if (this.hostProviders) {
      try { return this.hostProviders.resolve(kind, config) }
      catch { return error('provider_unavailable', 503, '当前绑定的控制提供方不可用') }
    }
    if (this.hostedProviders) return error('provider_unavailable', 503, '业务控制提供方目录已卸载')
    const { id } = controlProviderSelection(config, kind)
    if (this.runtimeProviders && id) return this.runtimeProviders.resolve(kind, config)
    if (id && id !== httpProviderIds[kind]
      || config.implementationVersion && config.implementationVersion !== '1.0.0') throw new Error('当前运行形态未装载所选控制提供方版本')
    return runtimeHttpAdapters[kind](config)
  }
  private readonly execution = new RuntimeControlExecution(this, {
    operationRule: (context, operation, checkRisk) => this.operationRule(context, operation, checkRisk),
    effectiveRiskFacts: () => this.effectiveRiskFacts(),
    authorizationRiskFacts: (context, operation) => this.authorizationRiskFacts(context, operation),
    toolPolicyDecision: (context, operation, fact) => this.toolPolicyDecision(context, operation, fact),
    record: (...args) => this.record(...args),
    accessAuthorization: config => this.provider('accessAuthorization', config),
  })

  constructor(readonly assetRoot: string, stateRoot?: string) {
    super()
    const postgres = stateRoot ? undefined : postgresControlModes(programRoot())
    this.postgresAuthority = postgres?.businessControl ?? false
    this.postgresInstanceRegistry = postgres?.instanceRegistry ?? false
    this.isolatedState = Boolean(stateRoot)
    this.path = this.postgresAuthority ? workspaceLocalPath(assetRoot, 'platform-service', 'business-control.observations.json')
      : join(stateRoot ?? workspaceLocalPath(assetRoot, 'business-control'), 'state.json')
    this.state = existsSync(this.path) ? JSON.parse(readFileSync(this.path, 'utf8')) : {
      schemaVersion: 1, restrictionVersion: 0, instances: {}, sessions: {}, resources: {}, riskFacts: {}, localRiskFacts: {}, restrictions: {}, events: [],
    }
    if (this.state.schemaVersion !== 1 || !Number.isSafeInteger(this.state.restrictionVersion)
      || this.state.restrictionVersion < 0 || !this.state.sessions || !this.state.instances
      || !this.state.resources || !this.state.riskFacts || !this.state.restrictions || !Array.isArray(this.state.events)
      || (this.state.pendingPermissionAudit !== undefined
        && (!Array.isArray(this.state.pendingPermissionAudit) || this.state.pendingPermissionAudit.some(id => typeof id !== 'string')))) {
      throw new BusinessControlError('control_state_invalid', '业务控制状态无效', 503)
    }
    this.state.localRiskFacts ??= {}
    if (this.postgresAuthority) {
      const projection = readBusinessAuthorityProjection(assetRoot)
      if (projection) this.applyAuthoritySnapshot(projection)
    }
    this.observedManagedGateway = this.config().gateway !== undefined
  }
  private applyAuthoritySnapshot(value: BusinessAuthoritySnapshot, loadSessions = true) {
    if (value.restrictionVersion < this.authorityVersion) return
    const restrictions = Object.fromEntries(value.restrictions.map(row => [row.id, row]))
    const changed = !isDeepStrictEqual(this.state.restrictions, restrictions)
    this.state.restrictions = restrictions
    this.state.restrictionVersion = Math.max(this.state.restrictionVersion + (changed ? 1 : 0), value.restrictionVersion)
    if (loadSessions) this.state.sessions = Object.fromEntries(value.sessions.map(row => [row.sessionId, row]))
    this.authorityReady = true
    this.authorityVersion = value.restrictionVersion
    if (changed) this.cancelRestricted()
  }
  async refreshAuthority(loadSessions = true): Promise<void> {
    if (!this.postgresAuthority) return
    try {
      const { store, url } = await businessAuthorityStore()
      const snapshot = await store.loadBusinessAuthority(this.assetRoot, url, true)
      this.applyAuthoritySnapshot(snapshot, loadSessions || !this.authorityReady)
    } catch {
      return error('postgres_unavailable', 503)
    }
  }
  async persistObservedSessions(binding: InstanceBinding): Promise<void> {
    if (!this.postgresAuthority) return
    const sessions = Object.values(this.state.sessions).filter(row => row.instanceId === binding.instanceId
      && row.runtimeGeneration === binding.runtimeGeneration)
    const version = digest([binding.runtimeGeneration, sessions])
    if (this.persistedSessions.get(binding.instanceId) === version) return
    const { store, url } = await businessAuthorityStore()
    await store.persistBusinessSessions(this.assetRoot, url, binding, sessions)
    await this.refreshAuthority(false)
    this.persistedSessions.set(binding.instanceId, version)
  }
  async commitRestriction(input: Omit<Restriction, 'id'> & { id?: string }, prior?: Restriction): Promise<void> {
    if (!this.postgresAuthority) { this.updateRestriction(input); return }
    if (!this.authorityReady) return error('postgres_unavailable', 503)
    const value = { ...input, id: input.id ?? randomUUID() }
    if (!value.scope.workspaceId || !value.scope.agentId || !Array.isArray(value.deniedActions)) return error('restriction_invalid')
    try {
      const { store, url } = await businessAuthorityStore()
      const version = await store.persistBusinessRestriction(this.assetRoot, url, value, prior)
      this.state.restrictions[value.id] = structuredClone(value)
      this.state.restrictionVersion = Math.max(this.state.restrictionVersion + 1, version)
      this.authorityVersion = Math.max(this.authorityVersion, version)
      this.cancelRestricted()
      await this.refreshAuthority(false)
    } catch {
      return error('postgres_unavailable', 503)
    }
  }
  config(binding?: Pick<ControlScope, 'agentId' | 'instanceId'>): BusinessAccessConfig {
    const path = join(this.assetRoot, 'config', 'business-access.json')
    if (!existsSync(path)) return { schemaVersion: 1, enabled: false, agents: [] }
    let value: BusinessAccessConfig
    try { value = this.projectConfig(JSON.parse(readFileSync(path, 'utf8'))) } catch { return error('control_config_invalid', 503) }
    const contextBinding = currentBusinessContext()?.scope
    const selectedBinding = binding ?? this.runtimeRegistration ?? (contextBinding?.agentId && contextBinding.instanceId ? { agentId: contextBinding.agentId, instanceId: contextBinding.instanceId } : undefined)
    if (value.gateway && this.runtimeRegistration) {
      const gateway = value.gateway as { instances?: GatewayRegistration[] }
      const prior = gatewayRegistration(value, this.runtimeRegistration.agentId, this.runtimeRegistration.instanceId)
      gateway.instances = [{ ...prior, ...this.runtimeRegistration }, ...(gateway.instances ?? [])
        .filter(row => row.instanceId !== this.runtimeRegistration!.instanceId)]
    }
    value = applyInstanceProviders(value, selectedBinding)
    if (value.schemaVersion !== 1 || typeof value.enabled !== 'boolean' || !Array.isArray(value.agents)
      || value.agents.some(rule => !rule.agentId || typeof rule.enabled !== 'boolean' || !Array.isArray(rule.subjects) || !Array.isArray(rule.actions)
        || (rule.agentAuthentication !== undefined && (!rule.agentAuthentication || rule.agentAuthentication.method !== 'hmac-sha256' || typeof rule.agentAuthentication.enabled !== 'boolean'))
        || (rule.agentTrust !== undefined && (!rule.agentTrust || typeof rule.agentTrust.enabled !== 'boolean'))
        || (rule.toolPolicies !== undefined && !validAgentToolPolicies(rule.toolPolicies)))
      || (value.operations && (!Array.isArray(value.operations) || value.operations.some(rule =>
        !rule.serverId || !rule.operationId || !kinds.includes(rule.kind) || !rule.target || !rule.method)))) {
      return error('control_config_invalid', 503)
    }
    const gateway = value.gateway as { sharedSecretFile?: string } | undefined
    if (typeof gateway?.sharedSecretFile === 'string') {
      gateway.sharedSecretFile = resolveBusinessSecretFile(this.assetRoot, gateway.sharedSecretFile)
    }
    return value
  }
  setRuntimeRegistration(binding: InstanceBinding, modes: { accessMode: 'anonymous' | 'authenticated'; identityMode: 'development' | 'published'; providerBindings?: InstanceProviderBindings }): void {
    if (!['anonymous', 'authenticated'].includes(modes.accessMode) || !['development', 'published'].includes(modes.identityMode)) {
      return error('runtime_registration_invalid', 503)
    }
    this.runtimeRegistration = { agentId: binding.agentId, instanceId: binding.instanceId, sourceDigest: binding.sourceDigest, ...structuredClone(modes) }
  }
  enabled(): boolean { return this.config().enabled }
  stateDirectory(): string { return dirname(this.path) }
  reportIndexPath(): string {
    return join(this.stateDirectory(), this.postgresAuthority ? 'business-control.reports.json' : 'reports.json')
  }
  writeReportIndex(value: unknown): void { this.persistFile(this.reportIndexPath(), value) }
  usesIsolatedState(): boolean { return this.isolatedState }
  recordAgentAuthentication(binding: InstanceBinding): void {
    const registered = this.state.instances[binding.instanceId]
    if (!registered || Object.entries(binding).some(([key, value]) => registered[key as keyof InstanceBinding] !== value)) return error('agent_authentication_binding_invalid')
    if (this.isUnrestrictedInstance(binding)) {
      this.agentAuthentications.delete(binding.instanceId)
      return
    }
    this.agentAuthentications.set(binding.instanceId, { receivedAt: performance.now(), evidence: {
      method: 'hmac-sha256', binding: { ...binding }, verifiedAt: iso(), expiresAt: new Date(Date.now() + 2000).toISOString(), source: 'signed-control-assertion',
    } })
  }
  agentStatus(instanceId: string): AgentInstanceStatus {
    const config = this.config()
    if (config.gateway) this.observedManagedGateway = true
    return agentChannelStatus(instanceId, config, this.state.instances[instanceId], this.state.restrictionVersion,
      this.observedManagedGateway, { replica: this.requiredSnapshots.has(instanceId), lease: this.leases.get(instanceId),
        authenticated: this.agentAuthentications.get(instanceId), acknowledgement: this.acknowledgements.get(instanceId) })
  }
  agentStatuses(): AgentInstanceStatus[] { return Object.keys(this.state.instances).map(id => this.agentStatus(id)) }
  sessionTrustFacts(): SessionTrustFact[] {
    return Object.values(this.state.sessions).map(session => ({ sessionId: session.sessionId, subjectId: session.subjectId,
      agentId: session.agentId, instanceId: session.instanceId, identitySource: session.subject.identitySource,
      verifiedAt: session.identity?.evidence.verifiedAt, expiresAt: session.identity?.expiresAt,
      credentialExpiresAt: session.identity?.evidence.expiresAt, observedAt: this.replicaObservedAt.get(session.sessionId) ?? session.observedAt ?? session.createdAt,
      state: session.identity && future(session.identity.expiresAt) && future(session.identity.evidence.expiresAt) ? 'evidence-held' : 'expired' }))
  }
  private persistFile(path: string, value: unknown): void {
    if (this.postgresAuthority) {
      workspaceStateDirectory(this.assetRoot, 'platform-service')
      writePlatformServiceRecord(this.assetRoot, path, value)
      return
    }
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
    const temporary = `${path}.${process.pid}.${randomUUID()}.tmp`
    writeFileSync(temporary, JSON.stringify(value, null, 2) + '\n', { mode: 0o600 })
    renameSync(temporary, path)
  }
  protected persist(): void {
    this.persistFile(this.path, this.postgresAuthority ? { ...this.state, sessions: {}, restrictions: {} } : this.state)
  }
  private record(action: string, outcome: ControlEvent['outcome'], context?: BusinessContext, operationId?: string, reason?: string, authorization?: AuthorizationReceipt): void {
    const event: ControlEvent = { id: randomUUID(), at: iso(), requestId: context?.requestId,
      subjectId: context?.subject.id, sessionId: context?.scope.sessionId, operationId, action,
      restrictionVersion: this.state.restrictionVersion, outcome, reason,
      ...(context ? { scope: { ...context.scope }, sourceDigest: context.sourceDigest } : {}),
      ...(authorization ? { authorization: { ...authorization } } : {}) }
    const instanceId = event.scope?.instanceId
    const binding = instanceId && this.state.instances[instanceId]
    if (binding && event.sessionId && this.requiredSnapshots.has(binding.instanceId)
      && isPermissionAuditEvent(event) && matchesReplicaEventBinding(event, binding)) {
      this.initializePermissionAudit(binding).push(event.id)
    }
    this.state.events.push(event)
    this.trimLocalEvents()
    this.persist()
  }
  managementContext(): BusinessContext {
    const value: BusinessContext = { requestId: randomUUID(), subject: { id: 'platform-management', kind: 'service', identitySource: 'platform' },
      scope: { workspaceId: this.assetRoot, agentId: 'platform-management' }, sourceDigest: 'platform-management' }
    shared.managers.add(value)
    return value
  }
  isManagement(context?: BusinessContext): boolean { return !!context && shared.managers.has(context) }
  authenticationRevision(binding?: Pick<InstanceBinding, 'agentId' | 'instanceId'>): string {
    const { authentication, identityTrust } = this.config(binding)
    return digest([authentication, identityTrust])
  }
  async authenticate(input: AuthenticationInput, signal = noSignal(), binding?: Pick<InstanceBinding, 'agentId' | 'instanceId'>, expectedRevision?: string): Promise<AuthenticatedIdentity> {
    const config = this.config(binding)
    if (expectedRevision && expectedRevision !== digest([config.authentication, config.identityTrust])) return error('authentication_session_changed', 401)
    if (!config.enabled || !config.authentication || !config.identityTrust) return error('authentication_unavailable', 503)
    const authenticated = await this.provider('authentication', config.authentication).authenticate(input, signal)
    if (authenticated.kind !== 'authenticated') return error(authenticated.reason, authenticated.kind === 'unavailable' ? 503 : 401)
    const { evidence } = authenticated
    if (evidence.issuer !== controlIdentityIssuer(config.authentication)) return error('identity_source_changed', 401)
    const trust = await this.provider('identityTrust', config.identityTrust).resolve(evidence, signal)
    if (trust.kind !== 'trusted') return error(trust.reason, trust.kind === 'unknown' ? 503 : 401)
    if (!trustedUserMatches(evidence, trust)) return error('identity_invalid', 401)
    const expiresAt = Date.parse(trust.expiresAt) <= Date.parse(evidence.expiresAt) ? trust.expiresAt : evidence.expiresAt
    return { subject: trust.subject, evidence, expiresAt }
  }
  registerInstance(binding: InstanceBinding): void {
    if (Object.values(binding).some(value => typeof value !== 'string' || !value)) return error('instance_binding_invalid')
    const old = this.state.instances[binding.instanceId]
    let sessionsChanged = false
    if (old && old.workspaceId === binding.workspaceId && old.agentId === binding.agentId) {
      for (const session of Object.values(this.state.sessions)) {
        if (session.instanceId !== binding.instanceId || session.workspaceId !== binding.workspaceId || session.agentId !== binding.agentId
          || session.runtimeGeneration === binding.runtimeGeneration && session.sourceDigest === binding.sourceDigest) continue
        session.runtimeGeneration = binding.runtimeGeneration
        session.sourceDigest = binding.sourceDigest
        sessionsChanged = true
      }
    }
    if (JSON.stringify(old) === JSON.stringify(binding)) {
      if (sessionsChanged) this.persist()
      return
    }
    this.state.instances[binding.instanceId] = { ...binding }
    this.agentAuthentications.delete(binding.instanceId); this.acknowledgements.delete(binding.instanceId)
    this.synchronizations.delete(binding.instanceId)
    this.replicaTransfers.delete(binding.instanceId); this.completedReplicaTransfers.delete(binding.instanceId)
    this.persist()
  }
  registeredInstance(instanceId: string): InstanceBinding | undefined {
    const value = this.state.instances[instanceId]
    return value && { ...value }
  }
  createContext(identity: AuthenticatedIdentity, binding: InstanceBinding & { sessionId?: string; requestId?: string }): BusinessContext {
    const context: BusinessContext = { requestId: binding.requestId ?? randomUUID(), subject: { ...identity.subject },
      scope: { workspaceId: binding.workspaceId, agentId: binding.agentId, subjectId: identity.subject.id,
        instanceId: binding.instanceId, runtimeGeneration: binding.runtimeGeneration, ...(binding.sessionId ? { sessionId: binding.sessionId } : {}) },
      sourceDigest: binding.sourceDigest, identity: { evidence: { ...identity.evidence }, expiresAt: identity.expiresAt } }
    return this.acceptContext(context)
  }
  isSharedContext(context: BusinessContext): boolean {
    const evidence = context.identity?.evidence
    const shared = context.subject.identitySource === 'gateway-shared' && evidence?.issuer === 'gateway-shared'
      && evidence.method === 'none' && context.subject.id === sharedInstanceIdentity(context.scope as InstanceBinding).subject.id
    const legacy = context.subject.identitySource === 'gateway-anonymous' && evidence?.issuer === 'gateway-anonymous'
      && evidence.method === 'anonymous' && /^visitor-[A-Za-z0-9_-]{32,}$/.test(context.subject.id)
    if (context.subject.kind !== 'human' || (!shared && !legacy) || evidence?.externalSubject !== context.subject.id) return false
    const registered = gatewayRegistration(this.config(), context.scope.agentId, context.scope.instanceId)
    return registered?.accessMode === 'anonymous'
  }
  isDevelopmentContext(context: BusinessContext): boolean {
    return this.isDevelopmentInstance(context.scope)
  }
  isDevelopmentInstance(binding: { agentId?: string; instanceId?: string }): boolean {
    const registered = gatewayRegistration(this.config(), binding.agentId, binding.instanceId)
    if (registered?.identityMode !== undefined && !['development', 'published'].includes(registered.identityMode)) return error('identity_mode_invalid')
    return registered?.identityMode === 'development'
  }
  isAnonymousInstance(binding: { agentId?: string; instanceId?: string }): boolean {
    return gatewayRegistration(this.config(), binding.agentId, binding.instanceId)?.accessMode === 'anonymous'
  }
  isUnrestrictedInstance(binding: { agentId?: string; instanceId?: string }): boolean {
    const registered = gatewayRegistration(this.config(), binding.agentId, binding.instanceId)
    return !!registered && isUnrestrictedBusinessAccess(registered)
  }
  isUnrestrictedContext(context: BusinessContext): boolean {
    return this.isUnrestrictedInstance(context.scope)
  }
  acceptContext(context: BusinessContext): BusinessContext {
    if (!context?.subject?.id || !context.scope || !context.requestId || !context.sourceDigest) return error('context_invalid')
    if (context.subject.kind !== 'human' || context.scope.subjectId !== context.subject.id) return error('context_invalid')
    const binding = this.state.instances[context.scope.instanceId ?? '']
    if (!binding || binding.workspaceId !== context.scope.workspaceId || binding.agentId !== context.scope.agentId
      || binding.runtimeGeneration !== context.scope.runtimeGeneration || binding.sourceDigest !== context.sourceDigest) return error('instance_binding_mismatch')
    if (!this.isAnonymousInstance(context.scope) && (!context.identity || context.identity.evidence.externalSubject !== context.subject.id
      || context.identity.evidence.issuer !== context.subject.identitySource || !future(context.identity.expiresAt)
      || !future(context.identity.evidence.expiresAt))) return error('identity_expired', 401)
    if (context.scope.sessionId && !shared.signedRuntimeSessions.getStore()) this.checkSession(context, context.scope.sessionId)
    return context
  }
  private checkSession(context: BusinessContext, sessionId: string): SessionBinding {
    const binding = this.state.sessions[sessionId]
    const shared = this.isSharedContext(context)
    if (!binding || binding.subject?.kind !== context.subject.kind
      || (!shared && (binding.subjectId !== context.subject.id || binding.subject.identitySource !== context.subject.identitySource))
      || binding.workspaceId !== context.scope.workspaceId || binding.agentId !== context.scope.agentId
      || binding.instanceId !== context.scope.instanceId || binding.runtimeGeneration !== context.scope.runtimeGeneration
      || binding.sourceDigest !== context.sourceDigest) return error('resource_unavailable')
    return binding
  }
  bindSession(context: BusinessContext, sessionId: string, parentSessionId?: string): BusinessContext {
    this.assert(context, 'session:create')
    if (!sessionId || typeof sessionId !== 'string') return error('session_invalid')
    if (parentSessionId !== undefined && (typeof parentSessionId !== 'string' || !parentSessionId || parentSessionId === sessionId)) return error('session_invalid')
    if (parentSessionId) {
      if (this.checkSession(context, parentSessionId).parentSessionId) return error('session_invalid')
      context = this.sessionContext(context, parentSessionId)
    }
    const previous = this.state.sessions[sessionId]
    if (previous) {
      this.checkSession(context, sessionId)
      if (previous.parentSessionId !== parentSessionId) return error('session_parent_mismatch')
    }
    else {
      const binding = this.state.instances[context.scope.instanceId!]!
      this.state.sessions[sessionId] = { ...binding, sessionId, subjectId: context.subject.id,
        subject: { ...context.subject }, identity: structuredClone(context.identity), createdAt: iso(), observedAt: iso(),
        ...(parentSessionId ? { parentSessionId } : {}) }
      this.persist()
    }
    return this.sessionContext(context, sessionId)
  }
  parentSessionId(context: BusinessContext, sessionId: string): string | undefined {
    return this.checkSession(context, sessionId).parentSessionId
  }
  sessionContext(context: BusinessContext, sessionId: string): BusinessContext {
    const binding = this.checkSession(context, sessionId)
    if (!this.isSharedContext(context) && context.identity && Date.parse(context.identity.evidence.verifiedAt) >= Date.parse(binding.identity?.evidence.verifiedAt ?? '1970-01-01')
      && digest(context.identity) !== digest(binding.identity)) {
      binding.identity = structuredClone(context.identity); binding.observedAt = iso(); this.persist()
    }
    return this.acceptContext({ ...context, scope: { ...context.scope, sessionId } })
  }
  contextForSession(sessionId: string): BusinessContext | undefined {
    const binding = this.state.sessions[sessionId]
    if (!binding) return undefined
    const identity = gatewayRegistration(this.config(), binding.agentId, binding.instanceId)?.accessMode === 'anonymous'
      ? sharedInstanceIdentity(binding) : binding.identity && { subject: binding.subject, ...structuredClone(binding.identity) }
    if (!identity) return undefined
    return this.acceptContext({ requestId: randomUUID(), subject: { ...identity.subject }, sourceDigest: binding.sourceDigest,
      identity: { evidence: identity.evidence, expiresAt: identity.expiresAt }, scope: { workspaceId: binding.workspaceId, agentId: binding.agentId,
        subjectId: identity.subject.id, instanceId: binding.instanceId, runtimeGeneration: binding.runtimeGeneration, sessionId } })
  }

  listSessions(context: BusinessContext): string[] {
    this.assert(context, 'session:read')
    return Object.keys(this.state.sessions).filter(id => { try { this.checkSession(context, id); return true } catch { return false } })
  }
  bindResource(context: BusinessContext, resource: ResourceRef): void {
    this.acceptContext(context)
    if (!context.scope.sessionId || !resource.kind || !resource.id) return error('resource_invalid')
    const key = JSON.stringify([resource.kind, resource.id]), old = this.state.resources[key]
    if (old) { this.checkResource(context, resource); return }
    this.state.resources[key] = { subjectId: context.subject.id, sessionId: context.scope.sessionId }
    this.persist()
  }
  private checkResource(context: BusinessContext, resource: ResourceRef): void {
    if (!resource.kind || !resource.id) return error('resource_invalid')
    if (resource.kind === 'session') { this.checkSession(context, resource.id); return }
    if (resource.kind === 'agent' && resource.id === context.scope.agentId) return
    if (resource.kind === 'instance' && resource.id === context.scope.instanceId) return
    if (resource.kind === 'operation') return
    const saved = this.state.resources[JSON.stringify([resource.kind, resource.id])]
    if (!saved || saved.sessionId !== context.scope.sessionId) return error('resource_unavailable')
    const session = this.checkSession(context, saved.sessionId)
    if (saved.subjectId !== context.subject.id && !(this.isSharedContext(context) && saved.subjectId === session.subjectId)) return error('resource_unavailable')
  }
  private effectiveRiskFacts(): RiskFact[] {
    const facts = new Map(Object.values(this.state.riskFacts).map(fact => [fact.id, fact]))
    for (const local of Object.values(this.state.localRiskFacts)) {
      const known = facts.get(local.id)
      if (!known || local.version > known.version || (local.version === known.version
        && riskMeaning(local) === riskMeaning(known) && Date.parse(local.expiresAt) > Date.parse(known.expiresAt))) facts.set(local.id, local)
    }
    return [...facts.values()]
  }
  assertControlAvailable(config: BusinessAccessConfig): void {
    if (this.postgresAuthority && !this.authorityReady) return error('postgres_unavailable', 503, '数据服务不可用，访问限制尚未恢复')
    if (!config.enabled) return error('business_disabled', 503)
    if (!this.available) return error('authorization_unavailable', 503)
  }
  private assertManagedIdentity(context: BusinessContext, config: BusinessAccessConfig) {
    this.assertControlAvailable(config)
    const anonymous = this.isSharedContext(context)
    if (!anonymous && (!config.authentication || !config.identityTrust || !context.identity)) return error('identity_unavailable', 503)
    if (!anonymous && context.identity!.evidence.issuer !== controlIdentityIssuer(config.authentication!)) return error('identity_source_changed', 401)
    this.acceptContext(context)
    if (!this.isDevelopmentContext(context)) this.checkLease(context)
    return anonymous
  }
  private assertManagedInstance(context: BusinessContext, config: BusinessAccessConfig, action: string, operation?: BusinessOperation) {
    const anonymous = this.assertManagedIdentity(context, config)
    if (config.gateway) this.observedManagedGateway = true
    if (this.observedManagedGateway && !config.gateway) return error('gateway_registration_unavailable', 503)
    const registered = gatewayRegistration(config, context.scope.agentId, context.scope.instanceId)
    if (config.gateway && !registered) return error('instance_not_registered', 403)
    const development = registered?.identityMode === 'development'
    const agent = config.agents.find(value => value.agentId === context.scope.agentId)
    if (!development && (!agent || agent.enabled === false)) return error('agent_closed')
    const agentStatus = this.agentStatus(context.scope.instanceId!)
    if (agentStatus.trust.status !== 'trusted') return error(agentStatus.trust.reason, 503)
    if (development) {
      if (!registered.sourceDigest || registered.sourceDigest !== context.sourceDigest) return error('agent_source_mismatch')
      return
    }
    this.assertPublishedPermission(config, context, action, agentStatus, agent!, registered, anonymous, operation)
  }
  private assertPublishedPermission(config: BusinessAccessConfig, context: BusinessContext, action: string, agentStatus: AgentInstanceStatus,
    agent: BusinessAccessConfig['agents'][number], registered: GatewayRegistration | undefined, anonymous: boolean, operation?: BusinessOperation) {
    const actionNames = action === 'resource' ? ['resource', 'read'] : [action]
    if (agentStatus.authentication.status !== 'verified') return error('agent_authentication_unknown', 503)
    const pinnedDigest = registered?.sourceDigest ?? agent.sourceDigest
    if ((!anonymous && !agent.subjects.includes(context.subject.id))
      || (pinnedDigest && pinnedDigest !== context.sourceDigest)) return error('agent_forbidden')
    if (!(operation && config.accessAuthorization && this.execution.executionAuthorization.getStore()?.external !== false && kinds.includes(action as OperationKind))
      && !agent.actions.includes('*') && !actionNames.some(value => agent.actions.includes(value))) return error('action_forbidden')
  }
  assertBase(context: BusinessContext, action: string, resources: readonly ResourceRef[] = [], operation?: BusinessOperation): AccessDecision & { kind: 'allow' } {
    const config = this.config(context.scope), policyVersion = digest(config)
    if (this.isManagement(context)) return { kind: 'allow', policyVersion, restrictionVersion: this.state.restrictionVersion }
    if (this.isAnonymousInstance(context.scope)) {
      this.acceptContext(context)
      const registered = gatewayRegistration(config, context.scope.agentId, context.scope.instanceId)!
      if (registered.sourceDigest && registered.sourceDigest !== context.sourceDigest) return error('agent_source_mismatch')
    } else this.assertManagedInstance(context, config, action, operation)
    resources.forEach(value => this.checkResource(context, value))
    return { kind: 'allow', policyVersion, restrictionVersion: this.state.restrictionVersion }
  }
  private assertCurrentOperationGrant(context: BusinessContext, operation?: BusinessOperation): void {
    const execution = this.execution.executionAuthorization.getStore()
    if (operation && execution?.pendingRiskAuthorization) return error('authorization_changed', 403, '正文风险评估已变化，需要重新取得本次访问决定')
    if (operation && execution?.grant && (!future(execution.grant.expiresAt) || execution.configVersion !== digest(this.config())
      || execution.operationDigest !== digest(operation) || execution.riskDigest !== digest(this.authorizationRiskFacts(context, operation)))) return error('authorization_changed', 403, '本次访问决定已经过期或操作依据已变化，请重新请求')
  }
  assert(context: BusinessContext, action: string, resources: readonly ResourceRef[] = [], args?: unknown, operation?: BusinessOperation): AccessDecision & { kind: 'allow' } {
    if (this.isUnrestrictedContext(context)) return this.assertBase(context, action, resources, operation)
    this.assertCurrentOperationGrant(context, operation)
    const decision = this.assertBase(context, action, resources, operation)
    if (this.isManagement(context)) return decision
    const config = this.config(context.scope), actionNames = action === 'resource' ? ['resource', 'read'] : [action]
    const serverId = operation?.serverId ?? context.scope.serverId
    this.assertRestrictions(context, actionNames, serverId)
    if (!config.riskAssessment) return decision
    if (this.effectiveRiskFacts().some(fact => this.riskDenies(fact, context, actionNames, serverId, args, operation))) return error('risk_restricted')
    return decision
  }
  assertRestrictions(context: BusinessContext, actionNames: readonly string[], serverId?: string): void {
    for (const restriction of Object.values(this.state.restrictions)) {
      if (restriction.active && matches(restriction.scope, context, serverId)
        && (restriction.deniedActions.includes('*') || actionNames.some(value => restriction.deniedActions.includes(value)))) return error('risk_restricted')
    }
  }
  private riskDenies(fact: RiskFact, context: BusinessContext, actionNames: string[], serverId?: string, args?: unknown, operation?: BusinessOperation) {
    return !retiredLocalRiskFact(fact) && matches(fact.scope, context, serverId)
      && (!fact.operationBinding || Boolean(operation && this.matchesRiskOperation(fact, operation, context)))
      && (!fact.contentDigest || args !== undefined && fact.contentDigest === digest(args)) && future(fact.expiresAt)
      && fact.signals.some(value => riskDenial(value, actionNames))
  }
  operationKind(serverId: string, operationId: string, fallback: OperationKind = 'write'): OperationKind {
    return this.config().operations?.find(value => value.serverId === serverId && value.operationId === operationId)?.kind ?? fallback
  }
  assertOperation(context: BusinessContext, operation: BusinessOperation): void {
    this.assert(context, operation.kind, operation.resources, operation.args, operation)
    this.operationRule(context, operation)
  }
  async readOwnedRun<T>(context: BusinessContext, runId: string, read: () => Promise<T>, signal: AbortSignal): Promise<T> {
    const resources = [{ kind: 'run', id: runId }]
    try {
      signal.throwIfAborted()
      await this.revalidateIdentity(context, signal)
      this.assert(context, 'agent:access', [{ kind: 'agent', id: context.scope.agentId }])
      this.assert(context, 'read', resources)
      const result = await withBusinessContext(context, read)
      await this.revalidateIdentity(context, signal)
      signal.throwIfAborted()
      this.assert(context, 'read', resources)
      this.record('read', 'completed', context, 'composition-result')
      return result
    } catch (error) {
      this.record('read', signal.aborted ? 'cancelled' : 'denied', context, 'composition-result')
      throw error
    }
  }
  private authorizationRiskFacts(context: BusinessContext, operation: BusinessOperation): RiskFact[] {
    if (!this.config(context.scope).riskAssessment) return []
    const contentDigest = this.execution.executionAuthorization.getStore()?.contentDigest ?? digest(operation.kind === 'publish' ? reportInspectionInput(operation.args) : operation.args ?? null)
    return this.effectiveRiskFacts().filter(fact => !retiredLocalRiskFact(fact) && future(fact.expiresAt)
      && (!fact.contentDigest || fact.contentDigest === contentDigest)
      && matches(fact.scope, context, operation.serverId) && this.matchesRiskOperation(fact, operation, context))
  }
  private matchesRiskOperation(fact: RiskFact, operation: BusinessOperation, context: BusinessContext): boolean {
    const binding = fact.operationBinding
    if (!binding) return true
    const input = operation.kind === 'publish' ? reportInspectionInput(operation.args) : operation.args
    const inputDigest = fact.contentDigest ? this.execution.executionAuthorization.getStore()?.contentDigest : digest(input ?? null)
    return fact.scope.workspaceId === context.scope.workspaceId && fact.scope.agentId === context.scope.agentId
      && fact.scope.subjectId === context.subject.id && fact.scope.instanceId === context.scope.instanceId
      && fact.scope.runtimeGeneration === context.scope.runtimeGeneration && fact.scope.sessionId === context.scope.sessionId
      && fact.scope.serverId === operation.serverId && binding.serverId === operation.serverId && binding.operationId === operation.operationId && binding.method === operation.method
      && binding.kind === operation.kind && binding.targetDigest === digest(operation.target) && binding.inputDigest === inputDigest
  }
  private operationRule(context: BusinessContext, operation: BusinessOperation, checkRisk = true): void {
    if (this.isUnrestrictedContext(context)) return
    const config = this.config(context.scope), rule = config.operations?.find(value => value.serverId === operation.serverId && value.operationId === operation.operationId)
    if (!rule) return error('operation_unregistered')
    if (rule.kind !== operation.kind || !matchesOperationTarget(rule.target, operation.target, rule.queryParameters) || rule.method.toUpperCase() !== operation.method.toUpperCase()
      || (rule.schemaDigest !== undefined && rule.schemaDigest !== operation.schemaDigest)) return error('operation_binding_changed')
    const agent = config.agents.find(value => value.agentId === context.scope.agentId)
    if (!(config.accessAuthorization && this.execution.executionAuthorization.getStore()?.external !== false)
      && agent?.serverIds && !agent.serverIds.includes(operation.serverId)) return error('server_forbidden')
    if (checkRisk && config.riskAssessment && this.effectiveRiskFacts().some(fact => !retiredLocalRiskFact(fact) && matches(fact.scope, context, operation.serverId) && future(fact.expiresAt) && (!fact.operationBinding || !fact.contentDigest || fact.contentDigest === (this.execution.executionAuthorization.getStore()?.contentDigest ?? digest(operation.kind === 'publish' ? reportInspectionInput(operation.args) : operation.args ?? null))) && this.matchesRiskOperation(fact, operation, context)
      && fact.signals.some(value => value.code === 'deny-operation' && value.value === operation.operationId))) return error('risk_restricted')
  }
  updateRisk(fact: RiskFact): boolean {
    if (!validRiskFact(fact)) return error('risk_fact_invalid')
    const facts = this.requiredSnapshots.size ? this.state.localRiskFacts : this.state.riskFacts
    const authoritative = this.requiredSnapshots.size ? this.state.riskFacts[fact.id] : undefined
    if (authoritative && authoritative.version > fact.version) return false
    if (authoritative?.version === fact.version && riskMeaning(authoritative) !== riskMeaning(fact)) return error('risk_fact_version_conflict')
    const previous = facts[fact.id]
    if (previous && fact.version < previous.version) return false
    if (previous && fact.version === previous.version) return this.refreshRiskFact(facts, previous, fact)
    facts[fact.id] = structuredClone(fact)
    if (!this.requiredSnapshots.size) this.state.restrictionVersion++
    this.persist(); this.cancelRestricted()
    return true
  }
  private refreshRiskFact(facts: Record<string, RiskFact>, previous: RiskFact, incoming: RiskFact): false {
    if (riskMeaning(previous) !== riskMeaning(incoming)) return error('risk_fact_version_conflict')
    const { observedAt: _previous, ...before } = previous
    const { observedAt, ...after } = incoming
    if (!isDeepStrictEqual(before, after)) { facts[incoming.id] = structuredClone(incoming); this.persist() }
    else previous.observedAt = observedAt
    return false
  }
  updateRestriction(input: Omit<Restriction, 'id'> & { id?: string }): Restriction {
    if (this.postgresAuthority) return error('coordinator_write_required', 503)
    if (this.requiredSnapshots.size) return error('coordinator_write_required')
    const value: Restriction = { ...input, id: input.id ?? randomUUID() }
    if (!value.scope.workspaceId || !value.scope.agentId || !Array.isArray(value.deniedActions)) return error('restriction_invalid')
    this.state.restrictions[value.id] = structuredClone(value)
    this.state.restrictionVersion++; this.persist(); this.cancelRestricted()
    return value
  }
  update(input: Omit<Restriction, 'id'> & { id?: string }): Restriction { return this.updateRestriction(input) }
  private toolPolicy(context: BusinessContext, operation: AccessRequest['operationBinding']) {
    const policy = this.config().agents.find(agent => agent.agentId === context.scope.agentId)?.toolPolicies?.find(item => item.serverId === operation?.serverId)
    return policy && operation ? { policy, rules: policy.rules.filter(rule => (!rule.operationIds || rule.operationIds.includes(operation.operationId))
      && (!rule.kinds || rule.kinds.includes(operation.kind))) } : undefined
  }
  private requestedToolConditions(context: BusinessContext, operation: NonNullable<AccessRequest['operationBinding']>): ToolPolicyWhen | undefined {
    const rules = this.toolPolicy(context, operation)?.rules ?? []
    const result: ToolPolicyWhen = {}
    for (const key of ['riskLevels', 'scenarioIds', 'operationTags'] as const) {
      const values = [...new Set(rules.flatMap(rule => rule.when[key] ?? []))]
      if (values.length) Object.assign(result, { [key]: values })
    }
    return Object.keys(result).length ? result : undefined
  }
  private toolPolicyDecision(context: BusinessContext, operation: BusinessOperation, fact?: RiskFact): { effect: ToolPolicyEffect; reason: string } {
    const config = this.config(context.scope), selected = this.toolPolicy(context, operation)
    if (!selected) return { effect: 'allow', reason: '按基础工具权限执行' }
    const contentDigest = this.execution.executionAuthorization.getStore()?.contentDigest
    const applicable = this.authorizationRiskFacts(context, operation).filter(value => value.source === (config.riskAssessment && controlProviderSource(config.riskAssessment)) && value.operationBinding)
    const candidates = [...applicable.filter(value => contentDigest && value.contentDigest === contentDigest),
      ...(fact && applicable.some(value => value.id === fact!.id) ? [fact] : []), ...applicable]
      .filter((value, index, values) => values.findIndex(item => item.id === value.id) === index)
    if (config.riskAssessment && !candidates.length && selected.rules.some(rule => Object.keys(rule.when).length)) {
      const state = this.execution.executionAuthorization.getStore(); if (state) state.riskUnavailable = true
    }
    const rules = selected.rules.filter(rule => !Object.keys(rule.when).length || config.riskAssessment && candidates.length)
    if (rules.some(rule => !Object.keys(rule.when).length && rule.effect === 'deny')) return { effect: 'deny', reason: `服务 ${operation.serverId} 的工具规则禁止执行 ${operation.operationId}` }
    const matched = rules.filter(rule => {
      if (!Object.keys(rule.when).length) return true
      const basis = candidates.find(value => (!rule.when.riskLevels || value.level !== undefined)
        && (!rule.when.scenarioIds || value.conditionEvidence?.scenarioIds !== undefined)
        && (!rule.when.operationTags || value.conditionEvidence?.operationTags !== undefined))
      if (!basis) { const state = this.execution.executionAuthorization.getStore(); if (state) state.riskUnavailable = true; return false }
      return (!rule.when.riskLevels || rule.when.riskLevels.includes(basis.level!))
        && (!rule.when.scenarioIds || rule.when.scenarioIds.some(value => basis.conditionEvidence!.scenarioIds!.includes(value)))
        && (!rule.when.operationTags || rule.when.operationTags.some(value => basis.conditionEvidence!.operationTags!.includes(value)))
    })
    const effect = (['deny', 'confirm', 'allow'] as const).find(value => matched.some(rule => rule.effect === value)) ?? selected.policy.defaultEffect
    const reasons = [...new Set(matched.filter(rule => rule.effect === effect).flatMap(rule => [rule.when.riskLevels ? '第三方风险等级' : '', rule.when.scenarioIds ? '第三方业务场景' : '', rule.when.operationTags ? '第三方危险或敏感操作标签' : ''].filter(Boolean)))]
    return { effect, reason: `${operation.serverId} / ${operation.operationId} ${matched.length ? `命中${reasons.join('、') || '工具或动作'}条件` : '采用该服务的默认处理'}：${effect === 'deny' ? '禁止执行' : effect === 'confirm' ? '需要执行前确认' : '按基础权限允许'}` }
  }
  async reassess(context: BusinessContext, signal = noSignal(), action = 'write', args?: unknown, operationBinding?: AccessRequest['operationBinding'], contentDigest?: string): Promise<RiskFact> {
    this.acceptContext(context)
    const config = this.config(context.scope)
    if (!config.riskAssessment) return error('risk_provider_unavailable', 503)
    let fact: RiskFact
    const requestedOperation = operationBinding ?? (contentDigest ? this.execution.executionAuthorization.getStore()?.operation : undefined)
    try { fact = await this.provider('riskAssessment', config.riskAssessment).assess({ context, action,
      resources: context.scope.sessionId ? [{ kind: 'session', id: context.scope.sessionId }] : [{ kind: 'agent', id: context.scope.agentId }], validatedArgs: args, operationBinding,
      conditionRequest: requestedOperation ? this.requestedToolConditions(context, requestedOperation) ?? (config.accessAuthorization || contentDigest ? {} : undefined) : undefined }, signal) }
    catch { return error('risk_provider_unavailable', 503) }
    if (contentDigest) fact = { ...fact, contentDigest }
    this.execution.applyRiskAssessment(fact, contentDigest)
    return fact
  }
  async inspect(context: BusinessContext, stage: 'input' | 'operation' | 'report', input: unknown, signal = noSignal(), action: string = 'write', operationBinding?: AccessRequest['operationBinding']): Promise<RiskFact | undefined> {
    if (this.isManagement(context)) return
    this.acceptContext(context)
    if (this.isUnrestrictedContext(context)) return
    if (['anonymous', 'none'].includes(context.identity?.evidence.method ?? '') && !this.isSharedContext(context)) return error('identity_source_changed', 401)
    const config = this.config(context.scope)
    if (!config.riskAssessment) return
    const inspected = stage === 'report' ? reportInspectionInput(input) : input
    const active = this.execution.active.has(this.execution.executionAuthorization.getStore()?.id ?? '')
    const contentDigest = stage === 'report' && (!operationBinding || active) ? digest(inspected) : undefined
    try {
      return await this.reassess(context, signal, inspectionAction(stage, action), inspected, operationBinding, contentDigest)
    } catch (cause) {
      if (signal.aborted) throw cause
      this.execution.markRiskUnavailable()
      this.record('risk-assessment', 'unknown', context, operationBinding?.operationId, 'risk_provider_unavailable')
    }
  }
  checkRuntimeProvider(binding: InstanceBinding, context: BusinessContext | undefined, check: ProviderCheck,
    revision: string | undefined, signal: AbortSignal): Promise<ProviderCheckResult> {
    return checkRuntimeProvider({ control: this, registered: id => this.state.instances[id],
      available: () => this.available && (!this.postgresAuthority || this.authorityReady),
      provider: (kind, config) => this.provider(kind, config),
      riskFacts: (scoped, operation) => this.authorizationRiskFacts(scoped, operation) }, binding, context, check, revision, signal)
  }
  async revalidateIdentity(context: BusinessContext, signal = noSignal()): Promise<void> {
    if (this.isAnonymousInstance(context.scope)) { this.acceptContext(context); return }
    if (!this.enabled()) return error('business_disabled', 503)
    if (!this.available) return error('authorization_unavailable', 503)
    this.acceptContext(context)
    const config = this.config(context.scope)
    if (this.isSharedContext(context)) { this.assert(context, 'agent:access', [{ kind: 'agent', id: context.scope.agentId }]); return }
    if (!config.authentication || !config.identityTrust || !context.identity) return error('identity_unavailable', 503)
    if (context.identity.evidence.issuer !== controlIdentityIssuer(config.authentication)) return error('identity_source_changed', 401)
    const trust = await this.provider('identityTrust', config.identityTrust).resolve(context.identity.evidence, signal)
    if (trust.kind !== 'trusted' || !trustedUserMatches(context.identity.evidence, trust)) {
      return error(trust.kind === 'unknown' ? 'identity_unavailable' : 'identity_invalid', trust.kind === 'unknown' ? 503 : 401)
    }
  }
  protected cancelRestricted(): void { this.execution.cancelRestricted() }
  createConfirmation(context: BusinessContext, operation: BusinessOperation): { id: string; expiresAt: string } {
    return this.execution.createConfirmation(context, operation)
  }
  confirm(context: BusinessContext, id: string): void { this.execution.confirm(context, id) }
  setConfirmationHandler(handler?: (context: BusinessContext, operation: BusinessOperation, signal: AbortSignal, reason?: string) => Promise<void>, synchronize?: (signal: AbortSignal) => Promise<void>): void {
    this.execution.setConfirmationHandler(handler, synchronize)
  }
  async execute<T>(operation: BusinessOperation, dispatch: (signal: AbortSignal) => Promise<T> | T, signal = noSignal()): Promise<T> {
    const context = currentBusinessContext()
    if (this.isManagement(context) || (!this.enabled() && !context)) return dispatch(signal)
    if (!context) return error('business_context_missing')
    const scoped = { ...context, scope: { ...context.scope, serverId: operation.serverId } }
    if (this.isUnrestrictedContext(scoped)) {
      signal.throwIfAborted()
      this.assert(scoped, operation.kind, operation.resources, operation.args)
      return dispatch(signal)
    }
    if (!this.enabled()) return error('business_disabled', 503)
    return this.execution.executionAuthorization.run({ external: !!this.config().accessAuthorization, riskUnavailable: false },
      () => this.execution.executeAuthorized(scoped, operation, dispatch, signal))
  }
  refreshOperationAuthorization(context: BusinessContext, operation: BusinessOperation): Promise<void> {
    return this.execution.refreshOperationAuthorization(context, operation)
  }
  setAvailable(available: boolean): void { this.available = available; if (!available) this.cancelRestricted() }
  configurationChanged(): void {
    if (this.requiredSnapshots.size) return error('coordinator_write_required')
    this.config()
    this.state.restrictionVersion++; this.persist(); this.cancelRestricted()
  }
  status(): { enabled: boolean; restrictionVersion: number; instances: Array<InstanceBinding & { synchronization?: { lastSuccessAt?: string; lastAttemptAt: string; lastError?: string }; applied: boolean; acknowledgement?: { restrictionVersion: number; leaseId: string; at: string } }>; restrictions: Restriction[]; riskFacts: RiskFact[]; events: ControlEvent[] } {
    return { enabled: this.enabled(), restrictionVersion: this.state.restrictionVersion,
      instances: Object.values(this.state.instances).map(value => {
        const ack = this.acknowledgements.get(value.instanceId)
        return { ...value, synchronization: this.synchronizations.get(value.instanceId), acknowledgement: ack, applied: !!ack && ack.restrictionVersion === this.state.restrictionVersion && Date.now() - Date.parse(ack.at) < 2000 }
      }), restrictions: structuredClone(Object.values(this.state.restrictions)),
      riskFacts: structuredClone(this.effectiveRiskFacts()), events: structuredClone(this.state.events.slice(-1000)) }
  }
}
