import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { createInterface } from 'node:readline'
import test from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { managerSources } from '../../../packages/tooling/hep-deploy/build/runtime-bundles.mts'
import { platformPluginTypeSources } from '../../../packages/host/hep-context/contracts/plugin-catalog.ts'
import { registerProgramPluginSources } from '../../support/program-plugin-sources.mjs'
import { overrideProgramRoot } from '../../support/testkit.mts'
import { signBusinessControlAssertion, verifyBusinessControlAssertion } from '@harness-engineering-platform/hep-business-control/runtime-transport'
import { scheduleConfirmationCause } from '@harness-engineering-platform/hep-business-control/runtime-diagnostics'
import { platformEnvPath } from '@harness-engineering-platform/hep-context/environment'
import { instanceStateRoot } from '@harness-engineering-platform/hep-context/paths'
import { builtinProviderIds } from '../../../packages/host/hep-business-control/contracts/contract.ts'
import { httpControlProvider, localControlProvider } from '../../../packages/host/hep-business-control/contracts/provider-factories.ts'
import { createControlProviderRegistry } from '../../../packages/host/hep-business-control/src/provider-registry.ts'
import { createSdkControlAuthority } from '../../../packages/host/hep-business-control/src/sdk-authority.ts'

const program = new URL('../../../', import.meta.url)
const programSources = registerProgramPluginSources(program)
test.after(() => programSources.deregister())
const require = createRequire(new URL('packages/tooling/hep-deploy/platform-support/plugin/package.json', program))
const { build } = require('esbuild')
const { Context } = await import(pathToFileURL(require.resolve('@deepseek-ai/cordis')))
const sources = platformPluginTypeSources(fileURLToPath(program))
const identityProvider = await import(pathToFileURL(sources['@harness-engineering-platform/hep-identity-provider'][0]))
const buildRoot = mkdtempSync(join(tmpdir(), 'business-control-test-build-'))
const assetSource = '@harness-engineering-platform/hep-assets/source'
const packageName = '@harness-engineering-platform/hep-business-control'
const entry = sources[packageName + '/runtime-control'][0]
const plugin = sources[packageName][0]
const exportsUnderTest = [['core.mjs', entry], ['second.mjs', entry], ['control-plugin.mjs', plugin],
  ['mcp-access.mjs', sources[packageName + '/mcp-access'][0]], ['mcp-sessions.mjs', sources[packageName + '/mcp-sessions'][0]]]
const builds = await Promise.allSettled(exportsUnderTest.map(([name, source]) =>
  build({ entryPoints: [source], outfile: join(buildRoot, name), bundle: true, platform: 'node', format: 'esm', plugins: [managerSources],
    alias: { [assetSource]: sources[assetSource][0] } })))
const failedBuild = builds.find(result => result.status === 'rejected')
if (failedBuild) {
  rmSync(buildRoot, { recursive: true, force: true })
  throw failedBuild.reason
}
test.after(() => rmSync(buildRoot, { recursive: true, force: true }))
const { BusinessControl, BusinessControlError, getBusinessControl, withBusinessContext, currentBusinessContext, matchesOperationTarget, configureBusinessControlStateRoot, sharedInstanceIdentity } = await import(`file://${join(buildRoot, 'core.mjs')}`)
const second = await import(`file://${join(buildRoot, 'second.mjs')}`)
const controlPlugin = await import(`file://${join(buildRoot, 'control-plugin.mjs')}`)
test.after(overrideProgramRoot(buildRoot))

test('H04 通过实际 H07 登记和 H18 本地凭据签发、复核受控 SDK 机器身份', async t => {
  const assetRoot = mkdtempSync(join(tmpdir(), 'hep-sdk-machine-authority-'))
  const ctx = new Context()
  t.after(async () => { await ctx.fiber.dispose(); rmSync(assetRoot, { recursive: true, force: true }) })
  const workspace = 'workspace-sdk-machine', agent = 'fixture-agent', instance = 'fixture-sdk', operation = 'fixture-operation'
  const subject = { id: 'fixture-machine', kind: 'service', credentialRef: 'HEP_CONTROL_IDENTITY_FIXTURE_MACHINE', credentialVersion: 'v1' }
  const localIdentity = { providerPluginId: 'hep-identity-provider', providerMode: 'local', implementationVersion: '1.0.0',
    settings: { audience: `${agent}/${instance}`, subjects: [subject, { ...subject, id: 'known-human', kind: 'human',
      credentialRef: 'HEP_CONTROL_IDENTITY_FIXTURE_HUMAN' }] } }
  const rules = [{ agentId: agent, enabled: true, subjects: [subject.id, 'known-human'], actions: ['read'] }]
  const policy = { schemaVersion: 1, enabled: true, agents: rules, gateway: { instances: [], providerRegistrations: [
    { ...localIdentity, id: 'machine-authentication', kind: 'authentication' },
    { ...localIdentity, id: 'machine-trust', kind: 'identityTrust' },
    { id: 'http-authentication', kind: 'authentication', providerPluginId: 'hep-identity-provider', providerMode: 'http',
      implementationVersion: '1.0.0', endpoint: 'https://fixture.invalid/identity' },
  ] } }
  const registration = { name: instance, agent_id: agent, workspace_id: workspace, asset_root: assetRoot, profile: 'sdk',
    instance_id: 'fixture-incarnation', sdk_operation_id: operation, status: 'starting', source_id: `business:${agent}`, source_ref: `git:${'a'.repeat(40)}`,
    business_control: { access_mode: 'authenticated', identity_mode: 'published', runtime_generation: operation,
      source_digest: 'sha256:' + 'b'.repeat(64), sdk_machine_subject_id: subject.id,
      provider_bindings: { authentication: 'machine-authentication', identityTrust: 'machine-trust' } } }
  const directory = join(instanceStateRoot(assetRoot), instance)
  mkdirSync(directory, { recursive: true })
  mkdirSync(join(assetRoot, 'config'))
  writeFileSync(join(assetRoot, 'workspace.json'), JSON.stringify({ schemaVersion: 1, id: workspace }))
  writeFileSync(join(assetRoot, 'config/business-access.json'), JSON.stringify(policy))
  const save = value => writeFileSync(join(directory, 'instance.json'), JSON.stringify(value))
  let secret = randomBytes(32).toString('base64url'), pause, credentialReads = 0
  ctx.provide('platformContext', { dataRoot: assetRoot })
  ctx.provide('platformPersistence', { instances: {} })
  ctx.provide('credentials', { async resolve(ref) { credentialReads++; assert.equal(ref, subject.credentialRef); await pause?.(); return { value: secret } } })
  const instancesSource = sources['@harness-engineering-platform/hep-instances'][0]
  await ctx.plugin(await import(pathToFileURL(instancesSource).href)).await()
  const owner = ctx.plugin(controlPlugin)
  await owner.await()
  await ctx.plugin(identityProvider).await()
  assert.equal(ctx.get('platformWeb'), undefined)
  const service = ctx.get('platformBusinessControl'), signal = new AbortController().signal
  const providers = registration.business_control.provider_bindings
  const binding = { agentId: agent, instanceId: instance, subjectId: subject.id, providers }
  await t.test('初始登记核对可用提供方与机器主体，不读取凭据或签发凭证', async () => {
    assert.match(service.prepareSdkMachineBinding(binding), /^sha256:[a-f0-9]{64}$/)
    assert.throws(() => service.prepareSdkMachineBinding({ ...binding, subjectId: 'unknown' }), { code: 'sdk_machine_subject_unavailable' })
    assert.throws(() => service.prepareSdkMachineBinding({ ...binding, subjectId: 'known-human' }), { code: 'sdk_machine_subject_unavailable' })
    assert.throws(() => service.prepareSdkMachineBinding({ ...binding, instanceId: 'other-instance' }), { code: 'sdk_machine_subject_unavailable' })
    assert.throws(() => service.prepareSdkMachineBinding({ ...binding, providers: { authentication: providers.authentication } }),
      { code: 'sdk_machine_provider_unavailable' })
    assert.throws(() => service.prepareSdkMachineBinding({ ...binding, providers: { ...providers, authentication: 'http-authentication' } }),
      { code: 'sdk_machine_provider_unavailable' })
    await assert.rejects(service.issueSdkMachineIdentity(instance, operation, signal), { code: 'sdk_machine_registration_unavailable' })
    assert.equal(credentialReads, 0)
  })
  const revision = service.prepareSdkMachineBinding(binding)
  registration.business_control.sdk_provider_binding_revision = 'sha256:' + '0'.repeat(64)
  save(registration)
  await assert.rejects(service.issueSdkMachineIdentity(instance, operation, signal), { code: 'sdk_machine_binding_changed' })
  assert.equal(credentialReads, 0)
  registration.business_control.sdk_provider_binding_revision = revision
  await t.test('SDK 权威登记保留合法发布组，并拒绝重复、错误和跨代次登记', async () => {
    const directory = ctx.get('platformInstanceDirectory')
    const read = () => directory.readSdkMachine(instance, operation)
    const writeGroups = groups => save({ ...registration, business_control: { ...registration.business_control, native_mcp_group_ids: groups } })
    try {
      save(registration)
      assert.equal(Object.hasOwn(await read(), 'nativeMcpGroupIds'), false)
      for (const groups of [[], ['inventory', 'asset-read']]) {
        writeGroups(groups)
        assert.deepEqual((await read()).nativeMcpGroupIds, groups)
      }
      for (const invalid of [['inventory', 'inventory'], ['../inventory'], 'inventory', null]) {
        writeGroups(invalid)
        assert.equal(await read(), undefined)
      }
      writeGroups(['inventory'])
      assert.equal(await directory.readSdkMachine(instance, 'past-operation'), undefined)
    } finally { save(registration) }
  })
  save(registration)
  const marked = await service.issueSdkMachineIdentity(instance, operation, signal)
  assert.deepEqual(marked.subject, { id: subject.id, kind: 'service', identitySource: marked.evidence.issuer })
  assert.equal(marked.evidence.scope.runtimeInstanceId, registration.instance_id)
  assert.equal(marked.evidence.scope.sourceRef, registration.source_ref)
  assert.equal(marked.evidence.scope.operationId, operation)
  assert.equal(marked.evidence.scope.providerBindingRevision, revision)
  assert.equal(JSON.stringify(marked).includes(secret), false)
  assert.deepEqual(await service.verifySdkMachineIdentity(marked.evidence, signal), marked)
  await assert.rejects(service.issueSdkMachineIdentity(instance, 'different-operation', signal), { code: 'sdk_machine_registration_unavailable' })

  const entered = Promise.withResolvers(), resume = Promise.withResolvers()
  pause = () => { entered.resolve(); return resume.promise }
  const pending = service.verifySdkMachineIdentity(marked.evidence, signal)
  await Promise.race([entered.promise, pending.then(() => assert.fail('凭据复核提前结束'))])
  save({ ...registration, instance_id: 'replacement-incarnation' })
  resume.resolve()
  await assert.rejects(pending, { code: 'sdk_machine_binding_changed' })
  pause = undefined
  save(registration)
  await t.test('真实 SDK 机器授权绑定文本输入、最终输出和发布工具范围', async child => {
    await checkSdkMessagePolicy({ t: child, ctx, service, config: policy, assetRoot, registration, save, signal })
    writeFileSync(join(assetRoot, 'config/business-access.json'), JSON.stringify(policy))
    save(registration)
  })
  secret = randomBytes(32).toString('base64url')
  await assert.rejects(service.verifySdkMachineIdentity(marked.evidence, signal), { code: 'credential_revoked' })
  await owner.dispose()
  await assert.rejects(service.issueSdkMachineIdentity(instance, operation, signal), { name: 'AbortError' })
})

test('H04 独立状态根读取本地 SDK 操作登记并以真实提供方授权文本', async t => {
  const root = mkdtempSync(join(tmpdir(), 'hep-sdk-offline-authority-'))
  const ctx = new Context(), lifetime = new AbortController()
  t.after(async () => { lifetime.abort(); await ctx.fiber.dispose(); rmSync(root, { recursive: true, force: true }) })
  const agentId = 'fixture-agent', instanceId = 'fixture-sdk', operationId = 'fixture-operation'
  const subject = { id: 'fixture-machine', kind: 'service', credentialRef: 'HEP_CONTROL_IDENTITY_FIXTURE_OFFLINE', credentialVersion: 'v1' }
  const binding = { authentication: 'machine-authentication', identityTrust: 'machine-trust', accessAuthorization: 'machine-policy' }
  const identity = { providerPluginId: 'hep-identity-provider', providerMode: 'local', implementationVersion: '1.0.0',
    settings: { audience: `${agentId}/${instanceId}`, subjects: [subject] } }
  const serverId = 'dsh-sdk'
  const operations = ['session-prompt', 'session-output'].map((name, index) => ({
    serverId, operationId: name, kind: index === 0 ? 'write' : 'publish', target: `dsh-sdk:${name}`, method: 'POST',
  }))
  const config = { schemaVersion: 1, enabled: true, operations,
    agents: [{ agentId, enabled: true, subjects: [subject.id], actions: ['agent:access', 'session:prompt', 'publish'] }],
    gateway: { providerRegistrations: [
      { ...identity, id: binding.authentication, kind: 'authentication' },
      { ...identity, id: binding.identityTrust, kind: 'identityTrust' },
      { id: binding.accessAuthorization, kind: 'accessAuthorization', providerPluginId: 'hep-policy-provider',
        providerMode: 'local', implementationVersion: '1.0.0',
        settings: { defaultDecision: 'deny', rules: operations.map(({ operationId }) => ({ serverId, operationId, decision: 'allow' })) } },
    ] } }
  mkdirSync(join(root, 'config'))
  writeFileSync(join(root, 'config/business-access.json'), JSON.stringify(config))
  const control = new BusinessControl(root, join(root, 'state'))
  const providers = createControlProviderRegistry(ctx)
  ctx.provide('platformBusinessControl', { ...providers, builtinProviderIds, providerFactories: { localControlProvider, httpControlProvider } })
  let secret = randomBytes(32).toString('base64url')
  ctx.provide('credentials', { async resolve(ref) { assert.equal(ref, subject.credentialRef); return { value: secret } } })
  await ctx.plugin(identityProvider).await()
  await ctx.plugin(await import(pathToFileURL(sources['@harness-engineering-platform/hep-policy-provider'][0]).href)).await()
  assert.equal(ctx.get('platformInstanceDirectory'), undefined)
  assert.equal(control.usesIsolatedState(), true)
  const registrationPath = join(root, 'operation.json')
  const service = createSdkControlAuthority({
    control, providers, publications: () => undefined, lifetime: lifetime.signal,
    async read(id, operation) {
      if (id === instanceId && operation === operationId) return JSON.parse(readFileSync(registrationPath, 'utf8'))
    },
  })
  const expectedProviderBindingRevision = service.prepareSdkMachineBinding({ agentId, instanceId, subjectId: subject.id, providers: binding })
  const scope = { workspaceId: 'workspace-fixture', agentId, instanceId, runtimeKind: 'standalone-dsh', runtimeInstanceId: 'fixture-incarnation',
    operationId, runtimeGeneration: operationId, sourceRef: `git:${'a'.repeat(40)}`, sourceDigest: `sha256:${'b'.repeat(64)}` }
  const registration = { scope, subjectId: subject.id, providers: binding, expectedProviderBindingRevision }
  writeFileSync(registrationPath, JSON.stringify(registration), { mode: 0o600 })
  const signal = new AbortController().signal
  const issued = await service.issueSdkMachineIdentity(instanceId, operationId, signal)
  assert.equal(issued.subject.id, subject.id)
  assert.equal(issued.evidence.scope.runtimeKind, 'standalone-dsh')
  assert.equal(issued.evidence.scope.providerBindingRevision, expectedProviderBindingRevision)
  assert.equal(JSON.stringify(issued).includes(secret), false)
  const { runtimeKind: _runtimeKind, ...downgradedScope } = issued.evidence.scope
  await assert.rejects(service.verifySdkMachineIdentity({ ...issued.evidence, scope: downgradedScope }, signal), { code: 'sdk_machine_binding_changed' })
  const output = { phase: 'output', sessionId: 'session-fixture', text: 'fixture release' }
  await service.authorizeSdkMessage(issued.evidence, { ...output, phase: 'input', text: 'fixture prompt' }, signal)
  await service.authorizeSdkMessage(issued.evidence, output, signal)
  await t.test('PTC 根许可要求显式动作、固定操作及当前授权，撤权后重新申请失败', async () => {
    const operationId = 'ptc-run-code'
    const operation = { serverId, operationId, kind: 'write', method: 'POST', target: `dsh-sdk:${operationId}` }
    const request = { sessionId: 'session-ptc', actionId: '11111111-1111-4111-8111-aaaaaaaaaaaa',
      bindingDigest: `sha256:${'1'.repeat(64)}`, programDigest: `sha256:${'2'.repeat(64)}`, imageId: `sha256:${'3'.repeat(64)}` }
    const savedSecret = secret, staged = structuredClone(config)
    const configure = async () => {
      writeFileSync(join(root, 'config/business-access.json'), JSON.stringify(staged))
      const revision = service.prepareSdkMachineBinding({ agentId, instanceId, subjectId: subject.id, providers: binding })
      writeFileSync(registrationPath, JSON.stringify({ ...registration, expectedProviderBindingRevision: revision }))
      return (await service.issueSdkMachineIdentity(instanceId, scope.operationId, signal)).evidence
    }
    const policy = staged.gateway.providerRegistrations.find(row => row.id === binding.accessAuthorization)
    const rootDecision = { serverId, operationId, decision: 'allow' }
    policy.settings.rules.push(rootDecision)
    try {
      staged.agents[0].actions.push('ptc:execute')
      let evidence = await configure()
      assert.equal(await service.checkSdkPtcEligibility(evidence, request.sessionId, signal), false)
      await assert.rejects(service.authorizeSdkPtcRoot(evidence, request, signal), { code: 'operation_binding_changed' })

      staged.operations.push(operation)
      staged.agents[0].actions = ['*']
      evidence = await configure()
      assert.equal(await service.checkSdkPtcEligibility(evidence, request.sessionId, signal), false)
      await assert.rejects(service.authorizeSdkPtcRoot(evidence, request, signal), { code: 'action_forbidden' })

      staged.agents[0].actions = [...config.agents[0].actions, 'ptc:execute']
      rootDecision.decision = 'deny'
      evidence = await configure()
      assert.equal(await service.checkSdkPtcEligibility(evidence, request.sessionId, signal), false)
      await assert.rejects(service.authorizeSdkPtcRoot(evidence, request, signal), { code: 'tool_policy_denied' })

      rootDecision.decision = 'allow'
      evidence = await configure()
      assert.equal(await service.checkSdkPtcEligibility(evidence, request.sessionId, signal), true)
      const { expiresAt } = await service.authorizeSdkPtcRoot(evidence, request, signal)
      assert.ok(expiresAt > Date.now() && expiresAt <= Date.parse(evidence.expiresAt))
      for (const invalid of [{ sessionId: 'bad session' }, { actionId: request.actionId.toUpperCase() },
        { bindingDigest: request.bindingDigest.slice(7) }, { programDigest: request.programDigest.slice(7) },
        { imageId: 'runtime:latest' }, { code: 'unaccepted input' }]) {
        await assert.rejects(service.authorizeSdkPtcRoot(evidence, { ...request, ...invalid }, signal), { code: 'sdk_ptc_root_request_invalid' })
      }
      secret = randomBytes(32).toString('base64url')
      await assert.rejects(service.authorizeSdkPtcRoot(evidence, request, signal), { code: 'credential_revoked' })
      secret = savedSecret
      control.updateRestriction({ scope: { workspaceId: scope.workspaceId, agentId, instanceId, sessionId: request.sessionId },
        deniedActions: ['write'], active: true, reason: 'fixture PTC revoked' })
      assert.equal(await service.checkSdkPtcEligibility(evidence, request.sessionId, signal), false)
      await assert.rejects(service.authorizeSdkPtcRoot(evidence, request, signal), { code: 'risk_restricted' })
    } finally {
      secret = savedSecret
      writeFileSync(join(root, 'config/business-access.json'), JSON.stringify(config))
      writeFileSync(registrationPath, JSON.stringify(registration))
    }
  })
  control.updateRestriction({ scope: { workspaceId: scope.workspaceId, agentId, instanceId },
    deniedActions: ['publish'], active: true, reason: 'fixture revoked' })
  await assert.rejects(service.authorizeSdkMessage(issued.evidence, output, signal), { code: 'risk_restricted' })
  writeFileSync(registrationPath, JSON.stringify({ ...registration, scope: { ...scope, runtimeInstanceId: 'fixture-replacement' } }))
  await assert.rejects(service.verifySdkMachineIdentity(issued.evidence, signal), { code: 'sdk_machine_binding_changed' })
})

