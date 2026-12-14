import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import test from 'node:test'
import { pathToFileURL } from 'node:url'

const dshRoot = process.env.PTC_TEST_DSH_ROOT

function loadDsh() {
  const requireDsh = createRequire(join(dshRoot, 'apps/cli/package.json'))
  const requireTools = createRequire(requireDsh.resolve('@deepseek-ai/dsh-tools'))
  const load = name => import(pathToFileURL(requireDsh.resolve(name)).href)
  return Promise.all([
    load('@deepseek-ai/cordis'), load('@deepseek-ai/dsh-session-data-persisted'), load('@deepseek-ai/dsh-session-projection'), load('@deepseek-ai/dsh-system-prompt'), load('@deepseek-ai/dsh-tools'),
    import(pathToFileURL(requireTools.resolve('@deepseek-ai/dsh-scope')).href),
    load('@deepseek-ai/dsh-tool-registry-ptc'), load('@deepseek-ai/dsh-tools/pipeline'),
    import('../../../packages/runtime/hep-business-control-client/src/dsh-adapter.ts'),
    import('../../../packages/runtime/hep-business-control-client/src/core.ts'), import('../../../packages/runtime/hep-business-control-client/contracts/binding.ts'),
  ])
}

async function fixture(t) {
  const [{ Context }, { default: PersistedSessionDataService }, { default: SessionProjectionRegistry }, { default: SystemPrompt }, { default: Tools, defineTool }, { createScope }, native, { ToolExecutionPipeline, ToolStep }, adapter, core, contracts] = await loadDsh()
  const ctx = new Context()
  t.after(async () => { await ctx.fiber.dispose() })
  await ctx.plugin(PersistedSessionDataService)
  await ctx.plugin(SessionProjectionRegistry)
  await ctx.plugin(SystemPrompt)
  await ctx.plugin(Tools)
  const signal = AbortSignal.timeout(10_000)
  const events = [], executed = [], permits = []
  const childValues = [], childChecks = []
  const agent = { session: { id: 'fixture-session', header: {}, append(type, data) { events.push({ type, data }); return { seq: events.length } } } }
  ctx.provide('workingDirectory', { async ensure(owner) { assert.equal(owner, agent); return '/tmp' } })
  const pipeline = new ToolExecutionPipeline(ctx, { get: name => registry.bindings(agent).find(tool => tool.name === name) })
  const childCode = 'return await tools.fixture_child({ n: 21 })'
  let rootToken, rootId
  const probeChild = fields => pipeline.prepare({ callId: 'fixture-child-action', name: 'fixture_child', arguments: { n: 21 },
    signal, agent, toolStep, parent: { token: rootToken, host: undefined }, rootCallId: rootId, ...fields })
  ctx.provide('ptcRuntime', { language: 'typescript', programFormat: 'function-body', retainsState: false,
    resolve(request) { return { ...request, timeoutMs: 60_000 } },
    async run({ program, bindings }) {
      executed.push(program)
      if (program !== childCode) return { output: [{ type: 'text', text: '42' }] }
      for (const mismatch of [{ parent: { token: Symbol('foreign'), host: undefined } }, { rootCallId: 'unrelated' }, { toolStep: otherToolSet }, { agent: { ...agent } }]) {
        const wrong = await probeChild(mismatch)
        assert.equal(wrong.kind, 'post-result')
        assert.equal(wrong.result.isError, true)
      }
      try {
        const value = await bindings[0].functions.fixture_child({ n: 21 })
        return { output: [{ type: 'text', text: String(value) }] }
      } catch {
        return { error: { kind: 'program', message: '子工具未获许可' }, output: [] }
      }
    }, async release() {} })

  const admitted = new Map()
  let nativeRoot, registry, toolStep
  await ctx.plugin({ inject: ['tools', 'systemPrompt', 'ptcRuntime', 'workingDirectory'], apply(inner) {
    const scope = createScope(inner, agent)
    agent.ctx = scope.ctx
    registry = new native.PtcToolRegistry(scope.ctx, { name: 'run_code' })
    nativeRoot = adapter.bindPtcRootRegistry(registry, exec =>
      exec.agent === agent && exec.toolStep === toolStep && admitted.get(exec.callId) === contracts.digest(exec.arguments), signal)
    registry.mountRoot()
    scope.ctx.tools.register(defineTool({ name: 'fixture_child', description: '合成双倍数值', parameters: { n: { type: 'number', required: true } },
      output: { schema: { type: 'number' }, render: (_args, value) => [{ type: 'text', text: String(value) }] },
      async execute({ n }) { childValues.push(n); return n * 2 } }))
  } })
  toolStep = ToolStep.capture(ctx.tools, agent)
  const otherToolSet = ToolStep.capture(ctx.tools, agent)
  const binding = contracts.managedBinding({ workspaceId: 'fixture', instanceId: 'fixture', agentId: 'fixture', runtimeGeneration: 'fixture',
    sourceDigest: 'sha256:' + 'a'.repeat(64) }, 'fixture', {}, true)
  const client = core.createControlClient(binding)
  t.after(() => client.dispose())
  let delayed
  const off = adapter.installDispatchControl(ctx, { binding, currentClient: () => client, async inspect(exec) {
    if (exec.name !== 'fixture_child') return
    childChecks.push(exec.rootCallId)
    assert.equal(exec.parent?.token, rootToken)
    assert.equal(exec.toolStep, toolStep)
    if (exec.rootCallId === 'child-denied') throw new Error('子工具未获许可')
  },
    subject: () => ({ subject: 'fixture-machine', scope: binding.bindingDigest, restrictionVersion: 0, expiresAt: Date.now() + 5000 }),
    ptcRoot: { witness: nativeRoot.witness, async authorize(exec, dispatch) {
      permits.push(exec.callId)
      rootToken = exec.token
      rootId = exec.callId
      assert.equal(nativeRoot.witness({ ...exec, token: Symbol('other') }), undefined)
      assert.equal(nativeRoot.witness({ ...exec, parent: exec.token }), undefined)
      assert.equal(nativeRoot.witness({ ...exec, toolStep: {} }), undefined)
      if (exec.callId === 'without-claim') { delayed = dispatch; return { value: '替换结果' } }
      if (exec.callId === 'revoked') admitted.delete(exec.callId)
      const result = await dispatch(signal)
      return exec.callId === 'substituted' ? { ...result } : result
    } },
  })
  t.after(off)
  const run = (block, options = {}) => ctx.tools.execute({ calls: [block], agent, toolStep, signal, log: { turn: 1, step: 1 }, ...options })
  return { admitted, agent, childChecks, childCode, childValues, events, executed, permits, probeChild, run,
    digest: contracts.digest, runDelayed: () => delayed(signal) }
}

