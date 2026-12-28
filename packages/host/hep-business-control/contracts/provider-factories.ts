import { httpControlEndpoint, type BusinessProviderKind, type ProviderConfig } from './contract.ts'
import type { ControlAdapterFactory, ControlAdapters, ControlProvider } from './provider-adapter.ts'
import { validateLocalControl } from './local-provider-settings.ts'
import { HttpAuthenticationProvider, HttpIdentityTrustProvider } from './http-identity-wire.ts'
import { HttpRiskAssessmentProvider } from './http-assessment-wire.ts'
import { HttpAccessAuthorizationProvider } from './http-policy-wire.ts'

export const runtimeHttpAdapters: { [K in keyof ControlAdapters]: ControlAdapterFactory<K> } = {
  authentication: (config: ProviderConfig) => new HttpAuthenticationProvider(config),
  identityTrust: (config: ProviderConfig) => new HttpIdentityTrustProvider(config),
  riskAssessment: (config: ProviderConfig) => new HttpRiskAssessmentProvider(config),
  accessAuthorization: (config: ProviderConfig) => new HttpAccessAuthorizationProvider(config),
}

export function httpControlProvider<K extends keyof ControlAdapters>(providerId: string, kind: K, stages: ControlProvider<K>['stages'],
  create: ControlAdapterFactory<K> = runtimeHttpAdapters[kind]): ControlProvider<K> {
  return { providerId, version: '1.0.0', modes: ['web', 'sdk', 'external'], stages,
    configuration(config) {
      const url = new URL(httpControlEndpoint(config))
      if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.hash || url.search) throw new Error('HTTP 控制服务地址无效')
    },
    create,
  }
}

export function localControlProvider<K extends BusinessProviderKind>(providerId: string, kind: K, stages: ControlProvider<K>['stages'], create: ControlAdapterFactory<K>): ControlProvider<K> {
  return { providerId, version: '1.0.0', modes: ['web', 'sdk', 'external'], stages, configuration: value => validateLocalControl(kind, value), create }
}