async function checkSdkMessagePolicy({ t, ctx, service, config, assetRoot, registration, save, signal }) {
  const staged = structuredClone(config)
  const serverId = 'dsh-sdk', name = registration.name, operationId = registration.sdk_operation_id
  const operationIds = ['session-prompt', 'session-output']
  const settings = { defaultDecision: 'deny', rules: operationIds.map(operationId => ({ serverId, operationId, decision: 'allow' })) }
  staged.operations = operationIds.map((operationId, index) => ({ serverId, operationId, method: 'POST',
    kind: index === 0 ? 'write' : 'publish', target: `dsh-sdk:${operationId}` }))
  staged.agents[0].actions = ['agent:access', 'session:prompt', 'publish']
  staged.gateway.providerRegistrations.push({ id: 'machine-policy', kind: 'accessAuthorization', providerPluginId: 'hep-policy-provider',
    providerMode: 'local', implementationVersion: '1.0.0', settings },
  { id: 'machine-assessment', kind: 'riskAssessment', providerPluginId: 'hep-assessment-provider', providerMode: 'local',
    implementationVersion: '1.0.0', settings: { stages: ['input', 'report'], highRiskOperations: [],
      contentSignals: ['input', 'report'].map(stage => ({ stage, contains: 'reviewed payload', level: 'low' })) } })
  const moduleAt = name => import(pathToFileURL(sources[name][0]).href)
  await ctx.plugin(await moduleAt('@harness-engineering-platform/hep-assessment-provider')).await()
  const { localPolicy } = await moduleAt('@harness-engineering-platform/hep-policy-provider/local-policy')
  const calls = []
  let modify = decision => decision
  await ctx.plugin(owner => {
    service.registerPolicyProvider(owner, service.providerFactories.localControlProvider(service.builtinProviderIds.accessAuthorization.local,
      'accessAuthorization', ['operation', 'publish'], config => ({ async decide(request, signal) {
        calls.push(request)
        return modify(await localPolicy(config).decide(request, signal), request)
      } })))
  }).await()
  const controlled = structuredClone(registration)
  const providers = controlled.business_control.provider_bindings
  const select = () => {
    writeFileSync(join(assetRoot, 'config/business-access.json'), JSON.stringify(staged))
    controlled.business_control.sdk_provider_binding_revision = service.prepareSdkMachineBinding({
      agentId: registration.agent_id, instanceId: name, subjectId: registration.business_control.sdk_machine_subject_id, providers,
    })
    save(controlled)
    return service.issueSdkMachineIdentity(name, operationId, signal)
  }
  const input = { phase: 'input', sessionId: 'session-fresh', text: 'reviewed payload input' }
  const output = { ...input, phase: 'output', text: 'reviewed payload output' }
  let identity = await select()
  const authorize = request => service.authorizeSdkMessage(identity.evidence, request, signal)
  await assert.rejects(authorize(input), { code: 'sdk_message_policy_unavailable' })
  Object.assign(providers, { accessAuthorization: 'machine-policy', riskAssessment: 'machine-assessment' })
  identity = await select()
  await authorize(input)
  await authorize(output)
  assert.deepEqual(calls.map(request => [request.operation.operationId, request.operation.args, request.context.scope.sessionId,
    request.context.subject.kind, request.context.identity]), [
    [operationIds[0], input.text, input.sessionId, 'service', undefined], [operationIds[1], output.text, input.sessionId, 'service', undefined],
  ])
  await assert.rejects(authorize({ ...output, text: 'unassessed payload' }), { code: 'risk_fact_unavailable' })
  await assert.rejects(authorize({ ...output, phase: 'tool' }), { code: 'sdk_message_invalid' })
  modify = decision => ({ ...decision, binding: '0'.repeat(64) })
  await assert.rejects(authorize(output), { code: 'sdk_message_decision_invalid' })
  modify = decision => ({ ...decision, expiresAt: '2000-01-01T00:00:00Z' })
  await assert.rejects(authorize(output), { code: 'sdk_message_decision_invalid' })
  modify = decision => {
    staged.agents[0].actions.push('session:read')
    writeFileSync(join(assetRoot, 'config/business-access.json'), JSON.stringify(staged))
    return decision
  }
  await assert.rejects(authorize(output), { code: 'authorization_changed' })
  for (const [decision, code] of [['deny', 'tool_policy_denied'], ['confirm', 'confirmation_required']]) {
    settings.rules[1].decision = decision
    identity = await select()
    modify = value => value
    await assert.rejects(authorize(output), { code })
  }
  settings.rules[1].decision = 'allow'
  identity = await select()
  service.authority.setAvailable(false)
  await assert.rejects(authorize(input), { code: 'authorization_unavailable' })
  service.authority.setAvailable(true)
  modify = decision => {
    save({ ...controlled, instance_id: 'changed-incarnation' })
    return decision
  }
  await assert.rejects(authorize(output), { code: 'sdk_machine_binding_changed' })
  save(controlled)
  let restriction
  modify = decision => {
    restriction = service.authority.updateRestriction({ scope: { workspaceId: registration.workspace_id, agentId: registration.agent_id,
      instanceId: name }, deniedActions: ['publish'], active: true, reason: 'review-revoked' })
    return decision
  }
  await assert.rejects(authorize(output), { code: 'risk_restricted' })
  assert.ok(restriction)
  service.authority.updateRestriction({ ...restriction, active: false })
  await t.test('已选发布工具按实际目标、参数与 Schema 授权，端点漂移和停用会拒绝', child =>
    checkSdkToolPolicy({ t: child, ctx, service, staged, controlled, select, save, settings, calls, signal, modifyDecision: value => { modify = value } }))
  await t.test('签发组合复用原始许可，真实叶动作逐项进入机器策略', child =>
    checkSdkCompositionLeaf({ t: child, ctx, service, staged, controlled, select, settings, calls, signal, modifyDecision: value => { modify = value } }))
}

async function checkSdkCompositionLeaf({ t, ctx, service, staged, controlled, select, settings, calls, signal, modifyDecision }) {
  const groupId = 'asset-rollup', toolName = 'asset_rollup', proof = 'a'.repeat(64)
  const request = { groupId, toolName, arguments: { asset: 'inventory-fixture' }, sessionId: 'session-fresh' }
  const parent = { serverId: 'composition-service', operationId: toolName, kind: 'read', method: 'TOOLS/CALL',
    target: '/mcp/groups/asset-rollup/v2', schemaDigest: 'b'.repeat(64) }
  const leafRule = { serverId: 'inventory-provider', operationId: 'read_asset', kind: 'read', method: 'GET',
    target: 'https://assets.fixture.invalid/devices/{id}', queryParameters: ['detail'], schemaDigest: 'c'.repeat(64) }
  const { queryParameters: _queries, ...registeredLeaf } = leafRule
  const leaf = { ...registeredLeaf, target: 'https://assets.fixture.invalid/devices/9106?detail=true', args: { id: 9106, detail: true } }
  const config = staged.gateway.providerRegistrations.find(item => item.kind === 'riskAssessment').settings
  config.lowRiskOperations.push(parent.operationId, leafRule.operationId)
  staged.operations.push(parent, leafRule)
  settings.rules.push(...[parent, leafRule].map(({ serverId, operationId }) => ({ serverId, operationId, decision: 'allow' })))
  controlled.business_control.native_mcp_group_ids = [groupId]
  let currentProof = proof
  const expectedScope = { agentId: controlled.agent_id, instanceId: controlled.name }
  const directory = ctx.plugin(child => { child.provide('platformMcpSdkRead', {
    async resolve(selector, _signal, scope) {
      assert.deepEqual(selector, { groupId, toolName, arguments: request.arguments })
      assert.deepEqual(scope, expectedScope)
      return { groupId, toolName, targetDigest: 'd'.repeat(64), endpointDigest: 'e'.repeat(64),
        readProofDigest: currentProof, operation: { ...parent, args: request.arguments } }
    },
    async list(groups, _signal, scope) {
      assert.deepEqual(groups, [groupId])
      assert.deepEqual(scope, expectedScope)
      return [{ groupId, toolName, method: parent.method, serverId: parent.serverId, operationId: toolName, schemaDigest: parent.schemaDigest }]
    },
  }) })
  await directory.await()
  t.after(() => directory.dispose())
  modifyDecision(decision => decision)
  const identity = await select()
  const [listed] = await service.listSdkToolCatalogue(identity.evidence, request.sessionId, signal)
  assert.equal(listed.toolName, toolName)
  const permit = await service.authorizeSdkTool(identity.evidence, request, signal)
  const authorize = (operation = leaf, proofDigest = proof, authorization = permit, input = request) =>
    service.authorizeSdkCompositionLeaf(identity.evidence, input, authorization, operation, proofDigest, signal)
  await authorize()
  const allowed = calls.at(-1)
  assert.equal(allowed.context.subject.kind, 'service')
  assert.equal(allowed.context.scope.sessionId, request.sessionId)
  assert.equal(allowed.operation.target, leaf.target)
  assert.deepEqual(allowed.operation.args, leaf.args)
  assert.ok(allowed.operation.resources.some(item => item.kind === 'mcp-composition-proof' && item.id === proof))
  assert.equal(allowed.risk.facts[0].operationBinding.inputDigest, createHash('sha256').update(JSON.stringify(leaf.args)).digest('hex'))
  await checkSdkCompositionLeafDenials({ authorize, leaf, proof, permit, request, calls })
  modifyDecision(decision => ({ ...decision, decision: 'deny' }))
  await assert.rejects(authorize(), { code: 'tool_policy_denied' })
  modifyDecision(decision => { currentProof = 'f'.repeat(64); return decision })
  await assert.rejects(authorize(), { code: 'authorization_changed' })
  const before = calls.length
  await assert.rejects(authorize(), { code: 'authorization_changed' })
  assert.equal(calls.length, before)
  modifyDecision(decision => decision)
}

async function checkSdkCompositionLeafDenials({ authorize, leaf, proof, permit, request, calls }) {
  const before = calls.length
  await assert.rejects(authorize(leaf, 'f'.repeat(64)), { code: 'authorization_changed' })
  await assert.rejects(authorize(leaf, proof, { ...permit }), { code: 'authorization_changed' })
  await assert.rejects(authorize(leaf, proof, permit, { ...request, sessionId: 'different-session' }), { code: 'authorization_changed' })
  for (const change of [
    { kind: 'write' }, { method: 'POST' }, { schemaDigest: undefined }, { args: [] },
    { target: 'https://user@assets.fixture.invalid/devices/9106' },
    { target: 'https://assets.fixture.invalid/devices/9106?%74oken=fixture' },
    { target: 'https://assets.fixture.invalid/devices/9106#scope' },
    { target: 'HTTPS://assets.fixture.invalid/devices/9106' },
    { resources: [{ kind: 'session', id: 'different-session' }] },
  ]) await assert.rejects(authorize({ ...leaf, ...change }), { code: 'sdk_composition_leaf_invalid' })
  await assert.rejects(authorize({ ...leaf, target: 'https://outside.fixture.invalid/devices/9106' }), { code: 'operation_binding_changed' })
  await assert.rejects(authorize({ ...leaf, schemaDigest: 'f'.repeat(64) }), { code: 'operation_binding_changed' })
  assert.equal(calls.length, before)
}

