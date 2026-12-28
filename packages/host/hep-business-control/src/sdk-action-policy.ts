import { randomUUID } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { authorizationBinding } from '../contracts/authorization-binding.ts'
import { controlProviderSelection, controlProviderSource, sdkPtcRootOperation, sdkPtcRootPermission, sdkToolResultMaxBytes, type AuthorizationRequest, type BusinessAccessConfig, type BusinessContext, type BusinessOperation,
  type ExternalAccessDecision, type GatewayProviderRegistration, type InstanceProviderBindings, type ListSdkPublishedTools, type ResolveSdkPublishedRead, type RiskFact,
  type SdkMachineEvidence, type SdkMachineRegistration, type SdkPtcRootRequest, type SdkPublishedRead, type SdkPublishedTool,
  type SdkToolAuthorization, type SdkToolRequest } from '../contracts/contract.ts'
import type { ControlAdapterResolver } from '../contracts/provider-adapter.ts'
import type { BusinessControl } from './runtime-control.ts'
import { digest, error, future } from './runtime-control-helpers.ts'
import { assertSdkRegisteredOperation, riskDenial, validRiskFact } from './runtime-control-policy.ts'
import type { createSdkMachineIdentityAuthority } from './sdk-machine-identity.ts'

export type SdkMessage = { phase: 'input' | 'output'; sessionId: string; text: string }
type ProviderStage = 'input' | 'operation' | 'publish'
type PublicationDirectory = { resolve: ResolveSdkPublishedRead; list?: ListSdkPublishedTools }
type ActionAuthority = {
  control: Pick<BusinessControl, 'refreshAuthority' | 'config' | 'assertControlAvailable' | 'assertRestrictions' | 'currentRestrictionVersion'>
  read(instanceId: string, operationId: string): Promise<SdkMachineRegistration | undefined>
  verify: ReturnType<typeof createSdkMachineIdentityAuthority>['verifySdkMachineIdentity']
  revision(bindings: InstanceProviderBindings, rows: GatewayProviderRegistration[]): string | undefined
  supports(row: GatewayProviderRegistration, stage: ProviderStage): boolean
  resolve: ControlAdapterResolver['resolve']
  publications(): PublicationDirectory | undefined
  lifetime: AbortSignal
}

type ResolvedAction = { operation: BusinessOperation; publication?: SdkPublishedRead; directory?: PublicationDirectory }
type Action = { sessionId: string; permission: string; assess: ProviderStage; policy: ProviderStage;
  resolve(registration: SdkMachineRegistration, signal: AbortSignal): ResolvedAction | Promise<ResolvedAction> }
type ActionBinding = { revision: string; directory?: PublicationDirectory }

const serverId = 'dsh-sdk'
const maxMessageBytes = 128 * 1024
const sessionPattern = /^[^\s\u0000-\u001f\u007f]{1,256}$/u
const digestPattern = /^[a-f0-9]{64}$/
const sha256Pattern = /^sha256:[a-f0-9]{64}$/
const ptcActionIdPattern = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/
const sensitiveQueryName = /token|secret|password|credential|authorization|api[-_]?key/i
const phases = {
  input: { permission: 'session:prompt', operationId: 'session-prompt', kind: 'write', assess: 'input', policy: 'operation' },
  output: { permission: 'publish', operationId: 'session-output', kind: 'publish', assess: 'publish', policy: 'publish' },
} as const

function checkedMessage(message: SdkMessage) {
  if (!message || !['input', 'output'].includes(message.phase) || typeof message.sessionId !== 'string'
    || !sessionPattern.test(message.sessionId) || typeof message.text !== 'string'
    || Buffer.byteLength(message.text) > maxMessageBytes || message.phase === 'input' && !message.text.length
    || Object.keys(message).length !== 3) return error('sdk_message_invalid', 400)
  return { ...message }
}

function checkedPtcRoot(input: SdkPtcRootRequest): SdkPtcRootRequest {
  const { sessionId, actionId, bindingDigest, programDigest, imageId } = input ?? {}
  const request = { sessionId, actionId, bindingDigest, programDigest, imageId }
  if (typeof sessionId !== 'string' || !sessionPattern.test(sessionId) || typeof actionId !== 'string' || !ptcActionIdPattern.test(actionId)
    || [bindingDigest, programDigest, imageId].some(value => typeof value !== 'string' || !sha256Pattern.test(value))
    || !isDeepStrictEqual(input, request)) return error('sdk_ptc_root_request_invalid', 400)
  return request
}

