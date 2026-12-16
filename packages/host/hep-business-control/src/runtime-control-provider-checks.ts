import { isDeepStrictEqual } from 'node:util'
import { controlProviderSource, type BusinessContext, type BusinessOperation, type InstanceBinding, type RiskFact } from '../contracts/contract.ts'
import { controlConfigurationDigest, type ControlAdapterResolver } from '../contracts/provider-adapter.ts'
import { sdkMachineFixtureRead, type ProviderCheck, type ProviderCheckResult, type SdkMachineFixtureCheck,
  type SdkMachineFixtureIdentity } from '@harness-engineering-platform/hep-business-control/runtime-transport'
import { sdkFixtureEvidenceMethod, sdkFixtureSubject, sdkMachineFixtureRule, sdkMachineFixtureSource, validSdkMachineFixtureCheck } from '../contracts/sdk-machine-fixture.ts'
import { digest, error, future, iso } from './runtime-control-helpers.ts'
import { gatewayRegistration, riskMeaning } from './runtime-control-policy.ts'
import type { BusinessControl } from './runtime-control.ts'

type ProviderCheckOwner = {
  control: Pick<BusinessControl, 'config' | 'agentStatus' | 'revalidateIdentity' | 'assert' | 'updateRisk'>
  registered(instanceId: string): InstanceBinding | undefined
  available(): boolean
  provider: ControlAdapterResolver['resolve']
  riskFacts(context: BusinessContext, operation: BusinessOperation): RiskFact[]
}

function sdkMachineFixtureBinding(owner: ProviderCheckOwner, binding: InstanceBinding, revision: string | undefined) {
  if (!isDeepStrictEqual(owner.registered(binding.instanceId), binding)) return error('provider_scope_mismatch')
  if (!owner.available()) return error('authorization_unavailable', 503)
  const config = owner.control.config(binding)
  const instance = gatewayRegistration(config, binding.agentId, binding.instanceId)
  if (instance?.accessMode !== 'authenticated' || instance.identityMode !== 'published' || instance.sourceDigest !== binding.sourceDigest) {
    return error('provider_scope_mismatch')
  }
  const { authentication, identityTrust } = config
  if (!instance.providerBindings?.authentication || !instance.providerBindings.identityTrust
    || !authentication || !identityTrust || digest([authentication, identityTrust]) !== revision) return error('provider_binding_changed', 409)
  const issuer = sdkMachineFixtureSource(authentication, 'authenticate')
  if (!issuer || issuer !== sdkMachineFixtureSource(identityTrust, 'trust')) return error('provider_binding_changed', 409)
  const status = owner.control.agentStatus(binding.instanceId)
  if (status.trust.status !== 'trusted' || status.authentication.status !== 'verified' || !status.authentication.expiresAt) {
    return error(status.trust.reason, 403)
  }
  const agent = config.agents.find(agent => agent.agentId === binding.agentId)
  const operation = sdkMachineFixtureRule(config)
  if (!agent?.actions.includes('read') || !agent.serverIds?.includes(sdkMachineFixtureRead.serverId) || !operation) {
    return error('sdk_fixture_read_unregistered')
  }
  if (operation.confirmation) return error('confirmation_required')
  if (config.riskAssessment || config.accessAuthorization || agent.toolPolicies?.length) return error('sdk_fixture_policy_unsupported')
  return { authentication, identityTrust, issuer, agent, channelExpiry: status.authentication.expiresAt }
}