async function checkSdkToolPolicy({ t, ctx, service, staged, controlled, select, save, settings, calls, signal, modifyDecision }) {
  const operation = { serverId: 'inventory-provider', operationId: 'read_inventory', method: 'TOOLS/CALL', kind: 'read',
    target: 'http://127.0.0.1:18087/mcp/', schemaDigest: 'd'.repeat(64) }
  const request = { groupId: 'inventory', toolName: 'inventory_details', arguments: { assetId: 9106 }, sessionId: 'session-fresh' }
  const config = staged.gateway.providerRegistrations.find(item => item.kind === 'riskAssessment').settings
  config.stages.push('operation')
  config.lowRiskOperations = [operation.operationId]
  staged.operations.push(operation)
  staged.agents[0].actions.push('read')
  settings.rules.push({ serverId: operation.serverId, operationId: operation.operationId, decision: 'allow' })
  controlled.business_control.native_mcp_group_ids = [request.groupId]
  const toolResult = { content: [{ type: 'text', text: 'reviewed payload inventory authorization' }] }
  let dispatches = 0
  let endpointDigest = 'a'.repeat(64), resolvedOperation = operation, resolves = 0
  let afterDiscovery = () => {}
  const directory = ctx.plugin(child => { child.provide('platformMcpSdkRead', {
    async resolve(selector) {
      assert.deepEqual(selector, { groupId: request.groupId, toolName: request.toolName, arguments: request.arguments })
      resolves++
      afterDiscovery()
      return { groupId: request.groupId, toolName: request.toolName, targetDigest: 'b'.repeat(64), endpointDigest,
        operation: { ...resolvedOperation, args: request.arguments } }
    },
    async dispatch(publication, active, recheck) {
      assert.deepEqual(publication.operation.args, request.arguments)
      active.throwIfAborted()
      await recheck()
      dispatches++
      return toolResult
    },
  }) })
  t.after(() => directory.dispose())
  await directory.await()
  modifyDecision(decision => decision)
  let identity = await select()
  const authorize = input => service.authorizeSdkTool(identity.evidence, input, signal)
  await assert.rejects(authorize({ ...request, groupId: 'outside' }), { code: 'sdk_tool_group_forbidden' })
  await assert.rejects(authorize({ ...request, target: 'http://fixture.invalid' }), { code: 'sdk_tool_request_invalid' })
  assert.equal(resolves, 0)
  const expiresAt = new Date(Date.now() + 15_000).toISOString()
  modifyDecision(decision => ({ ...decision, expiresAt }))
  const authorization = await authorize(request)
  assert.equal(authorization.expiresAt, Date.parse(expiresAt))
  modifyDecision(decision => decision)
  const allowed = calls.at(-1)
  assert.equal(allowed.context.subject.kind, 'service')
  assert.equal(allowed.context.scope.sessionId, request.sessionId)
  assert.deepEqual(allowed.operation, { ...operation, args: request.arguments, resources: [
    { kind: 'session', id: request.sessionId }, { kind: 'mcp-publication', id: allowed.operation.resources[1].id },
  ] })
  assert.match(allowed.operation.resources[1].id, /^[a-f0-9]{64}$/)
  assert.equal(allowed.risk.facts[0].status, 'assessed')
  await checkSdkResultPolicy({ service, request, authorization, identity, calls, signal, modifyDecision,
    changeEndpoint: () => { endpointDigest = 'e'.repeat(64) }, restoreEndpoint: () => { endpointDigest = 'a'.repeat(64) } })
  await checkSdkPrivateAction({ ctx, service, controlled, request, signal, toolResult, modifyDecision })
  assert.equal(dispatches, 2)
  const allowedCount = calls.length
  afterDiscovery = () => save({ ...controlled, business_control: { ...controlled.business_control, native_mcp_group_ids: ['replacement'] } })
  await assert.rejects(authorize(request), { code: 'sdk_machine_binding_changed' })
  assert.equal(calls.length, allowedCount)
  afterDiscovery = () => {}
  save(controlled)
  resolvedOperation = { ...operation, schemaDigest: 'f'.repeat(64) }
  await assert.rejects(authorize(request), { code: 'operation_binding_changed' })
  resolvedOperation = operation
  modifyDecision(decision => { endpointDigest = 'e'.repeat(64); return decision })
  await assert.rejects(authorize(request), { code: 'authorization_changed' })
  modifyDecision(decision => decision)
  settings.rules.at(-1).decision = 'deny'
  identity = await select()
  await assert.rejects(authorize(request), { code: 'tool_policy_denied' })
  await directory.dispose()
  await assert.rejects(authorize(request), { code: 'sdk_tool_publication_unavailable' })
}

async function checkSdkResultPolicy({ service, request, authorization, identity, calls, signal,
  modifyDecision, changeEndpoint, restoreEndpoint }) {
  const check = (result, input = request, permit = authorization) =>
    service.authorizeSdkToolResult(identity.evidence, input, permit, result, signal)
  const recheck = () => service.recheckSdkToolAuthorization(identity.evidence, request, authorization, signal)
  const result = { content: [{ type: 'text', text: 'reviewed payload inventory' }], structuredContent: { assetId: 9106 } }
  assert.deepEqual(authorization.publication.operation.args, request.arguments)
  const copy = authorization.publication
  copy.operation.args.assetId = 1234
  assert.deepEqual(authorization.publication.operation.args, request.arguments)
  assert.ok(authorization.expiresAt > Date.now())
  assert.ok(authorization.expiresAt <= Date.parse(identity.expiresAt))
  await recheck()
  await check(result)
  const published = calls.at(-1)
  assert.equal(published.operation.args, JSON.stringify(result))
  assert.equal(published.context.scope.sessionId, request.sessionId)
  assert.equal(published.risk.facts[0].operationBinding.inputDigest,
    createHash('sha256').update(JSON.stringify(JSON.stringify(result))).digest('hex'))
  assert.equal(published.risk.facts[0].signals[0].code, 'report-rule')
  assert.ok(published.operation.resources.some(resource => resource.kind === 'mcp-tool-input'))
  const policyCalls = calls.length
  await assert.rejects(check(result, { ...request, sessionId: 'different-session' }), { code: 'authorization_changed' })
  await assert.rejects(check(result, request, { ...authorization }), { code: 'authorization_changed' })
  await assert.rejects(check({ invalid: undefined }), { code: 'sdk_tool_result_invalid' })
  await assert.rejects(check({ content: 'x'.repeat(32 * 1024) }), { code: 'sdk_tool_result_invalid' })
  assert.equal(calls.length, policyCalls)
  modifyDecision(value => ({ ...value, decision: 'deny' }))
  await assert.rejects(recheck(), { code: 'tool_policy_denied' })
  await assert.rejects(check(result), error => error.code === 'tool_policy_denied' && !error.message.includes('inventory'))
  modifyDecision(value => { changeEndpoint(); return value })
  await assert.rejects(check(result), { code: 'authorization_changed' })
  restoreEndpoint()
  modifyDecision(value => value)
}

async function checkSdkPrivateAction({ ctx, service, controlled, request, signal, toolResult, modifyDecision }) {
  const channel = await import('../../../packages/host/hep-sdk/src/control-channel.ts')
  const { sdkToolAuthority } = await import('../../../packages/host/hep-sdk/src/control-tools.ts')
  const { bootstrapSdkControl, acknowledgeSdkControl, sdkControlStatus, authorizeSdkText, invokeSdkTool } =
    await import('../../../packages/runtime/hep-business-runtime/adapter/sdk-control-client.mts')
  const { name, sdk_operation_id: operationId } = controlled
  const read = ctx.platformInstanceDirectory.readSdkMachine
  const expected = await read(name, operationId)
  const directory = mkdtempSync(join(tmpdir(), 'hep-sdk-tool-test-'))
  const temporaryDirectory = join(directory, '.tmp')
  const text = 'reviewed payload inventory'
  let opened
  try {
    mkdirSync(temporaryDirectory, { mode: 0o700 })
    opened = await channel.openSdkControlChannel({ receiptDirectory: directory, temporaryDirectory }, expected, { read, lifetime: signal,
      issue: service.issueSdkMachineIdentity, verify: service.verifySdkMachineIdentity,
      authorizeMessage: service.authorizeSdkMessage, authorizeTool: sdkToolAuthority(() => ctx.get('platformMcpSdkRead'), () => service),
    }, text)
    const descriptor = JSON.parse(readFileSync(opened.controlFile, 'utf8'))
    const { scope } = await bootstrapSdkControl(descriptor, signal)
    const bindingDigest = 'sha256:' + '9'.repeat(64)
    await acknowledgeSdkControl(descriptor, scope, bindingDigest, signal)
    const { textSessionId: sessionId } = await sdkControlStatus(descriptor, signal)
    const binding = { sessionId, bindingDigest }
    const { groupId, toolName, arguments: args } = request
    const action = { groupId, toolName, arguments: args, actionId: '72f9aaa5-23b3-4dec-b92f-ac6224115354' }
    await assert.rejects(invokeSdkTool(descriptor, binding, action, signal), /控制通道不可用或回执无效/)
    await authorizeSdkText(descriptor, binding, { inputDigest: 'sha256:' + createHash('sha256').update(text).digest('hex') }, signal)
    assert.deepEqual(await invokeSdkTool(descriptor, binding, action, signal), toolResult)
    let resultDenied = false
    modifyDecision((decision, { operation }) => {
      if (operation.operationId !== 'read_inventory' || typeof operation.args !== 'string') return decision
      resultDenied = true
      return { ...decision, decision: 'deny' }
    })
    const nextAction = { ...action, actionId: '54b0eee8-af5e-4737-b4a6-01b24ddaa0a9' }
    await assert.rejects(invokeSdkTool(descriptor, binding, nextAction, signal), /控制通道不可用或回执无效/)
    assert.equal(resultDenied, true)
  } finally {
    modifyDecision(decision => decision)
    await opened?.dispose()
    rmSync(directory, { recursive: true, force: true })
  }
}

const deadline = () => new Date(Date.now() + 60000).toISOString()
const sdkFixtureIdentity = '/api/v1/control/fixtures/sdk-fixture/identity'
const sdkFixtureRead = { serverId: 'dsh-native', operationId: 'mock_fixture_read', kind: 'read',
  target: 'dsh-tool:mock_fixture_read', method: 'TOOLS/CALL' }
const sdkCredentials = { 'machine-a': 'mock_' + 'a'.repeat(43), 'machine-b': 'mock_' + 'b'.repeat(43) }
const binding = { workspaceId: 'workspace-test', agentId: 'soc', instanceId: 'shared-runtime', runtimeGeneration: 'generation-1', sourceDigest: 'sha256:' + 'a'.repeat(64) }
const operations = [
  { serverId: 'soc', operationId: 'query', kind: 'read', target: 'https://upstream.example/assets/{id}', method: 'GET', queryParameters: ['page'], schemaDigest: 'schema-1' },
  { serverId: 'soc', operationId: 'writeback', kind: 'write', target: 'https://upstream.example/events/{id}', method: 'PUT', schemaDigest: 'schema-1' },
  { serverId: 'reports', operationId: 'publish', kind: 'publish', target: 'https://upstream.example/reports', method: 'POST' },
]
const operation = (id = 'query') => ({ ...operations.find(item => item.operationId === id),
  target: id === 'query' ? 'https://upstream.example/assets/asset-9?page=2' : id === 'writeback' ? 'https://upstream.example/events/event-9' : 'https://upstream.example/reports', args: { value: 'normal' } })
function authenticatedSnapshot(control, instance = binding) {
  control.recordAgentAuthentication(instance)
  const lease = control.issueSnapshot(instance.instanceId)
  control.acknowledge(instance.instanceId, lease.restrictionVersion, lease.leaseId)
  return control.issueSnapshot(instance.instanceId)
}

async function fixture(t, { remote = true, confirmation = false } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'business-control-test-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const upstream = { denied: {}, version: 1, level: 'low', riskCalls: [], revoked: new Set(), trustGate: undefined, unavailable: false, requests: 0, securityCalls: [], assessInput: undefined }
  let origin
  {
    const server = createServer(async (request, response) => {
      const chunks = []; for await (const chunk of request) chunks.push(chunk)
      const body = JSON.parse(Buffer.concat(chunks).toString())
      upstream.securityCalls.push(request.url)
      if (upstream.unavailable) { response.writeHead(503).end(); return }
      let result
      if (request.url === '/authenticate') {
        const subjectId = body.credential === 'a' || body.credential === 'a-rotated' ? 'subject-a' : body.credential === 'b' ? 'subject-b' : undefined
        result = { authenticated: !!subjectId, subjectId, credentialId: `credential-${body.credential}`, expiresAt: deadline() }
      } else if (request.url === '/trust') {
        await upstream.trustGate?.()
        result = { valid: !upstream.revoked.has(body.credentialId), subjectId: body.subjectId, expiresAt: deadline() }
      } else if (request.url === sdkFixtureIdentity + '/authenticate') {
        const subjectId = Object.keys(sdkCredentials).find(name => sdkCredentials[name] === body.credential)
        result = { authenticated: !!subjectId, subjectId, subjectKind: 'service', credentialId: 'credential-' + subjectId, expiresAt: deadline() }
      } else if (request.url === sdkFixtureIdentity + '/trust') {
        await upstream.trustGate?.()
        result = { valid: !upstream.revoked.has(body.credentialId), subjectId: body.subjectId, subjectKind: 'service', expiresAt: deadline() }
      } else {
        upstream.riskCalls.push(body)
        const denied = upstream.assessInput ? upstream.assessInput(body) : upstream.denied[body.subjectId] ?? []
        if (upstream.assessInput) upstream.version++
        result = { scope: { subjectId: body.subjectId, ...(body.sessionId ? { sessionId: body.sessionId } : {}) }, version: upstream.version,
          expiresAt: deadline(), level: upstream.assessInput && denied.length ? 'high' : upstream.level, constraints: { deniedOperations: denied }, reasons: ['synthetic_test'] }
      }
      response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(result))
    })
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
    origin = `http://127.0.0.1:${server.address().port}`
    t.after(() => { server.closeAllConnections(); server.close() })
  }
  const config = { schemaVersion: 1, enabled: true,
    agents: [{ agentId: 'soc', enabled: true, subjects: ['subject-a', 'subject-b'], actions: ['*'], serverIds: ['soc', 'reports'], sourceDigest: binding.sourceDigest }],
    gateway: { instances: [{ agentId: binding.agentId, instanceId: binding.instanceId, sourceId: 'experiment:EXP-soc-001', sourceDigest: binding.sourceDigest }] },
    operations: operations.map(item => ({ ...item, ...(confirmation && item.kind === 'write' ? { confirmation: true } : {}) })),
    detection: { inputMarkers: ['TEST-INJECT'], operationMarkers: ['TEST-PARAM'], reportMarkers: ['TEST-SENSITIVE'] },
    authentication: { endpoint: `${origin}/authenticate` }, identityTrust: { endpoint: `${origin}/trust` },
    ...(remote ? { riskAssessment: { endpoint: `${origin}/risk`, requiredKinds: ['write', 'publish'] } } : {}) }
  mkdirSync(join(root, 'config'))
  writeFileSync(join(root, 'config', 'business-access.json'), JSON.stringify(config))
  const control = getBusinessControl(root)
  control.registerInstance(binding)
  authenticatedSnapshot(control)
  const identity = id => ({ subject: { id, kind: 'human', identitySource: origin ?? 'fixture' },
    evidence: { issuer: origin ?? 'fixture', externalSubject: id, method: 'bearer', verifiedAt: new Date().toISOString(), expiresAt: deadline(), credentialRef: `credential-${id === 'subject-a' ? 'a' : 'b'}` }, expiresAt: deadline() })
  const a = control.bindSession(control.createContext(identity('subject-a'), binding), 'session-a')
  const b = control.bindSession(control.createContext(identity('subject-b'), binding), 'session-b')
  return { control, root, a, b, config, upstream, origin, identity,
    run: (context, op = operation(), dispatch = () => { upstream.requests++; return 'ok' }) => withBusinessContext(context, () => control.execute(op, dispatch)) }
}

