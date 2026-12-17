import assert from 'node:assert/strict'
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { registerProgramPluginSources } from '../../support/program-plugin-sources.mjs'

const program = new URL('../../../', import.meta.url)
const programSources = registerProgramPluginSources(program)
test.after(() => programSources.deregister())
const { openStandaloneSdkAuthority } = await import(new URL('packages/runtime/hep-business-runtime/adapter/standalone-sdk-authority.mts', program))
const { openSdkControlChannel } = await import('@harness-engineering-platform/hep-sdk/control-channel')
const { readSdkReleasedText } = await import('@harness-engineering-platform/hep-instances/sdk-control-receipt')
const { sdkPublishedToolRevision } = await import('@harness-engineering-platform/hep-business-control/authorization-binding')
const { standaloneBinding } = await import(new URL('packages/runtime/hep-business-control-client/contracts/binding.ts', program))
const { acknowledgeSdkControl, authorizeSdkText, bootstrapSdkControl, invokeSdkTool, listSdkTools, releaseSdkText, sdkControlStatus } =
  await import(new URL('packages/runtime/hep-business-runtime/adapter/sdk-control-client.mts', program))

function fixture(t, riskAssessment = false, operation) {
  const assetRoot = mkdtempSync(join(tmpdir(), 'hep-standalone-sdk-authority-'))
  t.after(() => rmSync(assetRoot, { recursive: true, force: true }))
  const stateRoot = join(assetRoot, 'state'), credentialFile = join(assetRoot, '.credentials.yaml')
  mkdirSync(stateRoot, { mode: 0o700 })
  mkdirSync(join(assetRoot, 'config'), { mode: 0o700 })
  const scope = { workspaceId: 'workspace-fixture', agentId: 'fixture-agent', instanceId: 'fixture-sdk', runtimeInstanceId: 'fixture-installation',
    runtimeKind: 'standalone-dsh',
    runtimeGeneration: 'fixture-operation', operationId: 'fixture-operation', sourceRef: `git:${'a'.repeat(40)}`, sourceDigest: `sha256:${'b'.repeat(64)}` }
  const subject = { id: 'fixture-machine', kind: 'service', credentialRef: 'HEP_CONTROL_IDENTITY_FIXTURE_SIDECAR', credentialVersion: 'v1' }
  const identity = { providerPluginId: 'hep-identity-provider', providerMode: 'local', implementationVersion: '1.0.0',
    settings: { audience: `${scope.agentId}/${scope.instanceId}`, subjects: [subject] } }
  const operations = ['session-prompt', 'session-output'].map((operationId, index) => ({
    operationId, serverId: 'dsh-sdk', target: `dsh-sdk:${operationId}`, method: 'POST', kind: index === 0 ? 'write' : 'publish',
  }))
  if (operation) operations.push(operation)
  const providers = { authentication: 'test-authentication', identityTrust: 'test-trust', accessAuthorization: 'test-policy',
    ...(riskAssessment ? { riskAssessment: 'test-assessment' } : {}) }
  const registration = { scope, subjectId: subject.id, providers }
  const config = { schemaVersion: 1, enabled: true, operations, agents: [
    { agentId: scope.agentId, enabled: true, subjects: [subject.id], actions: ['agent:access', 'session:prompt', 'publish', ...(operation ? ['read'] : [])] },
  ], gateway: { providerRegistrations: [
    { ...identity, kind: 'authentication', id: providers.authentication },
    { ...identity, kind: 'identityTrust', id: providers.identityTrust },
    { kind: 'accessAuthorization', id: providers.accessAuthorization, providerPluginId: 'hep-policy-provider',
      providerMode: 'local', implementationVersion: '1.0.0',
      settings: { defaultDecision: 'deny', rules: operations.map(({ operationId, serverId }) => ({ operationId, serverId, decision: 'allow' })) } },
    ...(riskAssessment ? [{ kind: 'riskAssessment', id: providers.riskAssessment, providerPluginId: 'hep-assessment-provider',
      providerMode: 'local', implementationVersion: '1.0.0', settings: { stages: ['input', 'report'], highRiskOperations: [],
        contentSignals: ['input', 'report'].map(stage => ({ stage, contains: 'fixture', level: 'low' })) } }] : []),
  ] } }
  const secret = randomBytes(32).toString('base64url')
  writeFileSync(credentialFile, `version: 1\nrefs:\n  ${subject.credentialRef}: ${secret}\n`, { mode: 0o600 })
  writeFileSync(join(assetRoot, 'config/business-access.json'), JSON.stringify(config), { mode: 0o600 })
  const lifetime = new AbortController()
  t.after(() => lifetime.abort())
  const options = { assetRoot, stateRoot, credentialFile, runtimeEntry: process.env.HEP_DSH, lifetime: lifetime.signal, riskAssessment,
    async read(instanceId, operationId) {
      return instanceId === scope.instanceId && operationId === scope.operationId ? structuredClone(registration) : undefined
    } }
  return { options, registration, subject, secret, lifetime }
}

