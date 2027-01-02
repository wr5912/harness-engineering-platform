export const BUSINESS_TRANSPORT_VERSION = '3'
export const BUSINESS_TRANSPORT_HEADER = 'x-harness-business-transport-version'
export const BUSINESS_PROVIDER_REVISION_HEADER = 'x-harness-provider-binding-revision'
export const BUSINESS_RUNTIME_STATE_DIRECTORY = 'business-control-state'
export function isUnrestrictedBusinessAccess(mode: { accessMode?: string; identityMode?: string; providerBindings?: InstanceProviderBindings }): boolean {
  return (mode.accessMode === 'anonymous' || mode.identityMode === 'development')
    && !mode.providerBindings?.riskAssessment && !mode.providerBindings?.accessAuthorization
}
export type PluginKind = 'authentication' | 'identity-trust' | 'risk-assessment' | 'access-authorization'
export type BusinessProviderKind = 'authentication' | 'identityTrust' | 'riskAssessment' | 'accessAuthorization'
export interface ControlPluginManifest {
  name: string; version: string; contractVersion: 1; kinds: readonly PluginKind[]
  dshCompatibility: string; capabilities: readonly string[]
}
export interface Subject { id: string; kind: 'human' | 'service'; identitySource: string }
export interface ControlScope {
  workspaceId: string; agentId: string; subjectId?: string; instanceId?: string
  runtimeGeneration?: string; sessionId?: string; serverId?: string
}
export interface BusinessContext {
  requestId: string; subject: Subject; scope: ControlScope; sourceDigest: string; invocationId?: string
  callerModel?: string
  nativeApproval?: { toolName: string; inputDigest: string; time: number }
  identity?: { evidence: IdentityEvidence; expiresAt: string }
}
export interface ResourceRef { kind: string; id: string }
export interface AccessRequest {
  context: BusinessContext; action: string; resources: readonly ResourceRef[]; validatedArgs?: unknown
  operationBinding?: Pick<BusinessOperation, 'serverId' | 'operationId' | 'target' | 'method' | 'kind'>
  conditionRequest?: ToolPolicyWhen
}
export type AccessDecision =
  | { kind: 'allow'; policyVersion: string; restrictionVersion: number }
  | { kind: 'deny'; reason: string; policyVersion: string; restrictionVersion: number }
export interface UserIdentityEvidence {
  issuer: string; externalSubject: string; method: string; verifiedAt: string
  expiresAt: string; credentialRef?: string
}
export type IdentityEvidence = UserIdentityEvidence
export type AuthenticationResult = { kind: 'authenticated'; evidence: IdentityEvidence }
  | { kind: 'missing' | 'unsupported' | 'invalid' | 'unavailable'; reason: string }
export interface AuthenticationInput {
  transport: 'http' | 'websocket' | 'callback'; method: string; path: string
  headers: Readonly<Record<string, string | undefined>>
}
export interface UserAuthenticationPlugin {
  authenticate(input: AuthenticationInput, signal: AbortSignal): Promise<AuthenticationResult>
}
export type AuthenticationPlugin = UserAuthenticationPlugin
export type TrustResult = { kind: 'trusted'; subject: Subject; trustVersion: string; expiresAt: string }
  | { kind: 'untrusted' | 'unknown'; reason: string }