async function checkSdkMachineFixtureIdentity(owner: ProviderCheckOwner, binding: InstanceBinding, context: BusinessContext | undefined, check: SdkMachineFixtureCheck,
  revision: string | undefined, signal: AbortSignal): Promise<SdkMachineFixtureIdentity> {
  if (context !== undefined || !validSdkMachineFixtureCheck(check)) return error('provider_request_invalid', 400)
  const selected = sdkMachineFixtureBinding(owner, binding, revision)
  const authentication = owner.provider('authentication', selected.authentication)
  const trustProvider = owner.provider('identityTrust', selected.identityTrust)
  if (!authentication.authenticateSdkFixture || !trustProvider.resolveSdkFixture) return error('provider_unavailable', 503)
  const authenticated = await authentication.authenticateSdkFixture(check.credential, signal)
  if (authenticated.kind !== 'authenticated') return error(authenticated.reason, authenticated.kind === 'unavailable' ? 503 : 401)
  const { evidence } = authenticated
  if (evidence.issuer !== selected.issuer || evidence.method !== sdkFixtureEvidenceMethod || !sdkFixtureSubject.test(evidence.externalSubject)
    || !selected.agent.subjects.includes(evidence.externalSubject) || !evidence.credentialRef || !future(evidence.expiresAt)) return error('identity_invalid', 401)
  const trust = await trustProvider.resolveSdkFixture(evidence, signal)
  if (trust.kind !== 'trusted') return error(trust.reason, trust.kind === 'unknown' ? 503 : 401)
  const current = sdkMachineFixtureBinding(owner, binding, revision)
  if (trust.subject.kind !== 'service' || trust.subject.id !== evidence.externalSubject || trust.subject.identitySource !== current.issuer
    || !current.agent.subjects.includes(trust.subject.id)) return error('identity_invalid', 401)
  const expiry = Math.min(Date.parse(evidence.expiresAt), Date.parse(trust.expiresAt), Date.parse(current.channelExpiry))
  if (!(expiry > Date.now())) return error('identity_expired', 401)
  signal.throwIfAborted()
  return { subject: { id: trust.subject.id, kind: 'service', identitySource: current.issuer }, binding: { ...binding }, operation: sdkMachineFixtureRead,
    verifiedAt: iso(), expiresAt: new Date(expiry).toISOString() }
}

export async function checkRuntimeProvider(owner: ProviderCheckOwner, binding: InstanceBinding, context: BusinessContext | undefined, check: ProviderCheck,
  revision: string | undefined, signal: AbortSignal): Promise<ProviderCheckResult> {
  if (check?.kind === 'sdkMachineFixtureIdentity') {
    return { kind: check.kind, value: await checkSdkMachineFixtureIdentity(owner, binding, context, check, revision, signal) }
  }
  if (!['identityTrust', 'riskAssessment', 'accessAuthorization'].includes(check?.kind)) return error('provider_request_invalid', 400)
  const config = owner.control.config(binding)[check.kind]
  if (!config?.providerPluginId || controlConfigurationDigest(check.kind, config) !== revision) return error('provider_binding_changed', 409)
  if (check.kind === 'identityTrust') {
    const value = await owner.provider(check.kind, config).resolve(check.evidence, signal)
    return { kind: check.kind, value }
  }
  if (!context || context.sourceDigest !== binding.sourceDigest || (['workspaceId', 'agentId', 'instanceId', 'runtimeGeneration'] as const)
    .some(key => context.scope[key] !== binding[key])) return error('provider_scope_mismatch', 403)
  await owner.control.revalidateIdentity(context, signal)
  owner.control.assert(context, 'agent:access', [{ kind: 'agent', id: binding.agentId }])
  if (check.kind === 'riskAssessment') {
    const value = await owner.provider(check.kind, config).assess({ ...check.input, context }, signal)
    owner.control.updateRisk(value)
    return { kind: check.kind, value }
  }
  const request = { ...check.input, context }
  const assessment = owner.control.config(binding).riskAssessment
  if (assessment?.providerPluginId) {
    const current = owner.riskFacts(context, request.operation)
      .filter(fact => fact.source === controlProviderSource(assessment))
    const verified = current.filter(item => request.risk.facts.some(fact => item.id === fact.id && item.version === fact.version
      && digest(item.operationBinding ?? null) === digest(fact.operationBinding ?? null) && riskMeaning(item) === riskMeaning(fact)))
    request.risk = { enabled: true, status: verified.length && verified.length === request.risk.facts.length ? 'assessed' : 'unknown', facts: verified }
  }
  return { kind: check.kind, value: await owner.provider(check.kind, config).decide(request, signal) }
}