async function startPublicationSession(t, options, registration, publication) {
  const { authority, close } = await openStandaloneSdkAuthority({ ...options, publication })
  t.after(close)
  const { scope, subjectId, providers } = registration
  registration.expectedProviderBindingRevision = authority.prepare({ agentId: scope.agentId, instanceId: scope.instanceId, subjectId, providers })
  const input = '查资产'
  const channel = await openSdkControlChannel(options.stateRoot, registration, authority, input)
  t.after(() => channel.close())
  const connection = JSON.parse(readFileSync(channel.controlFile, 'utf8')), signal = AbortSignal.timeout(8000)
  const boot = await bootstrapSdkControl(connection, signal)
  const { bindingDigest } = standaloneBinding(boot.scope, boot.scope.providerBindingRevision, boot.providers, true)
  await acknowledgeSdkControl(connection, boot.scope, bindingDigest, signal)
  const { textSessionId: sessionId } = await sdkControlStatus(connection, signal)
  const binding = { sessionId, bindingDigest }
  await authorizeSdkText(connection, binding, { inputDigest: 'sha256:' + createHash('sha256').update(input).digest('hex') }, signal)
  return { connection, binding, signal }
}

test('独立 SDK 宿主使用原生私有凭据和真实策略，限文本且按操作终止', async t => {
  const { options, registration, secret, lifetime } = fixture(t, true)
  const { authority, close } = await openStandaloneSdkAuthority(options)
  t.after(close)
  const { scope: { instanceId, operationId }, providers, subjectId } = registration
  registration.expectedProviderBindingRevision = await authority.prepare({ agentId: registration.scope.agentId, instanceId, subjectId, providers })
  const signal = new AbortController().signal
  const issued = await authority.issue(instanceId, operationId, signal)
  assert.equal(issued.subject.id, subjectId)
  assert.equal(JSON.stringify(issued).includes(secret), false)
  const input = { phase: 'input', sessionId: 'session-fixture', text: 'fixture input' }
  await authority.authorizeMessage(issued.evidence, input, signal)
  await authority.authorizeMessage(issued.evidence, { ...input, phase: 'output', text: 'fixture output' }, signal)
  await assert.rejects(authority.authorizeMessage(issued.evidence, { ...input, text: 'unassessed text' }, signal), { code: 'risk_fact_unavailable' })
  assert.equal(authority.listTools, undefined)
  assert.equal(authority.authorizeTool, undefined)
  registration.nativeMcpGroupIds = ['other-tools']
  await assert.rejects(authority.verify(issued.evidence, signal), { code: 'sdk_machine_registration_unavailable' })
  delete registration.nativeMcpGroupIds
  writeFileSync(options.credentialFile, 'version: 1\nrefs: {}\n')
  await assert.rejects(authority.verify(issued.evidence, signal), { code: 'sdk_machine_registration_unavailable' })
  lifetime.abort()
  await assert.rejects(authority.issue(instanceId, operationId, signal), { name: 'AbortError' })
})

test('独立 SDK 凭据不回退环境并拒绝过宽的文件权限', async t => {
  const { options, registration, subject, secret } = fixture(t)
  const ref = subject.credentialRef, previous = process.env[ref]
  process.env[ref] = secret
  t.after(() => { if (previous === undefined) delete process.env[ref]; else process.env[ref] = previous })
  writeFileSync(options.credentialFile, 'version: 1\nrefs: {}\n')
  const { authority, close } = await openStandaloneSdkAuthority(options)
  t.after(close)
  await assert.rejects(authority.issue(registration.scope.instanceId, registration.scope.operationId, options.lifetime),
    { code: 'authentication_unavailable' })
  chmodSync(options.credentialFile, 0o640)
  await assert.rejects(openStandaloneSdkAuthority(options), /当前宿主用户私有保存/)
})

