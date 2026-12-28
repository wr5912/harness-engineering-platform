import { createHash } from 'node:crypto'
import { builtinProviderIds, controlProviderSelection } from './contract.ts'
import type { AccessAuthorizationPlugin, AuthenticationResult, BusinessProviderKind, IdentityEvidence, ProviderConfig, RiskAssessmentPlugin,
  SdkMachineAuthenticationResult, SdkMachineEvidence, SdkMachineRequest, TrustResult, UserAuthenticationPlugin, UserIdentityTrustPlugin } from './contract.ts'

export interface ControlAdapters {
  authentication: UserAuthenticationPlugin & {
    authenticateSdkFixture?(credential: string, signal: AbortSignal): Promise<AuthenticationResult>
    issueSdkMachine?(request: SdkMachineRequest, signal: AbortSignal): Promise<SdkMachineAuthenticationResult>
  }
  identityTrust: UserIdentityTrustPlugin & {
    resolveSdkFixture?(evidence: IdentityEvidence, signal: AbortSignal): Promise<TrustResult>
    trustSdkMachine?(evidence: SdkMachineEvidence, signal: AbortSignal): Promise<TrustResult>
  }
  riskAssessment: RiskAssessmentPlugin
  accessAuthorization: AccessAuthorizationPlugin
}

export type ControlAdapterFactory<K extends BusinessProviderKind> = (config: ProviderConfig) => ControlAdapters[K]

export interface ControlProvider<K extends BusinessProviderKind> {
  providerId: string
  version: string
  modes: readonly ('web' | 'sdk' | 'external')[]
  stages: readonly ('login' | 'operation' | 'input' | 'publish')[]
  configuration: (value: ProviderConfig) => void
  create: ControlAdapterFactory<K>
}

export interface ControlAdapterResolver {
  resolve<K extends BusinessProviderKind>(kind: K, config: ProviderConfig): ControlAdapters[K]
}

export const httpProviderIds = { authentication: builtinProviderIds.authentication.http, identityTrust: builtinProviderIds.identityTrust.http,
  riskAssessment: builtinProviderIds.riskAssessment.http, accessAuthorization: builtinProviderIds.accessAuthorization.http } as const

export function providerKey(kind: BusinessProviderKind, config: ProviderConfig) {
  return [kind, controlProviderSelection(config, kind).id ?? httpProviderIds[kind], config.implementationVersion ?? '1.0.0'].join('/')
}

export function controlConfigurationDigest(kind: BusinessProviderKind, config: ProviderConfig): string {
  return createHash('sha256').update(JSON.stringify([kind, controlProviderSelection(config, kind).id, config.implementationVersion, config.settings, config.endpoint, config.timeoutMs, config.testRunId])).digest('hex')
}