export interface UserIdentityTrustPlugin { resolve(evidence: UserIdentityEvidence, signal: AbortSignal): Promise<TrustResult> }
export type IdentityTrustPlugin = UserIdentityTrustPlugin
export interface AgentAuthenticationEvidence {
  method: 'hmac-sha256'; binding: InstanceBinding; verifiedAt: string; expiresAt: string
  source: 'signed-control-assertion'
}
export interface AgentInstanceStatus {
  instanceId: string; agentId?: string
  authentication: {
    method: 'hmac-sha256' | 'none'; status: 'verified' | 'unknown' | 'expired' | 'disabled' | 'not_required'
    verifiedAt?: string; expiresAt?: string; evidence?: 'signed-control-assertion'
  }
  trust: {
    status: 'trusted' | 'unknown' | 'revoked' | 'mismatch' | 'expired'; reason: string
    sourceDigest?: string; runtimeGeneration?: string; restrictionVersion: number
  }
}
export interface AgentAuthenticationPlugin {
  verify(binding: InstanceBinding, evidence: AgentAuthenticationEvidence): AgentInstanceStatus['authentication']
}
export interface AgentIdentityTrustPlugin {
  evaluate(binding: InstanceBinding): AgentInstanceStatus['trust']
}
export interface RiskFact {
  id: string; version: number; scope: ControlScope; status: 'assessed' | 'unknown'
  level?: 'low' | 'high' | 'unknown'
  signals: readonly { code: string; value: string; reason: string }[]
  source: string; observedAt: string; expiresAt: string
  contentDigest?: string
  conditionEvidence?: { scenarioIds?: string[]; operationTags?: string[] }
  operationBinding?: Pick<BusinessOperation, 'serverId' | 'operationId' | 'method' | 'kind'> & { targetDigest: string; inputDigest: string }
}
export function retiredLocalRiskFact(fact: Pick<RiskFact, 'source'>): boolean {
  return /^local-(?:input|operation|report)-marker$/.test(fact.source)
}
export interface RiskAssessmentPlugin { assess(request: AccessRequest, signal: AbortSignal): Promise<RiskFact> }
export interface AuthorizationRequest {
  context: BusinessContext; operation: BusinessOperation
  risk: { enabled: boolean; status: 'disabled' | 'assessed' | 'unknown' | 'unavailable'; facts: readonly RiskFact[] }
}
export interface ExternalAccessDecision {
  protocolVersion: 1; requestId: string; binding: string
  decision: 'allow' | 'deny' | 'confirm'; policyVersion: string; reason: string; expiresAt: string
}
export interface AuthorizationReceipt {
  source: 'third-party' | 'local-provider' | 'manual-fallback' | 'manual'; decision: 'allow' | 'deny' | 'confirm'
  policyVersion?: string; reason?: string; expiresAt?: string; provider?: string
}
export interface AccessAuthorizationPlugin { decide(request: AuthorizationRequest, signal: AbortSignal): Promise<ExternalAccessDecision> }
export type OperationKind = 'read' | 'write' | 'resource' | 'publish'
export const sdkPtcRootPermission = 'ptc:execute'
export const agentAccessActions: readonly string[] = ['*', 'read', 'write', 'publish', 'resource', 'agent:access', 'session:create', 'session:read', 'session:prompt', sdkPtcRootPermission]
export const businessOperationMethods: readonly string[] = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'TOOLS/CALL', 'RESOURCES/READ']
export interface BusinessOperation {
  serverId: string; operationId: string; kind: OperationKind; target: string; method: string
  args?: unknown; schemaDigest?: string; resources?: readonly ResourceRef[]
}
export const sdkPtcRootOperation = Object.freeze({ serverId: 'dsh-sdk', operationId: 'ptc-run-code', kind: 'write',
  target: 'dsh-sdk:ptc-run-code', method: 'POST' } as const satisfies BusinessOperation)
export type SdkPublishedToolSelector = { groupId: string; toolName: string; arguments: Record<string, unknown> }
export type SdkToolRequest = SdkPublishedToolSelector & { sessionId: string }
export type SdkPtcRootRequest = Readonly<{
  sessionId: string; actionId: string; bindingDigest: string; programDigest: string; imageId: string
}>
export type SdkPublishedRead = Pick<SdkPublishedToolSelector, 'groupId' | 'toolName'> & {
  targetDigest: string; endpointDigest: string; readProofDigest?: string; definitionDigest?: string
  operation: BusinessOperation & { kind: 'read' }
}
export type SdkPublishedCompositionAccess = {
  scope: { agentId: string; instanceId: string }
  authorizeLeaf(operation: BusinessOperation, proofDigest: string, signal: AbortSignal): Promise<void>
}
export type ResolveSdkPublishedRead = (selector: SdkPublishedToolSelector, signal: AbortSignal,
  scope?: SdkPublishedCompositionAccess['scope']) => Promise<SdkPublishedRead | undefined>
export type DispatchSdkPublishedRead = (publication: SdkPublishedRead, signal: AbortSignal, recheck: () => Promise<void>,
  composition?: SdkPublishedCompositionAccess) => Promise<unknown>
export type SdkToolDefinition = { groupId: string; toolName: string; revision: string; description: string;
  inputSchema: Record<string, unknown>; outputSchema?: Record<string, unknown> }
