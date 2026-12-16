import assert from 'node:assert/strict'
import { Context } from '@deepseek-ai/cordis'
import { once } from 'node:events'
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { withBusinessContext } from '@harness-engineering-platform/hep-business-control/runtime-control'
import { isolatedWorkspace, overrideProgramRoot, temporaryDirectory } from '../../../tests/support/testkit.mts'
import * as controller from '../../../packages/host/hep-business-control/lib/index.js'
import { validateProviderRegistrations, businessProviderBindingDigest } from '@harness-engineering-platform/hep-business-control/configuration'
import { effectiveGatewayInstances } from '../../../packages/host/hep-instances/contracts/business-instance.ts'

const providerNames = ['hep-identity-provider', 'hep-assessment-provider', 'hep-policy-provider']
const modules = await Promise.all(providerNames.map(name => import(
  new URL(`../../../packages/provider/${name}/lib/index.js`, import.meta.url).href)))
const identity = { providerPluginId:'hep-identity-local', implementationVersion:'1.0.0', settings:{audience:'demo/demo-dev',subjects:[{id:'demo-user',credentialRef:'HEP_CONTROL_IDENTITY_DEMO',credentialVersion:'v1'}]} }
const assessment = {providerPluginId:'hep-assessment-local',implementationVersion:'1.0.0',settings:{stages:['operation'], highRiskOperations:['remove'], lowRiskOperations:['list']}}
const policy = {providerPluginId:'hep-policy-local',implementationVersion:'1.0.0',settings:{defaultDecision:'deny',rules:[{serverId:'assets',operationId:'list',decision:'allow'}]}}
const scope = {workspaceId:'workspace-fixture',agentId:'demo',instanceId:'demo-dev',runtimeGeneration:'generation',sessionId:'session'}
const context = {subject:{id:'demo-user',kind:'human',identitySource:'business'},scope,sourceDigest:'sha256:'+'1'.repeat(64)}
const operation = {args:{},serverId:'assets',operationId:'list',method:'GET',kind:'read',target:'/inventory'}