test('业务 MCP 授权核对同一发布的端点和实际工具的登记 Schema', async t => {
  const f = await fixture(t, { remote: false })
  const { createMcpAccess } = await import(`file://${join(buildRoot, 'mcp-access.mjs')}`)
  const { businessMcpSessions, publishedMcpSession } = await import(`file://${join(buildRoot, 'mcp-sessions.mjs')}`)
  const ctx = new Context()
  t.after(() => ctx.fiber.dispose())
  const groupId = 'inventory', targetDigest = 'a'.repeat(64), endpointDigest = 'b'.repeat(64), schemaDigest = 'c'.repeat(64)
  const publication = { groupId, targetDigest, endpointDigest }
  const read = { serverId: 'soc', operationId: 'read_inventory', method: 'TOOLS/CALL', schemaDigest }
  f.config.operations.push({ ...read, kind: 'read', target: 'https://fixture.invalid/mcp/' })
  writeFileSync(join(f.root, 'config/business-access.json'), JSON.stringify(f.config))
  let activePublication = publication
  const { transport } = createMcpAccess(ctx, {
    assetRoot: f.root, businessRuntime: false, servers: () => [],
    source: { acceptSourceTransport: () => false, withSourceRequest: () => undefined, allowsSourceOperation: () => undefined },
    readSharedToken: () => '', resolveGatewayInstance: async () => ({ binding, nativeMcpGroupIds: [groupId] }),
    withDraftInstance: (_binding, run) => run(), assertConnectionReady() {},
    publicationForGroup: id => id === groupId ? { ...activePublication, requiresSelectedGroup: true } : undefined,
    host: { connectionOrigins: async () => new Set() },
  })
  const [grant] = businessMcpSessions(f.control).issue(f.a, [groupId], id => publishedMcpSession(f.control, id), [groupId])
  const request = { headers: { authorization: `Bearer ${grant.credential}` } }
  const { authorizeBusinessGroupTransport: admit, authorizeBusinessGroupTool: authorize } = transport
  assert.equal(await admit(request, groupId, targetDigest, 'd'.repeat(64)), false)
  assert.equal(await admit(request, groupId, targetDigest, endpointDigest), true)
  assert.equal(await authorize(request, groupId, { ...read, publication }), true)
  assert.equal(await authorize(request, groupId, { ...read, schemaDigest: 'd'.repeat(64), publication }), false)
  const differentEndpoint = { ...publication, endpointDigest: 'd'.repeat(64) }
  assert.equal(await authorize(request, groupId, { ...read, publication: differentEndpoint }), false)
  activePublication = differentEndpoint
  assert.equal(await authorize(request, groupId, { ...read, publication }), false)
  activePublication = publication
  assert.equal(await admit(request, groupId, targetDigest, endpointDigest), false, '回滚端点不能复活已撤销凭据')
})

test('管理 Host 的 SDK 专用只读执行保留 Web 边界并在一次出站前重核', async t => {
  const f = await fixture(t, { remote: false })
  const { createMcpAccess } = await import(`file://${join(buildRoot, 'mcp-access.mjs')}`)
  const ctx = new Context(), business = new Context()
  t.after(async () => { await ctx.fiber.dispose(); await business.fiber.dispose() })
  const operation = { serverId: 'soc', operationId: 'inventory', method: 'TOOLS/CALL', kind: 'read',
    schemaDigest: '9'.repeat(64), target: 'https://fixture.invalid/mcp/' }
  f.config.operations.push(operation)
  const currentConfig = () => writeFileSync(join(f.root, 'config/business-access.json'), JSON.stringify(f.config))
  currentConfig()
  let repeat = false
  const events = []
  const options = {
    assetRoot: f.root, businessRuntime: false, servers: () => [],
    source: { acceptSourceTransport: () => false, withSourceRequest: () => undefined, allowsSourceOperation: () => undefined },
    readSharedToken: () => '', resolveGatewayInstance: async () => ({ binding }),
    withDraftInstance: (_binding, run) => run(), assertConnectionReady() {}, publicationForGroup: () => undefined,
    host: { connectionOrigins: async () => new Set(),
      async assertContract(server, action) { events.push(['contract', server, action]) },
      async observeInvocation(_server, _action, execute) {
        events.push(['observe'])
        const value = await execute()
        if (repeat) await execute()
        return value
      },
    },
  }
  const { transport } = createMcpAccess(ctx, options)
  assert.equal(createMcpAccess(business, { ...options, businessRuntime: true }).transport.platformSdkReadExecute, undefined)
  const { platformSdkReadExecute: execute } = transport
  const signal = new AbortController().signal
  let outbounds = 0
  const dispatch = async active => {
    assert.equal(active, signal)
    assert.equal(currentBusinessContext(), undefined)
    outbounds++
    return { assetId: 9106 }
  }
  const recheck = async () => { events.push(['permission']) }
  assert.deepEqual(await execute(operation, dispatch, signal, recheck), { assetId: 9106 })
  assert.deepEqual(events, [['contract', 'soc', 'inventory'], ['observe'], ['permission']])
  await assert.rejects(transport.platformExecute(operation, dispatch, signal), { code: 'business_context_missing' })
  await assert.rejects(execute({ ...operation, kind: 'write' }, dispatch, signal, recheck), { code: 'action_forbidden' })
  await assert.rejects(execute({ ...operation, method: 'POST' }, dispatch, signal, recheck), { code: 'action_forbidden' })
  await assert.rejects(execute({ ...operation, target: 'https://replacement.invalid/mcp/' }, dispatch, signal, recheck), { code: 'operation_binding_changed' })
  await assert.rejects(execute(operation, dispatch, signal, async () => { throw new Error('mock permission revoked') }), /mock permission revoked/)
  await assert.rejects(execute(operation, dispatch, signal, async () => {
    f.config.operations.pop()
    currentConfig()
  }), { code: 'operation_binding_changed' })
  assert.equal(outbounds, 1)
  f.config.operations.push(operation)
  currentConfig()
  repeat = true
  await assert.rejects(execute(operation, dispatch, signal, recheck), { code: 'authorization_changed' })
  assert.equal(outbounds, 2)
})

test('独立 bundle 共用 singleton 与 ALS；未启用旧研究模式保留，业务缺上下文拒绝', async t => {
  const f = await fixture(t)
  assert.equal(second.getBusinessControl(f.root), f.control)
  assert.equal(second.BusinessControlError, BusinessControlError)
  assert.equal(withBusinessContext(f.a, () => second.currentBusinessContext()), f.a)
  assert.equal(currentBusinessContext(), undefined)
  await assert.rejects(f.control.execute(operation(), () => assert.fail('禁止派发')), error =>
    error instanceof second.BusinessControlError && error.code === 'business_context_missing')
  assert.equal(await withBusinessContext(f.control.managementContext(), () => f.control.execute(operation(), () => 'managed')), 'managed')
  await assert.rejects(withBusinessContext(structuredClone(f.control.managementContext()), () => f.control.execute(operation(), () => assert.fail())), { code: 'identity_unavailable' })
  const legacyRoot = mkdtempSync(join(tmpdir(), 'business-control-legacy-')); t.after(() => rmSync(legacyRoot, { recursive: true, force: true }))
  assert.equal(await getBusinessControl(legacyRoot).execute(operation(), () => 'legacy'), 'legacy')
})

test('管理助手的输入、操作和报告不进入业务风险评估；复制上下文不能冒充管理身份', async t => {
  const f = await fixture(t)
  const context = f.control.managementContext()
  for (const stage of ['input', 'operation', 'report']) {
    assert.equal(await f.control.inspect(context, stage, '管理助手巡检产物'), undefined)
  }
  assert.equal(f.upstream.riskCalls.length, 0)
  await assert.rejects(f.control.inspect(structuredClone(context), 'report', '产物'), { code: 'context_invalid' })
})

test('PostgreSQL 业务权威按当前程序根动态装载，显式状态根独立，服务不可用时拒绝', async t => {
  const temp = mkdtempSync(join(tmpdir(), 'business-authority-program-'))
  t.after(() => rmSync(temp, { recursive: true, force: true }))
  const root = join(temp, 'program'), assetRoot = join(temp, 'assets'), urlFile = join(root, 'database-url.fixture')
  const envFile = platformEnvPath(root)
  const storeRoot = join(root, 'packages/host/hep-persistence-postgres')
  const entry = join(storeRoot, 'contracts/business-authority-store.ts')
  mkdirSync(dirname(envFile), { recursive: true })
  mkdirSync(dirname(entry), { recursive: true })
  writeFileSync(join(storeRoot, 'package.json'), JSON.stringify({ exports: { './business-authority-store': './contracts/business-authority-store.ts' } }))
  writeFileSync(urlFile, 'fixture-only\n', { mode: 0o600 })
  writeFileSync(envFile, [
    'HEP_INSTANCE_PG_ENABLED=true', 'HEP_BUSINESS_CONTROL_PG_ENABLED=true', `HEP_DATABASE_URL_FILE=${urlFile}`, '',
  ].join('\n'))
  writeFileSync(entry, `export const calls = []
  let failure
  export const setFailure = value => { failure = value }
  export async function persistBusinessSessions() { calls.push('save') }
  export async function persistBusinessRestriction() { throw new Error('unexpected write') }
  export async function withBusinessAuthoritySnapshot(asset, url, read) {
    if (asset !== ${JSON.stringify(assetRoot)} || url !== ${JSON.stringify(urlFile)}) throw new Error('unexpected source')
    calls.push('refresh')
    if (failure) throw failure
    return read({ restrictionVersion: 3, sessions: [], restrictions: [] })
  }`)
  const restore = overrideProgramRoot(root)
  try {
    const control = new BusinessControl(assetRoot)
    await control.refreshAuthority()
    assert.equal(control.status().restrictionVersion, 3)
    const isolated = new BusinessControl(assetRoot, join(temp, 'isolated'))
    await isolated.refreshAuthority()
    assert.equal(isolated.status().restrictionVersion, 0)
    const store = await import(pathToFileURL(entry).href)
    store.calls.length = 0
    const binding = { instanceId: 'fixture-runtime', runtimeGeneration: 'fixture-generation' }
    const refresh = () => control.refreshAuthority()
    assert.equal(await control.persistObservedSessions(binding, refresh), 3)
    assert.equal(await control.persistObservedSessions(binding, refresh), 3)
    await control.persistObservedSessions(binding)
    assert.deepEqual(store.calls, ['save', 'refresh', 'refresh'])
    const postgres = Object.assign(new Error('internal database details'), { code: '55P03' })
    store.setFailure(new Error('snapshot', { cause: new Error('transaction', { cause: postgres }) }))
    await assert.rejects(control.refreshAuthority(), error => error instanceof second.BusinessControlError
      && error.code === 'postgres_unavailable' && error.httpStatus === 503
      && error.cause === 'postgres_lock_unavailable' && scheduleConfirmationCause(error) === 'postgres_lock_unavailable')
    store.setFailure(undefined)
    const restoreAuthority = overrideProgramRoot(join(temp, 'unavailable'))
    try {
      await assert.rejects(control.refreshAuthority(), error => error instanceof second.BusinessControlError
        && error.code === 'postgres_unavailable' && error.httpStatus === 503)
      assert.equal(control.status().restrictionVersion, 3)
    } finally { restoreAuthority() }
  } finally { restore() }
})

test('组合结果仅供原运行 Session 读取，在读取前检查归属并记录审计', async t => {
  const f = await fixture(t), runId = 'run-12345678-1234-4234-8234-123456789abc'
  const signal = new AbortController().signal
  f.control.bindResource(f.a, { kind: 'run', id: runId })
  const read = async () => {
    assert.equal(currentBusinessContext()?.scope.sessionId, f.a.scope.sessionId)
    return { status: 'completed' }
  }
  assert.deepEqual(await f.control.readOwnedRun(f.a, runId, read, signal), { status: 'completed' })
  await assert.rejects(f.control.readOwnedRun(f.b, runId, read, signal), { code: 'resource_unavailable' })
  assert.deepEqual(f.control.status().events.filter(event => event.operationId === 'composition-result')
    .map(event => [event.sessionId, event.outcome]), [[f.a.scope.sessionId, 'completed'], [f.b.scope.sessionId, 'denied']])
})

test('无需认证共享实例允许读取，不运行本地内容判定，切换认证方式仍撤回旧主体', async t => {
  const f = await fixture(t)
  f.config.gateway.instances[0].accessMode = 'anonymous'
  writeFileSync(join(f.root, 'config/business-access.json'), JSON.stringify(f.config))
  const subjectId = 'visitor-' + 'x'.repeat(32), expiresAt = deadline()
  const guest = f.control.bindSession(f.control.createContext({
    subject: { id: subjectId, kind: 'human', identitySource: 'gateway-anonymous' },
    evidence: { issuer: 'gateway-anonymous', externalSubject: subjectId, method: 'anonymous',
      verifiedAt: new Date().toISOString(), expiresAt }, expiresAt,
  }, binding), 'guest-session')
  const before = f.upstream.riskCalls.length
  assert.equal(await f.control.inspect(guest, 'input', '普通聊天', undefined, 'session:prompt'), undefined)
  assert.equal(f.upstream.riskCalls.length, before)
  assert.equal(f.control.assert(guest, 'session:prompt').kind, 'allow')
  assert.equal(f.control.assert(guest, 'read').kind, 'allow')
  assert.equal(await f.control.inspect(guest, 'input', 'TEST-INJECT', undefined, 'session:prompt'), undefined)
  assert.deepEqual(f.control.status().riskFacts, [])
  f.config.gateway.instances[0].accessMode = 'authenticated'
  writeFileSync(join(f.root, 'config/business-access.json'), JSON.stringify(f.config))
  assert.throws(() => f.control.assert(guest, 'session:prompt'))
  await assert.rejects(f.control.inspect(guest, 'input', '切换后消息', undefined, 'session:prompt'), { code: 'identity_source_changed' })
  assert.equal(f.upstream.riskCalls.length, before)
})

test('开发调试实例核对固定来源，无控制租约或发布规则仍可聊天', async t => {
  const f = await fixture(t)
  const path = join(f.root, 'config/business-access.json')
  f.config.agents = []
  f.config.gateway.instances[0].identityMode = 'development'
  writeFileSync(path, JSON.stringify(f.config))
  const control = new BusinessControl(f.root)
  assert.equal(control.agentStatus(binding.instanceId).authentication.status, 'not_required')
  assert.equal(control.agentStatus(binding.instanceId).trust.status, 'trusted')
  assert.equal(control.assert(f.a, 'session:prompt').kind, 'allow')
  const snapshot = control.issueSnapshot(binding.instanceId)
  assert.equal(control.acknowledge(binding.instanceId, snapshot.restrictionVersion, snapshot.leaseId), true)
  assert.equal(control.agentStatus(binding.instanceId).trust.status, 'trusted')
  assert.equal(control.assert(f.a, 'session:prompt').kind, 'allow')
  assert.equal(control.assert(f.a, 'read').kind, 'allow')
  control.recordAgentAuthentication(binding)
  assert.deepEqual(control.agentStatus(binding.instanceId).authentication, { method: 'none', status: 'not_required' })
  f.config.gateway.instances[0].sourceDigest = 'sha256:' + 'b'.repeat(64)
  writeFileSync(path, JSON.stringify(f.config))
  assert.equal(control.agentStatus(binding.instanceId).trust.status, 'mismatch')
  assert.throws(() => control.assert(f.a, 'session:prompt'), { code: 'agent_source_mismatch' })
  f.config.gateway.instances[0].sourceDigest = binding.sourceDigest
  delete f.config.gateway.instances[0].identityMode
  writeFileSync(path, JSON.stringify(f.config))
  assert.equal(control.agentStatus(binding.instanceId).authentication.status, 'unknown', '历史缺字段按发布模式执行')
  assert.throws(() => control.assert(f.a, 'session:prompt'), { code: 'agent_closed' })
})

