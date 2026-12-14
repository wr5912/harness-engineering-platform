import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { pathToFileURL } from 'node:url'
import { bindPtcRootRegistry, installDispatchControl } from '../../../packages/runtime/hep-business-control-client/src/dsh-adapter.ts'
import { managedBinding, digest } from '../../../packages/runtime/hep-business-control-client/contracts/binding.ts'
import { createControlClient } from '../../../packages/runtime/hep-business-control-client/src/core.ts'
import { registerProgramPluginSources } from '../../../tests/support/program-plugin-sources.mjs'
import { acknowledgeSdkControl, authorizeSdkText, bootstrapSdkControl, sdkControlStatus } from './sdk-control-client.mts'
import { installSdkPtcRuntime, sdkPtcProgramDigest } from './sdk-ptc-runtime.mts'
import sourceLock from './source.lock.json' with { type: 'json' }

const sha256 = value => 'sha256:' + createHash('sha256').update(value).digest('hex')
const program = 'const n: number = 21; return await tools.double({ n })'

test('PTC 摘要保护函数体去除类型后的实际字节', () => {
  assert.equal(sdkPtcProgramDigest(program), sha256('const n         = 21; return await tools.double({ n })'))
  assert.throws(() => sdkPtcProgramDigest('let x:'))
  assert.throws(() => sdkPtcProgramDigest('\ud800'))
})