test('真实 H04/H18 同时按实例使用本地和 HTTP 身份，响应不合规或卸载时拒绝授权', { timeout: 8000 }, async t => {
  const root = new Context()
  const { data, program } = isolatedWorkspace(t, 'hep-identity-directory-')
  const signal = AbortSignal.timeout(6000)
  t.after(overrideProgramRoot(program))
  t.after(() => root.fiber.dispose())
  mkdirSync(join(data, 'config'))
  writeFileSync(join(data, 'workspace.json'), JSON.stringify({ schemaVersion: 1, id: scope.workspaceId }))
  const credentialRef = 'HEP_CONTROL_IDENTITY_DEMO'
  const localCredential = 'fixture-identity-local'
  const credentialReads = []
  await root.plugin({ apply(ctx) {
    ctx.provide('platformContext', { dataRoot: data })
    ctx.provide('platformInstanceDirectory', { recover: effectiveGatewayInstances })
    ctx.provide('credentials', { async resolve(ref) {
      credentialReads.push(ref)
      return ref === credentialRef ? { value: localCredential } : undefined
    } })
  } })

  const calls = [], expiresAt = new Date(Date.now() + 60_000).toISOString()
  const remote = new Map([
    ['/a/auth', { authenticated: true, subjectId: 'fixture-a', subjectKind: 'human', credentialId: 'credential-a', expiresAt }],
    ['/a/trust', { valid: true, subjectId: 'fixture-a', subjectKind: 'human', expiresAt }],
    ['/b/auth', { authenticated: true, subjectId: 'fixture-b', subjectKind: 'human', credentialId: 'credential-b', expiresAt }],
    ['/b/trust', { valid: true, subjectId: 'fixture-b', subjectKind: 'human', expiresAt }],
  ])
  let unavailableRoute, trustGate
  const server = createServer(async (request, response) => {
    const chunks = []
    for await (const chunk of request) chunks.push(chunk)
    calls.push({ path: request.url, body: JSON.parse(Buffer.concat(chunks).toString()) })
    if (request.url === unavailableRoute) { response.writeHead(503).end(); return }
    if (request.url === '/b/trust' && trustGate) {
      trustGate.arrived.resolve()
      await trustGate.release.promise
    }
    response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(remote.get(request.url)))
  })
  const listening = once(server, 'listening')
  server.listen(0, '127.0.0.1')
  t.after(async () => {
    trustGate?.release.resolve()
    const closed = once(server, 'close')
    server.close()
    server.closeAllConnections()
    await closed
  })
  await listening
  const origin = `http://127.0.0.1:${server.address().port}`
  const file = join(data, 'config/business-access.json')
  writeFileSync(file, JSON.stringify({
    schemaVersion: 1, enabled: true, agents: [],
    authentication: { endpoint: `${origin}/a/auth` }, identityTrust: { endpoint: `${origin}/a/trust` },
    gateway: { host: '127.0.0.1', port: server.address().port, publicOrigin: origin, instances: [] },
  }))
  await root.plugin(controller)
  const installed = root.plugin(modules[0])
  await installed
  await root.plugin(modules[1])
  await root.plugin(modules[2])
  const service = root.get('platformBusinessControl')
  assert.equal(service.listProviders().filter(row => /^(authentication|identityTrust)\//.test(row.key)).length, 4)

  const local = { providerMode: 'local', settings: { audience: 'demo/demo-local',
    subjects: [{ id: 'fixture-local', credentialRef, credentialVersion: 'v1' }] } }
  const modes = new Map([['local', local], ['a', { providerMode: 'http' }], ['b', { providerMode: 'http' }]])
  const bindings = new Map()
  const manage = (endpoint, payload = {}) => service.management(endpoint, payload, signal, { principal: { kind: 'owner' } })
  let status = await manage('status')
  assert.equal(status.ok, true, JSON.stringify(status.error))
  const instances = []
  for (const [id, config] of modes) {
    const providerBindings = {}
    for (const [kind, path] of [['authentication', 'auth'], ['identityTrust', 'trust']]) {
      const serviceId = `${id}-${path}`
      status = await manage('saveProviderRegistration', {
        revision: status.value.revision,
        registration: { ...config, id: serviceId, kind, providerPluginId: modules[0].name, implementationVersion: '1.0.0',
          ...(config.providerMode === 'http' ? { endpoint: `${origin}/${id}/${path}`, timeoutMs: 1200 } : {}) },
      })
      assert.equal(status.ok, true, JSON.stringify(status.error))
      providerBindings[kind] = serviceId
    }
    const instance = { agentId: 'demo', instanceId: `demo-${id}` }
    bindings.set(id, instance)
    instances.push({ ...instance, identityMode: 'published', accessMode: 'authenticated', providerBindings })
    assert.match(service.resolveBindings(providerBindings, 'web'), /^sha256:/)
  }
  const saved = JSON.parse(readFileSync(file, 'utf8'))
  saved.gateway.instances = instances
  writeFileSync(file, JSON.stringify(saved))
  service.authority.configurationChanged()
  const authenticate = (id, credential = 'fixture-identity-http') => {
    const binding = bindings.get(id)
    return service.authority.authenticate({ transport: 'http', method: 'GET', path: `/agents/demo/instances/${binding.instanceId}/`,
      headers: { authorization: `Bearer ${credential}` } }, signal, binding)
  }
  assert.equal((await authenticate('local', localCredential)).subject.id, 'fixture-local')
  assert.deepEqual(credentialReads, [credentialRef, credentialRef])
  assert.deepEqual(calls, [])
  assert.equal((await authenticate('a')).subject.id, 'fixture-a')
  assert.equal((await authenticate('b')).subject.id, 'fixture-b')
  assert.deepEqual(calls.splice(0), [
    { path: '/a/auth', body: { credential: 'fixture-identity-http' } },
    { path: '/a/trust', body: { subjectId: 'fixture-a', credentialId: 'credential-a' } },
    { path: '/b/auth', body: { credential: 'fixture-identity-http' } },
    { path: '/b/trust', body: { subjectId: 'fixture-b', credentialId: 'credential-b' } },
  ])
  assert.deepEqual(credentialReads, [credentialRef, credentialRef])

  unavailableRoute = '/b/auth'
  await assert.rejects(authenticate('b'), { code: 'authentication_unavailable', httpStatus: 503 })
  assert.deepEqual(calls.splice(0).map(call => call.path), ['/b/auth'])
  unavailableRoute = undefined
  remote.get('/b/auth').authenticated = 'invalid-boolean'
  await assert.rejects(authenticate('b'), { code: 'credential_invalid', httpStatus: 401 })
  assert.deepEqual(calls.splice(0).map(call => call.path), ['/b/auth'])
  remote.get('/b/auth').authenticated = true
  remote.get('/b/trust').valid = 'invalid-boolean'
  await assert.rejects(authenticate('b'), { code: 'identity_invalid', httpStatus: 401 })
  assert.deepEqual(calls.splice(0).map(call => call.path), ['/b/auth', '/b/trust'])
  remote.get('/b/trust').valid = true

  const oldTrust = service.resolve('identityTrust', saved.gateway.providerRegistrations.find(row => row.id === 'b-trust'))
  trustGate = { arrived: Promise.withResolvers(), release: Promise.withResolvers() }
  const pending = assert.rejects(authenticate('b'), { code: 'identity_unavailable', httpStatus: 503 })
  await Promise.race([trustGate.arrived.promise, pending.then(() => assert.fail('未进入所选信任服务'))])
  await installed.dispose()
  trustGate.release.resolve()
  await pending
  await assert.rejects(authenticate('b'), { code: 'provider_unavailable', httpStatus: 503 })
  assert.deepEqual(calls.splice(0).map(call => call.path), ['/b/auth', '/b/trust'])
  assert.deepEqual(credentialReads, [credentialRef, credentialRef])
  const request = { context, action: 'operation', resources: [], validatedArgs: {}, operationBinding: operation }
  const fact = await service.resolve('riskAssessment', assessment).assess(request, signal)
  assert.equal(fact.level, 'low')
  const decision = await service.resolve('accessAuthorization', policy).decide({ context, operation,
    risk: { enabled: true, status: 'assessed', facts: [fact] } }, signal)
  assert.equal(decision.decision, 'allow')
  await root.plugin(modules[0])
  const rebound = await authenticate('b')
  assert.equal(rebound.subject.id, 'fixture-b')
  await assert.rejects(oldTrust.resolve(rebound.evidence, signal), /提供方已卸载/)
})

test('真实 H04/H19 按实例评估文档和审批输入，HTTP 故障与卸载只影响评估', { timeout: 8000 }, async t => {
  const root = new Context()
  const { data, program } = isolatedWorkspace(t, 'hep-assessment-directory-')
  const signal = AbortSignal.timeout(6000)
  t.after(overrideProgramRoot(program))
  t.after(() => root.fiber.dispose())
  mkdirSync(join(data, 'config'))
  writeFileSync(join(data, 'workspace.json'), JSON.stringify({ schemaVersion: 1, id: scope.workspaceId }))
  const credential = 'fixture-assessment-identity'
  await root.plugin({ apply(ctx) {
    ctx.provide('platformContext', { dataRoot: data })
    ctx.provide('platformInstanceDirectory', { recover: effectiveGatewayInstances })
    ctx.provide('credentials', { resolve: async () => ({ value: credential }) })
  } })

  const calls = []
  const expiresAt = new Date(Date.now() + 60_000).toISOString()
  let responseMode = 'valid', gate
  const server = createServer(async (request, response) => {
    const chunks = []
    for await (const chunk of request) chunks.push(chunk)
    const body = JSON.parse(Buffer.concat(chunks).toString())
    calls.push({ method: request.method, path: request.url, body })
    if (responseMode === 'timeout') return
    if (gate) {
      gate.arrived.resolve()
      await gate.release.promise
    }
    const subjectId = responseMode === 'invalid' ? 'different-subject' : body.subjectId
    const level = responseMode === 'unknown' ? 'unknown' : body.phase === 'input' ? 'low' : 'high'
    response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({
      version: calls.length, scope: { subjectId }, expiresAt, level,
      constraints: { deniedOperations: level === 'high' ? ['submit'] : [] },
    }))
  })
  const listening = once(server, 'listening')
  server.listen(0, '127.0.0.1')
  t.after(async () => {
    gate?.release.resolve()
    const closed = once(server, 'close')
    server.close()
    server.closeAllConnections()
    await closed
  })
  await listening
  const origin = `http://127.0.0.1:${server.address().port}`
  const endpoint = `${origin}/evaluate`
  const file = join(data, 'config/business-access.json')
  const config = { schemaVersion: 1, enabled: true, agents: [],
    gateway: { host: '127.0.0.1', port: server.address().port, publicOrigin: origin, instances: [] } }
  writeFileSync(file, JSON.stringify(config))
  await root.plugin(controller)
  await root.plugin(modules[0])
  const installed = root.plugin(modules[1])
  await installed
  await root.plugin(modules[2])
  const service = root.get('platformBusinessControl'), authority = service.authority
  assert.equal(service.listProviders().filter(provider => provider.key.startsWith('riskAssessment/')).length, 2)

  const localSettings = { stages: ['input', 'operation'], highRiskOperations: [], lowRiskOperations: ['list'],
    contentSignals: [{ stage: 'input', contains: '待复核条目', level: 'high' }] }
  const registrations = [
    { id: 'assessment-local', providerMode: 'local', settings: localSettings },
    { id: 'assessment-http', providerMode: 'http', endpoint, timeoutMs: 1200 },
  ]
  const manage = (action, payload = {}) => service.management(action, payload, signal, { principal: { kind: 'owner' } })
  let status = await manage('status')
  assert.equal(status.ok, true, JSON.stringify(status.error))
  for (const registration of registrations) {
    status = await manage('saveProviderRegistration', { revision: status.value.revision, registration: {
      ...registration, kind: 'riskAssessment', providerPluginId: modules[1].name, implementationVersion: '1.0.0',
    } })
    assert.equal(status.ok, true, JSON.stringify(status.error))
    assert.match(service.resolveBindings({ riskAssessment: registration.id }, 'web'), /^sha256:/)
  }
  const saved = JSON.parse(readFileSync(file, 'utf8'))
  const instanceBindings = registrations.map(registration => ({ workspaceId: scope.workspaceId, agentId: scope.agentId,
    instanceId: registration.id, runtimeGeneration: scope.runtimeGeneration, sourceDigest: context.sourceDigest }))
  saved.gateway.instances = instanceBindings.map(binding => ({ ...binding, identityMode: 'published', accessMode: 'authenticated',
    providerBindings: { riskAssessment: binding.instanceId } }))
  writeFileSync(file, JSON.stringify(saved))
  authority.configurationChanged()
  const [local, http] = instanceBindings.map(binding => {
    authority.registerInstance(binding)
    return authority.createContext({ subject: context.subject, expiresAt, evidence: {
      issuer: context.subject.identitySource, externalSubject: context.subject.id, method: 'bearer',
      verifiedAt: new Date().toISOString(), expiresAt, credentialRef: 'fixture-reference-kept-at-host',
    } }, binding)
  })
  const document = '合成文档只含待复核条目'
  const approval = { title: '合成差旅审批', state: '待查看' }
  const localFact = await authority.reassess(local, signal, 'input', document)
  assert.equal(localFact.level, 'high')
  assert.equal(localFact.scope.instanceId, local.scope.instanceId)
  assert.equal((await authority.reassess(local, signal, 'operation', approval, operation)).level, 'low')
  assert.deepEqual(calls, [])
  const remoteFact = await authority.reassess(http, signal, 'input', document)
  assert.equal(remoteFact.level, 'low')
  assert.equal(remoteFact.source, endpoint)
  assert.equal(remoteFact.scope.instanceId, http.scope.instanceId)
  const assessApproval = () => authority.reassess(http, signal, 'operation', approval, operation)
  const approvalFact = await assessApproval()
  assert.equal(approvalFact.level, 'high')
  assert.deepEqual(approvalFact.signals.map(signal => [signal.code, signal.value]), [['deny-operation', 'submit']])
  const expected = { subjectId: http.subject.id, scope: http.scope, sourceDigest: http.sourceDigest }
  assert.deepEqual(calls, [
    { method: 'POST', path: '/evaluate', body: { ...expected, operation: 'input', phase: 'input', input: document } },
    { method: 'POST', path: '/evaluate', body: { ...expected, operation: 'operation', phase: 'execute', input: approval,
      operationBinding: { serverId: operation.serverId, operationId: operation.operationId, target: operation.target,
        method: operation.method, kind: operation.kind } } },
  ])

  const unavailable = { code: 'risk_provider_unavailable', httpStatus: 503 }
  responseMode = 'invalid'
  await assert.rejects(assessApproval(), unavailable)
  responseMode = 'timeout'
  await assert.rejects(assessApproval(), unavailable)
  responseMode = 'unknown'
  assert.equal((await assessApproval()).status, 'unknown')
  responseMode = 'valid'

  const remoteRegistration = saved.gateway.providerRegistrations.find(registration => registration.id === 'assessment-http')
  const held = service.resolve('riskAssessment', remoteRegistration)
  gate = { arrived: Promise.withResolvers(), release: Promise.withResolvers() }
  const pending = assessApproval()
  await Promise.race([gate.arrived.promise, pending.then(() => assert.fail('在途评估未进入所选 HTTP 端点'))])
  await installed.dispose()
  gate.release.resolve()
  assert.equal((await pending).level, 'high')
  await assert.rejects(assessApproval(), unavailable)
  await assert.rejects(authority.reassess(local, signal, 'input', document), unavailable)
  await assert.rejects(held.assess({ context: http, action: 'input', resources: [] }, signal), /提供方已卸载/)
  assert.ok(service.listServices().every(registration => !registration.available))
  const login = await service.resolve('authentication', identity).authenticate({ transport: 'http', method: 'GET',
    path: '/agents/demo/instances/demo-dev/', headers: { authorization: `Bearer ${credential}` } }, signal)
  assert.equal(login.kind, 'authenticated')
  const decision = await service.resolve('accessAuthorization', policy).decide({ context, operation,
    risk: { enabled: false, status: 'disabled', facts: [] } }, signal)
  assert.equal(decision.decision, 'allow')
})