export type SdkPublishedTool = SdkToolDefinition & {
  serverId: string; operationId: string; method: 'GET' | 'TOOLS/CALL'; schemaDigest: string
}
export type ListSdkPublishedTools = (groupIds: readonly string[], signal: AbortSignal,
  scope?: SdkPublishedCompositionAccess['scope']) => Promise<SdkPublishedTool[]>
export type SdkToolAuthorization = Readonly<{ publication: SdkPublishedRead; expiresAt: number }>
export const sdkToolResultMaxBytes = 32 * 1024
export const sdkToolCatalogueMaxBytes = 64 * 1024

export function isSdkToolDefinition(input: unknown): input is SdkToolDefinition {
  const isObject = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value)
  if (!isObject(input)) return false
  const { groupId, toolName, revision, description, inputSchema, outputSchema } = input
  const keys = outputSchema === undefined ? 5 : 6
  return Object.keys(input).length === keys
    && typeof groupId === 'string' && /^[A-Za-z0-9_-]{1,32}$/.test(groupId)
    && typeof toolName === 'string' && /^[^\s\u0000-\u001f\u007f]{1,128}$/u.test(toolName)
    && typeof revision === 'string' && /^sha256:[a-f0-9]{64}$/.test(revision)
    && typeof description === 'string' && isObject(inputSchema) && (outputSchema === undefined || isObject(outputSchema))
}
export interface LocalProviderSettings {
  audience?: string
  subjects?: { id: string; credentialRef: string; credentialVersion: string; kind?: 'human' | 'service' }[]
  stages?: string[]
  highRiskOperations?: string[]
  lowRiskOperations?: string[]
  contentSignals?: { stage: 'input' | 'report'; contains: string; level: 'low' | 'high' }[]
  rules?: { serverId: string; operationId: string; decision: ToolPolicyEffect }[]
  defaultDecision?: 'deny' | 'confirm'
}
const identityProviderIds = { pluginId: 'hep-identity-provider', local: 'hep-identity-local', http: 'hep-identity-http' } as const
export const builtinProviderIds = {
  authentication: identityProviderIds,
  identityTrust: identityProviderIds,
  riskAssessment: { pluginId: 'hep-assessment-provider', local: 'hep-assessment-local', http: 'hep-assessment-http' },
  accessAuthorization: { pluginId: 'hep-policy-provider', local: 'hep-policy-local', http: 'hep-policy-http' },
} as const

export type ControlProviderMode = 'local' | 'http'

export function controlProviderSelection(config: { providerPluginId?: unknown; providerMode?: unknown }, kind?: BusinessProviderKind): {
  id?: string; mode?: ControlProviderMode
} {
  const { providerPluginId: id, providerMode } = config
  if (id !== undefined && typeof id !== 'string') throw new Error('控制提供方标识无效')
  const family = Object.values(builtinProviderIds).find(entry => id === entry.pluginId || id === entry.local || id === entry.http)
  if (!family) {
    if (providerMode !== undefined) throw new Error('控制提供方模式须与内置提供方标识匹配')
    return { id }
  }
  if (kind && family !== builtinProviderIds[kind]) throw new Error('控制提供方与业务类型不匹配')
  if (id === family.pluginId) {
    if (providerMode !== 'local' && providerMode !== 'http') throw new Error('统一内置控制提供方须选择 local 或 http 模式')
    return { id: family[providerMode], mode: providerMode }
  }
  const mode = id === family.local ? 'local' : 'http'
  if (providerMode !== undefined && providerMode !== mode) throw new Error('控制提供方标识与模式冲突')
  return { id, mode }
}

export function isLocalControlProvider(config: { providerPluginId?: unknown; providerMode?: unknown }): boolean {
  const { id, mode } = controlProviderSelection(config)
  return mode === 'local' || mode === undefined && !!id?.endsWith('-local')
}

