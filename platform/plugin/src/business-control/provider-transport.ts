import { randomBytes } from 'node:crypto'
import type { BusinessContext, BusinessProviderKind, InstanceBinding, ProviderConfig } from './contracts.ts'
import type { ControlAdapterFactory, ControlAdapterResolver, ControlAdapters } from './provider-registry.ts'
import { controlConfigurationDigest } from './provider-evidence.ts'
import { readBusinessAssertionValue, readBusinessSecret, signBusinessControlAssertion, verifyBusinessControlAssertion, type ProviderCheck } from './transport.ts'
import { readMcpSharedToken } from '../mcp/store.ts'

/** Web 和无浏览器宿主通过同一实例控制通道调用已绑定的宿主实现。 */
export function createRuntimeLocalProviders(config: { binding: InstanceBinding; coordinatorOrigin: string; sharedSecretFile?: string; assetRoot: string },
  unrestricted: () => boolean, lifetime: AbortSignal): ControlAdapterResolver {
  const nonces = new Map<string, number>()
  const url = new URL('/control/' + config.binding.instanceId, config.coordinatorOrigin)
  async function call(provider: ProviderConfig, check: ProviderCheck, context: BusinessContext | undefined, signal: AbortSignal) {
    const open = unrestricted(), nonce = randomBytes(24).toString('base64url')
    const assertion = { binding: config.binding, context, nonce, issuedAt: Date.now(), providerCheck: check,
      providerRevision: controlConfigurationDigest(check.kind, provider) }
    const secret = open ? undefined : readBusinessSecret(config.sharedSecretFile)
    const response = await fetch(url, { method: 'POST', redirect: 'error', headers: { 'content-type': 'application/json',
      ...(open ? { authorization: 'Bearer ' + readMcpSharedToken(config.assetRoot) } : {}) },
      body: JSON.stringify(secret ? signBusinessControlAssertion(secret, assertion, 'POST', url.pathname) : assertion),
      signal: AbortSignal.any([signal, lifetime, AbortSignal.timeout(2500)]) })
    if (!response.ok) throw new Error('实例所选控制服务不可用（HTTP ' + response.status + '）')
    const value = await response.json() as Record<string, unknown>
    const reply = secret ? verifyBusinessControlAssertion(secret, value, 'RESPONSE', url.pathname, config.binding, nonces) : readBusinessAssertionValue(value, config.binding)
    if (reply.requestDigest !== nonce || reply.providerResult?.kind !== check.kind) throw new Error('控制服务回执与当前请求不匹配')
    return reply.providerResult
  }
  const adapters: { [K in BusinessProviderKind]: ControlAdapterFactory<K> } = {
    authentication: () => { throw new Error('入站用户凭据只由统一网关验证') },
    identityTrust: provider => ({ async resolve(evidence, signal) {
      const result = await call(provider, { kind: 'identityTrust', evidence }, undefined, signal)
      if (result.kind !== 'identityTrust') throw new Error('身份服务回执无效')
      return result.value
    } }),
    riskAssessment: provider => ({ async assess({ context, ...input }, signal) {
      const result = await call(provider, { kind: 'riskAssessment', input }, context, signal)
      if (result.kind !== 'riskAssessment') throw new Error('评估服务回执无效')
      return result.value
    } }),
    accessAuthorization: provider => ({ async decide({ context, ...input }, signal) {
      const result = await call(provider, { kind: 'accessAuthorization', input }, context, signal)
      if (result.kind !== 'accessAuthorization') throw new Error('策略服务回执无效')
      return result.value
    } }),
  }
  return { resolve<K extends BusinessProviderKind>(kind: K, provider: ProviderConfig): ControlAdapters[K] {
    return adapters[kind](provider)
  } }
}