test('真实 H04/H20 审批保留双模式策略和在途回执，派发前拒绝绑定变化', { timeout: 10000 }, async t => {
  const root = new Context()
  const { data, program } = isolatedWorkspace(t, 'hep-policy-directory-')
  const signal = AbortSignal.timeout(8000)
  t.after(overrideProgramRoot(program))
  t.after(() => root.fiber.dispose())
  mkdirSync(join(data, 'config'))
  writeFileSync(join(data, 'workspace.json'), JSON.stringify({ schemaVersion: 1, id: scope.workspaceId }))
  await root.plugin({ apply(ctx) {
    ctx.provide('platformContext', { dataRoot: data })
    ctx.provide('platformInstanceDirectory', { recover: effectiveGatewayInstances })
  } })

  const verdicts = new Map([['read-document', 'allow'], ['read-restricted', 'deny'], ['preview-approval', 'confirm']])
  const requests = [], dispatched = [], confirmations = []
  const expiresAt = new Date(Date.now() + 60_000).toISOString()
  let gate, responsePatch = {}, policyVersion = 'fixture-policy-1', changeOnConfirmation = false
  const server = createServer(async (request, response) => {
    if (request.method !== 'POST') { response.writeHead(404).end(); return }
    const chunks = []
    for await (const chunk of request) chunks.push(chunk)
    const body = JSON.parse(Buffer.concat(chunks).toString())
    const headers = { 'content-type': 'application/json' }
    if (request.url === '/authenticate') {
      response.writeHead(200, headers).end(JSON.stringify({ authenticated: true, subjectId: 'fixture-reviewer', credentialId: 'fixture-reference', expiresAt }))
      return
    }
    if (request.url === '/trust') {
      response.writeHead(200, headers).end(JSON.stringify({ valid: true, subjectId: body.subjectId, expiresAt }))
      return
    }
    if (request.url !== '/authorize') { response.writeHead(404).end(); return }
    requests.push(body)
    if (gate) {
      gate.arrived.resolve()
      await gate.release.promise
    }
    response.writeHead(200, headers).end(JSON.stringify({ protocolVersion: 1, requestId: body.requestId, binding: body.binding,
      decision: verdicts.get(body.operation.operationId), policyVersion, reason: '合成文档审批规则', expiresAt, ...responsePatch }))
  })
  const listening = once(server, 'listening')
  server.listen(0, '127.0.0.1')
  t.after(async () => {
    gate?.release.resolve()
    const closed = once(server, 'close')
    server.close()
    server.closeAllConnections()
    await closed
  })
  await listening
  const origin = `http://127.0.0.1:${server.address().port}`
  const entries = [...verdicts].map(([operationId]) => ({ serverId: 'documents', operationId, kind: 'read',
    method: 'GET', target: `${origin}/documents/${operationId}` }))
  const operations = new Map(entries.map(entry => [entry.operationId, { ...entry, args: { title: '合成差旅审批' } }]))
  const file = join(data, 'config/business-access.json')
  writeFileSync(file, JSON.stringify({ schemaVersion: 1, enabled: true, operations: entries,
    agents: [{ agentId: scope.agentId, enabled: true, subjects: ['fixture-reviewer'], actions: ['*'] }],
    authentication: { endpoint: `${origin}/authenticate` }, identityTrust: { endpoint: `${origin}/trust` },
    gateway: { host: '127.0.0.1', port: server.address().port, publicOrigin: origin, instances: [] },
  }))
  await root.plugin(controller)
  await root.plugin(modules[0])
  await root.plugin(modules[1])
  const installed = root.plugin(modules[2])
  await installed
  const service = root.get('platformBusinessControl'), authority = service.authority
  assert.equal(service.listProviders().filter(provider => provider.key.startsWith('accessAuthorization/')).length, 2)

  const registrations = [
    { id: 'policy-local', providerMode: 'local', settings: { defaultDecision: 'deny',
      rules: [...verdicts].map(([operationId, decision]) => ({ serverId: 'documents', operationId, decision })) } },
    { id: 'policy-http', providerMode: 'http', endpoint: `${origin}/authorize`, timeoutMs: 1500 },
  ]
  const manage = (action, payload = {}) => service.management(action, payload, signal, { principal: { kind: 'owner' } })
  let status = await manage('status')
  assert.equal(status.ok, true, JSON.stringify(status.error))
  for (const registration of registrations) {
    status = await manage('saveProviderRegistration', { revision: status.value.revision, registration: {
      ...registration, kind: 'accessAuthorization', providerPluginId: modules[2].name, implementationVersion: '1.0.0',
    } })
    assert.equal(status.ok, true, JSON.stringify(status.error))
    assert.match(service.resolveBindings({ accessAuthorization: registration.id }, 'web'), /^sha256:/)
  }
  const saved = JSON.parse(readFileSync(file, 'utf8'))
  const bindings = registrations.map(registration => ({ workspaceId: scope.workspaceId, agentId: scope.agentId,
    instanceId: registration.id, runtimeGeneration: scope.runtimeGeneration, sourceDigest: context.sourceDigest }))
  saved.gateway.instances = bindings.map(binding => ({ ...binding, identityMode: 'published', accessMode: 'authenticated',
    providerBindings: { accessAuthorization: binding.instanceId } }))
  const save = () => { writeFileSync(file, JSON.stringify(saved)); authority.configurationChanged() }
  save()
  const login = binding => authority.authenticate({ transport: 'http', method: 'GET', path: '/documents',
    headers: { authorization: 'Bearer fixture-approval' } }, signal, binding)
  const contexts = new Map()
  for (const binding of bindings) {
    authority.registerInstance(binding)
    authority.recordAgentAuthentication(binding)
    const snapshot = authority.issueSnapshot(binding.instanceId)
    assert.equal(authority.acknowledge(binding.instanceId, snapshot.restrictionVersion, snapshot.leaseId), true)
    contexts.set(binding.instanceId, authority.createContext(await login(binding), binding))
  }
  authority.setConfirmationHandler(async (_access, request) => {
    confirmations.push(request.operationId)
    if (changeOnConfirmation) policyVersion = 'fixture-policy-2'
  })
  const run = (mode, id) => withBusinessContext(contexts.get(`policy-${mode}`), () => authority.execute(operations.get(id), () => {
    dispatched.push([mode, id])
    return 'fixture-document'
  }, signal))
  for (const mode of ['local', 'http']) {
    assert.equal(await run(mode, 'read-document'), 'fixture-document')
    await assert.rejects(run(mode, 'read-restricted'), { code: 'tool_policy_denied' })
    assert.equal(await run(mode, 'preview-approval'), 'fixture-document')
  }
  assert.deepEqual(confirmations, ['preview-approval', 'preview-approval'])
  assert.deepEqual(dispatched, [['local', 'read-document'], ['local', 'preview-approval'], ['http', 'read-document'], ['http', 'preview-approval']])
  assert.deepEqual(requests.map(request => request.operation.operationId), ['read-document', 'read-restricted', 'preview-approval', 'preview-approval'])
  const approval = requests.at(-1)
  assert.equal(approval.scope.instanceId, 'policy-http')
  assert.match(approval.binding, /^[a-f0-9]{64}$/)
  assert.deepEqual(approval.input, { title: '合成差旅审批' })
  assert.equal(approval.identity, undefined)

  for (const invalid of [{ binding: 'different-binding' }, { protocolVersion: 2 }, { policyVersion: '' }, { expiresAt: new Date(0).toISOString() }]) {
    responsePatch = invalid
    await assert.rejects(run('http', 'read-document'), { code: 'provider_unavailable', httpStatus: 503 })
  }
  responsePatch = {}
  changeOnConfirmation = true
  await assert.rejects(run('http', 'preview-approval'), { code: 'confirmation_invalid' })
  changeOnConfirmation = false
  assert.equal(dispatched.length, 4)

  gate = { arrived: Promise.withResolvers(), release: Promise.withResolvers() }
  const blocked = assert.rejects(run('http', 'read-document'), { code: 'authorization_changed' })
  await Promise.race([gate.arrived.promise, blocked.then(() => assert.fail('在途授权未进入所选 HTTP 端点'))])
  const remoteRegistration = saved.gateway.providerRegistrations.find(registration => registration.id === 'policy-http')
  const held = service.resolve('accessAuthorization', { ...remoteRegistration })
  remoteRegistration.endpoint = `${origin}/changed-policy`
  save()
  gate.release.resolve()
  await blocked
  assert.equal(dispatched.length, 4)

  gate = { arrived: Promise.withResolvers(), release: Promise.withResolvers() }
  const direct = { context: contexts.get('policy-http'), operation: operations.get('read-document'),
    risk: { enabled: false, status: 'disabled', facts: [] } }
  const pending = held.decide(direct, signal)
  await Promise.race([gate.arrived.promise, pending.then(() => assert.fail('在途策略未进入原 HTTP 端点'))])
  await installed.dispose()
  gate.release.resolve()
  assert.equal((await pending).decision, 'allow')
  await assert.rejects(held.decide(direct, signal), /提供方已卸载/)
  assert.ok(service.listServices().every(registration => !registration.available))
  assert.equal((await login(bindings[1])).subject.id, 'fixture-reviewer')
  assert.equal((await service.resolve('riskAssessment', assessment).assess({ context, action: 'operation', resources: [],
    operationBinding: operation }, signal)).level, 'low')
})