function checkedTool(request: SdkToolRequest): SdkToolRequest {
  if (!request || Object.keys(request).length !== 4 || typeof request.sessionId !== 'string' || !sessionPattern.test(request.sessionId)
    || typeof request.groupId !== 'string' || !/^[A-Za-z0-9_-]{1,32}$/.test(request.groupId)
    || typeof request.toolName !== 'string' || !/^[^\s\u0000-\u001f\u007f]{1,128}$/u.test(request.toolName)
    || !request.arguments || typeof request.arguments !== 'object' || Array.isArray(request.arguments)) return error('sdk_tool_request_invalid', 400)
  const { value } = checkedJson(request.arguments, 'sdk_tool_request_invalid')
  return { groupId: request.groupId, toolName: request.toolName, sessionId: request.sessionId, arguments: value }
}

function checkedJson(input: unknown, code: string, maxBytes = maxMessageBytes) {
  let encoded: string | undefined
  try { encoded = JSON.stringify(input) } catch { return error(code, 400) }
  if (typeof encoded !== 'string' || Buffer.byteLength(encoded) > maxBytes) return error(code, 400)
  const value = JSON.parse(encoded)
  if (!isDeepStrictEqual(input, value)) return error(code, 400)
  return { value, encoded }
}

async function publishedTool(owner: ActionAuthority, registration: SdkMachineRegistration, request: SdkToolRequest, signal: AbortSignal) {
  const { sessionId, ...selector } = request
  const { agentId, instanceId, operationId } = registration.scope
  if (!registration.nativeMcpGroupIds?.includes(selector.groupId)) return error('sdk_tool_group_forbidden')
  const directory = owner.publications()
  if (!directory) return error('sdk_tool_publication_unavailable', 503)
  const publication = structuredClone(await directory.resolve(structuredClone(selector), signal, { agentId, instanceId }))
  signal.throwIfAborted()
  const current = await owner.read(instanceId, operationId)
  signal.throwIfAborted()
  if (!isDeepStrictEqual(current, registration)) return error('sdk_machine_binding_changed', 409)
  if (!publication || owner.publications() !== directory || publication.groupId !== selector.groupId || publication.toolName !== selector.toolName) {
    return error('sdk_tool_publication_unavailable', 409)
  }
  const { operation, ...identity } = publication
  if (operation.kind !== 'read' || !['GET', 'TOOLS/CALL'].includes(operation.method)
    || ![identity.targetDigest, identity.endpointDigest, operation.schemaDigest, identity.readProofDigest ?? identity.targetDigest,
      identity.definitionDigest ?? identity.targetDigest]
      .every(value => typeof value === 'string' && digestPattern.test(value))
    || !isDeepStrictEqual(operation.args, selector.arguments)) return error('sdk_tool_publication_unavailable', 409)
  return { directory, publication, operation: { ...operation, resources: [...(operation.resources ?? []),
    { kind: 'session', id: sessionId }, { kind: 'mcp-publication', id: digest(identity) }] } }
}

function checkedLeafTarget(target: unknown): target is string {
  const url = typeof target === 'string' ? URL.parse(target) : null
  return typeof target === 'string' && !!url && url.href === target && ['http:', 'https:'].includes(url.protocol) && !url.username && !url.password
    && !target.includes('#') && ![...url.searchParams.keys()].some(key => sensitiveQueryName.test(key))
}

function checkedCompositionLeaf(operation: BusinessOperation): BusinessOperation {
  const { serverId, operationId, target, method, kind, args, schemaDigest, resources } = operation ?? {}
  if (kind !== 'read' || method !== 'GET' || typeof serverId !== 'string' || !sessionPattern.test(serverId)
    || typeof operationId !== 'string' || !sessionPattern.test(operationId) || !checkedLeafTarget(target)
    || typeof schemaDigest !== 'string' || !digestPattern.test(schemaDigest)
    || !args || typeof args !== 'object' || Array.isArray(args) || resources !== undefined) return error('sdk_composition_leaf_invalid', 400)
  return { serverId, operationId, target, method, kind, schemaDigest, args: checkedJson(args, 'sdk_composition_leaf_invalid').value }
}