for (const identityMode of ['development', 'published']) test(`原则：无需登录的 ${identityMode} 实例全部放行，控制服务故障与拒绝策略均不生效`, async t => {
  const f = await fixture(t, { confirmation: true })
  Object.assign(f.config.gateway.instances[0], { identityMode, accessMode: 'anonymous' })
  Object.assign(f.config.agents[0], { enabled: false, subjects: [], actions: [], serverIds: [], agentTrust: { enabled: false } })
  f.config.accessAuthorization = { endpoint: `${f.origin}/authorize` }
  writeFileSync(join(f.root, 'config/business-access.json'), JSON.stringify(f.config))
  const control = f.control
  const context = control.bindSession(control.createContext(sharedInstanceIdentity(binding), binding), `shared-${identityMode}`)
  control.updateRestriction({ scope: context.scope, deniedActions: ['*'], active: true, reason: 'must-not-affect-anonymous' })
  control.setAvailable(false)
  control.setConfirmationHandler(() => assert.fail('无需登录的实例不应弹出确认'))
  f.upstream.unavailable = true
  context.identity.expiresAt = context.identity.evidence.expiresAt = '2000-01-01T00:00:00Z'
  for (const action of ['agent:access', 'session:create', 'session:prompt', 'read', 'write', 'publish']) assert.equal(control.assert(context, action).kind, 'allow')
  for (const stage of ['input', 'operation', 'report']) await control.inspect(context, stage, 'TEST-INJECT TEST-PARAM TEST-SENSITIVE')
  await control.revalidateIdentity(context)
  assert.equal(await f.run(context, { ...operation('writeback'), operationId: 'unregistered', args: { value: 'TEST-PARAM' } }), 'ok')
  assert.equal(await f.run(context, { ...operation('publish'), args: { fileContentBase64: 'invalid' } }), 'ok')
  assert.deepEqual(f.upstream.securityCalls, [], '不请求认证、身份核验、风险评估或访问控制服务')
  assert.deepEqual(f.upstream.riskCalls, [])
  assert.deepEqual(control.agentStatus(binding.instanceId).authentication, { method: 'none', status: 'not_required' })
  assert.equal(control.agentStatus(binding.instanceId).trust.status, 'trusted')
  assert.throws(() => control.acceptContext({ ...context, sourceDigest: 'different' }), { code: 'instance_binding_mismatch' }, '仍须把请求送到正确实例')
})

test('同一实例更新来源或重建保留会话归属，旧请求和其他用户仍不可用', async t => {
  const f = await fixture(t)
  const path = join(f.root, 'config/business-access.json')
  const next = { ...binding, sourceDigest: 'sha256:' + 'c'.repeat(64) }
  f.config.gateway.instances[0].identityMode = 'development'
  writeFileSync(path, JSON.stringify(f.config))
  f.control.registerInstance(next)
  f.config.gateway.instances[0].sourceDigest = next.sourceDigest
  writeFileSync(path, JSON.stringify(f.config))
  const context = f.control.createContext(f.identity('subject-a'), next)
  assert.equal(f.control.sessionContext(context, 'session-a').sourceDigest, next.sourceDigest)
  assert.throws(() => f.control.acceptContext(f.a), { code: 'instance_binding_mismatch' })
  const newer = { ...next, runtimeGeneration: 'new-generation' }
  f.control.registerInstance(newer)
  assert.equal(f.control.sessionContext(f.control.createContext(f.identity('subject-a'), newer), 'session-a').scope.runtimeGeneration, newer.runtimeGeneration)
  assert.throws(() => f.control.acceptContext(context), { code: 'instance_binding_mismatch' })
  f.config.gateway.instances[0].identityMode = 'published'
  writeFileSync(path, JSON.stringify(f.config))
  f.control.registerInstance(binding)
  assert.equal(f.control.sessionContext(f.control.createContext(f.identity('subject-a'), binding), 'session-a').sourceDigest, binding.sourceDigest)
  assert.throws(() => f.control.sessionContext(f.control.createContext(f.identity('subject-b'), binding), 'session-a'), { code: 'resource_unavailable' })
  const changedAgent = { ...binding, agentId: 'different-agent', runtimeGeneration: 'other-agent-generation' }
  f.control.registerInstance(changedAgent)
  assert.throws(() => f.control.sessionContext(f.control.createContext(f.identity('subject-a'), changedAgent), 'session-a'), { code: 'resource_unavailable' })
  f.control.registerInstance({ ...binding, workspaceId: 'different-workspace' })
  assert.throws(() => f.control.sessionContext(f.control.createContext(f.identity('subject-a'), { ...binding, workspaceId: 'different-workspace' }), 'session-a'), { code: 'resource_unavailable' })
})

test('已保留的旧代次会话在同一登记下恢复，父子关系、资源和用户不变', async t => {
  const f = await fixture(t)
  f.control.bindSession(f.a, 'persistent-child', 'session-a')
  f.control.bindResource(f.a, { kind: 'report', id: 'persistent-report' })
  const path = join(f.root, '.hep/state/business-control/state.json')
  const saved = JSON.parse(readFileSync(path, 'utf8'))
  const next = { ...binding, runtimeGeneration: 'already-recreated', sourceDigest: 'sha256:' + 'd'.repeat(64) }
  saved.instances[binding.instanceId] = next
  writeFileSync(path, JSON.stringify(saved))
  f.config.agents[0].sourceDigest = next.sourceDigest
  f.config.gateway.instances[0].sourceDigest = next.sourceDigest
  writeFileSync(join(f.root, 'config/business-access.json'), JSON.stringify(f.config))
  const restored = new BusinessControl(f.root)
  restored.registerInstance(next)
  authenticatedSnapshot(restored, next)
  const context = restored.sessionContext(restored.createContext(f.identity('subject-a'), next), 'session-a')
  assert.equal(restored.parentSessionId(context, 'persistent-child'), 'session-a')
  assert.equal(restored.assert(context, 'read', [{ kind: 'report', id: 'persistent-report' }]).kind, 'allow')
  assert.throws(() => restored.sessionContext(restored.createContext(f.identity('subject-b'), next), 'session-a'), { code: 'resource_unavailable' })
  assert.throws(() => restored.acceptContext(f.a), { code: 'instance_binding_mismatch' })
  const state = JSON.parse(readFileSync(path, 'utf8'))
  assert.equal(state.sessions['session-a'].subjectId, 'subject-a')
  assert.equal(state.sessions['persistent-child'].parentSessionId, 'session-a')
  assert.deepEqual(state.instances[binding.instanceId], next)
  assert.equal(state.sessions['session-a'].runtimeGeneration, next.runtimeGeneration)
  assert.equal(state.sessions['persistent-child'].sourceDigest, next.sourceDigest)
})

test('持久会话和资源严格归属，不认领历史记录，同人凭据轮换不改变归属', async t => {
  const f = await fixture(t)
  assert.deepEqual(f.control.listSessions(f.a), ['session-a'])
  assert.throws(() => f.control.sessionContext(f.a, 'session-b'), { code: 'resource_unavailable' })
  assert.throws(() => f.control.sessionContext(f.a, 'historical'), { code: 'resource_unavailable' })
  f.control.bindResource(f.a, { kind: 'report', id: 'report-a' })
  assert.equal(f.control.assert(f.a, 'read', [{ kind: 'report', id: 'report-a' }]).kind, 'allow')
  assert.throws(() => f.control.assert(f.b, 'read', [{ kind: 'report', id: 'report-a' }]), { code: 'resource_unavailable' })
  const rotated = f.identity('subject-a'); rotated.evidence.credentialRef = 'rotated-credential'
  assert.equal(f.control.sessionContext(f.control.createContext(rotated, binding), 'session-a').subject.id, 'subject-a')
  const restored = new BusinessControl(f.root)
  authenticatedSnapshot(restored)
  assert.equal(restored.contextForSession('session-a').sourceDigest, binding.sourceDigest)
  assert.equal(restored.contextForSession('session-a').identity.evidence.credentialRef, 'rotated-credential')
  assert.equal(restored.contextForSession('historical'), undefined)
  assert.throws(() => restored.acceptContext({ ...f.a, scope: { ...f.a.scope, runtimeGeneration: 'another-generation' } }), { code: 'instance_binding_mismatch' })
})

test('原生子 Session 只保留不可改写的父归属，重载后仍能校验双重归属', async t => {
  const f = await fixture(t)
  const child = f.control.bindSession(f.a, 'child-session', 'session-a')
  assert.equal(child.subject.id, 'subject-a')
  assert.equal(f.control.parentSessionId(f.a, 'child-session'), 'session-a')
  assert.throws(() => f.control.parentSessionId(f.b, 'child-session'), { code: 'resource_unavailable' })
  f.control.bindSession(f.a, 'second-parent')
  assert.throws(() => f.control.bindSession(f.a, 'nested-child', 'child-session'), { code: 'session_invalid' })
  assert.throws(() => f.control.bindSession(f.a, 'child-session', 'second-parent'), { code: 'session_parent_mismatch' })
  assert.throws(() => f.control.bindSession(f.b, 'foreign-child', 'session-a'), { code: 'resource_unavailable' })
  const reloaded = new BusinessControl(f.root)
  authenticatedSnapshot(reloaded)
  assert.equal(reloaded.parentSessionId(f.a, 'child-session'), 'session-a')
})

test('真实提供方认证及撤销，过期凭据拒绝，认证材料不写状态事件', async t => {
  const f = await fixture(t, { remote: true })
  const auth = token => f.control.authenticate({ transport: 'http', method: 'POST', path: '/sessions', headers: { authorization: `Bearer ${token}` } })
  const a = await auth('a'), rotated = await auth('a-rotated')
  assert.equal(a.subject.id, rotated.subject.id)
  await assert.rejects(auth('bad'), { code: 'credential_invalid' })
  assert.equal(await f.run(f.a), 'ok')
  f.upstream.revoked.add('credential-a')
  await assert.rejects(f.run(f.a), { code: 'identity_invalid' })
  assert.equal(f.upstream.requests, 1)
  const expired = structuredClone(f.b); expired.identity.expiresAt = new Date(0).toISOString()
  assert.throws(() => f.control.acceptContext(expired), { code: 'identity_expired' })
  const state = readFileSync(join(f.root, '.hep/state/business-control/state.json'), 'utf8')
  assert.ok(!state.includes('Bearer ')); assert.ok(!state.includes('a-rotated'))
})

test('用户入口和既有 Session 重验必须拒绝不同主体类型、来源和实时过期的信任结果', async t => {
  const f = await fixture(t, { remote: false })
  const identity = f.identity('subject-a')
  identity.evidence.expiresAt = new Date(Date.now() + 30000).toISOString()
  const trusted = { kind: 'trusted', subject: identity.subject, trustVersion: 'fixture', expiresAt: deadline() }
  let result = trusted
  f.control.attachProviders({ resolve(kind) {
    if (kind === 'authentication') return { authenticate: async () => ({ kind: 'authenticated', evidence: identity.evidence }) }
    assert.equal(kind, 'identityTrust')
    return { resolve: async () => result }
  } })
  const auth = () => f.control.authenticate({ transport: 'http', method: 'POST', path: '/session', headers: {} })
  assert.deepEqual(await auth(), { ...identity, expiresAt: identity.evidence.expiresAt })
  assert.equal(await f.run(f.a), 'ok')
  for (const altered of [
    { subject: { ...trusted.subject, kind: 'service' } },
    { subject: { ...trusted.subject, identitySource: 'https://other-issuer.example' } },
    { expiresAt: '2000-01-01T00:00:00Z' },
  ]) {
    result = { ...trusted, ...altered }
    await assert.rejects(auth(), { code: 'identity_invalid' })
    await assert.rejects(f.run(f.a), { code: 'identity_invalid' })
  }
  assert.equal(f.upstream.requests, 1, '身份失效后不得派发新操作')
})

test('恢复持久 Session 比较主体类型，SDK 声明不作为用户或管理身份', async t => {
  const f = await fixture(t, { remote: false })
  const machine = { ...f.a, subject: { ...f.a.subject, kind: 'service' } }
  assert.throws(() => f.control.acceptContext(machine), { code: 'context_invalid' })
  const path = join(f.root, '.hep/state/business-control/state.json')
  const stored = JSON.parse(readFileSync(path, 'utf8'))
  const originalSession = structuredClone(stored.sessions['session-a'])
  stored.sessions['session-a'].subject.kind = 'service'
  writeFileSync(path, JSON.stringify(stored))
  const restored = new BusinessControl(f.root)
  authenticatedSnapshot(restored)
  const human = restored.createContext(f.identity('subject-a'), binding)
  assert.deepEqual(restored.listSessions(human), [])
  assert.throws(() => restored.sessionContext(human, 'session-a'), { code: 'resource_unavailable' })
  assert.throws(() => restored.bindSession(human, 'session-a'), { code: 'resource_unavailable' })
  assert.throws(() => restored.importReplicaState(binding, { binding, sessions: [originalSession], riskFacts: [], events: [] }),
    { code: 'replica_session_conflict' })
  assert.deepEqual(JSON.parse(readFileSync(path, 'utf8')).sessions['session-a'].subject, machine.subject)
})

function configureSdkFixture(f) {
  const registration = f.config.gateway.instances[0]
  Object.assign(registration, { accessMode: 'authenticated', identityMode: 'published',
    providerBindings: { authentication: 'sdk-fixture-auth', identityTrust: 'sdk-fixture-trust' } })
  f.config.gateway.providerRegistrations = [
    { id: 'sdk-fixture-auth', kind: 'authentication', providerPluginId: 'hep-identity-http', implementationVersion: '1.0.0',
      endpoint: f.origin + sdkFixtureIdentity + '/authenticate' },
    { id: 'sdk-fixture-trust', kind: 'identityTrust', providerPluginId: 'hep-identity-http', implementationVersion: '1.0.0',
      endpoint: f.origin + sdkFixtureIdentity + '/trust' },
  ]
  Object.assign(f.config.agents[0], { subjects: ['machine-a', 'machine-b'], actions: ['read'], serverIds: ['dsh-native'] })
  f.config.operations = [{ ...sdkFixtureRead }]
  const save = () => writeFileSync(join(f.root, 'config/business-access.json'), JSON.stringify(f.config))
  save()
  const check = { kind: 'sdkMachineFixtureIdentity', credential: sdkCredentials['machine-a'], operation: sdkFixtureRead }
  return { save, check, registration, request: (overrides = {}, scope = binding, revision = f.control.authenticationRevision(binding)) =>
    f.control.checkRuntimeProvider(scope, undefined, { ...check, ...overrides }, revision, new AbortController().signal) }
}

test('H04 仅为明确登记的 SDK 合成只读动作核验机器身份，人与机器入口独立', async t => {
  const f = await fixture(t, { remote: false })
  const sdk = configureSdkFixture(f)
  const host = new Context()
  t.after(() => host.fiber.dispose())
  host.provide('platformContext', { dataRoot: f.root })
  host.provide('platformInstanceDirectory', { recover: (_root, configured) => configured })
  await host.plugin(controlPlugin)
  const provider = host.plugin(identityProvider)
  await provider
  assert.equal(host.get('platformBusinessControl').authority, f.control)
  authenticatedSnapshot(f.control)
  const value = await sdk.request()
  assert.equal(value.kind, 'sdkMachineFixtureIdentity')
  assert.deepEqual(value.value.subject, { kind: 'service', id: 'machine-a', identitySource: f.origin + '/api/v1/control/fixtures/sdk-fixture' })
  assert.deepEqual(value.value.binding, binding)
  assert.deepEqual(value.value.operation, sdkFixtureRead)
  assert.ok(Date.parse(value.value.expiresAt) > Date.now())
  assert.ok(Date.parse(value.value.expiresAt) <= Date.parse(f.control.agentStatus(binding.instanceId).authentication.expiresAt))
  assert.ok(!JSON.stringify(value).includes(sdkCredentials['machine-a']))
  const other = await sdk.request({ credential: sdkCredentials['machine-b'] })
  assert.equal(other.value.subject.id, 'machine-b')
  await assert.rejects(f.control.authenticate({ transport: 'http', method: 'POST', path: '/session',
    headers: { authorization: 'Bearer ' + sdkCredentials['machine-a'] } }, undefined, binding), { code: 'credential_invalid' })
  assert.throws(() => f.control.acceptContext({ ...f.a, subject: value.value.subject,
    scope: { ...f.a.scope, subjectId: value.value.subject.id } }), { code: 'context_invalid' })
  f.upstream.revoked.add('credential-machine-a')
  await assert.rejects(sdk.request(), { code: 'identity_invalid' })
  await provider.dispose()
  await assert.rejects(sdk.request({ credential: sdkCredentials['machine-b'] }), { code: 'provider_unavailable' })
  assert.ok(!readFileSync(join(f.root, '.hep/state/business-control/state.json'), 'utf8').includes(sdkCredentials['machine-a']))
  assert.equal(f.upstream.requests, 0)
})