test('真实 Cordis 装配 H04 及三个可分别卸载的 Provider，按所选版本执行本地身份、评估和策略', async t=>{
  const root=new Context(), dir=mkdtempSync(join(tmpdir(),'hep-control-directory-')), signal=AbortSignal.timeout(9000)
  t.after(async()=>{await root.fiber.dispose();rmSync(dir,{recursive:true,force:true})})
  mkdirSync(join(dir,'config'))
  writeFileSync(join(dir,'workspace.json'),JSON.stringify({schemaVersion:1,id:scope.workspaceId}))
  let credential='local-test-credential-00001'
  await root.plugin({name:'scoped-control-input', apply(ctx){
    ctx.provide('platformContext',{dataRoot:dir})
    ctx.provide('platformInstanceDirectory', { recover: effectiveGatewayInstances })
    ctx.provide('credentials',{resolve:async ref=>ref==='HEP_CONTROL_IDENTITY_DEMO'?{value:credential}:undefined})
  }})
  const host=root.plugin(controller);await host
  assert.equal(root.get('platformBusinessControl').listProviders().length,0)
  const handles=[]
  for(const [i,module] of modules.entries()){
    assert.equal(module.name, providerNames[i])
    const handle=root.plugin(module);await handle;handles.push(handle)
  }
  const service=root.get('platformBusinessControl')
  assert.equal(service.listProviders().length,8)
  for(const [kind,config] of [['authentication',identity],['identityTrust',identity],['riskAssessment',assessment],['accessAuthorization',policy]]){
    validateProviderRegistrations([{...config,kind,id:'demo'}]);assert.ok(service.resolve(kind,config))
  }
  const input={transport:'http',method:'GET',path:'/agents/demo/instances/demo-dev/',headers:{authorization:'Bearer '+credential}}
  const auth=service.resolve('authentication',identity), trust=service.resolve('identityTrust',identity)
  assert.equal((await auth.authenticate({...input,path:'/agents/demo/instances/other/'},signal)).kind,'invalid')
  const result=await auth.authenticate(input,signal);assert.equal(result.kind,'authenticated')
  assert.equal((await trust.resolve(result.evidence,signal)).kind,'trusted')
  assert.equal((await trust.resolve({...result.evidence,externalSubject:'other'},signal)).kind,'untrusted')
  credential='replacement-credential-00002'
  assert.equal((await trust.resolve(result.evidence,signal)).kind,'untrusted')
  const access={context,action:'operation',resources:[],validatedArgs:{},operationBinding:operation}
  const risk=service.resolve('riskAssessment',assessment), decisions=service.resolve('accessAuthorization',policy)
  const low=await risk.assess(access,signal)
  assert.equal(low.level,'low')
  assert.equal((await risk.assess({...access,action:'input'},signal)).status,'unknown')
  const high=await risk.assess({...access,operationBinding:{...operation,operationId:'remove'}},signal)
  assert.equal(high.level,'high')
  const decide=facts=>decisions.decide({context,operation,risk:{enabled:true,status:'assessed',facts}},signal)
  assert.equal((await decide([low])).decision,'allow')
  assert.equal((await decide([high])).decision,'deny')
  assert.equal((await decide([{...low,scope:{...low.scope,subjectId:'another'}}])).decision,'deny')
  assert.equal((await decide([{...low,expiresAt:'invalid'}])).decision,'deny')
  assert.equal((await risk.assess({...access,operationBinding:{...operation,operationId:'unknown'}},signal)).status,'unknown')
  const content = service.resolve('riskAssessment',{...assessment,settings:{stages:['input','report'],highRiskOperations:[],contentSignals:[{stage:'input',contains:'private fixture',level:'high'}]}})
  assert.equal((await content.assess({...access,action:'input',validatedArgs:'private fixture'},signal)).level,'high')
  assert.equal((await decide([])).decision,'deny')
  assert.throws(()=>service.resolve('accessAuthorization',{...policy,implementationVersion:'2.0.0'}),/尚未装载/)
  const old=service.resolve('riskAssessment',assessment)
  await handles[1].dispose()
  await assert.rejects(old.assess(access,signal), /提供方已卸载/)
  assert.throws(()=>service.resolve('riskAssessment',assessment),/尚未装载/)
  assert.ok(service.resolve('accessAuthorization',policy))
  await root.plugin(modules[1]);assert.equal((await service.resolve('riskAssessment',assessment).assess(access,signal)).level,'low')
  await assert.rejects(old.assess(access,signal), /提供方已卸载/)
  assert.throws(() => service.resolve('riskAssessment', {
    ...assessment, settings: { ...assessment.settings, stages: ['output'] },
  }), /无效/)
  let complete
  const pending = new Promise(resolve => { complete = resolve })
  const received = []
  const independent = root.plugin({ name: 'scoped-assessment-lifecycle', apply(owner) {
    service.registerAssessmentProvider(owner, {
      providerId: 'hep-test-assessment', version: '1.0.0', stages: ['operation'], modes: ['web'],
      configuration() {}, create: () => ({ async assess(request) { received.push(request); return pending } }),
    })
  } })
  await independent
  const delayed = service.resolve('riskAssessment', { providerPluginId: 'hep-test-assessment', implementationVersion: '1.0.0' })
  const inFlight = delayed.assess(access, signal)
  await independent.dispose()
  await assert.rejects(delayed.assess(access, signal), /提供方已卸载/)
  assert.equal(received.length, 1)
  complete(low)
  assert.equal(await inFlight, low)
  assert.equal((await service.resolve('riskAssessment', assessment).assess(access, signal)).level, 'low')

  const reg={id:'assessment',kind:'riskAssessment',...assessment}, bindings={riskAssessment:'assessment'}
  assert.notEqual(businessProviderBindingDigest(bindings,[reg]),businessProviderBindingDigest(bindings,[{...reg,settings:{...reg.settings, highRiskOperations:[]}}]))
  assert.throws(()=>validateProviderRegistrations([{...identity,id:'identity',kind:'authentication',settings:{...identity.settings,subjects:[{...identity.settings.subjects[0],credentialRef:'DEEPSEEK_API_KEY'}]}}]),/凭据引用无效/)
  await host.dispose()
  assert.equal(root.get('platformBusinessControl'),undefined)
})