function signedLeafAction(owner: ActionAuthority, request: SdkToolRequest, leaf: BusinessOperation, proofDigest: string): Action {
  return {
    sessionId: request.sessionId, permission: 'read', assess: 'operation', policy: 'operation',
    async resolve(registration, active) {
      const parent = await publishedTool(owner, registration, request, active)
      if (parent.publication.readProofDigest !== proofDigest) return error('authorization_changed')
      return { ...parent, operation: { ...leaf, resources: [...parent.operation.resources,
        { kind: 'mcp-composition-proof', id: proofDigest }, { kind: 'mcp-tool-input', id: digest(request.arguments) }] } }
    },
  }
}

function operationFor(message: SdkMessage): BusinessOperation {
  const { operationId, kind } = phases[message.phase]
  return { serverId, operationId, kind, target: `dsh-sdk:${operationId}`, method: 'POST', args: message.text,
    resources: [{ kind: 'session', id: message.sessionId }] }
}

function sdkAgent(config: BusinessAccessConfig, context: BusinessContext, action: string) {
  const agent = config.agents.find(value => value.enabled && value.agentId === context.scope.agentId
    && value.subjects.includes(context.subject.id))
  if (!agent || agent.agentAuthentication?.enabled === false || agent.agentTrust?.enabled === false
    || agent.sourceDigest && agent.sourceDigest !== context.sourceDigest) {
    return error('agent_forbidden')
  }
  if (!agent.actions.includes('*') && !['agent:access', action].every(value => agent.actions.includes(value))) return error('action_forbidden')
  if (action === sdkPtcRootPermission && !agent.actions.includes(action)) return error('action_forbidden')
  return agent
}

function assertAgentPolicy(config: BusinessAccessConfig, context: BusinessContext, action: string, operation: BusinessOperation) {
  const { serverId } = operation
  const agent = sdkAgent(config, context, action)
  if (agent.serverIds && !agent.serverIds.includes(serverId)) return error('agent_forbidden')
  assertSdkRegisteredOperation(config, operation)
  if (agent.toolPolicies?.some(policy => policy.serverId === serverId)) {
    return error(operation.kind === 'read' ? 'sdk_tool_policy_unsupported' : 'sdk_message_policy_unsupported')
  }
}

function boundProviders(owner: ActionAuthority, config: BusinessAccessConfig, registration: SdkMachineRegistration,
  scope: SdkMachineEvidence['scope'], action: Pick<Action, 'assess' | 'policy'>) {
  const rows = (config.gateway?.providerRegistrations as GatewayProviderRegistration[] | undefined) ?? []
  if (owner.revision(registration.providers, rows) !== scope.providerBindingRevision) return error('sdk_machine_binding_changed', 409)
  const policy = rows.find(row => row.kind === 'accessAuthorization' && row.id === registration.providers.accessAuthorization)
  if (!policy || !owner.supports(policy, action.policy)) return error('sdk_message_policy_unavailable', 503)
  const riskId = registration.providers.riskAssessment
  const assessment = riskId ? rows.find(row => row.kind === 'riskAssessment' && row.id === riskId) : undefined
  if (riskId && (!assessment || !owner.supports(assessment, action.assess))) return error('risk_provider_unavailable', 503)
  return { policy, assessment }
}

function assertRegistration(registration: SdkMachineRegistration | undefined, subjectId: string,
  scope: SdkMachineEvidence['scope']): asserts registration is SdkMachineRegistration {
  const { providerBindingRevision: _revision, ...identity } = scope
  if (!registration || registration.subjectId !== subjectId || !isDeepStrictEqual(registration.scope, identity)) {
    return error('sdk_machine_binding_changed', 409)
  }
}

function advertisedSdkTool(owner: ActionAuthority, config: BusinessAccessConfig, context: BusinessContext,
  agent: ReturnType<typeof sdkAgent>, tool: SdkPublishedTool) {
  const { serverId, operationId, method, schemaDigest } = tool
  if (agent.serverIds && !agent.serverIds.includes(serverId) || agent.toolPolicies?.some(policy => policy.serverId === serverId)) return false
  const rules = config.operations?.filter(value => value.serverId === serverId && value.operationId === operationId) ?? []
  const [rule] = rules
  if (rules.length !== 1 || !rule || rule.kind !== 'read' || rule.method !== method || rule.confirmation
    || rule.schemaDigest !== undefined && rule.schemaDigest !== schemaDigest) return false
  try {
    owner.control.assertRestrictions({ ...context, scope: { ...context.scope, serverId } }, ['agent:access', 'read', operationId], serverId)
    return true
  } catch { return false }
}