export interface ProviderConfig {
  endpoint?: string
  settings?: LocalProviderSettings
  providerPluginId?: string
  providerMode?: ControlProviderMode
  implementationVersion?: string
  timeoutMs?: number
  testRunId?: string
}
export function httpControlEndpoint(config: ProviderConfig): string {
  if (!config.endpoint) throw new Error('所选 HTTP 控制服务缺少地址')
  return config.endpoint
}
export function controlProviderSource(config: ProviderConfig): string {
  return isLocalControlProvider(config)
    ? [controlProviderSelection(config).id, config.implementationVersion, config.settings?.audience ?? ''].join(':')
    : httpControlEndpoint(config)
}
export function controlIdentityIssuer(config: ProviderConfig): string {
  return isLocalControlProvider(config) ? controlProviderSource(config) : new URL(httpControlEndpoint(config)).origin
}
export interface GatewayProviderRegistration extends ProviderConfig {
  id: string; kind: BusinessProviderKind; name?: string; description?: string; scope?: string[]
}
export type InstanceProviderBindings = Partial<Record<BusinessProviderKind, string | null>>
export type BusinessAccessProtocol = 'http' | 'https-only'
export interface BusinessGatewayHttps {
  ip: string
  listenPort?: number
  publicPort?: number
  issuer: { kind: 'internal' } | { kind: 'acme'; email: string; directoryUrl?: string }
}
export interface BusinessGatewayInstance {
  agentId: string
  instanceId: string
  sourceId?: string
  sourceDigest?: string
  runtimeGeneration?: string
  accessMode?: 'authenticated' | 'anonymous'
  accessProtocol?: BusinessAccessProtocol
  identityMode?: 'development' | 'published'
  providerBindings?: InstanceProviderBindings
}
export interface BusinessGatewayConfig {
  host: string
  port: number
  publicOrigin: string
  coordinatorOrigin?: string
  sharedSecretFile?: string
  proxyOrigin?: string
  trustedProxy?: { addresses: string[]; secretFile: string }
  https?: BusinessGatewayHttps
  instances: BusinessGatewayInstance[]
  providerRegistrations?: GatewayProviderRegistration[]
}
export type ToolPolicyEffect = 'allow' | 'deny' | 'confirm'
export interface ToolPolicyWhen {
  riskLevels?: Array<'low' | 'high' | 'unknown'>
  scenarioIds?: string[]
  operationTags?: string[]
}
export interface AgentToolRule {
  operationIds?: string[]
  kinds?: OperationKind[]
  when: ToolPolicyWhen
  effect: ToolPolicyEffect
}
export interface AgentToolPolicy { serverId: string; defaultEffect: ToolPolicyEffect; rules: AgentToolRule[] }
export function validAgentToolPolicies(value: unknown): value is AgentToolPolicy[] {
  const object = (item: unknown): item is Record<string, unknown> => !!item && typeof item === 'object' && !Array.isArray(item)
  const strings = (item: unknown): item is string[] => Array.isArray(item) && item.length > 0 && item.length <= 64
    && item.every(part => typeof part === 'string' && part.trim() === part && part.length > 0 && part.length <= 256)
  const effect = (item: unknown) => ['allow', 'deny', 'confirm'].includes(item as string)
  const seen = new Set<string>()
  return Array.isArray(value) && value.length <= 64 && value.every(policy => {
    if (!object(policy) || Object.keys(policy).some(key => !['serverId', 'defaultEffect', 'rules'].includes(key))
      || typeof policy.serverId !== 'string' || !policy.serverId.trim() || policy.serverId.trim() !== policy.serverId || policy.serverId.length > 256
      || seen.has(policy.serverId) || !effect(policy.defaultEffect) || !Array.isArray(policy.rules) || policy.rules.length > 64) return false
    seen.add(policy.serverId)
    return policy.rules.every(rule => object(rule) && Object.keys(rule).every(key => ['operationIds', 'kinds', 'when', 'effect'].includes(key))
      && effect(rule.effect) && (rule.operationIds === undefined || strings(rule.operationIds))
      && (rule.kinds === undefined || strings(rule.kinds) && rule.kinds.every(kind => ['read', 'write', 'resource', 'publish'].includes(kind)))
      && object(rule.when) && Object.keys(rule.when).every(key => ['riskLevels', 'scenarioIds', 'operationTags'].includes(key))
      && (rule.when.riskLevels === undefined || strings(rule.when.riskLevels) && rule.when.riskLevels.every(level => ['low', 'high', 'unknown'].includes(level)))
      && (rule.when.scenarioIds === undefined || strings(rule.when.scenarioIds))
      && (rule.when.operationTags === undefined || strings(rule.when.operationTags)))
  })
}
export interface AgentAccessRule {
  agentId: string; enabled: boolean; subjects: string[]; actions: string[]
  serverIds?: string[]; sourceDigest?: string
  agentAuthentication?: { enabled: boolean; method: 'hmac-sha256' }
  agentTrust?: { enabled: boolean }
  toolPolicies?: AgentToolPolicy[]
}
export interface OperationRule {
  serverId: string; operationId: string; kind: OperationKind
  target: string; method: string; schemaDigest?: string; confirmation?: boolean; queryParameters?: string[]
}
export interface BusinessAccessConfig {
  schemaVersion: 1; enabled: boolean
  authentication?: ProviderConfig; identityTrust?: ProviderConfig
  riskAssessment?: ProviderConfig & { requiredKinds?: OperationKind[] }
  externalAccess?: { riskAssessment?: ProviderConfig }
  accessAuthorization?: ProviderConfig
  agents: AgentAccessRule[]; operations?: OperationRule[]
  detection?: { inputMarkers?: string[]; operationMarkers?: string[]; reportMarkers?: string[] }
  gateway?: Record<string, unknown>
  [key: string]: unknown
}
export interface AuthenticatedIdentity { subject: Subject; evidence: IdentityEvidence; expiresAt: string }
export interface InstanceBinding {
  workspaceId: string; agentId: string; instanceId: string; runtimeGeneration: string; sourceDigest: string
}
export type SdkMachineScope = InstanceBinding & {
  runtimeInstanceId: string; operationId: string; sourceRef: string; providerBindingRevision: string
  runtimeKind?: 'standalone-dsh'
}
export type SdkMachineEvidence = IdentityEvidence & { method: 'sdk-machine-credential'; scope: SdkMachineScope }
export type SdkMachineAuthenticationResult = { kind: 'authenticated'; evidence: SdkMachineEvidence }
  | Exclude<AuthenticationResult, { kind: 'authenticated' }>
