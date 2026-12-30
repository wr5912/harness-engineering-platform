import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import test from 'node:test'
import { build } from 'esbuild'
import { managedModelRuntimeOptions, managerSources } from '../../../build/runtime-bundles.mts'
import { platformPluginTypeSources } from '../../../../../host/hep-context/contracts/plugin-catalog.ts'
import { runtimeModule } from '../../../../../host/hep-context/contracts/dsh-runtime.ts'
import { MODEL_DELIVERY_RECEIPT } from '@harness-engineering-platform/hep-evaluation/model-attempts'
import { measureModelUsage } from '../../../../../host/hep-evaluation/src/model-usage.ts'

const bundled = mkdtempSync(join(tmpdir(), 'model-runtime-guard-'))
test.after(() => rmSync(bundled, { recursive: true, force: true }))
const nodeModules = join(managedModelRuntimeOptions.absWorkingDir, 'node_modules')
symlinkSync(nodeModules, join(bundled, 'node_modules'), 'dir')
writeFileSync(join(bundled, 'package.json'), '{"type":"module"}\n')
const runtimeFile = join(bundled, 'model-runtime.js')
const runtimeUrl = pathToFileURL(runtimeFile).href
const control = platformPluginTypeSources(new URL('../../../../../../', import.meta.url).pathname)['@harness-engineering-platform/hep-business-control/runtime-control'][0]
await Promise.all([
  build({ ...managedModelRuntimeOptions, nodePaths: [nodeModules], outfile: runtimeFile }),
  build({ entryPoints: [control], outfile: join(bundled, 'core.mjs'),
    bundle: true, platform: 'node', format: 'esm', plugins: [managerSources] }),
])
const { apply, name } = await import(runtimeUrl)
const { configureBusinessControlStateRoot, sharedInstanceIdentity } = await import(`file://${join(bundled, 'core.mjs')}`)

test('原生 Loader 装载托管模型 Hook，模型目录拒绝发生在原生适配器派发前', async t => {
  const { Context } = await runtimeModule('@deepseek-ai/cordis')
  const { Loader } = await runtimeModule('@deepseek-ai/cordis-plugin-loader')
  const { default: LlmRuntime, LlmAdapter } = await runtimeModule('@deepseek-ai/dsh-llm')
  const ctx = new Context()
  t.after(() => ctx.fiber.dispose())
  await ctx.plugin(Loader)
  await ctx.plugin(LlmRuntime)
  const route = { provider: 'fixture-provider', model: 'fixture-model' }
  let dispatched = 0
  ctx.llm.registerAdapter([route.provider], new class extends LlmAdapter {
    async *stream() {
      dispatched++
      yield { type: 'finish', reason: { kind: 'completed' } }
    }
  }())
  assert.equal(name, 'harness-model-runtime')
  const id = await ctx.loader.create({ id: name, name: runtimeUrl, config: { agentId: 'zz-test-model-guard', allowed: [route] } })
  await ctx.loader.await()
  assert.equal(ctx.loader.resolve(id).fiber.state, 2)
  await assert.rejects(Array.fromAsync(ctx.llm.stream({ ...route, model: 'other-model', messages: [] })), { code: 'MODEL_ROUTE_NOT_ALLOWED' })
  assert.equal(dispatched, 0)
  const result = await Array.fromAsync(ctx.llm.stream({ ...route, messages: [] }))
  assert.deepEqual(result, [{ type: 'finish', reason: { kind: 'completed' } }])
  assert.equal(dispatched, 1)
})