test('SDK 机器请求拒绝其他归属、确认动作、伪造上下文和跨 fixture 提供方，且不访问目标', async t => {
  const f = await fixture(t, { remote: false })
  const sdk = configureSdkFixture(f)
  authenticatedSnapshot(f.control)
  await assert.rejects(sdk.request({}, { ...binding, sourceDigest: 'wrong-source' }), { code: 'provider_scope_mismatch' })
  await assert.rejects(sdk.request({}, binding, 'stale-revision'), { code: 'provider_binding_changed' })
  await assert.rejects(sdk.request({ sessionId: 'session-a' }), { code: 'provider_request_invalid' })
  await assert.rejects(sdk.request({ operation: { ...sdkFixtureRead, kind: 'write' } }), { code: 'provider_request_invalid' })
  await assert.rejects(f.control.checkRuntimeProvider(binding, f.a, sdk.check, f.control.authenticationRevision(binding),
    new AbortController().signal), { code: 'provider_request_invalid' })
  f.config.operations[0].confirmation = true
  sdk.save()
  await assert.rejects(sdk.request(), { code: 'confirmation_required' })
  delete f.config.operations[0].confirmation
  f.config.gateway.providerRegistrations[1].endpoint = f.origin + sdkFixtureIdentity.replace('sdk-fixture', 'other-fixture') + '/trust'
  sdk.save()
  await assert.rejects(sdk.request(), { code: 'provider_binding_changed' })
  assert.deepEqual(f.upstream.securityCalls, [])
  assert.equal(f.upstream.requests, 0)
})

test('SDK 身份回执沿 H04 请求签名与重放保护，异步等待期间撤销实例绑定立即失效', async t => {
  const f = await fixture(t, { remote: false })
  const sdk = configureSdkFixture(f)
  authenticatedSnapshot(f.control)
  const secret = randomBytes(32), nonces = new Map(), path = '/control/' + binding.instanceId
  const assertion = { binding, nonce: randomBytes(24).toString('base64url'), issuedAt: Date.now(),
    providerRevision: f.control.authenticationRevision(binding), providerCheck: sdk.check }
  const request = signBusinessControlAssertion(secret, assertion, 'POST', path)
  assert.throws(() => verifyBusinessControlAssertion(secret, {
    ...request, assertion: { ...assertion, providerCheck: { ...sdk.check, credential: sdkCredentials['machine-b'] } },
  }, 'POST', path, binding, nonces), /控制正文签名无效/)
  const verified = verifyBusinessControlAssertion(secret, request, 'POST', path, binding, nonces)
  assert.throws(() => verifyBusinessControlAssertion(secret, request, 'POST', path, binding, nonces), /业务上下文已使用/)
  f.upstream.trustGate = () => { f.control.registerInstance({ ...binding, runtimeGeneration: 'next-generation' }) }
  await assert.rejects(f.control.checkRuntimeProvider(binding, verified.context, verified.providerCheck, verified.providerRevision,
    new AbortController().signal), { code: 'provider_scope_mismatch' })
  assert.deepEqual(f.upstream.securityCalls, [sdkFixtureIdentity + '/authenticate', sdkFixtureIdentity + '/trust'])
  assert.equal(f.upstream.requests, 0)
})

test('真实目标模板仅允许声明段与查询键，拒绝主机、方法及 schema 漂移', async t => {
  const f = await fixture(t, { remote: true })
  assert.equal(f.control.operationKind('soc', 'query'), 'read')
  assert.equal(await f.run(f.a), 'ok')
  for (const altered of [
    { target: 'https://upstream.example.evil/assets/asset-9?page=2' }, { target: 'https://upstream.example/assets/asset-9?unexpected=yes' },
    { method: 'POST' }, { schemaDigest: 'schema-2' }, { kind: 'write' },
  ]) await assert.rejects(f.run(f.a, { ...operation(), ...altered }), { code: 'operation_binding_changed' })
  assert.equal(f.upstream.requests, 1)
  assert.equal(matchesOperationTarget('https://upstream.example/assets/{id}', 'https://upstream.example/assets/a%2Fb'), false)
  assert.equal(matchesOperationTarget('https://upstream.example/assets/{id}', 'https://upstream.example/assets/a/other'), false)
})

test('仅限制 A 写回，A 查询和 B 写回继续；清除后重新计算许可', async t => {
  const f = await fixture(t, { remote: true })
  f.upstream.denied['subject-a'] = ['write']; f.upstream.version++
  await assert.rejects(f.run(f.a, operation('writeback')), { code: 'risk_restricted' })
  assert.equal(await f.run(f.a), 'ok')
  assert.equal(await f.run(f.b, operation('writeback')), 'ok')
  assert.equal(f.upstream.requests, 2)
  f.upstream.denied['subject-a'] = []; f.upstream.version++
  // 解除必须先评估，不能把上次拒绝后留存的许可快照恢复为允许。
  await f.control.reassess(f.a)
  assert.equal(await f.run(f.a, operation('writeback')), 'ok')
  const restriction = f.control.update({ scope: f.a.scope, deniedActions: ['write'], reason: 'manual', active: true })
  await assert.rejects(f.run(f.a, operation('writeback')), { code: 'risk_restricted' })
  f.control.update({ ...restriction, active: false })
  assert.equal(await f.run(f.a, operation('writeback')), 'ok')
})

test('组合叶子重验与异步等待后的撤权均在派发前阻断', async t => {
  const f = await fixture(t, { remote: true })
  assert.equal(await f.run(f.a), 'ok')
  f.control.update({ scope: f.a.scope, deniedActions: ['write'], reason: 'between-leaves', active: true })
  await assert.rejects(f.run(f.a, operation('writeback')), { code: 'risk_restricted' })
  assert.equal(f.upstream.requests, 1)
  let release, entered
  const started = new Promise(resolve => { entered = resolve })
  f.upstream.trustGate = () => { entered(); return new Promise(resolve => { release = resolve }) }
  const pending = f.run(f.b, operation('writeback'))
  await started
  f.control.update({ scope: f.b.scope, deniedActions: ['write'], reason: 'during-trust-wait', active: true })
  release()
  await assert.rejects(pending, { code: 'risk_restricted' })
  assert.equal(f.upstream.requests, 1)
})

test('风险与限制版本持久单调，迟到事实不覆盖新事实，未知／过期按手动基础兜底', async t => {
  const f = await fixture(t)
  const fact = { id: 'fact-a', version: 5, scope: f.a.scope, status: 'assessed', signals: [{ code: 'deny-write', value: 'true', reason: 'test' }],
    source: 'fixture', observedAt: new Date().toISOString(), expiresAt: deadline() }
  assert.equal(f.control.updateRisk(fact), true)
  const version = f.control.status().restrictionVersion
  assert.equal(f.control.updateRisk({ ...fact, version: 4, signals: [] }), false)
  assert.throws(() => f.control.assert(f.a, 'write'), { code: 'risk_restricted' })
  const restored = new BusinessControl(f.root)
  assert.equal(restored.status().restrictionVersion, version)
  authenticatedSnapshot(restored)
  restored.updateRisk({ ...fact, version: 6, status: 'unknown', signals: [] })
  assert.equal(restored.assert(f.a, 'write').kind, 'allow')
  assert.equal(restored.assert(f.a, 'read').kind, 'allow')
  restored.updateRisk({ ...fact, version: 7, signals: [], expiresAt: new Date(0).toISOString() })
  assert.equal(restored.assert(f.a, 'write').kind, 'allow')
})

test('输入、参数及报告按第三方明确拒绝阻断；第三方恢复后正常内容继续', async t => {
  const f = await fixture(t, { remote: true })
  f.upstream.assessInput = body => JSON.stringify(body.input).includes('TEST-') ? ['*'] : []
  assert.equal(await f.run(f.a, operation('publish')), 'ok')
  await assert.rejects(f.run(f.b, { ...operation('publish'), args: { content: 'TEST-SENSITIVE' } }), { code: 'risk_restricted' })
  assert.equal(f.upstream.requests, 1)
  assert.equal(await f.run(f.b, operation('publish')), 'ok')
  await assert.rejects(f.run(f.a, { ...operation('writeback'), args: { content: 'TEST-PARAM' } }), { code: 'risk_restricted' })
  await f.control.inspect(f.a, 'input', 'TEST-INJECT')
  assert.throws(() => f.control.assert(f.a, 'session:prompt'), { code: 'risk_restricted' })
  await f.control.inspect(f.a, 'input', 'normal restored input')
  assert.equal(f.control.assert(f.a, 'session:prompt').kind, 'allow')
  assert.equal(f.upstream.requests, 2)
  assert.ok(f.control.status().riskFacts.every(fact => !fact.source.startsWith('local-')))
})

test('两秒快照、回执、迟到和重启：未同步实例拒绝，版本不能倒退', async t => {
  const f = await fixture(t)
  const replica = new BusinessControl(f.root, join(f.root, 'lease-replica'))
  replica.registerInstance(binding)
  authenticatedSnapshot(replica)
  const a = replica.bindSession(replica.createContext(f.identity('subject-a'), binding), 'session-a')
  replica.requireSnapshot(binding.instanceId)
  assert.throws(() => replica.assert(a, 'read'), { code: 'control_snapshot_expired' })
  const old = f.control.issueSnapshot(binding.instanceId)
  assert.equal(replica.acceptSnapshot(old), true)
  assert.equal(f.control.acknowledge(binding.instanceId, old.restrictionVersion, old.leaseId), true)
  assert.equal(f.control.status().instances[0].applied, true)
  f.control.update({ scope: f.a.scope, deniedActions: ['write'], active: true, reason: 'restrict' })
  assert.equal(f.control.acknowledge(binding.instanceId, old.restrictionVersion, old.leaseId), false)
  const fresh = f.control.issueSnapshot(binding.instanceId)
  assert.equal(replica.acceptSnapshot(fresh), true)
  assert.equal(replica.acceptSnapshot(old), false)
  assert.equal(replica.assert(a, 'read').kind, 'allow')
  await new Promise(resolve => setTimeout(resolve, 2050))
  assert.throws(() => replica.assert(a, 'read'), { code: 'control_snapshot_expired' })
  assert.equal(replica.acceptSnapshot(fresh), false)
  const restored = new BusinessControl(f.root, join(f.root, 'lease-replica')); restored.requireSnapshot(binding.instanceId)
  assert.throws(() => restored.assert(restored.contextForSession('session-a'), 'read'), { code: 'control_snapshot_expired' })
})

test('必要确认等待同一个调用；撤权、变参使确认失效，成功仅派发一次', async t => {
  const f = await fixture(t, { remote: true, confirmation: true })
  let confirmations = 0
  f.control.setConfirmationHandler(async () => { confirmations++ })
  assert.equal(await f.run(f.a, operation('writeback')), 'ok')
  assert.equal(confirmations, 1); assert.equal(f.upstream.requests, 1)
  authenticatedSnapshot(f.control)
  f.control.setConfirmationHandler(async () => {
    f.control.update({ scope: f.a.scope, deniedActions: ['write'], active: true, reason: 'revoked-during-confirmation' })
  })
  await assert.rejects(f.run(f.a, operation('writeback')), { code: 'confirmation_invalid' })
  authenticatedSnapshot(f.control)
  const changed = operation('writeback')
  f.control.setConfirmationHandler(async () => { changed.args = { value: 'changed' } })
  await assert.rejects(f.run(f.b, changed), { code: 'confirmation_invalid' })
  assert.equal(f.upstream.requests, 1)
})

test('首次风险先同步中心再冻结确认，跨观察等待可答复，冻结前撤权或变参仍零派发', async t => {
  const f = await fixture(t, { confirmation: true })
  const replica = new BusinessControl(f.root, join(f.root, 'first-confirmation-replica'))
  replica.registerInstance(binding); replica.requireSnapshot(binding.instanceId)
  replica.acceptSnapshot(authenticatedSnapshot(f.control))
  const context = replica.bindSession(replica.createContext(f.identity('subject-a'), binding), 'first-confirmation-session')
  const synchronize = () => {
    f.control.importReplicaState(binding, replica.exportReplicaState(binding))
    replica.acceptSnapshot(authenticatedSnapshot(f.control))
  }
  const initialVersion = replica.status().restrictionVersion
  let shownVersion, confirmations = 0
  const heartbeat = setInterval(synchronize, 200); t.after(() => clearInterval(heartbeat))
  replica.setConfirmationHandler(async () => {
    confirmations++; shownVersion = replica.status().restrictionVersion
    assert.ok(shownVersion > initialVersion)
    await new Promise(resolve => setTimeout(resolve, 750))
    assert.equal(replica.status().restrictionVersion, shownVersion)
  }, async () => synchronize())
  const run = op => withBusinessContext(context, () => replica.execute(op, () => { f.upstream.requests++; return 'ok' }))
  assert.equal(await run(operation('writeback')), 'ok')
  assert.equal(confirmations, 1); assert.equal(f.upstream.requests, 1)
  replica.setConfirmationHandler(async () => { confirmations++ }, async () => {
    f.control.updateRestriction({ scope: context.scope, deniedActions: ['write'], active: true, reason: 'revoked-before-display' })
    synchronize()
  })
  await assert.rejects(run(operation('writeback')), { code: 'risk_restricted' })
  assert.equal(confirmations, 1); assert.equal(f.upstream.requests, 1)
  const changed = operation('writeback')
  replica.setConfirmationHandler(async () => { confirmations++ }, async () => { changed.args = { value: 'changed-before-display' }; synchronize() })
  await assert.rejects(run(changed), { code: 'confirmation_invalid' })
  assert.equal(confirmations, 1); assert.equal(f.upstream.requests, 1)
})

test('派发后撤权尽力取消，未知结果不自动重发；插件失效拒绝', async t => {
  const f = await fixture(t, { remote: true })
  let started
  const reached = new Promise(resolve => { started = resolve })
  const pending = f.run(f.a, operation('writeback'), signal => {
    f.upstream.requests++; started()
    return new Promise((resolve, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }))
  })
  await reached
  f.control.update({ scope: f.a.scope, deniedActions: ['write'], active: true, reason: 'revoke-in-flight' })
  await assert.rejects(pending, { code: 'permission_revoked' })
  assert.equal(f.upstream.requests, 1)
  assert.equal(f.control.status().events.at(-1).outcome, 'unknown')
  f.control.setAvailable(false)
  await assert.rejects(f.run(f.b), { code: 'authorization_unavailable' })
})

test('独立状态根的两 Runtime 检测不推进权威版本，中心快照不抹掉本地拒绝', async t => {
  const f = await fixture(t)
  const secondBinding = { ...binding, instanceId: 'runtime-two', runtimeGeneration: 'generation-2' }
  f.control.registerInstance(secondBinding)
  authenticatedSnapshot(f.control, secondBinding)
  const replicas = [binding, secondBinding].map((instance, index) => {
    const replica = new BusinessControl(f.root, join(f.root, `runtime-state-${index}`))
    replica.registerInstance(instance); replica.requireSnapshot(instance.instanceId)
    assert.equal(replica.acceptSnapshot(f.control.issueSnapshot(instance.instanceId)), true)
    return replica
  })
  const localFact = { id: 'replica-risk', version: 1, scope: f.a.scope, status: 'assessed',
    signals: [{ code: 'deny-write', value: 'true', reason: 'local_detection' }], source: 'runtime', observedAt: new Date().toISOString(), expiresAt: deadline() }
  replicas[0].updateRisk(localFact)
  assert.equal(replicas[0].status().restrictionVersion, f.control.status().restrictionVersion)
  assert.equal(replicas[0].acceptSnapshot(f.control.issueSnapshot(binding.instanceId)), true)
  const replicaA = replicas[0].bindSession(replicas[0].createContext(f.identity('subject-a'), binding), 'session-a')
  assert.throws(() => replicas[0].assert(replicaA, 'write'), { code: 'risk_restricted' })
  await f.control.reassess(f.a)
  assert.equal(f.control.assert(f.a, 'write').kind, 'allow')
  assert.equal(replicas[1].status().riskFacts.length, 0)
  f.control.update({ scope: f.b.scope, deniedActions: ['write'], active: true, reason: 'central_restriction' })
  for (let index = 0; index < replicas.length; index++) {
    assert.equal(replicas[index].acceptSnapshot(f.control.issueSnapshot(index ? secondBinding.instanceId : binding.instanceId)), true)
    assert.equal(replicas[index].status().restrictionVersion, f.control.status().restrictionVersion)
  }
  assert.throws(() => replicas[0].assert(replicaA, 'write'), { code: 'risk_restricted' })
  assert.throws(() => replicas[0].update({ scope: replicaA.scope, deniedActions: [], active: false, reason: 'replica-write' }), { code: 'coordinator_write_required' })
  assert.equal(JSON.parse(readFileSync(join(f.root, '.hep/state/business-control/state.json'))).localRiskFacts['replica-risk'], undefined)
  assert.equal(JSON.parse(readFileSync(join(f.root, 'runtime-state-0/state.json'))).localRiskFacts['replica-risk'].version, 1)
})