async function authorizeFixture(t, imageId) {
  const sources = registerProgramPluginSources(new URL('../../../', import.meta.url))
  t.after(() => sources.deregister())
  const { openSdkControlChannel, createSdkPtcWorkerAuthority, startIsolatedPtcWorker } = await import('@harness-engineering-platform/hep-sdk/control-channel')
  const directory = await mkdtemp(join(tmpdir(), 'hep-ptc-runtime-test-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const operationId = randomUUID()
  const scope = { workspaceId: 'test', agentId: 'test-agent', instanceId: 'test-sdk', runtimeInstanceId: 'incarnation', operationId,
    runtimeGeneration: operationId, sourceRef: 'git:' + 'a'.repeat(40), sourceDigest: sha256('test') }
  const providers = { authentication: 'auth', identityTrust: 'trust', accessAuthorization: 'access' }
  const registration = { scope, subjectId: 'test-machine', providers }
  const expiresAt = Date.now() + 60_000
  const evidence = { scope: { ...scope, providerBindingRevision: sha256('revision') }, method: 'sdk-machine-credential',
    externalSubject: registration.subjectId, expiresAt: new Date(expiresAt).toISOString() }
  const identity = { evidence, expiresAt: evidence.expiresAt, subject: { kind: 'service', id: registration.subjectId } }
  const lifetime = AbortSignal.timeout(30_000)
  const permits = []
  const input = '查询合成算术值'
  const channel = await openSdkControlChannel(directory, registration, { read: async () => registration, issue: async () => identity,
    verify: async () => identity, authorizeMessage: async () => {}, lifetime,
    authorizePtcWorker: createSdkPtcWorkerAuthority({ readImage: async () => imageId, async authorize(_evidence, request) {
      permits.push(request)
      assert.equal(request.programDigest, sdkPtcProgramDigest(program))
      return { expiresAt }
    }, start: (image, approved, signal) => startIsolatedPtcWorker(image, approved, signal, sourceLock.cli_version) }),
  }, input)
  t.after(() => channel.dispose())
  const connection = JSON.parse(await readFile(channel.controlFile, 'utf8'))
  const runtimeBinding = managedBinding(scope, evidence.scope.providerBindingRevision, providers, true)
  await bootstrapSdkControl(connection, lifetime)
  await acknowledgeSdkControl(connection, evidence.scope, runtimeBinding.bindingDigest, lifetime)
  const { textSessionId: sessionId } = await sdkControlStatus(connection, lifetime)
  const binding = { sessionId, bindingDigest: runtimeBinding.bindingDigest }
  await authorizeSdkText(connection, binding, { inputDigest: sha256(input) }, lifetime)
  return { connection, binding, runtimeBinding, lifetime, permits, channel, expiresAt }
}

async function nativeServices(t, dshRoot, sessionId) {
  const cli = join(dshRoot, 'apps/cli/lib/bin.js')
  const previous = process.argv[1]
  process.argv[1] = cli
  t.after(() => { process.argv[1] = previous })
  const requireCli = createRequire(cli)
  const requireBase = createRequire(requireCli.resolve('@deepseek-ai/dsh-base/package.json'))
  const requireTools = createRequire(requireBase.resolve('@deepseek-ai/dsh-tools'))
  const load = name => import(pathToFileURL(requireBase.resolve(name)).href)
  const [{ Context }, { default: PersistedSessionDataService }, { default: SessionProjectionRegistry }, { default: SystemPrompt }, { default: Tools, defineTool }, { createScope }, { ToolStep }] = await Promise.all([
    load('@deepseek-ai/cordis'), load('@deepseek-ai/dsh-session-data-persisted'), load('@deepseek-ai/dsh-session-projection'), load('@deepseek-ai/dsh-system-prompt'), load('@deepseek-ai/dsh-tools'),
    import(pathToFileURL(requireTools.resolve('@deepseek-ai/dsh-scope')).href),
    load('@deepseek-ai/dsh-tools/pipeline'),
  ])
  const ctx = new Context()
  t.after(() => ctx.fiber.dispose())
  const events = []
  const agent = { session: { id: sessionId, header: {}, append(type, data) { events.push({ type, data }); return { seq: events.length } } } }
  await ctx.plugin(PersistedSessionDataService)
  await ctx.plugin(SessionProjectionRegistry)
  await ctx.plugin(SystemPrompt)
  await ctx.plugin(Tools)
  ctx.provide('fs', {})
  ctx.provide('sandboxPolicy', {})
  ctx.provide('workingDirectory', { async ensure(owner) { assert.equal(owner, agent); return '/work/harness/workspace' } })
  await ctx.plugin({ inject: ['tools'], apply(inner) { agent.ctx = createScope(inner, agent).ctx } })
  return { ctx, agent, defineTool, ToolStep }
}

const dshRoot = process.env.PTC_TEST_DSH_ROOT
const imageId = process.env.PTC_TEST_IMAGE_ID

test('受控 PTC 通过官方 Agent 执行器派发一次并对照真实根和子结果', { skip: !dshRoot || !imageId, timeout: 35_000 }, async t => {
  const f = await authorizeFixture(t, imageId)
  const { ctx, agent, defineTool, ToolStep } = await nativeServices(t, dshRoot, f.binding.sessionId)
  const args = { code: program, description: '返回合成算术结果' }
  const handle = await installSdkPtcRuntime(agent.ctx, f.connection, f.binding, bindPtcRootRegistry,
    exec => exec.agent === agent && exec.callId === 'arithmetic' && digest(exec.arguments) === digest(args), f.lifetime)
  t.after(() => handle.dispose())
  handle.registry.mountRoot()
  const client = createControlClient(f.runtimeBinding)
  t.after(() => client.dispose())
  const childValues = [], approved = []
  agent.ctx.tools.register(defineTool({ name: 'double', description: '合成双倍数值', parameters: { n: { type: 'number', required: true } },
    output: { schema: { type: 'number' }, render: (_args, value) => [{ type: 'text', text: String(value) }] },
    async execute({ n }, exec) {
      const root = handle.parent(exec)
      assert.equal(root?.callId, 'arithmetic')
      assert.equal(handle.parent({ ...exec, rootCallId: 'other-fixture' }), undefined)
      childValues.push(n * 2)
      return n * 2
    },
  }))
  t.after(installDispatchControl(ctx, { binding: f.runtimeBinding, currentClient: () => client, inspect: async () => {},
    subject: () => ({ subject: 'test-machine', scope: f.binding.bindingDigest, restrictionVersion: 0, expiresAt: f.expiresAt }), ptcRoot: handle.control }))
  t.after(ctx.on('tools/result', (exec, result) => {
    if (exec.name === 'run_code') approved.push({ result, approved: handle.approvedResult(exec), detached: handle.approvedResult({ ...exec }) })
  }))
  const toolStep = ToolStep.capture(ctx.tools, agent)
  const dispatch = () => ctx.tools.execute({ agent, toolStep, signal: f.lifetime, log: { turn: 1, step: 1 },
    calls: [{ type: 'tool-call', id: 'arithmetic', name: 'run_code', arguments: JSON.stringify(args) }] })
  const batch = await dispatch()
  const result = batch.results[0].result
  assert.equal(result.isError, false, JSON.stringify(result))
  assert.equal(result.value.result, 42)
  assert.deepEqual(childValues, [42])
  assert.equal(f.permits.length, 1)
  assert.deepEqual(approved, [{ result, approved: { value: result.value, content: result.content }, detached: undefined }])
  assert.equal((await dispatch()).results[0].result.isError, true)
  assert.equal(approved.at(-1).approved, undefined)
  assert.equal(f.permits.length, 1)
  await f.channel.waitForPtcWorkers()
})
