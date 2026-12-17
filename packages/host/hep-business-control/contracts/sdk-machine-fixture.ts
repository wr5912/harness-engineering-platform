import { isDeepStrictEqual } from 'node:util'
import { sdkMachineFixtureRead, type SdkMachineFixtureCheck } from './runtime-transport.ts'
import { controlProviderSelection, type BusinessAccessConfig, type ProviderConfig } from './contract.ts'
import { httpProviderIds } from './provider-adapter.ts'

export const sdkFixtureCredential = /^mock_[A-Za-z0-9_-]{43}$/
export const sdkFixtureSubject = /^machine-[ab]$/
export const sdkFixtureEvidenceMethod = 'sdk-fixture-bearer'

export function validSdkMachineFixtureCheck(check: SdkMachineFixtureCheck): boolean {
  return typeof check.credential === 'string' && sdkFixtureCredential.test(check.credential)
    && Object.keys(check).every(key => ['kind', 'credential', 'operation'].includes(key))
    && isDeepStrictEqual(check.operation, sdkMachineFixtureRead)
}

export function sdkMachineFixtureRule(config: BusinessAccessConfig) {
  return config.operations?.find(rule => !rule.schemaDigest && !rule.queryParameters?.length
    && Object.entries(sdkMachineFixtureRead).every(([key, value]) => rule[key as keyof typeof rule] === value))
}

export function sdkMachineFixtureSource(config: ProviderConfig, action: 'authenticate' | 'trust'): string | undefined {
  if (!config.endpoint || controlProviderSelection(config, 'authentication').id !== httpProviderIds.authentication || config.implementationVersion !== '1.0.0') return
  const endpoint = URL.parse(config.endpoint)
  if (!endpoint || endpoint.protocol !== 'http:' || !['127.0.0.1', '[::1]'].includes(endpoint.hostname)
    || endpoint.username || endpoint.password || endpoint.search || endpoint.hash) return
  const path = /^\/api\/v1\/control\/fixtures\/([A-Za-z0-9_.-]{1,128})\/identity\/(authenticate|trust)$/.exec(endpoint.pathname)
  return path?.[2] === action ? endpoint.origin + '/api/v1/control/fixtures/' + path[1] : undefined
}