test('Runtime 默认服务别名跨 bundle 固定到独立 HOME，冲突目录拒绝', async t => {
  const root = mkdtempSync(join(tmpdir(), 'business-control-alias-')); t.after(() => rmSync(root, { recursive: true, force: true }))
  const control = configureBusinessControlStateRoot(root, join(root, 'runtime-state'))
  assert.equal(second.getBusinessControl(root), control)
  assert.throws(() => configureBusinessControlStateRoot(root, join(root, 'another-state')), { code: 'control_state_root_conflict' })
})

test('两个真实独立 Runtime 进程各自单写，协调器更新仍可应用且本地拒绝保留', async t => {
  const f = await fixture(t)
  const bindings = [binding, { ...binding, instanceId: 'runtime-process-two', runtimeGeneration: 'generation-2' }]
  f.control.registerInstance(bindings[1])
  authenticatedSnapshot(f.control, bindings[1])
  const script = `import { createInterface } from 'node:readline';
    const { getBusinessControl } = await import(process.argv[1]); let control;
    for await (const line of createInterface({input:process.stdin})) {
      const request=JSON.parse(line);
      if(request.init) {
        control=getBusinessControl(request.root,request.stateRoot); control.registerInstance(request.binding); control.requireSnapshot(request.binding.instanceId);
        control.acceptSnapshot(request.snapshot); control.updateRisk(request.fact);
      } else control.acceptSnapshot(request.snapshot);
      console.log(JSON.stringify({version:control.status().restrictionVersion,facts:control.status().riskFacts.map(f=>f.id)}));
    }`
  const children = bindings.map((instance, index) => {
    const child = spawn(process.execPath, ['--input-type=module', '-e', script, `file://${join(buildRoot, 'core.mjs')}`], { stdio: ['pipe', 'pipe', 'pipe'] })
    t.after(() => child.kill())
    const lines = createInterface({ input: child.stdout })
    const send = value => new Promise((resolve, reject) => {
      lines.once('line', line => resolve(JSON.parse(line)))
      child.once('error', reject)
      child.stdin.write(JSON.stringify(value) + '\n')
    })
    return { child, send, instance, index }
  })
  for (const { send, instance, index } of children) {
    const reply = await send({ init: true, root: f.root, stateRoot: join(f.root, `process-state-${index}`), binding: instance,
      snapshot: f.control.issueSnapshot(instance.instanceId), fact: { id: `local-process-${index}`, version: 1,
        scope: { ...f.a.scope, instanceId: instance.instanceId, runtimeGeneration: instance.runtimeGeneration }, status: 'assessed',
        signals: [{ code: 'deny-write', value: 'true', reason: 'local' }], source: 'local', observedAt: new Date().toISOString(), expiresAt: deadline() } })
    assert.equal(reply.version, 0)
  }
  f.control.update({ scope: f.a.scope, deniedActions: ['publish'], active: true, reason: 'central-update' })
  for (const { send, instance, index, child } of children) {
    const reply = await send({ snapshot: f.control.issueSnapshot(instance.instanceId) })
    assert.equal(reply.version, 1)
    assert.ok(reply.facts.includes(`local-process-${index}`))
    child.stdin.end()
  }
  const authority = JSON.parse(readFileSync(join(f.root, '.hep/state/business-control/state.json')))
  assert.equal(authority.restrictionVersion, 1)
  assert.deepEqual(authority.localRiskFacts, {})
})

test('关闭配置撤回已有业务访问，资源读取包含在read限制中', async t => {
  const f = await fixture(t)
  f.control.update({ scope: f.a.scope, deniedActions: ['read'], active: true, reason: 'read-restricted' })
  assert.throws(() => f.control.assert(f.a, 'resource'), { code: 'risk_restricted' })
  const version = f.control.status().restrictionVersion
  writeFileSync(join(f.root, 'config/business-access.json'), JSON.stringify({ ...f.config, enabled: false }))
  f.control.configurationChanged()
  assert.equal(f.control.status().restrictionVersion, version + 1)
  await assert.rejects(f.run(f.b), { code: 'business_disabled' })
  assert.throws(() => f.control.assert(f.b, 'read'), { code: 'business_disabled' })
  assert.equal(await f.control.execute(operation(), () => 'legacy-research'), 'legacy-research')
})

test('Runtime归属、风险和执行观察汇入中心，重复同步不推进版本，跨主体覆盖被拒绝', async t => {
  const f = await fixture(t, { remote: true })
  const replica = new BusinessControl(f.root, join(f.root, 'observation-replica'))
  replica.registerInstance(binding)
  authenticatedSnapshot(replica)
  const context = replica.bindSession(replica.createContext(f.identity('subject-a'), binding), 'replica-session-a')
  replica.requireSnapshot(binding.instanceId)
  replica.acceptSnapshot(f.control.issueSnapshot(binding.instanceId))
  assert.equal(await withBusinessContext(context, () => replica.execute(operation(), () => 'real-dispatch-result')), 'real-dispatch-result')
  const observation = replica.exportReplicaState(binding)
  assert.deepEqual(observation.sessions.map(value => value.sessionId), ['replica-session-a'])
  assert.equal(observation.events.at(-1).outcome, 'completed')
  assert.equal(observation.events.at(-1).sourceDigest, binding.sourceDigest)
  assert.equal(replica.status().restrictionVersion, 0)
  f.control.importReplicaState(binding, observation)
  const version = f.control.status().restrictionVersion
  assert.equal(f.control.contextForSession('replica-session-a').subject.id, 'subject-a')
  assert.equal(f.control.status().events.at(-1).outcome, 'completed')
  assert.equal(f.control.status().riskFacts.length, 1)
  const stateFile = join(f.root, '.hep/state/business-control/state.json')
  const saved = readFileSync(stateFile, 'utf8')
  f.control.importReplicaState(binding, observation)
  assert.equal(readFileSync(stateFile, 'utf8'), saved, '重复心跳不得重写整份状态')
  const refreshed = structuredClone(observation)
  refreshed.sessions[0].observedAt = new Date(Date.now() + 1000).toISOString()
  f.control.importReplicaState(binding, refreshed)
  assert.equal(readFileSync(stateFile, 'utf8'), saved, '仅更新时间不得写盘')
  const invalid = structuredClone(observation)
  invalid.sessions[0].sessionId = 'uncommitted-session'
  invalid.events[0].outcome = 'invalid'
  assert.throws(() => f.control.importReplicaState(binding, invalid))
  assert.equal(readFileSync(stateFile, 'utf8'), saved)
  assert.equal(f.control.contextForSession('uncommitted-session'), undefined)
  const duplicate = structuredClone(observation)
  duplicate.sessions.push(duplicate.sessions[0])
  assert.throws(() => f.control.importReplicaState(binding, duplicate), { code: 'replica_session_invalid' })
  assert.equal(readFileSync(stateFile, 'utf8'), saved)
  assert.equal(f.control.status().restrictionVersion, version)
  assert.equal(f.control.status().events.filter(value => value.id === observation.events[0].id).length, 1)
  assert.equal(replica.acceptSnapshot(f.control.issueSnapshot(binding.instanceId)), true)
  const malicious = structuredClone(observation)
  malicious.sessions[0].sessionId = 'session-b'
  await assert.rejects(Promise.resolve().then(() => f.control.importReplicaState(binding, malicious)), { code: 'replica_session_conflict' })
  assert.equal(f.control.status().restrictionVersion, version)
  assert.equal(new BusinessControl(f.root).contextForSession('replica-session-a').identity.evidence.credentialRef, 'credential-a')
  assert.ok(!JSON.stringify(observation).includes('Bearer '))
})