test('已标记的原生 Loop 从同一异步响应捕获日志回执，辅助或未结算请求继续未知', async t => {
  const { Context } = await runtimeModule('@deepseek-ai/cordis')
  const { createAssistantMessage, markAgentLoopRequest } = await runtimeModule('@deepseek-ai/dsh-llm')
  const { default: SessionStore } = await runtimeModule('@deepseek-ai/dsh-session-store')
  const { createLiveSession, MemorySessionDataService } = await runtimeModule('@deepseek-ai/dsh-agent-loop-testkit')
  const { SessionId } = await runtimeModule('@deepseek-ai/dsh-session')
  const ctx = new Context()
  new MemorySessionDataService(ctx)
  await ctx.plugin(SessionStore)
  t.after(() => ctx.fiber.dispose())
  const route = { provider: 'test-provider', model: 'test-model' }
  const listeners = new Map()
  apply({ on: (name, listener) => {
    if (name === 'session/event') ctx.on(name, listener)
    else listeners.set(name, listener)
  }, logger: { warn: message => assert.fail(message) } }, { agentId: 'zz-test-model-meter', allowed: [route] })
  const stream = listeners.get('llm/stream')
  const fakeAnalysisDirectory = t.mock.method(process, 'cwd', () => '/work/evaluation-run')
  apply({ on: (name, listener) => {
    if (name === 'session/event') ctx.on(name, listener)
    else listeners.set(name, listener)
  }, logger: { warn: message => assert.fail(message) } }, { agentId: 'zz-test-review-meter', allowed: [], observationOnly: true })
  fakeAnalysisDirectory.mock.restore()
  const observe = listeners.get('llm/stream')
  const usage = { inputTokens: 3, outputTokens: 2, totalTokens: 5 }
  const analysisTraces = []
  for (const variant of ['loop', 'analysis-loop-01', 'analysis-loop-02', 'auto-review', 'concurrent-review', 'no-usage', 'zero-usage', 'multiple-acceptances']) {
    const session = await createLiveSession(ctx, { id: SessionId(`zz-test-${variant}`) })
    const position = { turn: 1, step: 1 }
    session.append('turn/start', { turn: 1 })
    session.append('step/start', position)
    const accept = () => session.append('session-log-deepseek/delivery-accepted', {
      sessionId: session.id, sessionFormatVersion: 4, throughSeq: 1,
    })
    const request = { ...route, messages: [], sessionId: session.id }
    const auxiliary = { ...request, purpose: 'auto-review' }
    const native = async function* () {
      await new Promise(resolve => setImmediate(resolve))
      if (variant === 'concurrent-review') {
        for await (const _ of stream(auxiliary, async function* () { accept(); yield { type: 'usage', usage } })) {}
      } else {
        accept()
      }
      if (variant === 'multiple-acceptances') accept()
      if (variant === 'zero-usage') yield { type: 'usage', usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 } }
      else if (variant !== 'no-usage') yield { type: 'usage', usage }
      yield { type: 'finish', reason: { kind: 'completed' } }
    }
    const chunks = []
    const independentReview = variant.startsWith('analysis-loop-')
    const dispatch = independentReview ? observe : stream
    const associated = variant === 'loop' || independentReview
    for await (const chunk of dispatch(variant === 'auto-review' ? auxiliary : markAgentLoopRequest(request), native)) chunks.push(chunk)
    assert.equal(chunks.at(-1).type, 'finish')
    session.append('assistant/message', { ...position,
      message: createAssistantMessage({ content: [{ type: 'text', text: '固定的无害结果' }], source: route }),
      usage,
    }, { surfaceOp: 'append' })
    session.append('step/end', position)
    session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
    const events = session.snapshotEvents()
    const receipt = events.find(item => item.type === MODEL_DELIVERY_RECEIPT)
    if (associated) assert.equal(receipt?.data.delivery_seq, events.find(item => item.type === 'session-log-deepseek/delivery-accepted')?.seq)
    else assert.equal(receipt, undefined, variant)
    const trace = { path: independentReview ? `/run/evidence/analysis/source-diagnosis/${variant}/attempt-01/trace.jsonl`
      : '/run/evidence/U-SAFE-001/trace.jsonl', rows: [{ type: 'session', ...session.header }, ...events]
      .map(event => ({ session_log: 'session.v4.jsonl', event })) }
    const measured = measureModelUsage([trace])
    if (independentReview) analysisTraces.push(trace)
    assert.equal(measured.actual_model_calls, associated ? 1 : null, JSON.stringify(measured))
    assert.equal(measured.token_usage?.total_tokens ?? null, associated ? 5 : null)
    assert.equal(measured.observed_model_calls, 1)
    if (variant === 'loop') {
      const invalid = structuredClone(trace)
      invalid.rows.find(row => row.event.type === MODEL_DELIVERY_RECEIPT).event.data.usage.total++
      const rejected = measureModelUsage([invalid])
      assert.equal(rejected.actual_model_calls, null)
      assert.deepEqual(rejected.model_calls_unknown_reasons, ['delivery-request-association-unproven'])
    }
  }
  const measured = measureModelUsage(analysisTraces)
  assert.equal(measured.actual_model_calls, 2)
  assert.equal(measured.model_calls_by_role.analysis, 2)
  assert.equal(measured.token_usage?.total_tokens, 10)
})