export type SdkMachineRequest = { subjectId: string; scope: SdkMachineScope }
export type SdkMachineRegistration = {
  scope: Omit<SdkMachineScope, 'providerBindingRevision'>; subjectId: string; providers: InstanceProviderBindings
  expectedProviderBindingRevision?: string
  nativeMcpGroupIds?: string[]
}
export interface SessionBinding extends InstanceBinding {
  sessionId: string; subjectId: string; subject: Subject; identity?: BusinessContext['identity']; createdAt: string; observedAt?: string
  parentSessionId?: string
}
export interface SessionTrustFact {
  sessionId: string; subjectId: string; agentId: string; instanceId: string; identitySource: string
  verifiedAt?: string; expiresAt?: string; credentialExpiresAt?: string; observedAt: string
  state: 'evidence-held' | 'expired'
}
export interface Restriction {
  id: string; scope: ControlScope; deniedActions: string[]; reason: string; active: boolean
}
export interface ControlSnapshot {
  instanceId: string; runtimeGeneration: string; restrictionVersion: number; leaseId: string
  leaseMs: number; issuedAt: string; riskFacts: RiskFact[]; restrictions: Restriction[]
  agentStatus: AgentInstanceStatus
}
export interface ControlEvent {
  id: string; at: string; requestId?: string; subjectId?: string; sessionId?: string
  scope?: ControlScope
  sourceDigest?: string
  operationId?: string; action: string; restrictionVersion: number; reason?: string
  outcome: 'allowed' | 'denied' | 'completed' | 'cancelled' | 'unknown' | 'applied'
  authorization?: AuthorizationReceipt
}
const permissionAuditActions = new Set(['read', 'write', 'resource', 'publish', 'risk-assessment'])
const permissionAuditOutcomes = new Set(['completed', 'denied', 'cancelled', 'unknown'])
export function isPermissionAuditEvent(event: ControlEvent): boolean {
  return permissionAuditActions.has(event.action) && permissionAuditOutcomes.has(event.outcome)
}
export interface ReplicaObservation {
  binding: InstanceBinding; sessions: SessionBinding[]; riskFacts: RiskFact[]; events: ControlEvent[]
}
export interface ReplicaBatch { id: string; index: number; count: number; observation: ReplicaObservation }
export interface ReplicaSynchronization { id: string; index: number; complete: boolean; auditEventIds?: string[] }
