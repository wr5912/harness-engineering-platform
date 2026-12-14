import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import test from 'node:test'
import { businessProviderBindingDigest, validateProviderRegistrations } from '@harness-engineering-platform/hep-business-control/configuration'
import { builtinProviderIds, controlIdentityIssuer, controlProviderSource } from '@harness-engineering-platform/hep-business-control/contract'
import { controlConfigurationDigest, providerKey } from '@harness-engineering-platform/hep-business-control/provider-adapter'

const localIdentity = {
  id: 'sign-in', kind: 'authentication', providerPluginId: 'hep-identity-local', implementationVersion: '1.0.0',
  settings: { audience: 'demo/dev', subjects: [{ id: 'demo-user', credentialRef: 'HEP_CONTROL_IDENTITY_DEMO', credentialVersion: 'v1' }] },
}

const httpIdentity = {
  id: 'external-sign-in', kind: 'authentication', providerPluginId: 'hep-identity-http', implementationVersion: '1.0.0',
  endpoint: 'http://127.0.0.1:18181/authenticate', timeoutMs: 1200,
}

test('统一标识的两种提供方式保留旧登记选择、来源和签名摘要', () => {
  const providers = builtinProviderIds.authentication
  for (const [mode, legacy] of [['local', localIdentity], ['http', httpIdentity]]) {
    const unified = { ...legacy, providerPluginId: providers.pluginId, providerMode: mode }
    const kind = legacy.kind
    const bindings = { authentication: legacy.id }
    const historicalDigestInput = [kind, legacy.providerPluginId, legacy.implementationVersion, legacy.settings, legacy.endpoint, legacy.timeoutMs, undefined]
    const historicalDigest = createHash('sha256').update(JSON.stringify(historicalDigestInput)).digest('hex')
    const historicalBindingInput = [
      [kind, legacy.id, { providerPluginId: legacy.providerPluginId, implementationVersion: legacy.implementationVersion, settings: legacy.settings, endpoint: legacy.endpoint, timeoutMs: legacy.timeoutMs }],
      ['identityTrust', undefined, undefined], ['riskAssessment', undefined, undefined], ['accessAuthorization', undefined, undefined],
    ]
    const historicalBindingDigest = 'sha256:' + createHash('sha256').update(JSON.stringify(historicalBindingInput)).digest('hex')
    validateProviderRegistrations([legacy])
    validateProviderRegistrations([unified])
    assert.equal(providerKey(kind, unified), providerKey(kind, legacy))
    assert.equal(controlProviderSource(unified), controlProviderSource(legacy))
    assert.equal(controlIdentityIssuer(unified), controlIdentityIssuer(legacy))
    assert.equal(controlConfigurationDigest(kind, legacy), historicalDigest)
    assert.equal(controlConfigurationDigest(kind, unified), historicalDigest)
    assert.equal(businessProviderBindingDigest(bindings, [legacy]), historicalBindingDigest)
    assert.equal(businessProviderBindingDigest(bindings, [unified]), historicalBindingDigest)
  }
})

test('登记拒绝缺少模式、矛盾模式、跨领域身份和混合参数', () => {
  const unified = { ...localIdentity, providerPluginId: builtinProviderIds.authentication.pluginId, providerMode: 'local' }
  assert.throws(() => validateProviderRegistrations([{ ...unified, providerMode: undefined }]), /模式/)
  assert.throws(() => validateProviderRegistrations([{ ...localIdentity, providerMode: 'http' }]), /模式/)
  assert.throws(() => validateProviderRegistrations([{ ...unified, providerPluginId: builtinProviderIds.riskAssessment.pluginId }]), /类型不匹配/)
  assert.throws(() => validateProviderRegistrations([{ ...unified, providerPluginId: 'hep-other-plugin' }]), /模式/)
  assert.throws(() => validateProviderRegistrations([{ ...unified, endpoint: httpIdentity.endpoint }]), /无效/)
  assert.throws(() => validateProviderRegistrations([{ ...httpIdentity, providerPluginId: builtinProviderIds.authentication.pluginId, providerMode: 'http', settings: localIdentity.settings }]), /无效/)
})