async function listSdkToolCatalogue(owner: ActionAuthority, evidence: SdkMachineEvidence, sessionId: string, signal: AbortSignal) {
  if (!sessionPattern.test(sessionId)) return error('sdk_tool_request_invalid', 400)
  const active = AbortSignal.any([signal, owner.lifetime])
  const verified = await owner.verify(evidence, active)
  const { scope } = verified.evidence
  const [registration] = await Promise.all([owner.read(scope.instanceId, scope.operationId), owner.control.refreshAuthority(false)])
  active.throwIfAborted()
  assertRegistration(registration, verified.subject.id, scope)
  const groups = registration.nativeMcpGroupIds
  const directory = owner.publications()
  if (!groups?.length || !directory?.list) return error('sdk_tool_publication_unavailable', 503)
  const config = owner.control.config()
  owner.control.assertControlAvailable(config)
  boundProviders(owner, config, registration, scope, { assess: 'operation', policy: 'operation' })
  const context = sdkContext(verified.subject, scope, sessionId)
  const agent = sdkAgent(config, context, 'read')
  const revision = owner.control.currentRestrictionVersion()
  const tools = await directory.list(groups, active, { agentId: scope.agentId, instanceId: scope.instanceId })
  const [current] = await Promise.all([owner.read(scope.instanceId, scope.operationId), owner.control.refreshAuthority(false)])
  active.throwIfAborted()
  if (!isDeepStrictEqual(current, registration) || owner.publications() !== directory || !future(verified.expiresAt)
    || !isDeepStrictEqual(owner.control.config(), config) || owner.control.currentRestrictionVersion() !== revision) return error('authorization_changed')
  return tools.filter(tool => groups.includes(tool.groupId) && advertisedSdkTool(owner, config, context, agent, tool))
}

function assertFact(fact: RiskFact, request: AuthorizationRequest, assessment: GatewayProviderRegistration, assessAction: string) {
  const { scope, operation, input } = authorizationBinding(request)
  const { serverId, operationId, method, kind, target } = operation
  const expected = { serverId, operationId, method, kind, targetDigest: digest(target), inputDigest: digest(input) }
  if (!validRiskFact(fact) || fact.status !== 'assessed' || !['low', 'high'].includes(fact.level ?? '')
    || fact.source !== controlProviderSource(assessment) || !future(fact.expiresAt)
    || !Number.isFinite(Date.parse(fact.observedAt)) || Date.parse(fact.observedAt) > Date.now()
    || !isDeepStrictEqual(fact.scope, scope) || !isDeepStrictEqual(fact.operationBinding, expected)) return error('risk_fact_unavailable', 503)
  if (fact.signals.some(value => riskDenial(value, [operationId, kind, assessAction]))) return error('risk_restricted')
}

async function assessAction(owner: ActionAuthority, request: AuthorizationRequest, action: ProviderStage,
  assessment: GatewayProviderRegistration | undefined, signal: AbortSignal): Promise<AuthorizationRequest['risk']> {
  if (!assessment) return { enabled: false, status: 'disabled', facts: [] }
  const { serverId, operationId, kind, target, method } = request.operation
  const fact = structuredClone(await owner.resolve('riskAssessment', assessment).assess({
    context: structuredClone(request.context), action, validatedArgs: structuredClone(request.operation.args),
    resources: structuredClone(request.operation.resources ?? []), operationBinding: { serverId, operationId, kind, target, method }, conditionRequest: {},
  }, signal))
  assertFact(fact, request, assessment, action)
  return { enabled: true, status: 'assessed', facts: [fact] }
}

function assertDecision(decision: ExternalAccessDecision, request: AuthorizationRequest) {
  if (decision?.protocolVersion !== 1 || decision.binding !== authorizationBinding(request).binding
    || typeof decision.requestId !== 'string' || !decision.requestId || typeof decision.policyVersion !== 'string'
    || !decision.policyVersion || !future(decision.expiresAt)) return error('sdk_message_decision_invalid', 503)
  if (decision.decision === 'confirm') return error('confirmation_required')
  if (decision.decision !== 'allow') return error('tool_policy_denied')
}