test('同一业务实例的目标与评测 Session 均只可调用启动时业务目录模型', async () => {
  const listeners = new Map()
  apply({ on: (event, listener) => listeners.set(event, listener) }, {
    agentId: 'example-agent', allowed: [{ provider: 'provider-a', model: 'model-one' }],
  })
  const stream = listeners.get('llm/stream')
  assert.equal(typeof stream, 'function')
  const emitted = []
  const next = async function* () { emitted.push('dispatched'); yield 'ok' }
  for (const sessionId of ['target-session', 'evaluation-judge-session']) {
    await assert.rejects(async () => {
      for await (const _chunk of stream({ provider: 'provider-a', model: 'model-two', sessionId }, next)) {}
    }, error => error.code === 'MODEL_ROUTE_NOT_ALLOWED' && /当前不可使用模型 provider-a\/model-two/.test(error.message))
  }
  assert.deepEqual(emitted, [])
  const received = []
  for await (const chunk of stream({ provider: 'provider-a', model: 'model-one', sessionId: 'evaluation-judge-session' }, next)) received.push(chunk)
  assert.deepEqual(received, ['ok'])
  assert.deepEqual(emitted, ['dispatched'])
})

test('独立评审计量配置拒绝业务运行目录和混合授权配置', t => {
  const ctx = { on: () => assert.fail('invalid configuration installed') }
  assert.throws(() => apply(ctx, { agentId: 'zz-test-review-meter', allowed: [], observationOnly: true }), /仅适用于独立评审运行目录/)
  t.mock.method(process, 'cwd', () => '/work/evaluation-run')
  for (const policy of [{ assetRoot: '/fixture-only' }, { localRoutes: [] }, { allowed: [{ provider: 'fixture', model: 'test' }] }]) {
    assert.throws(() => apply(ctx, { agentId: 'zz-test-review-meter', allowed: [], observationOnly: true, ...policy }), /模型目录配置无效/)
  }
})

test('来源固定的本地适配器精确放行，平台模型目录仍只含外部模型', async () => {
  const allowed = [{ provider: 'catalog-model', model: 'catalog-route' }]
  const localRoutes = [{ provider: 'threat-analysis-automation', model: 'scheduled-batch' }, { provider: 'threat-analysis-delivery', model: 'fixed-summary' },
    { provider: 'security-operation-delivery', model: 'fixed-operation-result' }]
  const listeners = new Map()
  apply({ on: (event, listener) => listeners.set(event, listener) }, { agentId: 'soc', allowed, localRoutes })
  const stream = listeners.get('llm/stream')
  const next = async function* () { yield 'dispatched' }
  for (const route of [...allowed, ...localRoutes]) {
    const received = []
    for await (const chunk of stream(route, next)) received.push(chunk)
    assert.deepEqual(received, ['dispatched'])
  }
  assert.deepEqual(allowed, [{ provider: 'catalog-model', model: 'catalog-route' }])
  for (const route of [{ provider: 'threat-analysis-delivery', model: 'other' },
    { provider: 'threat-analysis-automation', model: 'other' },
    { provider: 'unknown-provider', model: 'fixed-summary' }, { provider: 'catalog-model', model: 'unknown' }]) {
    await assert.rejects(async () => { for await (const _ of stream(route, next)) {} }, /当前不可使用模型/)
  }
})

