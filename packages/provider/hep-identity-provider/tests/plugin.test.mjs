import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import test from 'node:test'
import { Context } from '@deepseek-ai/cordis'
import * as plugin from '@harness-engineering-platform/hep-identity-provider'
import { HttpAuthenticationProvider, HttpIdentityTrustProvider } from '@harness-engineering-platform/hep-identity-provider/http-identity'

async function setupProvider(t) {
  const ctx = new Context()
  t.after(() => ctx.fiber.dispose())
  const owners = new Set()
  const providers = new Map()
  const ids = { local: 'hep-identity-local', http: 'hep-identity-http' }
  ctx.provide('platformBusinessControl', {
    builtinProviderIds: { authentication: ids, identityTrust: ids },
    providerFactories: {
      localControlProvider: (pluginId, kind, stages, create) => ({ pluginId, kind, stages, create }),
      httpControlProvider: (pluginId, kind, stages, create) => ({ pluginId, kind, stages, create }),
    },
    registerIdentityProvider(owner, kind, provider) {
      assert.equal(kind, provider.kind)
      owners.add(owner)
      const key = provider.kind + '/' + provider.pluginId
      owner.effect(() => {
        providers.set(key, provider)
        return () => providers.delete(key)
      })
    },
  })
  const installed = ctx.plugin(plugin)
  await installed.await()
  return { ctx, installed, owners, providers, ids }
}

test('单个原生插件登记认证与身份信任的 local 和 http 实现，卸载时全部撤销', async t => {
  const { ctx, installed, owners, providers, ids } = await setupProvider(t)
  assert.equal(owners.size, 1)
  assert.deepEqual([...providers.values()].map(({ pluginId, kind, stages }) => [pluginId, kind, stages]), [
    ['hep-identity-local', 'authentication', ['login']],
    ['hep-identity-local', 'identityTrust', ['login', 'operation']],
    ['hep-identity-http', 'authentication', ['login']],
    ['hep-identity-http', 'identityTrust', ['login', 'operation']],
  ])
  const httpConfig = { providerPluginId: ids.http, implementationVersion: '1.0.0', endpoint: 'http://127.0.0.1/identity' }
  const httpAuthentication = providers.get(`authentication/${ids.http}`)
  const httpTrust = providers.get(`identityTrust/${ids.http}`)
  assert.equal(typeof httpAuthentication.create, 'function')
  assert.equal(typeof httpTrust.create, 'function')
  assert.equal(httpAuthentication.create(httpConfig).constructor, HttpAuthenticationProvider)
  assert.equal(httpTrust.create(httpConfig).constructor, HttpIdentityTrustProvider)

  const secret = randomBytes(24).toString('base64url')
  const subject = { id: 'fixture-user', credentialRef: 'HEP_CONTROL_IDENTITY_FIXTURE', credentialVersion: 'v1' }
  const config = { providerPluginId: plugin.name, providerMode: 'local', implementationVersion: '1.0.0',
    settings: { audience: 'fixture-agent/fixture-instance', subjects: [subject] } }
  const input = { transport: 'http', method: 'GET', path: '/agents/fixture-agent/instances/fixture-instance/chat',
    headers: { authorization: 'Bearer ' + secret } }
  const signal = new AbortController().signal
  const authentication = providers.get('authentication/hep-identity-local').create(config)
  const trustProvider = providers.get('identityTrust/hep-identity-local')
  const trust = trustProvider.create(config)
  await assert.rejects(authentication.authenticate(input, signal), /原生凭据服务/)

  let available = true, reads = 0
  ctx.provide('credentials', { async resolve(ref) {
    assert.equal(ref, subject.credentialRef)
    reads++
    return available ? { value: secret } : undefined
  } })
  const wrongAudience = await authentication.authenticate({ ...input, path: '/agents/fixture-agent/instances/other/chat' }, signal)
  assert.deepEqual(wrongAudience, { kind: 'invalid', reason: 'credential_audience_mismatch' })
  assert.deepEqual(await authentication.authenticate({ ...input, headers: {} }, signal), { kind: 'missing', reason: 'credential_missing' })
  assert.equal(reads, 0)

  const authenticated = await authentication.authenticate(input, signal)
  assert.equal(authenticated.kind, 'authenticated')
  const { evidence } = authenticated
  assert.equal(evidence.externalSubject, subject.id)
  assert.equal(evidence.issuer, 'hep-identity-local:1.0.0:fixture-agent/fixture-instance')
  assert.equal(JSON.stringify(evidence).includes(secret), false)
  assert.deepEqual(await trust.resolve(evidence, signal), {
    kind: 'trusted', subject: { id: subject.id, kind: 'human', identitySource: evidence.issuer },
    trustVersion: subject.credentialVersion, expiresAt: evidence.expiresAt,
  })

  const rotated = trustProvider.create({ ...config, settings: { ...config.settings, subjects: [{ ...subject, credentialVersion: 'v2' }] } })
  assert.deepEqual(await rotated.resolve(evidence, signal), { kind: 'untrusted', reason: 'credential_revoked' })
  const removed = trustProvider.create({ ...config, settings: { ...config.settings, subjects: [{ ...subject, id: 'replacement-user' }] } })
  assert.deepEqual(await removed.resolve(evidence, signal), { kind: 'untrusted', reason: 'subject_revoked' })
  available = false
  assert.deepEqual(await trust.resolve(evidence, signal), { kind: 'untrusted', reason: 'credential_revoked' })
  assert.deepEqual(await authentication.authenticate(input, signal), { kind: 'invalid', reason: 'credential_invalid' })
  await installed.dispose()
  assert.equal(providers.size, 0)
})

