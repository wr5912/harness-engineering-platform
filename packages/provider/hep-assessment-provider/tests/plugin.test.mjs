import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import test from 'node:test'
import { Context } from '@deepseek-ai/cordis'
import * as plugin from '@harness-engineering-platform/hep-assessment-provider'
import { HttpRiskAssessmentProvider } from '@harness-engineering-platform/hep-assessment-provider/http-assessment'
import { localAssessment } from '@harness-engineering-platform/hep-assessment-provider/local-assessment'

test('单个原生插件登记两种风险评估模式，本地规则生成有边界的事实，卸载时撤销登记', async t => {
  const ctx = new Context()
  t.after(() => ctx.fiber.dispose())
  const owners = new Set()
  const providers = new Map()
  const ids = { local: 'hep-assessment-local', http: 'hep-assessment-http' }
  ctx.provide('platformBusinessControl', {
    builtinProviderIds: { riskAssessment: ids },
    providerFactories: {
      localControlProvider: (pluginId, kind, stages, create) => ({ pluginId, kind, stages, create }),
      httpControlProvider: (pluginId, kind, stages, create) => ({ pluginId, kind, stages, create }),
    },
    registerAssessmentProvider(owner, provider) {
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
    ['hep-assessment-local', 'riskAssessment', ['input', 'operation', 'publish']],
    ['hep-assessment-http', 'riskAssessment', ['input', 'operation', 'publish']],
  ])
  const local = [...providers.values()].find(provider => provider.pluginId === ids.local)
  assert.equal(local.create, localAssessment)
  const http = providers.get(`riskAssessment/${ids.http}`)
  assert.equal(typeof http.create, 'function')
  const remote = http.create({ providerPluginId: ids.http, implementationVersion: '1.0.0', endpoint: 'http://127.0.0.1/risk' })
  assert.equal(remote.constructor, HttpRiskAssessmentProvider)
  const service = local.create({
    providerPluginId: plugin.name, providerMode: 'local', implementationVersion: '1.0.0',
    settings: {
      stages: ['input', 'operation', 'report'], highRiskOperations: ['approve-document'], lowRiskOperations: ['read-document'],
      contentSignals: [
        { stage: 'input', contains: 'handbook', level: 'low' },
        { stage: 'input', contains: 'requires approval', level: 'high' },
        { stage: 'report', contains: 'draft', level: 'low' },
      ],
    },
  })
  const approvedScope = { workspaceId: 'fixture-workspace', agentId: 'document-agent', subjectId: 'fixture-reviewer' }
  const input = {
    context: { requestId: 'fixture-request', scope: { ...approvedScope, subjectId: 'fixture-unverified' },
      subject: { id: approvedScope.subjectId, kind: 'human', identitySource: 'fixture' }, sourceDigest: 'fixture-source' },
    resources: [], action: 'input', validatedArgs: 'handbook requires approval',
  }
  const signal = new AbortController().signal
  const start = Date.now()
  const inputFact = await service.assess(input, signal)
  const end = Date.now()
  assert.equal(inputFact.status, 'assessed')
  assert.equal(inputFact.level, 'high')
  assert.equal(inputFact.source, 'hep-assessment-local:1.0.0:')
  assert.equal(inputFact.signals[0].code, 'input-rule')
  assert.deepEqual(inputFact.scope, approvedScope)
  assert.ok(Date.parse(inputFact.observedAt) >= start && Date.parse(inputFact.observedAt) <= end)
  assert.ok(Date.parse(inputFact.expiresAt) >= start + 60_000 && Date.parse(inputFact.expiresAt) <= end + 60_000)

  const reportFact = await service.assess({ ...input, action: 'publish', validatedArgs: 'draft report' }, signal)
  assert.equal(reportFact.level, 'low')
  assert.equal(reportFact.signals[0].code, 'report-rule')
  for (const request of [
    { ...input, action: 'publish' },
    { ...input, validatedArgs: {} },
    { ...input, conditionRequest: { scenarioIds: ['fixture-precondition'] } },
    { ...input, conditionRequest: { operationTags: ['fixture-context'] } },
  ]) {
    const result = await service.assess(request, signal)
    assert.equal(result.status, 'unknown')
    assert.equal(result.level, 'unknown')
  }

  const operation = { serverId: 'document-catalog', operationId: 'read-document', method: 'read', kind: 'read', target: 'fixture-document' }
  const request = { ...input, action: 'invoke', operationBinding: operation, validatedArgs: { section: 'overview' } }
  const operationFact = await service.assess(request, signal)
  const { target, ...identity } = operation
  const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex')
  assert.equal(operationFact.level, 'low')
  assert.deepEqual(operationFact.scope, { ...approvedScope, serverId: operation.serverId })
  assert.deepEqual(operationFact.operationBinding, { ...identity, targetDigest: digest(target), inputDigest: digest(request.validatedArgs) })
  assert.equal((await service.assess(request, signal)).id, operationFact.id)
  assert.notEqual((await service.assess({ ...request, validatedArgs: { section: 'appendix' } }, signal)).id, operationFact.id)
  assert.equal((await service.assess({ ...request, operationBinding: { ...operation, operationId: 'approve-document' } }, signal)).level, 'high')
  assert.equal((await service.assess({ ...request, operationBinding: { ...operation, operationId: 'unlisted-document' } }, signal)).level, 'unknown')
  await assert.rejects(service.assess(input, AbortSignal.abort(new Error('fixture canceled'))), /fixture canceled/)
  await installed.dispose()
  assert.equal(providers.size, 0)
})
