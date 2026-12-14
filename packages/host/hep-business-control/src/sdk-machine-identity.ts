import { isDeepStrictEqual } from 'node:util'
import { controlIdentityIssuer, controlProviderSelection, type AuthenticatedIdentity, type BusinessAccessConfig, type GatewayProviderRegistration,
  type InstanceProviderBindings, type SdkMachineEvidence, type SdkMachineRegistration, type SdkMachineRequest } from '../contracts/contract.ts'
import { localSdkMachineSubject } from '../contracts/local-identity-settings.ts'
import type { ControlAdapterResolver } from '../contracts/provider-adapter.ts'
import { error, future } from './runtime-control-helpers.ts'

type MachineBinding = Pick<SdkMachineRegistration, 'subjectId' | 'providers'> & Pick<SdkMachineRequest['scope'], 'agentId' | 'instanceId'>

type MachineAuthority = {
  read(instanceId: string, operationId: string): Promise<SdkMachineRegistration | undefined>
  config(): BusinessAccessConfig
  revision(bindings: InstanceProviderBindings, rows: GatewayProviderRegistration[]): `sha256:${string}` | undefined
  resolve: ControlAdapterResolver['resolve']
  lifetime: AbortSignal
}

function localSubjectVersion(provider: GatewayProviderRegistration, audience: string, subjectId: string) {
  if (controlProviderSelection(provider, provider.kind).mode !== 'local') return
  const subject = localSdkMachineSubject(provider.settings, audience, subjectId)
  if (!subject) return error('sdk_machine_subject_unavailable', 403)
  return subject.credentialVersion
}

export function createSdkMachineIdentityAuthority(owner: MachineAuthority) {
  function selectBinding({ agentId, instanceId, subjectId, providers }: MachineBinding) {
    const config = owner.config()
    if (!config.enabled || !config.agents.some(agent => agent.enabled && agent.agentId === agentId && agent.subjects.includes(subjectId))) {
      return error('sdk_machine_subject_unavailable', 403)
    }
    const rows = (config.gateway?.providerRegistrations as GatewayProviderRegistration[] | undefined) ?? []
    const providerBindingRevision = owner.revision(providers, rows)
    const authentication = rows.find(row => row.kind === 'authentication' && row.id === providers.authentication)
    const trust = rows.find(row => row.kind === 'identityTrust' && row.id === providers.identityTrust)
    if (!providerBindingRevision || !authentication || !trust) return error('sdk_machine_provider_unavailable', 503)
    const { issueSdkMachine } = owner.resolve('authentication', authentication)
    const { trustSdkMachine } = owner.resolve('identityTrust', trust)
    if (!issueSdkMachine || !trustSdkMachine) return error('sdk_machine_provider_unavailable', 503)
    const audience = `${agentId}/${instanceId}`
    const authenticationVersion = localSubjectVersion(authentication, audience, subjectId)
    const trustVersion = localSubjectVersion(trust, audience, subjectId)
    const issuer = controlIdentityIssuer(authentication)
    if (trustVersion !== undefined && (issuer !== controlIdentityIssuer(trust)
      || authenticationVersion !== undefined && authenticationVersion !== trustVersion)) {
      return error('sdk_machine_subject_unavailable', 403)
    }
    return { providerBindingRevision, issuer, issueSdkMachine, trustSdkMachine }
  }
  async function readSelection(instanceId: string, operationId: string) {
    const record = await owner.read(instanceId, operationId)
    if (!record) return error('sdk_machine_registration_unavailable', 403)
    const selected = selectBinding({ ...record.scope, subjectId: record.subjectId, providers: record.providers })
    const { providerBindingRevision } = selected
    if (record.expectedProviderBindingRevision !== undefined && record.expectedProviderBindingRevision !== providerBindingRevision) {
      return error('sdk_machine_binding_changed', 409)
    }
    const request: SdkMachineRequest = { subjectId: record.subjectId, scope: { ...record.scope, providerBindingRevision } }
    return { ...selected, request }
  }
  async function verifySdkMachineIdentity(evidence: SdkMachineEvidence, signal: AbortSignal): Promise<AuthenticatedIdentity & { evidence: SdkMachineEvidence }> {
    signal = AbortSignal.any([signal, owner.lifetime])
    const candidate = structuredClone(evidence)
    const scope = candidate?.scope
    if (typeof scope?.instanceId !== 'string' || typeof scope.operationId !== 'string'
      || candidate.method !== 'sdk-machine-credential' || !candidate.credentialRef || !future(candidate.expiresAt)) {
      return error('sdk_machine_evidence_invalid', 401)
    }
    signal.throwIfAborted()
    const selected = await readSelection(scope.instanceId, scope.operationId)
    if (!isDeepStrictEqual(scope, selected.request.scope) || candidate.externalSubject !== selected.request.subjectId
      || candidate.issuer !== selected.issuer) return error('sdk_machine_binding_changed', 409)
    const result = await selected.trustSdkMachine(candidate, signal)
    if (result.kind !== 'trusted') return error(result.reason, result.kind === 'unknown' ? 503 : 401)
    const current = await readSelection(scope.instanceId, scope.operationId)
    signal.throwIfAborted()
    if (!isDeepStrictEqual(selected.request, current.request)) return error('sdk_machine_binding_changed', 409)
    if (result.subject.kind !== 'service' || result.subject.id !== current.request.subjectId || result.subject.identitySource !== candidate.issuer) {
      return error('sdk_machine_evidence_invalid', 401)
    }
    const expiry = Math.min(Date.parse(candidate.expiresAt), Date.parse(result.expiresAt))
    if (!(expiry > Date.now())) return error('sdk_machine_evidence_invalid', 401)
    return { subject: { ...result.subject }, evidence: candidate, expiresAt: new Date(expiry).toISOString() }
  }
  return {
    prepareSdkMachineBinding(binding: MachineBinding) {
      owner.lifetime.throwIfAborted()
      return selectBinding(binding).providerBindingRevision
    },
    verifySdkMachineIdentity,
    async issueSdkMachineIdentity(instanceId: string, operationId: string, signal: AbortSignal) {
      signal = AbortSignal.any([signal, owner.lifetime])
      signal.throwIfAborted()
      const { request, issueSdkMachine } = await readSelection(instanceId, operationId)
      const result = await issueSdkMachine(request, signal)
      if (result.kind !== 'authenticated') return error(result.reason, result.kind === 'unavailable' ? 503 : 401)
      if (!isDeepStrictEqual(result.evidence.scope, request.scope)) return error('sdk_machine_binding_changed', 409)
      return verifySdkMachineIdentity(result.evidence, signal)
    },
  }
}