test('R02 核对原生 PTC 根调用、实际子调用和当前 Cordis 作用域', { skip: dshRoot === undefined }, async t => {
  const { admitted, agent, childChecks, childCode, childValues, events, executed, permits, probeChild, run, digest, runDelayed } = await fixture(t)
  const args = { description: '返回本地合成数值', code: 'return 42' }
  const call = (id, value = args) => ({ id, name: 'run_code', type: 'tool-call', arguments: JSON.stringify(value) })
  for (const id of ['fresh', 'wrong-scope', 'changed', 'revoked', 'without-claim', 'substituted']) admitted.set(id, digest(args))
  const nestedArgs = { ...args, code: childCode }
  for (const id of ['child-approved', 'child-denied']) admitted.set(id, digest(nestedArgs))

  const result = await run(call('fresh'))
  assert.equal(result.results[0].result.isError, false, JSON.stringify(result))
  assert.deepEqual(result.results[0].result.value.logs, ['42'])
  assert.equal((await run(call('fresh'))).results[0].result.isError, true)
  const other = { ...agent }
  await assert.rejects(run(call('wrong-scope'), { agent: other }), { code: 'TOOL_REGISTRY_UNAVAILABLE' })
  assert.equal((await run(call('changed', { ...args, code: 'return 0' }))).results[0].result.isError, true)
  assert.equal((await run(call('revoked'))).results[0].result.isError, true)
  assert.equal((await run(call('without-claim'))).results[0].result.isError, true)
  assert.throws(runDelayed, /control_already_dispatched/)
  assert.equal((await run(call('substituted'))).results[0].result.isError, true)
  assert.equal((await run(call('escalation', { ...args, sandbox_permissions: 'danger-full-access' }))).results[0].result.isError, true)
  assert.equal((await run(call('no-model-step'), { log: undefined, toolStep: undefined })).results[0].result.isError, true)
  const approved = await run(call('child-approved', nestedArgs))
  assert.deepEqual(approved.results[0].result.value?.logs, ['42'], JSON.stringify(approved))
  assert.equal((await run(call('child-denied', nestedArgs))).results[0].result.isError, true)
  const finished = await probeChild({})
  assert.equal(finished.kind, 'post-result')
  assert.equal(finished.result.isError, true)
  assert.deepEqual(childChecks, ['child-approved', 'child-denied'])
  assert.deepEqual(childValues, [21])
  assert.deepEqual(executed, ['return 42', 'return 42', childCode, childCode])
  assert.deepEqual(permits, ['fresh', 'revoked', 'without-claim', 'substituted', 'child-approved', 'child-denied'])
  assert.equal(events.filter(event => event.type === 'tool/result' && !event.data.message.isError).length, 2)
})