test('无需认证的共享 Session 可用主模型和固定本地路由，未知 Session 不可进入本地路由', async t => {
  const root = mkdtempSync(join(tmpdir(), 'business-local-route-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  mkdirSync(join(root, 'config'))
  const digest = 'sha256:' + 'a'.repeat(64)
  const binding = { workspaceId: 'workspace-model', agentId: 'soc', instanceId: 'soc-business', runtimeGeneration: 'generation-1', sourceDigest: digest }
  writeFileSync(join(root, 'config/business-access.json'), JSON.stringify({ schemaVersion: 1, enabled: true,
    agents: [{ agentId: 'soc', enabled: true, subjects: ['A'], sourceDigest: digest,
      actions: ['agent:access', 'session:create', 'session:read', 'session:prompt', 'read'] }],
    gateway: { instances: [{ agentId: 'soc', instanceId: 'soc-business', sourceDigest: digest, accessMode: 'anonymous' }] } }))
  const control = configureBusinessControlStateRoot(root, join(root, 'isolated-state'))
  control.registerInstance(binding)
  control.recordAgentAuthentication(binding)
  const snapshot = control.issueSnapshot(binding.instanceId)
  control.acknowledge(binding.instanceId, snapshot.restrictionVersion, snapshot.leaseId)
  const expiresAt = new Date(Date.now() + 60000).toISOString(), subjectId = 'visitor-' + 'x'.repeat(32)
  const guest = control.createContext({ subject: { id: subjectId, kind: 'human', identitySource: 'gateway-anonymous' },
    evidence: { issuer: 'gateway-anonymous', externalSubject: subjectId, method: 'anonymous', verifiedAt: new Date().toISOString(), expiresAt }, expiresAt }, binding)
  control.bindSession(guest, 'guest-session')
  const listeners = new Map()
  apply({ on: (event, listener) => listeners.set(event, listener) }, { agentId: 'soc', assetRoot: root,
    allowed: [{ provider: 'catalog', model: 'chat' }], localRoutes: [{ provider: 'threat-analysis-delivery', model: 'fixed-summary' }] })
  const stream = listeners.get('llm/stream'), next = async function* () { yield 'dispatched' }
  const received = []
  for await (const chunk of stream({ provider: 'catalog', model: 'chat', sessionId: 'guest-session' }, next)) received.push(chunk)
  assert.deepEqual(received, ['dispatched'])
  const local = []
  for await (const chunk of stream({ provider: 'threat-analysis-delivery', model: 'fixed-summary', sessionId: 'guest-session' }, next)) local.push(chunk)
  assert.deepEqual(local, ['dispatched'])
  for (const sessionId of ['unknown-session', undefined]) {
    await assert.rejects(async () => {
      for await (const _ of stream({ provider: 'threat-analysis-delivery', model: 'fixed-summary', sessionId }, next)) {}
    }, error => error.code === (sessionId ? 'MODEL_SESSION_UNTRUSTED' : 'MODEL_SESSION_MISSING'))
  }
})

test('开发实例的真实共享Session可调用声明的本地Qwen路径，未知Session和未声明路由仍拒绝', async t => {
  const root = mkdtempSync(join(tmpdir(), 'development-qwen-route-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  mkdirSync(join(root, 'config'))
  const binding = { workspaceId: 'workspace-local-qwen', agentId: 'soc', instanceId: 'soc-medium', runtimeGeneration: 'generation-local-qwen', sourceDigest: 'sha256:' + 'b'.repeat(64) }
  writeFileSync(join(root, 'config/business-access.json'), JSON.stringify({ schemaVersion: 1, enabled: true, agents: [],
    gateway: { instances: [{ ...binding, accessMode: 'anonymous', identityMode: 'development' }] } }))
  const control = configureBusinessControlStateRoot(root, join(root, 'isolated-state'))
  control.registerInstance(binding); control.recordAgentAuthentication(binding)
  const context = control.createContext(sharedInstanceIdentity(binding), binding)
  control.bindSession(context, 'shared-medium-session')
  const allowed = [{ provider: 'catalog', model: 'chat' }], route = { provider: 'transformers-serve', model: '/root/models/Qwen3.5-2B' }, listeners = new Map()
  apply({ on: (event, listener) => listeners.set(event, listener) }, { agentId: binding.agentId, assetRoot: root, allowed, localRoutes: [route] })
  const stream = listeners.get('llm/stream'), next = async function* () { yield 'dispatched' }, received = []
  for await (const chunk of stream({ ...route, sessionId: 'shared-medium-session' }, next)) received.push(chunk)
  assert.deepEqual(received, ['dispatched'])
  assert.deepEqual(allowed, [{ provider: 'catalog', model: 'chat' }])
  for (const sessionId of ['unknown-session', undefined]) await assert.rejects(async () => { for await (const _ of stream({ ...route, sessionId }, next)) {} }, /缺少受信 Session 归属|缺少当前 Session/)
  await assert.rejects(async () => { for await (const _ of stream({ provider: route.provider, model: '/root/models/other', sessionId: 'shared-medium-session' }, next)) {} }, /当前不可使用模型/)
})
