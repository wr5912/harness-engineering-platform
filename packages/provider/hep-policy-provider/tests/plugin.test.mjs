import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { createServer } from 'node:http'
import test from 'node:test'
import { Context } from '@deepseek-ai/cordis'
import { authorizationBinding } from '@harness-engineering-platform/hep-business-control/authorization-binding'
import * as plugin from '@harness-engineering-platform/hep-policy-provider'
import { HttpAccessAuthorizationProvider } from '@harness-engineering-platform/hep-policy-provider/http-policy'
import { localPolicy } from '@harness-engineering-platform/hep-policy-provider/local-policy'

test('单个原生插件登记两种授权模式并保留文档审批绑定、协议和卸载行为', async t => {
  const ctx = new Context()
  t.after(() => ctx.fiber.dispose())
  const owners = new Set()
  const providers = new Map()
  const ids = { local: 'hep-policy-local', http: 'hep-policy-http' }
  ctx.provide('platformBusinessControl', {
    builtinProviderIds: { accessAuthorization: ids },
    providerFactories: {
      localControlProvider: (pluginId, kind, stages, create) => ({ pluginId, kind, stages, create }),
      httpControlProvider: (pluginId, kind, stages, create) => ({ pluginId, kind, stages, create }),
    },
    registerPolicyProvider(owner, provider) {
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
  assert.equal(owners.size, 1)
  assert.deepEqual([...providers.values()].map(({ pluginId, kind, stages }) => [pluginId, kind, stages]), [
    ['hep-policy-local', 'accessAuthorization', ['operation', 'publish']],
    ['hep-policy-http', 'accessAuthorization', ['operation', 'publish']],
  ])
  const local = [...providers.values()].find(provider => provider.pluginId === ids.local)
  assert.equal(local.create, localPolicy)
  const http = providers.get(`accessAuthorization/${ids.http}`)
  assert.equal(typeof http.create, 'function')
  const document = { serverId: 'fixture-documents', operationId: 'read-document', kind: 'read',
    method: 'read', target: 'fixture-handbook', args: { section: 'overview' }, resources: [{ kind: 'document', id: 'fixture-handbook' }] }
  const settings = { defaultDecision: 'deny', rules: [
    { serverId: document.serverId, operationId: document.operationId, decision: 'allow' },
    { serverId: document.serverId, operationId: 'approve-document', decision: 'confirm' },
  ] }
  const service = local.create({ providerPluginId: plugin.name, providerMode: 'local', implementationVersion: '1.0.0', settings })
  const signal = new AbortController().signal
  const scope = { workspaceId: 'fixture-workspace', agentId: 'document-agent', instanceId: 'fixture-instance',
    runtimeGeneration: 'fixture-generation', sessionId: 'fixture-session' }
  const subject = { id: 'fixture-reviewer', kind: 'human', identitySource: 'fixture-identity' }
  const context = { requestId: 'fixture-document-request', subject,
    scope: { ...scope, subjectId: 'fixture-unverified' }, sourceDigest: 'fixture-source' }
  const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex')
  const now = Date.now()
  const fact = { id: 'fixture-fact', version: 1, scope: { ...scope, subjectId: subject.id, serverId: document.serverId },
    status: 'assessed', level: 'low', source: 'fixture-assessment', signals: [],
    observedAt: new Date(now - 1000).toISOString(), expiresAt: new Date(now + 120_000).toISOString(),
    operationBinding: { serverId: document.serverId, operationId: document.operationId, method: document.method,
      kind: document.kind, targetDigest: hash(document.target), inputDigest: hash(document.args) },
  }
  const request = { context, operation: document, risk: { enabled: true, status: 'assessed', facts: [fact] } }
  const earliest = Date.now()
  const grant = await service.decide(request, signal)
  assert.equal(grant.protocolVersion, 1)
  assert.match(grant.requestId, /^[a-f0-9-]{36}$/)
  assert.equal(grant.decision, 'allow')
  assert.equal(grant.binding, authorizationBinding(request).binding)
  assert.equal(grant.policyVersion, hash(settings))
  assert.ok(Date.parse(grant.expiresAt) >= earliest + 60_000 && Date.parse(grant.expiresAt) <= Date.now() + 60_000)

  const alteredFacts = [
    { ...fact, level: 'high' },
    { ...fact, observedAt: new Date(now + 120_000).toISOString() },
    { ...fact, expiresAt: new Date(now - 10).toISOString() },
    { ...fact, scope: { ...fact.scope, subjectId: 'different-reviewer' } },
    { ...fact, scope: { ...fact.scope, workspaceId: 'different-workspace' } },
    { ...fact, scope: { ...fact.scope, agentId: 'different-agent' } },
    { ...fact, scope: { ...fact.scope, sessionId: 'different-session' } },
    { ...fact, operationBinding: { ...fact.operationBinding, targetDigest: hash('different-document') } },
    { ...fact, operationBinding: { ...fact.operationBinding, inputDigest: hash({ section: 'other' }) } },
  ]
  for (const invalid of [
    { ...request.risk, status: 'unknown' },
    { ...request.risk, facts: [] },
    ...alteredFacts.map(item => ({ ...request.risk, facts: [item] })),
  ]) {
    const result = await service.decide({ ...request, risk: invalid }, signal)
    assert.equal(result.decision, 'deny')
    assert.equal(result.reason, '缺少有效的低风险事实')
  }

  const rulesOnly = { ...request, risk: { enabled: false, status: 'disabled', facts: [] } }
  const approval = { ...document, operationId: 'approve-document' }
  assert.equal((await service.decide({ ...rulesOnly, operation: approval }, signal)).decision, 'confirm')
  assert.equal((await service.decide({ ...rulesOnly, operation: { ...document, operationId: 'unlisted-document' } }, signal)).decision, 'deny')
  for (const change of [
    { context: { ...context, sourceDigest: 'another-source' } },
    { operation: { ...document, args: { section: 'appendix' } } },
    { operation: { ...document, resources: [] } },
  ]) {
    const result = await service.decide({ ...rulesOnly, ...change }, signal)
    assert.equal(result.decision, 'allow')
    assert.notEqual(result.binding, grant.binding)
  }
  await assert.rejects(service.decide(request, AbortSignal.abort(new Error('fixture canceled'))), /fixture canceled/)

  const received = []
  const endpoint = createServer(async (incoming, response) => {
    const chunks = []
    for await (const chunk of incoming) chunks.push(chunk)
    const body = JSON.parse(Buffer.concat(chunks).toString())
    received.push({ method: incoming.method, path: incoming.url, body })
    response.setHeader('content-type', 'application/json')
    response.end(JSON.stringify({ protocolVersion: 1, requestId: body.requestId,
      binding: received.length === 1 ? body.binding : 'different-document', decision: 'allow',
      expiresAt: new Date(Date.now() + 60_000).toISOString(), policyVersion: 'fixture-policy', reason: '文档可读取' }))
  })
  await new Promise((resolve, reject) => endpoint.listen(0, '127.0.0.1', resolve).once('error', reject))
  t.after(() => {
    endpoint.closeAllConnections()
    return new Promise(resolve => endpoint.close(resolve))
  })
  const remote = http.create({ providerPluginId: ids.http, implementationVersion: '1.0.0',
    endpoint: `http://127.0.0.1:${endpoint.address().port}/document-policy` })
  assert.equal(remote.constructor, HttpAccessAuthorizationProvider)
  const verdict = await remote.decide(rulesOnly, signal)
  assert.equal(verdict.decision, 'allow')
  assert.equal(verdict.binding, authorizationBinding(rulesOnly).binding)
  assert.equal(verdict.policyVersion, 'fixture-policy')
  await assert.rejects(remote.decide(rulesOnly, signal), /访问控制提供方返回无效决定/)
  assert.deepEqual(received.map(({ method, path, body }) => [method, path, body.binding]), [
    ['POST', '/document-policy', verdict.binding], ['POST', '/document-policy', verdict.binding],
  ])

  await installed.dispose()
  assert.equal(providers.size, 0)
})
