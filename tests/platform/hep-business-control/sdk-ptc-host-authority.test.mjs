import assert from 'node:assert/strict'
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { PassThrough } from 'node:stream'
import test from 'node:test'
import { pathToFileURL } from 'node:url'
import { registerProgramPluginSources } from '../../support/program-plugin-sources.mjs'
import { overrideProgramRoot } from '../../support/testkit.mts'

const program = new URL('../../../', import.meta.url)
const sources = registerProgramPluginSources(program)
test.after(() => sources.deregister())
const fromPlatform = createRequire(new URL('packages/tooling/hep-deploy/platform-support/plugin/package.json', program))
const { Context } = await import(pathToFileURL(fromPlatform.resolve('@deepseek-ai/cordis')).href)
const platform = name => import(`@harness-engineering-platform/${name}`)
const [instances, controlPlugin, identityPlugin, policyPlugin] = await Promise.all([
  'hep-instances', 'hep-business-control', 'hep-identity-provider', 'hep-policy-provider',
].map(platform))
const { createSdkPtcAvailability, createSdkPtcWorkerAuthority, openSdkControlChannel } = await platform('hep-sdk/control-channel')
const { sdkPtcRootOperation, sdkPtcRootPermission } = await platform('hep-business-control/contract')
const { instanceStateRoot } = await platform('hep-context/paths')
const { readSdkReleasedText } = await platform('hep-instances/sdk-control-receipt')
const { acknowledgeSdkControl, authorizeSdkText, bootstrapSdkControl, openSdkPtcWorker, releaseSdkText, sdkControlStatus, waitSdkPtcWorker } =
  await import(new URL('packages/runtime/hep-business-runtime/adapter/sdk-control-client.mts', program))

const sha256 = value => 'sha256:' + createHash('sha256').update(value).digest('hex')

async function hostFixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'hep-ptc-host-'))
  const assetRoot = join(root, 'data'), programRoot = join(root, 'program'), directory = join(root, 'operation')
  mkdirSync(join(assetRoot, 'config'), { recursive: true })
  mkdirSync(programRoot)
  mkdirSync(directory)
  const restore = overrideProgramRoot(programRoot), ctx = new Context(), lifetime = new AbortController()
  t.after(async () => {
    lifetime.abort()
    try { await ctx.fiber.dispose() }
    finally { restore(); rmSync(root, { recursive: true, force: true }) }
  })
  const agentId = 'fixture-agent', instanceId = 'fixture-sdk', operationId = 'fixture-operation', workspaceId = 'workspace-fixture'
  const subject = { id: 'fixture-machine', kind: 'service', credentialRef: 'HEP_CONTROL_IDENTITY_PTC_FIXTURE', credentialVersion: 'v1' }
  const providers = { authentication: 'fixture-auth', identityTrust: 'fixture-trust', accessAuthorization: 'fixture-policy' }
  const identity = { providerPluginId: 'hep-identity-provider', providerMode: 'local', implementationVersion: '1.0.0',
    settings: { audience: `${agentId}/${instanceId}`, subjects: [subject] } }
  const operations = ['session-prompt', 'session-output'].map((operationId, index) => ({ serverId: 'dsh-sdk', operationId,
    kind: index === 0 ? 'write' : 'publish', method: 'POST', target: `dsh-sdk:${operationId}` })).concat(sdkPtcRootOperation)
  const baseActions = ['agent:access', 'session:prompt', 'publish']
  const config = { schemaVersion: 1, enabled: true, operations, agents: [{ agentId, enabled: true, subjects: [subject.id] }],
    gateway: { providerRegistrations: [{ ...identity, id: providers.authentication, kind: 'authentication' },
      { ...identity, id: providers.identityTrust, kind: 'identityTrust' }, { id: providers.accessAuthorization, kind: 'accessAuthorization',
        providerPluginId: 'hep-policy-provider', providerMode: 'local', implementationVersion: '1.0.0', settings: { defaultDecision: 'deny',
          rules: operations.map(({ serverId, operationId }) => ({ serverId, operationId, decision: 'allow' })) } }] } }
  const savePolicy = enabled => {
    config.agents[0].actions = enabled ? [...baseActions, sdkPtcRootPermission] : baseActions
    writeFileSync(join(assetRoot, 'config/business-access.json'), JSON.stringify(config))
  }
  savePolicy(true)
  writeFileSync(join(assetRoot, 'workspace.json'), JSON.stringify({ schemaVersion: 1, id: workspaceId }))
  ctx.provide('platformContext', { dataRoot: assetRoot, describe: () => ({ dataRoot: assetRoot, programRoot }) })
  ctx.provide('platformPersistence', { instances: {} })
  const secret = randomBytes(32).toString('base64url')
  ctx.provide('credentials', { async resolve(ref) { assert.equal(ref, subject.credentialRef); return { value: secret } } })
  for (const plugin of [instances, controlPlugin, identityPlugin, policyPlugin]) await ctx.plugin(plugin).await()
  const host = ctx.get('platformInstanceDirectory'), control = ctx.get('platformBusinessControl')
  const revision = control.prepareSdkMachineBinding({ agentId, instanceId, subjectId: subject.id, providers })
  const record = { name: instanceId, agent_id: agentId, workspace_id: workspaceId, asset_root: assetRoot, profile: 'sdk',
    instance_id: 'fixture-incarnation', sdk_operation_id: operationId, status: 'running', source_id: `business:${agentId}`,
    source_ref: 'git:' + 'a'.repeat(40), business_control: { access_mode: 'authenticated', identity_mode: 'published',
      runtime_generation: operationId, source_digest: sha256('fixture-source'), sdk_machine_subject_id: subject.id,
      sdk_provider_binding_revision: revision, provider_bindings: providers } }
  const registry = join(instanceStateRoot(assetRoot), instanceId)
  mkdirSync(registry, { recursive: true })
  const saveImage = imageId => writeFileSync(join(registry, 'instance.json'), JSON.stringify({ ...record, image_id: imageId }))
  return { directory, host, control, lifetime: lifetime.signal, instanceId, operationId, saveImage, savePolicy }
}