test('独立 H04 和 H09 共用当前发布目录许可，越组、版本换代和操作重放零派发', async t => {
  const operation = { serverId: 'fixture-assets', operationId: 'find_asset', target: 'https://fixture.invalid/mcp',
    kind: 'read', method: 'TOOLS/CALL', schemaDigest: 'a'.repeat(64) }
  const original = { groupId: 'inventory', toolName: operation.operationId, targetDigest: 'b'.repeat(64),
    endpointDigest: 'c'.repeat(64), definitionDigest: 'd'.repeat(64) }
  const advertised = { groupId: original.groupId, toolName: original.toolName, description: '读取资产', inputSchema: { type: 'object' },
    revision: sdkPublishedToolRevision({ ...original, schemaDigest: operation.schemaDigest }) }
  const { options, registration } = fixture(t, false, operation)
  registration.nativeMcpGroupIds = [original.groupId]
  let current = original, dispatched = 0
  const publication = {
    async list(groups, _signal, scope) {
      assert.deepEqual(groups, registration.nativeMcpGroupIds)
      assert.deepEqual(scope, { agentId: registration.scope.agentId, instanceId: registration.scope.instanceId })
      return [{ ...advertised, serverId: operation.serverId, operationId: operation.operationId,
        method: operation.method, schemaDigest: operation.schemaDigest }]
    },
    async resolve(selector) {
      assert.equal(selector.groupId, original.groupId)
      assert.equal(selector.toolName, original.toolName)
      return { ...current, operation: { ...operation, args: selector.arguments } }
    },
    async dispatch(approved, signal, recheck) {
      signal.throwIfAborted()
      await recheck()
      assert.equal(approved.endpointDigest, current.endpointDigest)
      dispatched++
      return { content: [{ type: 'text', text: 'fixed asset' }] }
    },
  }
  const { connection, binding, signal } = await startPublicationSession(t, options, registration, publication)
  assert.deepEqual(await listSdkTools(connection, binding, signal), [advertised])
  const action = { actionId: randomUUID(), groupId: advertised.groupId, toolName: advertised.toolName,
    revision: advertised.revision, arguments: { assetId: 3 } }
  await assert.rejects(invokeSdkTool(connection, binding, { ...action, groupId: 'other' }, signal))
  current = { ...original, endpointDigest: 'e'.repeat(64) }
  await assert.rejects(invokeSdkTool(connection, binding, { ...action, actionId: randomUUID() }, signal))
  assert.equal(dispatched, 0)
  current = original
  assert.deepEqual(await invokeSdkTool(connection, binding, action, signal), { content: [{ type: 'text', text: 'fixed asset' }] })
  await assert.rejects(invokeSdkTool(connection, binding, action, signal))
  assert.equal(dispatched, 1)
})

