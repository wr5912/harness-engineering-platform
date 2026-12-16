import { httpControlEndpoint, type AuthenticationInput, type AuthenticationResult, type IdentityEvidence, type ProviderConfig,
  type TrustResult, type UserAuthenticationPlugin, type UserIdentityTrustPlugin } from './contract.ts'
import { isFutureTimestamp, isNonemptyString, postProviderJson } from './provider-http.ts'
import { sdkFixtureCredential, sdkFixtureEvidenceMethod, sdkFixtureSubject, sdkMachineFixtureSource } from './sdk-machine-fixture.ts'

function identityResult(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value))
}

export class HttpAuthenticationProvider implements UserAuthenticationPlugin {
  constructor(config: ProviderConfig) { this.config = config }
  private readonly config: ProviderConfig
  async authenticate(input: AuthenticationInput, signal: AbortSignal): Promise<AuthenticationResult> {
    const authorization = input.headers.authorization ?? input.headers.Authorization
    if (!authorization) return { kind: 'missing', reason: 'credential_missing' }
    const match = /^Bearer ([^\s]+)$/i.exec(authorization)
    if (!match) return { kind: 'unsupported', reason: 'credential_unsupported' }
    return this.checkCredential(match[1], signal)
  }
  async authenticateSdkFixture(credential: string, signal: AbortSignal): Promise<AuthenticationResult> {
    const issuer = sdkMachineFixtureSource(this.config, 'authenticate')
    if (!issuer || !sdkFixtureCredential.test(credential)) return { kind: 'invalid', reason: 'credential_invalid' }
    return this.checkCredential(credential, signal, issuer)
  }
  private async checkCredential(credential: string, signal: AbortSignal, sdkIssuer?: string): Promise<AuthenticationResult> {
    try {
      const result: unknown = await postProviderJson(this.config, { credential }, signal)
      if (!identityResult(result) || result.authenticated !== true
        || !isNonemptyString(result.subjectId) || !isNonemptyString(result.credentialId) || !isFutureTimestamp(result.expiresAt)
        || (sdkIssuer ? result.subjectKind !== 'service' || !sdkFixtureSubject.test(result.subjectId)
          : result.subjectKind !== undefined && result.subjectKind !== 'human')) {
        return { kind: 'invalid', reason: 'credential_invalid' }
      }
      return { kind: 'authenticated', evidence: {
        issuer: sdkIssuer ?? new URL(httpControlEndpoint(this.config)).origin, externalSubject: result.subjectId,
        method: sdkIssuer ? sdkFixtureEvidenceMethod : 'bearer',
        verifiedAt: new Date().toISOString(), expiresAt: result.expiresAt, credentialRef: result.credentialId,
      } }
    } catch { return { kind: 'unavailable', reason: 'authentication_unavailable' } }
  }
}

export class HttpIdentityTrustProvider implements UserIdentityTrustPlugin {
  constructor(config: ProviderConfig) { this.config = config }
  private readonly config: ProviderConfig
  async resolve(evidence: IdentityEvidence, signal: AbortSignal): Promise<TrustResult> {
    if (evidence.method === sdkFixtureEvidenceMethod) return { kind: 'untrusted', reason: 'identity_invalid' }
    return this.checkTrust(evidence, signal, 'human')
  }
  async resolveSdkFixture(evidence: IdentityEvidence, signal: AbortSignal): Promise<TrustResult> {
    const issuer = sdkMachineFixtureSource(this.config, 'trust')
    if (!issuer || issuer !== evidence.issuer || evidence.method !== sdkFixtureEvidenceMethod
      || !sdkFixtureSubject.test(evidence.externalSubject) || !isNonemptyString(evidence.credentialRef)) {
      return { kind: 'untrusted', reason: 'identity_invalid' }
    }
    return this.checkTrust(evidence, signal, 'service')
  }
  private async checkTrust(evidence: IdentityEvidence, signal: AbortSignal, kind: 'human' | 'service'): Promise<TrustResult> {
    if (!isFutureTimestamp(evidence.expiresAt)) return { kind: 'untrusted', reason: 'credential_expired' }
    try {
      const result: unknown = await postProviderJson(this.config, { subjectId: evidence.externalSubject, credentialId: evidence.credentialRef }, signal)
      if (!identityResult(result) || result.valid !== true || result.subjectId !== evidence.externalSubject || !isFutureTimestamp(result.expiresAt)
        || (kind === 'human' ? result.subjectKind !== undefined && result.subjectKind !== kind : result.subjectKind !== kind)) {
        return { kind: 'untrusted', reason: 'identity_invalid' }
      }
      return { kind: 'trusted', subject: { id: result.subjectId, kind, identitySource: evidence.issuer },
        trustVersion: String(result.version ?? '1'), expiresAt: new Date(Math.min(Date.parse(evidence.expiresAt), Date.parse(result.expiresAt))).toISOString() }
    } catch { return { kind: 'unknown', reason: 'identity_unavailable' } }
  }
}