test('Runtime 切换绑定后只同步当前来源和代次的事件，旧流水仍可读取', async t => {
  const root = mkdtempSync(join(tmpdir(), 'business-replica-binding-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const directory = join(root, 'runtime')
  mkdirSync(directory)
  const previous = { ...binding, sourceDigest: 'sha256:' + 'b'.repeat(64), runtimeGeneration: 'generation-previous' }
  const subject = { id: 'weather-observer', kind: 'human', identitySource: 'fixture-identity' }
  const at = '2026-11-23T12:00:00.123Z'
  const session = { ...previous, sessionId: 'weather-session', subject, subjectId: subject.id, createdAt: at,
    identity: { evidence: { issuer: subject.identitySource, externalSubject: subject.id, verifiedAt: at } } }
  const event = (id, runtimeGeneration, sourceDigest) => ({ id, at, sessionId: session.sessionId, subjectId: subject.id,
    scope: { workspaceId: binding.workspaceId, agentId: binding.agentId, instanceId: binding.instanceId,
      sessionId: session.sessionId, subjectId: subject.id, runtimeGeneration },
    action: 'read', outcome: 'completed', restrictionVersion: 1, ...(sourceDigest ? { sourceDigest } : {}) })
  const events = [event('prior-generation', previous.runtimeGeneration, binding.sourceDigest),
    event('prior-source', binding.runtimeGeneration, previous.sourceDigest),
    event('older-unmarked', binding.runtimeGeneration), event('current-source', binding.runtimeGeneration, binding.sourceDigest)]
  const file = join(directory, 'state.json')
  writeFileSync(file, JSON.stringify({ schemaVersion: 1, restrictionVersion: 1,
    instances: { [binding.instanceId]: previous }, sessions: { [session.sessionId]: session }, resources: {},
    riskFacts: {}, localRiskFacts: {}, restrictions: {}, events }) + '\n')

  const source = new BusinessControl(root, directory)
  source.registerInstance(binding)
  source.requireSnapshot(binding.instanceId)
  const observation = source.exportReplicaState(binding)
  const center = new BusinessControl(root, join(root, 'coordinator'))
  center.registerInstance(binding)
  const batch = { id: 'ab12cd34-1234-4321-abcd-ab12cd34ef56', count: 1, index: 0, observation }
  assert.deepEqual(await center.importReplicaBatch(binding, batch, true), { id: batch.id, index: 0, complete: true })
  assert.deepEqual(center.status().events.map(value => value.id), ['current-source'])
  assert.deepEqual(new BusinessControl(root, directory).status().events, events)
  assert.throws(() => center.importReplicaState(binding, { ...observation, events: [events[1]] }), { code: 'replica_event_invalid' })
  assert.doesNotThrow(() => center.importReplicaState(binding, { ...observation, events: [events[2]] }))
})

test('Runtime 最老待确认审计跨越观察窗口与重启，且只清除本批持久化事件', async t => {
  const f = await fixture(t, { remote: false })
  assert.equal(await f.run(f.a), 'ok')
  const event = f.control.status().events.at(-1)
  assert.equal(event.outcome, 'completed')
  const workspaceState = JSON.parse(readFileSync(join(f.root, '.hep/state/business-control/state.json')))
  const stateRoot = join(f.root, 'pending-runtime')
  const path = join(stateRoot, 'state.json')
  mkdirSync(stateRoot)
  const previous = Array.from({ length: 1000 }, (_, index) => ({ ...event, id: 'pending-' + index }))
  writeFileSync(path, JSON.stringify({ ...workspaceState, events: previous }))
  const openRuntime = () => {
    const runtime = new BusinessControl(f.root, stateRoot)
    runtime.requireSnapshot(binding.instanceId)
    return runtime
  }
  const original = openRuntime()
  assert.equal(original.acceptSnapshot(f.control.issueSnapshot(binding.instanceId)), true)
  assert.equal(await withBusinessContext(f.a, () => original.execute(operation(), () => 'actual-runtime')), 'actual-runtime')
  const first = openRuntime()
  const before = readFileSync(path, 'utf8')
  assert.equal(JSON.parse(before).events.length, 1001)
  assert.equal(first.status().events.length, 1000)
  const observation = first.exportReplicaState(binding, true)
  const recent = first.exportReplicaState(binding).events
  assert.equal(recent[0].id, 'pending-951', '未签名观察仍使用最新窗口')
  assert.deepEqual(observation.events.map(row => row.id), [...previous.slice(0, 50), ...recent].map(row => row.id))
  for (const ids of [['pending-0', 'pending-50'], ['pending-0', 'pending-0'], false]) {
    assert.throws(() => first.acknowledgePermissionAudit(binding, observation.events, ids), { code: 'replica_audit_receipt_invalid' })
    assert.equal(readFileSync(path, 'utf8'), before)
  }
  first.acknowledgePermissionAudit(binding, observation.events, ['pending-0', 'pending-3'])
  const restarted = openRuntime()
  const after = JSON.parse(readFileSync(path))
  assert.equal(after.pendingPermissionAudit.length, 999)
  assert.equal(after.events.length, 1000)
  assert.deepEqual(restarted.exportReplicaState(binding, true).events.map(row => row.id),
    [...previous.slice(0, 52).filter(row => !['pending-0', 'pending-3'].includes(row.id)), ...recent].map(row => row.id))
  const replacement = { ...binding, runtimeGeneration: 'next-generation' }
  restarted.registerInstance(replacement)
  assert.deepEqual(restarted.exportReplicaState(replacement, true).events, [])
  assert.deepEqual(JSON.parse(readFileSync(path)).pendingPermissionAudit, after.pendingPermissionAudit)
})

test('每个业务事件自动评估并保留高风险level，解除事实后新事件重新评估恢复', async t => {
  const f = await fixture(t, { remote: true })
  f.upstream.level = 'high'
  await f.control.inspect(f.a, 'input', '正常输入')
  assert.equal(await f.run(f.a), 'ok')
  assert.equal(await f.run(f.a, operation('writeback')), 'ok')
  assert.equal(await f.run(f.a, operation('publish')), 'ok')
  assert.deepEqual(f.upstream.riskCalls.map(item => item.phase), ['input', 'execute', 'execute', 'report'])
  assert.equal(f.upstream.riskCalls[0].scope.agentId, binding.agentId)
  assert.equal(f.upstream.riskCalls[0].scope.instanceId, binding.instanceId)
  assert.equal(f.upstream.riskCalls[0].scope.runtimeGeneration, binding.runtimeGeneration)
  assert.equal(f.upstream.riskCalls[0].sourceDigest, binding.sourceDigest)
  assert.equal(f.upstream.riskCalls[0].operationBinding, undefined)
  const actual = operation('writeback')
  assert.deepEqual(f.upstream.riskCalls[2].operationBinding, { serverId: actual.serverId, operationId: actual.operationId,
    target: actual.target, method: actual.method, kind: actual.kind })
  assert.deepEqual(f.upstream.riskCalls[2].input, actual.args)
  assert.equal(f.upstream.riskCalls[2].scope.serverId, actual.serverId)
  assert.equal(f.control.status().riskFacts[0].level, 'high')
  assert.equal(f.control.status().riskFacts[0].source, `${f.origin}/risk`)
  assert.deepEqual(f.control.status().riskFacts[0].signals, [])
  f.upstream.denied['subject-a'] = ['write']; f.upstream.version++
  await assert.rejects(f.run(f.a, operation('writeback')), { code: 'risk_restricted' })
  f.upstream.denied['subject-a'] = []; f.upstream.level = 'low'; f.upstream.version++
  assert.equal(await f.run(f.a, operation('writeback')), 'ok')
  assert.equal(f.control.status().riskFacts[0].level, 'low')
})

test('Agent认证与信任独立于用户凭据及风险版本，撤销、来源错和过期均阻断', async t => {
  const f = await fixture(t)
  const invalidPath = join(f.root, 'config/business-access.json')
  for (const fields of [{ agentAuthentication: { enabled: true, method: 'bearer' } }, { agentAuthentication: { enabled: 1, method: 'hmac-sha256' } },
    { agentTrust: { enabled: 'false' } }, { agentAuthentication: null }, { agentTrust: false }]) {
    writeFileSync(invalidPath, JSON.stringify({ ...f.config, agents: [{ ...f.config.agents[0], ...fields }] }))
    assert.throws(() => f.control.config(), { code: 'control_config_invalid' })
  }
  writeFileSync(invalidPath, JSON.stringify(f.config))
  assert.equal(f.control.agentStatus(binding.instanceId).authentication.status, 'verified')
  assert.equal(f.control.agentStatus(binding.instanceId).trust.status, 'trusted')
  const restored = new BusinessControl(f.root)
  assert.equal(restored.agentStatus(binding.instanceId).authentication.status, 'unknown')
  assert.throws(() => restored.assert(f.a, 'read'), { code: 'agent_authentication_unknown' })
  const configPath = join(f.root, 'config/business-access.json')
  const change = rule => { writeFileSync(configPath, JSON.stringify({ ...f.config, agents: [rule] })); f.control.configurationChanged() }
  change({ ...f.config.agents[0], agentTrust: { enabled: false } })
  assert.equal(f.control.agentStatus(binding.instanceId).trust.status, 'revoked')
  assert.throws(() => f.control.assert(f.a, 'read'), { code: 'agent_trust_revoked' })
  change({ ...f.config.agents[0], sourceDigest: 'sha256:' + 'b'.repeat(64) })
  assert.equal(f.control.agentStatus(binding.instanceId).trust.status, 'trusted', '实例 pin 优先于旧 Agent 默认 pin')
  assert.equal(f.control.assert(f.a, 'read').kind, 'allow')
  writeFileSync(configPath, JSON.stringify({ ...f.config, gateway: { instances: [{ ...f.config.gateway.instances[0], sourceDigest: 'sha256:' + 'b'.repeat(64) }] } }))
  f.control.configurationChanged()
  assert.equal(f.control.agentStatus(binding.instanceId).trust.status, 'mismatch')
  assert.throws(() => f.control.assert(f.a, 'read'), { code: 'agent_source_mismatch' })
  change({ ...f.config.agents[0], agentAuthentication: { enabled: false, method: 'hmac-sha256' } })
  assert.equal(f.control.agentStatus(binding.instanceId).authentication.status, 'disabled')
  change(f.config.agents[0])
  assert.equal(f.control.agentStatus(binding.instanceId).trust.status, 'trusted')
  f.control.update({ scope: f.a.scope, deniedActions: ['write'], active: true, reason: 'A-only' })
  assert.equal(f.control.agentStatus(binding.instanceId).trust.status, 'trusted')
  assert.equal(f.control.assert(f.b, 'read').kind, 'allow')
  await new Promise(resolve => setTimeout(resolve, 2050))
  assert.equal(f.control.agentStatus(binding.instanceId).authentication.status, 'expired')
  assert.equal(f.control.agentStatus(binding.instanceId).trust.status, 'expired')
  assert.throws(() => f.control.assert(f.b, 'read'), { code: 'agent_authentication_expired' })
})

test('风险未启用时正常执行静态许可，显式重评仍不可用；启用后无有效事实仍按手动基础兜底', async t => {
  const f = await fixture(t, { remote: false })
  assert.equal(f.control.assert(f.a, 'write').kind, 'allow')
  assert.equal(f.control.assert(f.a, 'publish').kind, 'allow')
  for (const [stage, input, action] of [['input', 'TEST-INJECT', 'session:prompt'], ['operation', 'TEST-PARAM', 'write'], ['report', 'TEST-SENSITIVE', 'publish']]) {
    assert.equal(await f.control.inspect(f.a, stage, input, undefined, action), undefined)
  }
  assert.equal(await f.run(f.a), 'ok')
  assert.equal(await f.run(f.a, { ...operation('writeback'), args: { value: 'TEST-PARAM' } }), 'ok')
  assert.equal(await f.run(f.a, { ...operation('publish'), args: { value: 'TEST-SENSITIVE' } }), 'ok')
  assert.equal(f.upstream.requests, 3)
  assert.equal(f.upstream.riskCalls.length, 0)
  assert.deepEqual(f.control.status().riskFacts, [])
  await assert.rejects(f.control.reassess(f.a), { code: 'risk_provider_unavailable' })
  const withProvider = await fixture(t)
  assert.equal(withProvider.control.assert(withProvider.a, 'write').kind, 'allow')
  assert.equal(await withProvider.run(withProvider.a, operation('writeback')), 'ok')
})

test('关闭自动风险后旧拒绝事实和检测标记不参与许可，手工限制与静态策略仍生效', async t => {
  const f = await fixture(t)
  f.control.updateRisk({ id: 'retired-input-marker', version: 1, scope: f.a.scope, status: 'assessed', level: 'high', source: 'local-input-marker', observedAt: new Date().toISOString(), expiresAt: deadline(), signals: [{ code: 'deny-all', value: 'true', reason: 'retired' }] })
  const fact = { version: 1, scope: f.a.scope, status: 'assessed', level: 'high', source: 'fixture', observedAt: new Date().toISOString(), expiresAt: deadline() }
  f.control.updateRisk({ ...fact, id: 'old-global-risk', signals: [{ code: 'deny-all', value: 'true', reason: 'old-auto' }] })
  f.control.updateRisk({ ...fact, id: 'old-operation-risk', signals: [{ code: 'deny-operation', value: 'query', reason: 'old-operation-auto' }] })
  assert.throws(() => f.control.assert(f.a, 'read'), { code: 'risk_restricted' })
  delete f.config.riskAssessment
  const configPath = join(f.root, 'config', 'business-access.json')
  const save = () => { writeFileSync(configPath, JSON.stringify(f.config)); f.control.configurationChanged() }
  save()
  const historical = f.control.status().riskFacts
  assert.equal(f.control.assert(f.a, 'read', [], 'TEST-INJECT').kind, 'allow')
  assert.equal(await f.run(f.a), 'ok', '操作ID的旧动态拒绝也不应生效')
  assert.equal(await f.run(f.a, operation('writeback')), 'ok')
  assert.equal(await f.run(f.a, operation('publish')), 'ok')
  for (const [stage, input] of [['input', 'TEST-INJECT'], ['operation', 'TEST-PARAM'], ['report', 'TEST-SENSITIVE']]) assert.equal(await f.control.inspect(f.a, stage, input), undefined)
  assert.deepEqual(f.control.status().riskFacts, historical, '关闭时保留历史，但不新增或续期自动标记事实')
  const restriction = f.control.updateRestriction({ scope: f.a.scope, deniedActions: ['write'], active: true, reason: 'manual-remains' })
  await assert.rejects(f.run(f.a, operation('writeback')), { code: 'risk_restricted' })
  assert.equal(await f.run(f.a), 'ok')
  assert.equal(await f.run(f.b, operation('writeback')), 'ok')
  assert.equal(f.control.status().restrictions.find(value => value.id === restriction.id).active, true)
  f.config.agents[0].actions = ['read']; save()
  await assert.rejects(f.run(f.b, operation('writeback')), { code: 'action_forbidden' })
  f.config.agents[0].actions = ['*']; f.config.agents[0].serverIds = ['soc']; save()
  await assert.rejects(f.run(f.b, operation('publish')), { code: 'server_forbidden' })
  await assert.rejects(f.run(f.b, { ...operation(), target: 'https://other.example/assets/asset-9' }), { code: 'operation_binding_changed' })
  f.upstream.revoked.add('credential-b')
  await assert.rejects(f.run(f.b), { code: 'identity_invalid' })
  f.upstream.revoked.clear()
  f.config.gateway.instances[0].sourceDigest = 'sha256:' + 'b'.repeat(64); save()
  await assert.rejects(f.run(f.b), { code: 'agent_source_mismatch' })
  assert.equal(f.upstream.riskCalls.length, 0)
})

test('风险开关往返不删除事实，重新开启恢复动态拒绝及未知过期时的手动兜底边界', async t => {
  const f = await fixture(t), provider = { ...f.config.riskAssessment }
  const setRisk = enabled => { if (enabled) f.config.riskAssessment = { ...provider }; else delete f.config.riskAssessment; writeFileSync(join(f.root, 'config', 'business-access.json'), JSON.stringify(f.config)); f.control.configurationChanged() }
  f.upstream.denied['subject-a'] = ['write']
  await assert.rejects(f.run(f.a, operation('writeback')), { code: 'risk_restricted' })
  const denied = f.control.status().riskFacts
  setRisk(false)
  assert.equal(await f.run(f.a, operation('writeback')), 'ok')
  assert.deepEqual(f.control.status().riskFacts, denied)
  assert.equal(f.upstream.riskCalls.length, 1)
  setRisk(true)
  assert.throws(() => f.control.assert(f.a, 'write'), { code: 'risk_restricted' })
  f.upstream.denied['subject-a'] = []; f.upstream.version++
  assert.equal(await f.run(f.a, operation('writeback')), 'ok')
  f.upstream.level = 'unknown'; f.upstream.version++
  assert.equal(await f.run(f.a, operation('writeback')), 'ok')
  const reads = f.upstream.riskCalls.length
  setRisk(false); assert.equal(await f.run(f.a, operation('writeback')), 'ok')
  assert.equal(f.upstream.riskCalls.length, reads)
  setRisk(true); assert.equal(f.control.assert(f.a, 'write').kind, 'allow')
  const current = f.control.status().riskFacts[0]
  f.control.updateRisk({ ...current, version: current.version + 1, status: 'assessed', level: 'low', signals: [], expiresAt: new Date(0).toISOString() })
  assert.equal(f.control.assert(f.a, 'write').kind, 'allow')
  setRisk(false); assert.equal(f.control.assert(f.a, 'write').kind, 'allow')
  setRisk(true); assert.equal(f.control.assert(f.a, 'write').kind, 'allow')
  f.config.riskAssessment.requiredKinds = ['read']; writeFileSync(join(f.root, 'config', 'business-access.json'), JSON.stringify(f.config)); f.control.configurationChanged()
  assert.equal(f.control.assert(f.a, 'read').kind, 'allow')
  assert.equal(f.control.assert(f.a, 'write').kind, 'allow')
  f.config.riskAssessment.endpoint = 'http://127.0.0.1:1/unavailable'; f.config.riskAssessment.requiredKinds = ['write']; writeFileSync(join(f.root, 'config', 'business-access.json'), JSON.stringify(f.config)); f.control.configurationChanged()
  assert.equal(await f.run(f.a, operation('writeback')), 'ok')
})

test('同ID风险按最高版本合并，中心解除可恢复且未确认本地新拒绝仍保留', async t => {
  const f = await fixture(t), replica = new BusinessControl(f.root, join(f.root, 'risk-merge-replica'))
  replica.registerInstance(binding); authenticatedSnapshot(replica)
  const context = replica.bindSession(replica.createContext(f.identity('subject-a'), binding), 'session-a')
  replica.requireSnapshot(binding.instanceId); replica.acceptSnapshot(f.control.issueSnapshot(binding.instanceId))
  const fact = { id: 'same-risk', version: 1, scope: context.scope, status: 'assessed', level: 'high',
    signals: [{ code: 'deny-operation', value: '*', reason: 'first-assessment' }], source: 'provider', observedAt: new Date().toISOString(), expiresAt: deadline() }
  replica.updateRisk(fact); f.control.updateRisk(fact)
  assert.equal(replica.acceptSnapshot(f.control.issueSnapshot(binding.instanceId)), true)
  assert.throws(() => replica.assert(context, 'read'), { code: 'risk_restricted' })
  f.control.updateRisk({ ...fact, version: 2, level: 'low', signals: [] })
  assert.equal(replica.acceptSnapshot(f.control.issueSnapshot(binding.instanceId)), true)
  assert.equal(replica.assert(context, 'read').kind, 'allow')
  replica.updateRisk({ ...fact, version: 3 })
  assert.equal(replica.acceptSnapshot(f.control.issueSnapshot(binding.instanceId)), true)
  assert.throws(() => replica.assert(context, 'write'), { code: 'risk_restricted' })
  replica.updateRisk({ ...fact, version: 4, level: 'low', signals: [] })
  assert.equal(replica.assert(context, 'write').kind, 'allow')
  f.control.importReplicaState(binding, replica.exportReplicaState(binding))
  assert.equal(replica.acceptSnapshot(f.control.issueSnapshot(binding.instanceId)), true)
  assert.equal(replica.status().riskFacts.filter(value => value.id === fact.id).length, 1)
  assert.equal(replica.status().riskFacts.find(value => value.id === fact.id).version, 4)
  assert.equal(replica.updateRisk({ ...fact, version: 3 }), false)
  assert.throws(() => replica.updateRisk({ ...fact, version: 4 }), { code: 'risk_fact_version_conflict' })
  assert.equal(replica.assert(context, 'write').kind, 'allow')
})

test('报告Base64正文交第三方评估，第三方拒绝或格式无效时接收计数为零', async t => {
  const f = await fixture(t), sensitive = Buffer.from('<html>TEST-SENSITIVE</html>').toString('base64')
  f.upstream.assessInput = body => String(body.input).includes('TEST-SENSITIVE') ? ['publish'] : []
  for (const args of [{ fileContentBase64: sensitive }, { body: { fileContentBase64: sensitive } }]) {
    await assert.rejects(f.run(f.a, { ...operation('publish'), args }), { code: 'risk_restricted' })
  }
  assert.equal(f.upstream.requests, 0)
  const normal = '<html>正常可发布报告</html>'
  assert.equal(await f.run(f.a, { ...operation('publish'), args: { body: { fileContentBase64: Buffer.from(normal).toString('base64') } } }), 'ok')
  assert.equal(f.upstream.requests, 1)
  assert.equal(f.upstream.riskCalls.at(-1).input, normal)
  for (const value of ['not-base64!', Buffer.from([0xff, 0xfe]).toString('base64'), Buffer.alloc(1024 * 1024 + 1).toString('base64')]) {
    await assert.rejects(f.run(f.a, { ...operation('publish'), args: { fileContentBase64: value } }), { code: 'report_content_invalid' })
  }
  assert.equal(f.upstream.requests, 1)
})

test('既有匿名历史映射到同实例共享访问，保留原归属与资源并隔离其他实例和登录用户', async t => {
  const f = await fixture(t)
  f.config.gateway.instances[0].accessMode = 'anonymous'
  writeFileSync(join(f.root, 'config/business-access.json'), JSON.stringify(f.config))
  const guest = id => f.control.createContext({ subject: { id, kind: 'human', identitySource: 'gateway-anonymous' },
    evidence: { issuer: 'gateway-anonymous', externalSubject: id, method: 'anonymous', verifiedAt: new Date().toISOString(), expiresAt: deadline() }, expiresAt: deadline() }, binding)
  const oldId = 'visitor-' + 'o'.repeat(32), old = f.control.bindSession(guest(oldId), 'legacy-guest')
  f.control.bindResource(old, { kind: 'attachment', id: 'legacy-data' })
  const visitor = guest('visitor-' + 'n'.repeat(32))
  assert.ok(f.control.listSessions(visitor).includes('legacy-guest'))
  assert.equal(f.control.sessionContext(visitor, 'legacy-guest').subject.id, visitor.subject.id)
  assert.equal(f.control.assert(f.control.sessionContext(visitor, 'legacy-guest'), 'session:read', [{ kind: 'attachment', id: 'legacy-data' }]).kind, 'allow')
  assert.equal(f.control.bindSession(visitor, 'legacy-child', 'legacy-guest').subject.id, visitor.subject.id)
  assert.ok(f.control.listSessions(visitor).includes('legacy-child'))
  assert.equal(f.control.listSessions(f.a).includes('legacy-guest'), false)
  const other = { ...binding, instanceId: 'other-runtime' }; f.control.registerInstance(other)
  assert.throws(() => f.control.sessionContext({ ...visitor, scope: { ...visitor.scope, instanceId: other.instanceId } }, 'legacy-guest'), { code: 'resource_unavailable' })
  assert.equal(f.control.contextForSession('legacy-guest').subject.id, sharedInstanceIdentity(binding).subject.id)
  assert.ok(f.control.listSessions(visitor).includes('session-a'), '同实例的既有登录会话也共享')
  const persisted = JSON.parse(readFileSync(join(f.root, '.hep/state/business-control/state.json'), 'utf8'))
  assert.equal(persisted.sessions['legacy-guest'].subjectId, oldId)
  f.config.gateway.instances[0].accessMode = 'authenticated'
  writeFileSync(join(f.root, 'config/business-access.json'), JSON.stringify(f.config))
  assert.throws(() => f.control.sessionContext(visitor, 'legacy-guest'), { code: 'resource_unavailable' })
})
