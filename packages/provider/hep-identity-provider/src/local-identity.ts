import { createHash, createHmac, timingSafeEqual } from 'node:crypto'
import { controlProviderSource, type IdentityEvidence, type LocalProviderSettings, type ProviderConfig,
  type SdkMachineEvidence, type SdkMachineScope } from '@harness-engineering-platform/hep-business-control/contract'
import { localSdkMachineSubject } from '@harness-engineering-platform/hep-business-control/local-identity-settings'
import type { ControlAdapters } from '@harness-engineering-platform/hep-business-control/provider-adapter'

const lifetimeMs = 60_000
const webMethod = 'business-bearer'
const sdkMethod = 'sdk-machine-credential'
const future = () => new Date(Date.now() + lifetimeMs).toISOString()
const tokenEqual = (a: string, b: string) => timingSafeEqual(createHash('sha256').update(a).digest(), createHash('sha256').update(b).digest())
type ReadCredential = (ref: string) => Promise<string | undefined>
const stamp = (secret: string, e: IdentityEvidence, version: string, scope?: SdkMachineScope) => {
  const fields = [e.issuer, e.externalSubject, e.method, e.verifiedAt, e.expiresAt, version]
  return createHmac('sha256', secret).update(JSON.stringify(scope ? [...fields, scope] : fields)).digest('base64url')
}

function machineScope(input: SdkMachineScope | undefined, audience: string | undefined): SdkMachineScope | undefined {
  if (!input) return
  const { workspaceId, agentId, instanceId, runtimeInstanceId, runtimeGeneration, operationId, sourceRef, sourceDigest,
    providerBindingRevision, runtimeKind } = input
  const scope = { workspaceId, agentId, instanceId, runtimeInstanceId, runtimeGeneration, operationId, sourceRef, sourceDigest, providerBindingRevision }
  if (!Object.values(scope).every(value => typeof value === 'string' && value.length)
    || !/^git:[a-f0-9]{40}$/.test(sourceRef)
    || !/^sha256:[a-f0-9]{64}$/.test(sourceDigest)
    || audience !== `${agentId}/${instanceId}`
    || runtimeKind !== undefined && runtimeKind !== 'standalone-dsh') return
  return runtimeKind === undefined ? scope : { ...scope, runtimeKind }
}

function currentEvidence(evidence: IdentityEvidence) {
  const now = Date.now(), expires = Date.parse(evidence.expiresAt), issued = Date.parse(evidence.verifiedAt)
  return issued <= now && expires > now && expires - issued <= lifetimeMs + 100
}

const isHuman = (row: NonNullable<LocalProviderSettings['subjects']>[number]) =>
  row.kind === undefined || row.kind === 'human'

export function localAuthentication(config: ProviderConfig, read: ReadCredential): ControlAdapters['authentication'] {
  return { async authenticate(input, signal) {
    const token = /^Bearer ([^\s]+)$/i.exec(input.headers.authorization ?? input.headers.Authorization ?? '')?.[1]
    if (!token) return { kind: 'missing', reason: 'credential_missing' }
    const pathname = new URL(input.path, 'http://business').pathname
    const audience = /\/agents\/([a-z][a-z0-9-]*)\/instances\/([a-z][a-z0-9-]*)(?:\/|$)/.exec(pathname)?.slice(1).join('/')
    if (audience !== config.settings!.audience) return { kind: 'invalid', reason: 'credential_audience_mismatch' }
    let match: { secret: string; row: NonNullable<LocalProviderSettings['subjects']>[number] } | undefined
    for (const row of config.settings!.subjects!.filter(isHuman)) {
      signal.throwIfAborted()
      const secret = await read(row.credentialRef)
      signal.throwIfAborted()
      if (!secret || !tokenEqual(secret, token)) continue
      if (match) return { kind: 'invalid', reason: 'credential_ambiguous' }
      match = { secret, row }
    }
    if (match) {
      const { secret, row } = match
      const evidence: IdentityEvidence = { issuer: controlProviderSource(config), externalSubject: row.id, method: webMethod, verifiedAt: new Date().toISOString(), expiresAt: future() }
      evidence.credentialRef = stamp(secret, evidence, row.credentialVersion)
      return { kind: 'authenticated', evidence }
    }
    return { kind: 'invalid', reason: 'credential_invalid' }
  }, async issueSdkMachine(request, signal) {
    signal.throwIfAborted()
    const scope = machineScope(request?.scope, config.settings?.audience)
    if (!scope) return { kind: 'invalid', reason: 'credential_scope_mismatch' }
    const row = localSdkMachineSubject(config.settings, `${scope.agentId}/${scope.instanceId}`, request.subjectId)
    if (!row) return { kind: 'invalid', reason: 'subject_revoked' }
    const secret = await read(row.credentialRef)
    signal.throwIfAborted()
    if (!secret) return { kind: 'unavailable', reason: 'authentication_unavailable' }
    const evidence: SdkMachineEvidence = { issuer: controlProviderSource(config), externalSubject: row.id, method: sdkMethod,
      verifiedAt: new Date().toISOString(), expiresAt: future(), scope }
    evidence.credentialRef = stamp(secret, evidence, row.credentialVersion, scope)
    return { kind: 'authenticated', evidence }
  } }
}

export function localIdentityTrust(config: ProviderConfig, read: ReadCredential): ControlAdapters['identityTrust'] {
  return { async resolve(evidence, signal) {
    signal.throwIfAborted()
    if (evidence.method !== webMethod || evidence.issuer !== controlProviderSource(config)
      || !currentEvidence(evidence) || !evidence.credentialRef) return { kind: 'untrusted', reason: 'credential_invalid' }
    const row = config.settings!.subjects!.find(item => item.id === evidence.externalSubject && isHuman(item))
    if (!row) return { kind: 'untrusted', reason: 'subject_revoked' }
    const secret = await read(row.credentialRef)
    signal.throwIfAborted()
    if (!secret || !tokenEqual(stamp(secret, evidence, row.credentialVersion), evidence.credentialRef)) return { kind: 'untrusted', reason: 'credential_revoked' }
    return { kind: 'trusted', subject: { id: row.id, kind: 'human', identitySource: evidence.issuer }, trustVersion: row.credentialVersion, expiresAt: evidence.expiresAt }
  }, async trustSdkMachine(evidence, signal) {
    signal.throwIfAborted()
    const scope = machineScope(evidence?.scope, config.settings?.audience)
    if (!scope || evidence.method !== sdkMethod || evidence.issuer !== controlProviderSource(config)
      || !currentEvidence(evidence) || typeof evidence.credentialRef !== 'string' || !evidence.credentialRef) {
      return { kind: 'untrusted', reason: 'credential_invalid' }
    }
    const proof = { ...evidence, scope, credentialRef: evidence.credentialRef }
    const row = localSdkMachineSubject(config.settings, `${scope.agentId}/${scope.instanceId}`, proof.externalSubject)
    if (!row) return { kind: 'untrusted', reason: 'subject_revoked' }
    const secret = await read(row.credentialRef)
    signal.throwIfAborted()
    if (!secret || !currentEvidence(proof) || !tokenEqual(stamp(secret, proof, row.credentialVersion, scope), proof.credentialRef)) {
      return { kind: 'untrusted', reason: 'credential_revoked' }
    }
    return { kind: 'trusted', subject: { id: row.id, kind: 'service', identitySource: proof.issuer },
      trustVersion: row.credentialVersion, expiresAt: proof.expiresAt }
  } }
}