test('独立宿主用现行 H03 私有配置向 OpenAPI 发出获准读取，配置换代冻结原会话', async t => {
  const requests = []
  const parameter = { name: 'id', in: 'path', required: true, schema: { type: 'string' } }
  const operation = operationId => ({ operationId, parameters: [parameter], responses: { 200: { description: '资产' } } })
  const server = createServer((request, response) => {
    response.setHeader('content-type', 'application/json')
    if (request.url === '/openapi.json') return response.end(JSON.stringify({
      openapi: '3.0.0', info: { title: '本机资产样例', version: '1' }, servers: [{ url: origin }],
      paths: { '/assets/{id}': { get: operation('find_asset'), post: operation('change_asset') } },
    }))
    requests.push([request.method, request.url])
    response.end('{"asset":"local-test"}')
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(async () => { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)) })
  const origin = 'http://127.0.0.1:' + server.address().port
  const { options, registration } = fixture(t, false, { serverId: 'fixture-assets', operationId: 'find_asset',
    kind: 'read', method: 'GET', target: `${origin}/assets/{id}` })
  registration.nativeMcpGroupIds = ['inventory']
  const config = join(options.assetRoot, 'config/mcp-manager.json')
  const contents = JSON.stringify({ schemaVersion: 2, publicationAuth: { bearerToken: '' },
    servers: [{ id: 'fixture-assets', enabled: true, specUrl: origin + '/openapi.json', tools: { mode: 'all', names: [] }, auth: { type: 'none' } }],
    groups: [{ id: 'inventory', members: [{ serverId: 'fixture-assets', names: ['find_asset', 'change_asset'] }] }],
  })
  writeFileSync(config, contents, { mode: 0o600 })
  const { openStandaloneSdkPublication } = await import(new URL('packages/runtime/hep-business-runtime/adapter/standalone-sdk-publication.mts', program))
  assert.throws(() => openStandaloneSdkPublication(options.assetRoot, ['other'], options.lifetime), /缺少仅发布已命名工具的组/)
  const publication = openStandaloneSdkPublication(options.assetRoot, registration.nativeMcpGroupIds, options.lifetime)
  const { connection, binding, signal } = await startPublicationSession(t, options, registration, publication)
  const tools = await listSdkTools(connection, binding, signal)
  assert.deepEqual(tools.map(({ toolName }) => toolName), ['find_asset'])
  const { toolName, groupId, revision } = tools[0]
  const action = { actionId: randomUUID(), groupId, toolName, revision, arguments: { id: 'a-1' } }
  const result = await invokeSdkTool(connection, binding, action, signal)
  assert.equal(result.content[0].text, '{"asset":"local-test"}')
  writeFileSync(config, contents + '\n')
  await assert.rejects(invokeSdkTool(connection, binding, { ...action, actionId: randomUUID() }, signal))
  assert.deepEqual(requests, [['GET', '/assets/a-1']])
})

test('独立 H04 与真实 H09 通道按 R02 独立绑定放行文本，旧登记无法取得结果', async t => {
  for (const revoked of [false, true]) await t.test(revoked ? '派发后换代' : '合法宿主发布', async subtest => {
    const { options, registration } = fixture(subtest)
    const { authority, close } = await openStandaloneSdkAuthority(options)
    const { scope, providers, subjectId } = registration
    const revision = authority.prepare({ agentId: scope.agentId, instanceId: scope.instanceId, subjectId, providers })
    registration.expectedProviderBindingRevision = revision
    const input = 'fixture input', output = 'fixture authorized output'
    const channel = await openSdkControlChannel(options.stateRoot, registration, authority, input)
    try {
      const { operationId, socketPath, capabilityFile } = JSON.parse(readFileSync(channel.controlFile, 'utf8'))
      const connection = { operationId, socketPath, capabilityFile }, signal = AbortSignal.timeout(5000)
      const boot = await bootstrapSdkControl(connection, signal)
      const binding = standaloneBinding(boot.scope, boot.scope.providerBindingRevision, boot.providers, true)
      assert.equal(boot.scope.runtimeKind, 'standalone-dsh')
      const receipt = await acknowledgeSdkControl(connection, boot.scope, binding.bindingDigest, signal)
      assert.deepEqual(receipt.scope, boot.scope)
      const status = await sdkControlStatus(connection, signal)
      const action = { sessionId: status.textSessionId, bindingDigest: binding.bindingDigest }
      await authorizeSdkText(connection, action, { inputDigest: 'sha256:' + createHash('sha256').update(input).digest('hex') }, signal)
      await authorizeSdkText(connection, action, { text: output }, signal)
      await assert.rejects(releaseSdkText(connection, binding.bindingDigest))
      assert.equal(existsSync(join(options.stateRoot, 'control-result.json')), false)

      const host = { ...connection, capabilityFile: join(dirname(capabilityFile), 'release') }
      if (revoked) {
        registration.scope.runtimeInstanceId = 'fixture-replaced-installation'
        await assert.rejects(releaseSdkText(host, binding.bindingDigest))
        assert.equal(readSdkReleasedText(options.stateRoot, boot.scope, binding.bindingDigest), undefined)
      } else {
        await releaseSdkText(host, binding.bindingDigest)
        assert.deepEqual(readSdkReleasedText(options.stateRoot, boot.scope, binding.bindingDigest), {
          status: 'completed', session_id: status.textSessionId, final_response: output,
        })
        const { runtimeKind: _runtimeKind, ...managedScope } = boot.scope
        assert.equal(readSdkReleasedText(options.stateRoot, managedScope, binding.bindingDigest), undefined)
      }
    } finally {
      channel.close()
      await close()
    }
  })
})