function sdkContext(subject: BusinessContext['subject'], scope: SdkMachineEvidence['scope'], sessionId: string, serverId?: string): BusinessContext {
  return { requestId: randomUUID(), subject, sourceDigest: scope.sourceDigest, scope: {
    workspaceId: scope.workspaceId, agentId: scope.agentId, instanceId: scope.instanceId, runtimeGeneration: scope.runtimeGeneration,
    subjectId: subject.id, sessionId, serverId,
  } }
}

async function selectAction(owner: ActionAuthority, evidence: SdkMachineEvidence, action: Action, signal: AbortSignal) {
  const verified = await owner.verify(evidence, signal)
  const { scope } = verified.evidence
  const [registration] = await Promise.all([owner.read(scope.instanceId, scope.operationId), owner.control.refreshAuthority(false)])
  signal.throwIfAborted()
  assertRegistration(registration, verified.subject.id, scope)
  const resolved = await action.resolve(registration, signal)
  const { operation, directory, publication } = resolved
  signal.throwIfAborted()
  if (!future(verified.expiresAt)) return error('sdk_machine_evidence_invalid', 401)
  const config = owner.control.config()
  owner.control.assertControlAvailable(config)
  const context = sdkContext(verified.subject, scope, action.sessionId, operation.serverId)
  assertAgentPolicy(config, context, action.permission, operation)
  owner.control.assertRestrictions(context, ['agent:access', action.permission, operation.kind, operation.operationId], operation.serverId)
  return { ...resolved, context, ...boundProviders(owner, config, registration, scope, action), expiresAt: verified.expiresAt,
    binding: { directory, revision: digest([registration, verified.subject, config, owner.control.currentRestrictionVersion(), publication]) } }
}

function ptcRootAction(sessionId: string, request?: SdkPtcRootRequest): Action {
  return { sessionId, permission: sdkPtcRootPermission, assess: 'operation', policy: 'operation',
    resolve: () => ({ operation: { ...sdkPtcRootOperation, ...(request && { args: request }), resources: [{ kind: 'session', id: sessionId }] } }) }
}

function ptcPolicyAvailable(policy: GatewayProviderRegistration): boolean {
  const mode = controlProviderSelection(policy, 'accessAuthorization').mode
  if (mode !== 'local') return true
  const { serverId, operationId } = sdkPtcRootOperation
  return policy.settings?.rules?.find(rule => rule.serverId === serverId && rule.operationId === operationId)?.decision === 'allow'
}

async function authorize(owner: ActionAuthority, evidence: SdkMachineEvidence, action: Action, signal: AbortSignal,
  review?: (binding: ActionBinding) => void) {
  const active = AbortSignal.any([signal, owner.lifetime])
  active.throwIfAborted()
  const candidate = structuredClone(evidence)
  const initial = await selectAction(owner, candidate, action, active)
  review?.(initial.binding)
  const assertCurrent = async () => {
    const current = await selectAction(owner, candidate, action, active)
    if (!sameBinding(initial.binding, current.binding) || !isDeepStrictEqual(current.operation, initial.operation)
      || !future(initial.expiresAt) || !future(current.expiresAt)) return error('authorization_changed')
    review?.(current.binding)
    return current.expiresAt
  }
  const request: AuthorizationRequest = { context: initial.context, operation: initial.operation, risk: { enabled: false, status: 'disabled', facts: [] } }
  request.risk = await assessAction(owner, request, action.assess, initial.assessment, active)
  if (initial.assessment) {
    await assertCurrent()
    assertFact(request.risk.facts[0]!, request, initial.assessment, action.assess)
  }
  const decision = structuredClone(await owner.resolve('accessAuthorization', initial.policy).decide(structuredClone(request), active))
  assertDecision(decision, request)
  const currentExpiresAt = await assertCurrent()
  assertDecision(decision, request)
  if (initial.assessment) assertFact(request.risk.facts[0]!, request, initial.assessment, action.assess)
  active.throwIfAborted()
  const deadlines = [initial.expiresAt, currentExpiresAt, decision.expiresAt, ...request.risk.facts.map(fact => fact.expiresAt)]
  return { publication: initial.publication, binding: initial.binding, expiresAt: Math.min(...deadlines.map(Date.parse)) }
}