test('本地机器身份绑定 SDK 执行范围并随凭据失效', async t => {
  const { ctx, providers } = await setupProvider(t)
  t.mock.timers.enable({ apis: ['Date'], now: Date.UTC(2026, 0, 1) })

  const machine = { id: 'fixture-machine', kind: 'service', credentialRef: 'HEP_CONTROL_IDENTITY_MACHINE', credentialVersion: 'v1' }
  const human = { id: 'fixture-human', credentialRef: 'HEP_CONTROL_IDENTITY_HUMAN', credentialVersion: 'v1' }
  const secret = randomBytes(32).toString('base64url')
  let machineSecret = secret
  let credentialReads = 0
  ctx.provide('credentials', { async resolve(ref) {
    credentialReads++
    if (ref === machine.credentialRef && machineSecret) return { value: machineSecret }
    if (ref === human.credentialRef) return { value: 'fixture-human-only' }
  } })

  const config = { providerPluginId: plugin.name, providerMode: 'local', implementationVersion: '1.0.0',
    settings: { audience: 'fixture-agent/fixture-instance', subjects: [machine, human] } }
  const authentication = providers.get('authentication/hep-identity-local').create(config)
  const trustProvider = providers.get('identityTrust/hep-identity-local')
  const trust = trustProvider.create(config)
  const signal = new AbortController().signal
  const scope = { workspaceId: 'workspace-fixture', agentId: 'fixture-agent', instanceId: 'fixture-instance',
    runtimeInstanceId: 'incarnation-fixture', runtimeGeneration: 'generation-fixture', operationId: 'operation-fixture',
    sourceRef: 'git:' + 'a'.repeat(40), sourceDigest: 'sha256:' + 'b'.repeat(64), providerBindingRevision: 'sha256:' + 'c'.repeat(64) }

  assert.equal(typeof authentication.issueSdkMachine, 'function')
  assert.equal(typeof trust.trustSdkMachine, 'function')
  assert.equal((await authentication.issueSdkMachine({ subjectId: human.id, scope }, signal)).kind, 'invalid')
  assert.equal((await authentication.issueSdkMachine({
    subjectId: machine.id, scope: { ...scope, instanceId: 'other-instance' },
  }, signal)).kind, 'invalid')
  assert.equal(credentialReads, 0)

  const issued = await authentication.issueSdkMachine({ subjectId: machine.id, scope }, signal)
  assert.equal(issued.kind, 'authenticated')
  const { evidence } = issued
  assert.deepEqual(evidence.scope, scope)
  assert.notEqual(evidence.scope, scope)
  assert.equal(evidence.method, 'sdk-machine-credential')
  assert.equal(JSON.stringify(evidence).includes(secret), false)
  assert.deepEqual(await trust.trustSdkMachine(evidence, signal), {
    kind: 'trusted', subject: { id: machine.id, kind: 'service', identitySource: evidence.issuer },
    trustVersion: machine.credentialVersion, expiresAt: evidence.expiresAt,
  })

  const replacements = { workspaceId: 'workspace-other', agentId: 'agent-other', instanceId: 'instance-other',
    runtimeInstanceId: 'incarnation-other', runtimeGeneration: 'generation-other', operationId: 'operation-other',
    sourceRef: 'git:' + 'd'.repeat(40), sourceDigest: 'sha256:' + 'd'.repeat(64), providerBindingRevision: 'sha256:' + 'd'.repeat(64) }
  for (const [key, value] of Object.entries(replacements)) {
    const tampered = { ...evidence, scope: { ...scope, [key]: value } }
    assert.equal((await trust.trustSdkMachine(tampered, signal)).kind, 'untrusted', key)
  }

  assert.equal((await trust.resolve(evidence, signal)).kind, 'untrusted')
  assert.equal((await trust.resolve({ ...evidence, method: 'business-bearer' }, signal)).kind, 'untrusted')
  assert.equal((await trust.trustSdkMachine({ ...evidence, method: 'business-bearer' }, signal)).kind, 'untrusted')
  const web = { transport: 'http', method: 'GET', path: '/agents/fixture-agent/instances/fixture-instance/chat',
    headers: { authorization: 'Bearer ' + secret } }
  assert.equal((await authentication.authenticate(web, signal)).kind, 'invalid')

  const rotated = trustProvider.create({ ...config, settings: {
    ...config.settings, subjects: [{ ...machine, credentialVersion: 'v2' }, human],
  } })
  assert.equal((await rotated.trustSdkMachine(evidence, signal)).kind, 'untrusted')
  const removed = trustProvider.create({ ...config, settings: { ...config.settings, subjects: [human] } })
  assert.equal((await removed.trustSdkMachine(evidence, signal)).kind, 'untrusted')
  machineSecret = randomBytes(32).toString('base64url')
  assert.equal((await trust.trustSdkMachine(evidence, signal)).kind, 'untrusted')
  machineSecret = undefined
  assert.equal((await authentication.issueSdkMachine({ subjectId: machine.id, scope }, signal)).kind, 'unavailable')
  assert.equal((await trust.trustSdkMachine(evidence, signal)).kind, 'untrusted')
  machineSecret = secret
  t.mock.timers.tick(60_101)
  assert.equal((await trust.trustSdkMachine(evidence, signal)).kind, 'untrusted')
})