test('管理登记进入真实网关和签名实例通道，原生凭据轮换及提供方卸载使当前绑定失效', async t => {
  const { randomBytes } = await import('node:crypto')
  const { setEnvironment } = await import('../../../packages/host/hep-context/contracts/environment.ts')
  const { runtimeModule } = await import('../../../packages/host/hep-context/contracts/dsh-runtime.ts')
  const { default: Credentials } = await runtimeModule('@deepseek-ai/dsh-credentials-local')
  const { startBusinessGateway } = await import('@harness-engineering-platform/hep-gateway/gateway')
  const instancesPlugin = await import('../../../packages/host/hep-instances/lib/index.js')
  const { createRuntimeLocalProviders } = await import('@harness-engineering-platform/hep-business-control/runtime-providers')
  const root = new Context(), directory = temporaryDirectory(t, 'hep-control-host-'), program = temporaryDirectory(t, 'hep-controller-program-')
  t.after(overrideProgramRoot(program))
  t.after(() => root.fiber.dispose())
  setEnvironment({root:program, entries:['HEP_INSTANCE_PG_ENABLED=false','HEP_MCP_PG_ENABLED=false']})
  const folder = join(directory, '.hep/state/instances'), oldState = process.env.HARNESS_INSTANCE_STATE_ROOT
  process.env.HARNESS_INSTANCE_STATE_ROOT = folder
  t.after(() => { if (oldState === undefined) delete process.env.HARNESS_INSTANCE_STATE_ROOT; else process.env.HARNESS_INSTANCE_STATE_ROOT = oldState })
  const binding = { workspaceId:scope.workspaceId, agentId:scope.agentId, instanceId:scope.instanceId, runtimeGeneration:scope.runtimeGeneration, sourceDigest:context.sourceDigest }
  const secret = join(directory, 'instance.key'), configFile = join(directory, 'config/business-access.json')
  writeFileSync(secret, randomBytes(48))
  mkdirSync(join(directory, 'config'))
  mkdirSync(join(folder, binding.instanceId), {recursive:true})
  writeFileSync(join(directory, 'workspace.json'), JSON.stringify({schemaVersion:1,id:binding.workspaceId}))
  writeFileSync(join(folder, binding.instanceId, 'instance.json'), JSON.stringify({
    asset_root:directory, workspace_id:binding.workspaceId, agent_id:binding.agentId, source_id:'business:demo', web_base_path:'/agents/demo/instances/demo-dev/',
    business_control:{runtime_generation:binding.runtimeGeneration, source_digest:binding.sourceDigest, origin:'http://127.0.0.1:43001',
      identity_mode:'published', access_mode:'authenticated'},
  }))
  const listener = createServer()
  await new Promise(resolve => listener.listen(0,'127.0.0.1',resolve))
  const port = listener.address().port
  await new Promise(resolve=>listener.close(resolve))
  const origin = 'http://127.0.0.1:' + port
  const gateway = {host:'127.0.0.1', port, publicOrigin:origin, sharedSecretFile:secret, instances:[]}
  const agent = {agentId:binding.agentId, enabled:true, subjects:['demo-user'], actions:['*'], sourceDigest:binding.sourceDigest}
  writeFileSync(configFile, JSON.stringify({schemaVersion:1,enabled:true,agents:[agent],gateway}))
  await root.plugin({ name:'workspace-input', apply(ctx) {ctx.provide('platformContext', {dataRoot:directory}); ctx.provide('platformPersistence', {instances: { async check() {} }})} })
  await root.plugin(Credentials, {path:join(directory,'credentials.yaml'), dshHome:directory, watch:false})
  const credential = randomBytes(32).toString('hex')
  await root.get('credentials').set('HEP_CONTROL_IDENTITY_DEMO',credential)
  await root.plugin(instancesPlugin)
  await root.plugin(controller)
  const handles = []
  for (const module of modules) { const handle = root.plugin(module); await handle; handles.push(handle) }
  const service = root.get('platformBusinessControl'), signal = AbortSignal.timeout(12000)
  assert.equal(root.get('platformInstanceDirectory').recover, effectiveGatewayInstances)
  assert.deepEqual(service.authority.projectConfig({ gateway: { instances: [] } }).gateway.instances, [{
    agentId: binding.agentId, instanceId: binding.instanceId, sourceId: 'business:demo', sourceDigest: binding.sourceDigest,
    runtimeGeneration: binding.runtimeGeneration, accessMode: 'authenticated', identityMode: 'published',
  }])
  const manager = (endpoint, payload={}) => service.management(endpoint,payload,signal,{principal:{kind:'owner'}})
  let status = await manager('status')
  assert.equal(status.ok,true, JSON.stringify(status.error))
  const choices = {authentication:identity, identityTrust:identity, riskAssessment:assessment, accessAuthorization:policy}
  const ids = {authentication:'login',identityTrust:'trust',riskAssessment:'risk',accessAuthorization:'policy'}
  for (const [kind, selected] of Object.entries(choices)) {
    status = await manager('saveProviderRegistration',{revision:status.value.revision,registration:{id:ids[kind],kind,...selected}})
    assert.equal(status.ok,true, JSON.stringify(status.error))
    assert.equal(status.value.configuration.providerRegistrations.at(-1).providerPluginId,selected.providerPluginId)
  }
  const unavailable = await manager('saveProviderRegistration',{revision:status.value.revision,registration:{id:'missing',kind:'riskAssessment',...assessment,implementationVersion:'2.0.0'}})
  assert.equal(unavailable.ok,false)
  assert.equal(service.listServices().length,4)
  assert.ok(service.listServices().every(item => item.available && item.modes.includes('web')))
  assert.match(service.resolveBindings(ids,'web'),/^sha256:/)
  const saved = JSON.parse(readFileSync(configFile,'utf8'))
  saved.gateway.instances.push({agentId:binding.agentId,instanceId:binding.instanceId,sourceDigest:binding.sourceDigest,identityMode:'published',accessMode:'authenticated',providerBindings:ids})
  writeFileSync(configFile,JSON.stringify(saved))
  const authority = service.authority
  authority.configurationChanged()
  const host = await startBusinessGateway(directory,saved.gateway,undefined,undefined,authority)
  t.after(()=>host.close())
  const url = origin + '/agents/demo/instances/demo-dev/session'
  const login = await fetch(url, {method:'POST',headers:{origin,authorization:'Bearer '+credential}})
  assert.equal(login.status,200,await login.clone().text())
  assert.equal((await login.json()).subject.id,'demo-user')
  const identityResult = await authority.authenticate({transport:'http',method:'POST',path:new URL(url).pathname,headers:{authorization:'Bearer '+credential}},signal,binding)
  authority.registerInstance(binding)
  const current = authority.createContext(identityResult,binding)
  const heartbeat = () => {
    authority.recordAgentAuthentication(binding)
    const snapshot = authority.issueSnapshot(binding.instanceId)
    assert.equal(authority.acknowledge(binding.instanceId,snapshot.restrictionVersion,snapshot.leaseId),true)
  }
  heartbeat()
  const transport = createRuntimeLocalProviders({binding,coordinatorOrigin:origin,sharedSecretFile:secret,
    readSharedToken: () => { throw new Error('签名通道不得读取 MCP 共享凭据') }},()=>false,signal)
  const trust = transport.resolve('identityTrust',identity)
  assert.equal((await trust.resolve(identityResult.evidence,signal)).kind,'trusted')
  const risk = await transport.resolve('riskAssessment',assessment).assess({context:current,action:'read',resources:[],validatedArgs:operation.args,operationBinding:operation},signal)
  assert.equal(risk.level,'low')
  heartbeat()
  const decisions = transport.resolve('accessAuthorization',policy)
  const decide = facts => decisions.decide({context:current,operation,risk:{enabled:true,status:'assessed',facts}},signal)
  assert.equal((await decide([risk])).decision,'allow')
  assert.equal((await decide([{...risk,id:'unverified'}])).decision,'deny')
  await handles[1].dispose()
  assert.equal(service.listServices().find(item=>item.id==='risk').available,false)
  assert.throws(()=>service.resolveBindings(ids,'web'),/未装载/)
  const preview = await root.get('platformInstances').request('preview', {
    operation:'create', name:'zz-test-control-loaded', source_id:'business:demo', provider_bindings:ids
  },signal,{principal:{kind:'owner'}})
  assert.equal(preview.ok,false)
  assert.match(preview.error.message,/所选提供方未装载/)
  await assert.rejects(transport.resolve('riskAssessment',assessment).assess({context:current,action:'read',resources:[],operationBinding:operation},signal),/503/)
  await root.get('credentials').set('HEP_CONTROL_IDENTITY_DEMO',randomBytes(32).toString('hex'))
  assert.equal((await trust.resolve(identityResult.evidence,signal)).kind,'untrusted')
  const rejected = await fetch(url,{method:'POST',headers:{origin,authorization:'Bearer '+credential}})
  assert.equal(rejected.status,401)
})