export function createSdkActionAuthority(owner: ActionAuthority) {
  const issued = new WeakMap<SdkToolAuthorization, { requestDigest: string; binding: ActionBinding }>()

  function checkIssued(request: SdkToolRequest, authorization: SdkToolAuthorization) {
    const grant = issued.get(authorization)
    if (!grant || grant.requestDigest !== digest(request) || authorization.expiresAt <= Date.now()) return error('authorization_changed')
    return (binding: ActionBinding) => {
      if (!sameBinding(grant.binding, binding) || authorization.expiresAt <= Date.now()) return error('authorization_changed')
    }
  }

  function readAction(request: SdkToolRequest): Action {
    return { sessionId: request.sessionId, permission: 'read', assess: 'operation', policy: 'operation',
      resolve: (registration, active) => publishedTool(owner, registration, request, active) }
  }

  return {
    listSdkToolCatalogue(evidence: SdkMachineEvidence, sessionId: string, signal: AbortSignal) {
      return listSdkToolCatalogue(owner, evidence, sessionId, signal)
    },
    async authorizeSdkMessage(evidence: SdkMachineEvidence, input: SdkMessage, signal: AbortSignal) {
      const message = checkedMessage(input)
      await authorize(owner, evidence, { ...phases[message.phase], sessionId: message.sessionId, resolve: () => ({ operation: operationFor(message) }) }, signal)
    },
    async checkSdkPtcEligibility(evidence: SdkMachineEvidence, sessionId: string, signal: AbortSignal): Promise<boolean> {
      const active = AbortSignal.any([signal, owner.lifetime])
      active.throwIfAborted()
      if (typeof sessionId !== 'string' || !sessionPattern.test(sessionId)) return false
      try {
        const { policy } = await selectAction(owner, evidence, ptcRootAction(sessionId), active)
        return ptcPolicyAvailable(policy)
      } catch {
        active.throwIfAborted()
        return false
      }
    },
    async authorizeSdkPtcRoot(evidence: SdkMachineEvidence, input: SdkPtcRootRequest, signal: AbortSignal) {
      const request = checkedPtcRoot(input)
      const { expiresAt } = await authorize(owner, evidence, ptcRootAction(request.sessionId, request), signal)
      return { expiresAt }
    },
    async authorizeSdkTool(evidence: SdkMachineEvidence, input: SdkToolRequest, signal: AbortSignal): Promise<SdkToolAuthorization> {
      const request = checkedTool(input)
      const { publication, expiresAt, binding } = await authorize(owner, evidence, readAction(request), signal)
      if (!publication || expiresAt <= Date.now()) return error('authorization_changed')
      const authorization = Object.freeze({ get publication() { return structuredClone(publication) }, expiresAt })
      issued.set(authorization, { requestDigest: digest(request), binding })
      return authorization
    },
    async recheckSdkToolAuthorization(evidence: SdkMachineEvidence, input: SdkToolRequest, authorization: SdkToolAuthorization,
      signal: AbortSignal): Promise<void> {
      const request = checkedTool(input)
      await authorize(owner, evidence, readAction(request), signal, checkIssued(request, authorization))
    },
    async authorizeSdkCompositionLeaf(evidence: SdkMachineEvidence, input: SdkToolRequest, authorization: SdkToolAuthorization,
      operation: BusinessOperation, proofDigest: string, signal: AbortSignal): Promise<void> {
      const request = checkedTool(input)
      const review = checkIssued(request, authorization)
      if (typeof proofDigest !== 'string' || !digestPattern.test(proofDigest)
        || authorization.publication.readProofDigest !== proofDigest) return error('authorization_changed')
      const leaf = checkedCompositionLeaf(operation)
      await authorize(owner, evidence, signedLeafAction(owner, request, leaf, proofDigest), signal, review)
    },
    async authorizeSdkToolResult(evidence: SdkMachineEvidence, input: SdkToolRequest, authorization: SdkToolAuthorization,
      result: unknown, signal: AbortSignal): Promise<void> {
      const request = checkedTool(input)
      const review = checkIssued(request, authorization)
      const { encoded } = checkedJson(result, 'sdk_tool_result_invalid', sdkToolResultMaxBytes)
      await authorize(owner, evidence, {
        sessionId: request.sessionId, permission: 'publish', assess: 'publish', policy: 'publish',
        async resolve(registration, active) {
          const selected = await publishedTool(owner, registration, request, active)
          const { operation } = selected
          return { ...selected, operation: { ...operation, args: encoded, resources: [...operation.resources,
            { kind: 'mcp-tool-input', id: digest(request.arguments) }] } }
        },
      }, signal, review)
    },
  }
}

function sameBinding(expected: ActionBinding, current: ActionBinding) {
  return expected.directory === current.directory && expected.revision === current.revision
}