test('托管 SDK PTC 使用当前登记镜像与实际业务策略，回收 Worker 后交付输出', { timeout: 12_000 }, async t => {
  const { directory, host, control, lifetime, instanceId, operationId, saveImage, savePolicy } = await hostFixture(t)
  const image = sha256('fixture-image'), replacement = sha256('fixture-replacement'), programDigest = sha256('return 1')
  const input = '核对合成输入', output = '合成输出完成', signal = AbortSignal.timeout(8000)
  const closeEntered = Promise.withResolvers(), finishClose = Promise.withResolvers(), started = []
  let replaceAfterAuthorization = false, closed = 0
  const readImage = ({ scope }) => host.readSdkRuntimeImage(scope.instanceId, scope.operationId)
  const authorizePtcWorker = createSdkPtcWorkerAuthority({
    readImage,
    async authorize(evidence, request, active) {
      const decision = await control.authorizeSdkPtcRoot(evidence, request, active)
      if (replaceAfterAuthorization) saveImage(replacement)
      return decision
    },
    async start(imageId, digest) {
      started.push({ imageId, digest })
      const stream = new PassThrough()
      return { control: stream, async close() { closeEntered.resolve(); await finishClose.promise; stream.destroy(); closed++ } }
    },
  })
  saveImage(undefined)
  const registration = await host.readSdkMachine(instanceId, operationId)
  const channel = await openSdkControlChannel(directory, registration, {
    read: host.readSdkMachine, issue: control.issueSdkMachineIdentity, verify: control.verifySdkMachineIdentity,
    authorizeMessage: control.authorizeSdkMessage, authorizePtcWorker, lifetime,
    ptcAvailability: createSdkPtcAvailability({ readImage, eligible: control.checkSdkPtcEligibility }),
  }, input)
  t.after(async () => { finishClose.resolve(); await channel.dispose() })
  const connection = JSON.parse(readFileSync(channel.controlFile, 'utf8'))
  const boot = await bootstrapSdkControl(connection, signal), bindingDigest = sha256('fixture-r02-binding')
  const { scope } = boot
  assert.equal(boot.ptcAvailable, undefined)
  await acknowledgeSdkControl(connection, scope, bindingDigest, signal)
  assert.equal((await sdkControlStatus(connection, signal)).ptcAvailable, undefined)
  saveImage(image)
  assert.equal((await sdkControlStatus(connection, signal)).ptcAvailable, true)
  const { textSessionId: sessionId } = await sdkControlStatus(connection, signal)
  const binding = { sessionId, bindingDigest }
  await authorizeSdkText(connection, binding, { inputDigest: sha256(input) }, signal)
  const open = (actionId = randomUUID()) => openSdkPtcWorker(connection, binding, { actionId, programDigest }, signal)
  const stage = () => authorizeSdkText(connection, binding, { text: output }, signal)
  const actionId = randomUUID()
  await assert.rejects(waitSdkPtcWorker(connection, binding, actionId, signal), /控制通道不可用/)
  const socket = await open(actionId)
  assert.deepEqual(started, [{ imageId: image, digest: programDigest }])
  const disconnected = once(socket, 'close', { signal })
  socket.destroy()
  await Promise.all([disconnected, closeEntered.promise])
  await assert.rejects(stage(), /控制通道不可用/)
  assert.equal(readSdkReleasedText(directory, scope, bindingDigest), undefined)
  const cancellation = new AbortController()
  const aborted = waitSdkPtcWorker(connection, binding, actionId, cancellation.signal)
  const reason = new Error('取消本次 Worker 确认')
  cancellation.abort(reason)
  await assert.rejects(aborted, error => error === reason)
  const confirmed = waitSdkPtcWorker(connection, binding, actionId, signal)
  finishClose.resolve()
  await confirmed
  assert.equal(closed, 1)

  replaceAfterAuthorization = true
  await assert.rejects(open(), /控制通道不可用/)
  assert.equal(await host.readSdkRuntimeImage(instanceId, operationId), replacement)
  replaceAfterAuthorization = false
  saveImage(image)
  savePolicy(false)
  assert.equal((await sdkControlStatus(connection, signal)).ptcAvailable, undefined)
  await assert.rejects(open(), /控制通道不可用/)
  assert.equal(started.length, 1)
  await stage()
  const release = { ...connection, capabilityFile: join(dirname(connection.capabilityFile), 'release') }
  await releaseSdkText(release, bindingDigest, signal)
  assert.deepEqual(readSdkReleasedText(directory, scope, bindingDigest), { status: 'completed', session_id: sessionId, final_response: output })
})
