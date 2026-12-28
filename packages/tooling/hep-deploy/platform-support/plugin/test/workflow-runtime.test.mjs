import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import test from 'node:test'
import { compileManagedAsset } from '../../../../../host/hep-engineering/src/asset-compiler.ts'
import { measureModelUsage } from '../../../../../host/hep-evaluation/src/model-usage.ts'

const directory = mkdtempSync(join(tmpdir(), 'workflow-runtime-test-'))
const file = join(directory, 'runtime.mjs')
try {
  const entry = join(directory, 'runtime.ts')
  writeFileSync(entry, "export * from '@harness-platform/workflow-runtime'\n")
  const { artifact } = await compileManagedAsset({
    program: fileURLToPath(new URL('../../../../../../', import.meta.url)),
    candidate: directory, entry, output: file, standardDependencyIssues: () => [],
  })
  writeFileSync(file, artifact)
} catch (error) {
  rmSync(directory, { recursive: true, force: true })
  throw error
}
const { defineWorkflow, registerWorkflowTool, registerCodeOnlyWorkflowAgent, registerHybridWorkflowAgent, runWorkflow, LlmError, attributionHeaders } = await import(`file://${file}`)
const modelRoles = {
  language: { provider: 'qwen', model: 'qwen3.5-2b', reasoning_effort: 'off' },
  decision: { provider: 'kev', model: 'kev-0.8b', reasoning_effort: 'off', checkpoint_sha256: 'a'.repeat(64), state_constructor_sha256: 'b'.repeat(64), calibration_sha256: 'c'.repeat(64) },
}

const require = createRequire(import.meta.url)
const sdkRequire = createRequire(require.resolve('@deepseek-ai/dsh-api-session-controller'))
const sdk = name => import(pathToFileURL(sdkRequire.resolve(name)).href)
const [{ Context }, { ToolRuntime }, { apply: applyNativeToolExecutor }, { SystemPrompt }, { createScope }, { LlmRuntime }] = await Promise.all([
  sdk('@deepseek-ai/cordis'), sdk('@deepseek-ai/dsh-tools'), sdk('@deepseek-ai/dsh-tool-registry-native'), sdk('@deepseek-ai/dsh-system-prompt'), sdk('@deepseek-ai/dsh-scope'), sdk('@deepseek-ai/dsh-llm'),
])
test.after(() => rmSync(directory, { recursive: true, force: true }))
test('生成适配器复用锁定Runtime的真实Provider错误事实和归属头', () => {
  const failure = new LlmError('模型服务返回失败', 'PROVIDER_FAILURE', { status: 503, requestId: 'actual-response-id' })
  assert.equal(failure.failure.status, 503)
  assert.equal(failure.failure.requestId, 'actual-response-id')
  const headers = attributionHeaders()
  assert.ok(headers && typeof headers === 'object' && Object.keys(headers).length > 0)
})

const fixtureContexts = []
test.after(async () => { for (const ctx of fixtureContexts) await ctx.fiber.dispose() })
function fixture(dispatch, llm) {
  const ctx = new Context()
  new SystemPrompt(ctx, SystemPrompt.Config({}))
  new ToolRuntime(ctx); applyNativeToolExecutor(ctx)
  fixtureContexts.push(ctx)
  let tool
  const register = ctx.tools.register.bind(ctx.tools)
  ctx.tools.register = value => { tool = value; return register(value) }
  const get = ctx.tools.get.bind(ctx.tools)
  const definitions = new Map()
  ctx.tools.get = (name, agent) => {
    const registered = get(name, agent)
    if (registered) return registered
    if (!definitions.has(name)) definitions.set(name, {
      name, parameters: { type: 'object' },
      output: { schema: {}, render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }] },
      async execute(args, exec) {
        const receipt = await dispatch({ ...exec, arguments: args })
        return receipt.isError ? receipt : receipt.value
      },
    })
    return definitions.get(name)
  }
  if (llm) ctx.provide('llm', llm)
  const identity = { callId: 'outer', rootCallId: 'outer-root', token: Symbol('native'), agent: { session: { id: 'session-real' } }, signal: new AbortController().signal }
  identity.agent.ctx = createScope(ctx, identity.agent).ctx
  return { ctx, identity, tool: () => tool }
}

test('生成 SDK 将固定组合注册和执行绑定到同一原生调用上下文', async () => {
  const f = fixture(() => assert.fail('固定组合不得回退到普通工具'))
  const versionId = 'b'.repeat(64), implementationDigest = 'c'.repeat(64)
  const name = 'read_sample', inputSchema = { type: 'object' }, calls = []
  f.ctx.tools.register({ name, description: '样例台账', parameters: inputSchema,
    output: { schema: { type: 'object' }, render: () => [] },
    async execute() { assert.fail('不得使用未固定的原工具') } })
  f.ctx.provide('mcpSessionManager', {
    async listGroupTools() {
      return { tools: [{ name, _meta: { 'io.deepseek.dsh/mcp-group-tool': {
        serverId: 'platform-compositions', kind: 'tool', sourceName: name,
      } } }] }
    },
    async callGroupTool(group, version, tool, args, meta) {
      calls.push({ group, version, tool, args, execution: meta.harness.execution })
      return { content: [], structuredContent: { version: { versionId, implementationDigest } } }
    },
  })
  registerWorkflowTool(f.ctx, defineWorkflow({
    id: 'fixed-sample', toolName: 'workflow_sample', description: '读取固定台账', inputSchema,
    fixedCompositions: { [name]: { group_id: 'samples', group_link_version: 2, group_target_digest: 'a'.repeat(64),
      tool_name: name, compositionId: 'sample', versionId, expectedImplementationDigest: implementationDigest, input_schema: inputSchema } },
    run: context => context.callTool(name, { key: 'record' }),
  }))
  const result = await f.tool().execute({}, { ...f.identity, parent_run_id: 'run-sample', case_id: 'U-SAMPLE-001' })
  assert.equal(result.ok, true, JSON.stringify(result))
  assert.equal(calls.length, 1)
  assert.deepEqual(calls[0].args, { key: 'record' })
  assert.deepEqual([calls[0].group, calls[0].version, calls[0].tool], ['samples', 2, name])
  assert.equal(calls[0].execution.parent_run_id, 'run-sample')
  assert.equal(calls[0].execution.case_id, 'U-SAMPLE-001')
  assert.equal(calls[0].execution.session_id, f.identity.agent.session.id)
})

test('真实 LangGraph 执行两步原生子工具，传递参数和身份并保留ESM来源', async () => {
  const calls = [], f = fixture(async input => {
    calls.push(input)
    return { isError: false, value: input.name === 'get_asset' ? { id: 'asset-17' } : { alerts: [{ id: 'alert-9' }] }, content: [] }
  })
  registerWorkflowTool(f.ctx, defineWorkflow({ id: 'asset-alerts', toolName: 'query_asset_alerts', description: '查询', inputSchema: { type: 'object' },
    async run(context) { return runWorkflow(context, [
      { id: 'asset', run: (_values, current) => current.callTool('get_asset', { asset: current.input.asset }) },
      { id: 'alerts', run: (values, current) => current.callTool('list_alerts', { assetId: values.asset.id }) },
    ]) } }))
  const result = await f.tool().execute({ asset: '主机' }, f.identity)
  assert.equal(result.ok, true)
  assert.equal(result.result.alerts.alerts[0].id, 'alert-9')
  assert.deepEqual(calls.map(input => input.arguments), [{ asset: '主机' }, { assetId: 'asset-17' }])
  for (const input of calls) { assert.equal(input.parent.token, f.identity.token); assert.equal(input.rootCallId, 'outer-root'); assert.equal(input.agent, f.identity.agent); assert.equal(input.signal, f.identity.signal) }
  assert.equal(result.graph_execution.complete, true)
  assert.deepEqual(result.graph_execution.model_attempts, [])
  assert.equal(result.graph_execution.esm_sha256, createHash('sha256').update(readFileSync(file)).digest('hex'))
  assert.equal(f.tool().output.presentationMeta({}, result).graph_execution.execution_id, result.graph_execution.execution_id)
})
test('上游失败或取消停止后继节点，失败回执仍保留图证据', async () => {
  let calls = 0
  const f = fixture(async () => { calls++; return { isError: true, error: { code: 'BUSINESS_FAILED' }, content: [] } })
  registerWorkflowTool(f.ctx, defineWorkflow({ id: 'fail', toolName: 'fail', description: '失败', inputSchema: { type: 'object' },
    run: context => runWorkflow(context, [{ id: 'first', run: (_v, c) => c.callTool('first', {}) }, { id: 'second', run: (_v, c) => c.callTool('second', {}) }]) }))
  const value = await f.tool().execute({}, f.identity)
  assert.equal(value.ok, false); assert.equal(calls, 1)
  assert.equal(value.graph_execution.status, 'failed')
  assert.equal(value.graph_execution.trace[0].result.error.code, 'BUSINESS_FAILED')
  const aborted = new AbortController(); aborted.abort()
  assert.equal((await f.tool().execute({}, { ...f.identity, signal: aborted.signal })).graph_execution.status, 'cancelled')
  assert.equal(calls, 1)
})
test('图内模型请求保留同一次attempt及真实usage，不能隐藏在工具内', async () => {
  let preparations = 0
  const f = fixture(async () => assert.fail('没有工具调用'), { async prepareCall(config) {
    preparations++; return { config, async *stream() { yield { type: 'text-delta', text: '实际模型结果' }; yield { type: 'usage', usage: { inputTokens: 9, outputTokens: 2, totalTokens: 11 } }; yield { type: 'finish', reason: { kind: 'stop' } } } }
  } })
  registerWorkflowTool(f.ctx, defineWorkflow({ id: 'infer', toolName: 'infer', description: '推理', inputSchema: { type: 'object' },
    run: context => context.infer({ provider: 'provider-real', model: 'model-real' }, { messages: [{ role: 'user', content: [] }] }) }))
  const value = await f.tool().execute({}, f.identity)
  assert.equal(preparations, 1); assert.equal(value.ok, true)
  const attempts = value.graph_execution.model_attempts
  assert.deepEqual(attempts.map(item => item.status), ['preparing', 'started', 'completed'])
  assert.equal(new Set(attempts.map(item => item.attempt_id)).size, 1)
  assert.equal(attempts.at(-1).usage.totalTokens, 11)
  assert.equal(attempts.at(-1).session_id, 'session-real')
})

function nativeFixture(t, llm) {
  const ctx = new Context()
  new SystemPrompt(ctx, SystemPrompt.Config({}))
  new ToolRuntime(ctx); applyNativeToolExecutor(ctx)
  const agent = { id: 'workflow-agent', session: { id: 'workflow-session' } }
  const scope = createScope(ctx, agent)
  agent.ctx = scope.ctx
  t.after(async () => { await scope.dispose(); await ctx.fiber.dispose() })
  let call = 0
  const registration = {
    tools: ctx.tools, llm, events: ctx.events, logger: ctx.logger,
    get: ctx.get.bind(ctx),
    waterfall: ctx.waterfall.bind(ctx),
  }
  return { ctx, registration, agent,
    execute: async name => (await ctx.tools.execute({ calls: [{ id: `native-workflow-${++call}`, name, arguments: '{}' }], agent, signal: new AbortController().signal })).results[0].result,
    register(name, execute) { ctx.tools.register({ name, description: '真实原生边界测试', parameters: { type: 'object' },
      output: { schema: { type: 'object', additionalProperties: true }, render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }] }, execute }) },
  }
}

test('真实Cordis仅注入tools可执行确定性图，infer才要求llm且纯代码限制优先', async t => {
  const f = nativeFixture(t)
  await f.ctx.plugin(LlmRuntime)
  f.register('tools_only_child', args => ({ quantity: args.quantity }))
  let registration, forbidden
  await f.ctx.plugin({ name: 'workflow-tools-only', inject: ['tools'], apply(ctx) {
    registration = ctx
    registerWorkflowTool(ctx, defineWorkflow({ id: 'tools-only', toolName: 'tools_only_graph', description: '零模型图', inputSchema: { type: 'object' },
      async run(context) {
        const value = await context.callTool('tools_only_child', { quantity: 12 })
        return { route: value.quantity >= 10 ? 'bulk' : 'regular' }
      } }))
    registerWorkflowTool(ctx, defineWorkflow({ id: 'tools-only-infer', toolName: 'tools_only_infer', description: '缺少模型注入', inputSchema: { type: 'object' },
      run: context => context.infer({ provider: 'not-dispatched', model: 'not-dispatched' }, { messages: [] }) }))
    registerWorkflowTool(ctx, defineWorkflow({ id: 'tools-only-forbidden', toolName: 'tools_only_forbidden', description: '纯代码限制', inputSchema: { type: 'object' },
      async run(context) {
        try { return await context.infer({}, { messages: [] }) } catch (error) { forbidden = error.message; throw error }
      } }), { executionMode: 'code-only' })
  } })
  assert.throws(() => registration.llm, /cannot get property "llm" without inject/)
  const result = await f.execute('tools_only_graph')
  assert.equal(result.isError, false, JSON.stringify(result)); assert.equal(result.value.ok, true)
  assert.deepEqual(result.value.result, { route: 'bulk' })
  assert.equal(result.value.graph_execution.trace[0].node, 'tools_only_child')
  assert.deepEqual(result.value.graph_execution.model_attempts, [])
  const missing = (await f.execute('tools_only_infer')).value
  assert.equal(missing.ok, false); assert.equal(missing.error_code, 'WORKFLOW_MODEL_UNAVAILABLE')
  assert.match(missing.error, /使用 infer 的插件需要声明 llm 注入/)
  assert.equal(missing.graph_execution.status, 'failed'); assert.deepEqual(missing.graph_execution.model_attempts, [])
  const rejected = (await f.execute('tools_only_forbidden')).value
  assert.equal(rejected.ok, false); assert.equal(forbidden, '纯代码工作流禁止模型调用')
  assert.deepEqual(rejected.graph_execution.model_attempts, [])
})

test('真实ToolRuntime拒绝业务undefined；工作流返回明确失败并保留两次原生子调用图回执', async t => {
  const f = nativeFixture(t), calls = []
  const invalidResult = { steps: [{ operation: 'get_asset', detail: undefined }] }
  f.register('invalid_direct', () => invalidResult)
  const rejected = await f.execute('invalid_direct')
  assert.equal(rejected.isError, true)
  assert.equal(rejected.error.info?.code, 'INVALID_TOOL_OUTPUT', JSON.stringify(rejected))
  assert.match(rejected.error.message, /value is not lossless JSON/)
  for (const name of ['get_asset', 'list_alerts']) f.register(name, (_args, exec) => {
    calls.push({ name, parent: exec.parent?.token, root: exec.rootCallId }); return { status: 200, json: { code: 200 } }
  })
  registerWorkflowTool(f.registration, defineWorkflow({ id: 'invalid-result', toolName: 'invalid_workflow', description: '校验业务输出', inputSchema: { type: 'object' },
    async run(context) {
      await context.callTool('get_asset', {})
      await context.callTool('list_alerts', {})
      return invalidResult
    } }))
  const result = await f.execute('invalid_workflow')
  assert.equal(result.isError, false, JSON.stringify(result))
  assert.equal(result.value.ok, false)
  assert.equal(result.value.error_code, 'WORKFLOW_INVALID_RESULT')
  assert.equal(Object.hasOwn(result.value, 'result'), false, '不能静默删除undefined后把原业务值作为成功结果')
  assert.equal(result.value.graph_execution.status, 'failed')
  assert.equal(result.value.graph_execution.complete, true)
  assert.equal(result.value.graph_execution.session_id, 'workflow-session')
  assert.equal(result.value.graph_execution.tool_call_id, 'native-workflow-2')
  assert.deepEqual(result.value.graph_execution.trace.map(row => row.node), ['get_asset', 'list_alerts'])
  assert.deepEqual(result.value.graph_execution.model_attempts, [])
  assert.equal(result.meta.graph_execution.execution_id, result.value.graph_execution.execution_id)
  assert.equal(calls.length, 2)
  for (const call of calls) { assert.ok(call.parent); assert.equal(call.root, 'native-workflow-2') }
})

test('真实ToolRuntime保留合法结果与原生失败，非JSON业务值不能经字符串化伪装成功', async t => {
  const f = nativeFixture(t)
  f.register('native_failed', () => { throw new Error('受控子工具失败') })
  registerWorkflowTool(f.registration, defineWorkflow({ id: 'child-failed', toolName: 'child_failed_workflow', description: '失败图', inputSchema: { type: 'object' },
    run: context => context.callTool('native_failed', {}) }))
  const failed = await f.execute('child_failed_workflow')
  assert.equal(failed.isError, false, JSON.stringify(failed))
  assert.equal(failed.value.ok, false)
  assert.equal(failed.value.graph_execution.trace[0].status, 'failed')
  assert.equal(failed.value.graph_execution.trace[0].result.error.message, '受控子工具失败')
  const cycle = {}; cycle.self = cycle
  for (const [index, value] of [undefined, { detail: undefined }, [undefined], NaN, Infinity, -0, 1n, new Date(0), cycle].entries()) {
    const name = `invalid_value_${index}`
    registerWorkflowTool(f.registration, defineWorkflow({ id: name, toolName: name, description: '无损校验', inputSchema: { type: 'object' }, async run() { return value } }))
    const result = await f.execute(name)
    assert.equal(result.isError, false, JSON.stringify(result))
    assert.equal(result.value.error_code, 'WORKFLOW_INVALID_RESULT')
    assert.equal(result.value.graph_execution.status, 'failed')
  }
  registerWorkflowTool(f.registration, defineWorkflow({ id: 'valid', toolName: 'valid_workflow', description: '合法图', inputSchema: { type: 'object' },
    async run() { return { detail: null, steps: [], total: 0 } } }))
  const success = await f.execute('valid_workflow')
  assert.equal(success.isError, false, JSON.stringify(success))
  assert.equal(success.value.ok, true)
  assert.deepEqual(success.value.result, { detail: null, steps: [], total: 0 })
})

test('真实ToolRuntime接收图内默认路由的attempt，未指定的观察字段不制造undefined输出', async t => {
  const f = nativeFixture(t, { async prepareCall() { return { config: { provider: 'actual-provider', model: 'actual-model' },
    async *stream() { yield { type: 'text-delta', text: '实际结果' }; yield { type: 'usage', usage: { inputTokens: 4, outputTokens: 2, totalTokens: 6 } }; yield { type: 'finish', reason: { kind: 'stop' } } },
  } } })
  registerWorkflowTool(f.registration, defineWorkflow({ id: 'observed-default', toolName: 'observed_default', description: '原生模型观察', inputSchema: { type: 'object' },
    run: context => context.infer({}, { messages: [] }) }))
  const result = await f.execute('observed_default')
  assert.equal(result.isError, false, JSON.stringify(result))
  assert.equal(result.value.ok, true)
  const attempts = result.value.graph_execution.model_attempts
  assert.deepEqual(attempts.map(row => row.status), ['preparing', 'started', 'completed'])
  assert.equal(Object.hasOwn(attempts[0], 'provider'), false)
  assert.equal(attempts.at(-1).provider, 'actual-provider')
  assert.equal(attempts.at(-1).usage.totalTokens, 6)
})

test('真实ToolRuntime中图模型派发前中间件失败保留原始attempt且不能结算成一次远程调用', async t => {
  const f = nativeFixture(t, { async prepareCall() { return { config: { provider: 'actual-provider', model: 'actual-model' },
    async *stream() { throw new Error('Provider派发前的中间件失败') },
  } } })
  registerWorkflowTool(f.registration, defineWorkflow({ id: 'pre-dispatch-error', toolName: 'pre_dispatch_error', description: '派发前失败', inputSchema: { type: 'object' },
    run: context => context.infer({}, { messages: [] }) }))
  const result = await f.execute('pre_dispatch_error')
  assert.equal(result.isError, false, JSON.stringify(result))
  assert.equal(result.value.ok, false)
  const attempts = result.value.graph_execution.model_attempts
  assert.deepEqual(attempts.map(row => row.status), ['preparing', 'started', 'failed'])
  const measured = measureModelUsage([], { attempts, requireSessionTrace: false })
  assert.equal(measured.actual_model_calls, null)
  assert.equal(measured.observed_model_calls, 0)
  assert.ok(measured.model_calls_unknown_reasons.includes('graph-attempt-invocation-unproven'))
})

test('原生LLM错误终态保留结构化失败并将已返回用量结算为failed', async t => {
  const f = nativeFixture(t)
  await f.ctx.plugin(LlmRuntime)
  f.registration.llm = f.ctx.llm
  const card = { provider: 'qwen', id: 'qwen3.5-2b', name: '本地测试模型', reasoning: { efforts: [{ id: 'off', name: '关闭' }] } }
  let responseReceived = true
  f.ctx.llm.registerAdapter(['qwen'], {
    providerInfo: provider => ({ id: provider, name: '本地测试适配器' }), providerRetryPolicy: () => undefined, imageRequestPricing: () => undefined,
    async listModels() { return [card] }, async resolveModel() { return card },
    async prepareCall() { return { model: card, async *stream() {
      if (responseReceived) {
        yield { type: 'usage', usage: { inputTokens: 9, outputTokens: 2, totalTokens: 11 } }
        throw new LlmError('QWEN_HTTP_503', 'QWEN_HTTP_503', { status: 503, requestId: 'provider-failed-request', providerRetryAfterMs: 250, cause: new Error('私有Provider诊断') })
      }
      throw new TypeError('fetch failed')
    } } },
  })
  registerWorkflowTool(f.registration, defineWorkflow({ id: 'native-error-finish', toolName: 'native_error_finish', description: '原生失败终态', inputSchema: { type: 'object' },
    run: context => context.infer({ ...modelRoles.language, reasoningEffort: 'off' }, { messages: [] }) }), { executionMode: 'hybrid', modelRoles })
  const result = await f.execute('native_error_finish')
  assert.equal(result.isError, false, JSON.stringify(result))
  assert.equal(result.value.ok, false)
  assert.deepEqual(result.value.graph_execution.failure, { message: 'QWEN_HTTP_503', code: 'QWEN_HTTP_503', status: 503, requestId: 'provider-failed-request' })
  assert.equal(JSON.stringify(result).includes('私有Provider诊断'), false)
  const attempts = result.value.graph_execution.model_attempts
  assert.deepEqual(attempts.map(row => row.status), ['preparing', 'started', 'failed'])
  assert.deepEqual(attempts.at(-1).usage, { inputTokens: 9, outputTokens: 2, totalTokens: 11 })
  assert.equal(attempts.at(-1).model_invocation, true)
  assert.equal(new Set(attempts.map(row => row.attempt_id)).size, 1)
  const measured = measureModelUsage([], { attempts, requireSessionTrace: false })
  assert.equal(measured.actual_model_calls, 1)
  assert.equal(measured.failed_model_calls, 1)
  assert.equal(measured.token_usage, null, '失败前的用量快照不能证明供应商最终完整结算')
  assert.equal(measured.observed_token_usage.total_tokens, 11)

  responseReceived = false
  const unknown = (await f.execute('native_error_finish')).value
  assert.equal(unknown.ok, false)
  assert.deepEqual(unknown.graph_execution.failure, { message: 'fetch failed', code: 'UNKNOWN' })
  const uncertain = unknown.graph_execution.model_attempts
  assert.deepEqual(uncertain.map(row => row.status), ['preparing', 'started', 'failed'])
  assert.equal(Object.hasOwn(uncertain.at(-1), 'model_invocation'), false)
  assert.equal(Object.hasOwn(uncertain.at(-1), 'usage'), false)
  const unmeasured = measureModelUsage([], { attempts: uncertain, requireSessionTrace: false })
  assert.equal(unmeasured.actual_model_calls, null)
  assert.equal(unmeasured.observed_model_calls, 0)
  assert.equal(unmeasured.token_usage, null)
})

test('infer缺失结构化失败或finish仍报未完成，原生取消保持cancelled', async () => {
  for (const kind of ['error-without-failure', 'missing-finish', 'aborted']) {
    const controller = new AbortController()
    let captured
    const f = fixture(async () => assert.fail('无工具调用'), { async prepareCall(config) { return { config, async *stream() {
      yield { type: 'usage', usage: { inputTokens: 1, outputTokens: 0, totalTokens: 1 } }
      if (kind === 'aborted') {
        controller.abort()
        yield { type: 'finish', reason: { kind: 'aborted', failure: { message: '请求已取消', code: 'ABORTED' } } }
      } else if (kind === 'error-without-failure') yield { type: 'finish', reason: { kind: 'error' } }
    } } } })
    const name = kind.replaceAll('-', '_')
    registerWorkflowTool(f.ctx, defineWorkflow({ id: name, toolName: name, description: '未完成响应', inputSchema: { type: 'object' },
      async run(context) {
        try { return await context.infer({ ...modelRoles.language, reasoningEffort: 'off' }, { messages: [] }) }
        catch (error) { captured = error; throw error }
      } }), { executionMode: 'hybrid', modelRoles })
    const result = await f.tool().execute({}, { ...f.identity, signal: controller.signal })
    assert.equal(result.ok, false)
    assert.equal(result.graph_execution.status, kind === 'aborted' ? 'cancelled' : 'failed')
    assert.equal(Object.hasOwn(result.graph_execution, 'failure'), false)
    if (kind === 'aborted') {
      assert.ok(captured instanceof LlmError)
      assert.equal(captured.failure.code, 'ABORTED')
      assert.equal(result.graph_execution.model_attempts.at(-1).status, 'cancelled')
    } else {
      assert.equal(captured.name, 'Error')
      assert.equal(captured.message, '工作流模型响应未完成')
    }
  }
})

test('纯代码工作流拒绝infer，保留失败图且不准备任何模型请求', async t => {
  let preparations = 0
  const f = nativeFixture(t, { async prepareCall() { preparations++; throw new Error('不应访问模型') } })
  registerWorkflowTool(f.registration, defineWorkflow({ id: 'code-only-infer', toolName: 'code_only_infer', description: '纯代码限制', inputSchema: { type: 'object' },
    run: context => context.infer({ provider: 'remote', model: 'remote' }, { messages: [] }) }), { executionMode: 'code-only' })
  const result = await f.execute('code_only_infer')
  assert.equal(result.value.ok, false)
  assert.equal(result.value.graph_execution.execution_mode, 'code-only')
  assert.equal(result.value.graph_execution.status, 'failed')
  assert.deepEqual(result.value.graph_execution.model_attempts, [])
  assert.equal(preparations, 0)
})

function codeOnlyFixture(t, run, renderResult, hybrid) {
  const f = nativeFixture(t), hooks = new Map(), adapters = new Map()
  const selectedPresets = new Map(), modelSelections = new Map(), created = new Set()
  const ordinary = { provider: 'remote', model: 'remote' }
  const events = [], agent = { ...f.agent, session: { id: 'workflow-session', header: { agentPreset: 'code-preset' }, snapshotEvents: () => events } }
  const registration = { ...f.registration,
    on(name, handler) { hooks.set(name, [...(hooks.get(name) ?? []), handler]) },
    get(name) { return name === 'sessionProjections' ? { stateOf(session, key) {
      if (key === 'modelSelection') return { pending: modelSelections.get(session) ?? null, lastUsed: null }
      assert.equal(key, 'agentPreset'); return selectedPresets.get(session.id)
    } } : f.registration.get(name) },
    llm: { registerAdapter(providers, adapter) { for (const provider of providers) adapters.set(provider, adapter) },
      prepareCall: hybrid?.prepareCall ?? (() => assert.fail('纯代码回合不能使用远程模型服务')) },
    sessionTitle: { register() { assert.fail('会话标题使用 Profile 已登记的原生提供方') } },
  }
  const registerAgent = hybrid ? registerHybridWorkflowAgent : registerCodeOnlyWorkflowAgent
  registerAgent(registration, { presetId: 'code-preset', renderResult, ...(hybrid ? { modelRoles } : {}), workflow: defineWorkflow({ id: 'code-test', toolName: 'code_test', description: '业务图',
    inputSchema: { type: 'object', properties: { request: { type: 'string' } }, required: ['request'], additionalProperties: false }, run }) })
  const signal = new AbortController().signal
  const hook = (name, ...args) => hooks.get(name)?.at(-1)(...args)
  function init(target = agent) {
    if (created.has(target.session)) return
    target.model = {
      current: () => modelSelections.get(target.session) ?? ordinary,
      select: value => modelSelections.set(target.session, value),
    }
    created.add(target.session)
    hook('agent/created', { agent: target, source: 'startup', signal })
  }
  async function enterMessages(turn, messages, { target = agent, start = true } = {}) {
    init(target)
    if (start) events.push({ type: 'turn/start', data: { turn } })
    const decision = await hook('agent/pre-step', { agent: target, turn, modelSelection: target.model.current() }, async () => ({ kind: 'enter', messages }))
    return { decision, commit() { for (const message of messages) events.push({ type: 'user/message', data: message }) } }
  }
  async function enter(turn, text, target = agent) {
    const messages = text === undefined ? [] : [{ role: 'user', id: `message-${turn}`, source: { kind: 'user' }, content: [{ type: 'text', text }] }]
    return enterMessages(turn, messages, { target, start: text !== undefined })
  }
  async function stream(turn, target = agent, currentSignal = signal) {
    init(target)
    const selected = target.model.current()
    const route = await hook('agent/request', { agent: target, turn, step: events.length, signal: currentSignal }, async () => ({ ...selected }))
    assert.deepEqual(route, selected, '原生 agent/request 不允许覆盖步骤已固定的模型选择')
    const adapter = adapters.get(route.provider)
    if (!adapter) return { route, chunks: [] }
    const prepared = await adapter.prepareCall(route.provider, route.model)
    const chunks = []
    for await (const chunk of prepared.stream({ sessionId: target.session.id, signal: currentSignal })) chunks.push(chunk)
    return { route, chunks, text: chunks.filter(chunk => chunk.type === 'text-delta').map(chunk => chunk.text).join('') }
  }
  async function execute(turn, response, target = agent) {
    const call = response.chunks.find(chunk => chunk.type === 'block-end' && chunk.block.type === 'tool-call').block
    events.push({ type: 'tool/call', data: { turn, step: 1, callId: call.id, name: call.name, arguments: call.arguments } })
    const result = (await f.ctx.tools.execute({ calls: [call], agent: target, signal })).results[0].result
    events.push({ type: 'tool/result', data: { turn, step: 1, message: { role: 'tool', toolCallId: call.id,
      source: { kind: 'tool', callId: call.id, name: call.name }, content: result.content, ...(result.isError ? { isError: true } : {}) },
      ...(result.meta ? { meta: result.meta } : {}), ...(result.isError ? { error: { code: 'TOOL_FAILED' } } : {}) } })
    return result
  }
  function commitReply(turn, response) {
    events.push({ type: 'assistant/message', data: { turn, message: { role: 'assistant', source: { kind: 'model',
      provider: response.route.provider, model: response.route.model }, content: [{ type: 'text', text: response.text }] } } })
  }
  return { ...f, agent, hooks, hook, events, adapters, selectedPresets, modelSelections, init, enter, enterMessages, commitReply, stream, execute }
}

test('原生工作流只读回同会话、同制品且上一轮成功的轨迹', async t => {
  const reads = []
  let calls = 0
  const f = codeOnlyFixture(t, async context => {
    const previous = context.latestSuccessfulTrace()
    reads.push(previous)
    if (context.input.request === '读取') {
      await context.callTool('read_mock_asset', { assetId: 9106 })
      return { reply: '读取完成' }
    }
    if (context.input.request === '失败') throw new Error('模拟工作流失败')
    return { reply: previous?.find(step => step.node === 'read_mock_asset')?.result?.hostname ?? '没有可复用回执' }
  })
  f.register('read_mock_asset', args => {
    calls++
    assert.deepEqual(args, { assetId: 9106 })
    return { assetId: 9106, hostname: 'mock-app', simulated: true }
  })
  async function invoke(turn, request, agent = f.agent) {
    const input = await f.enter(turn, request, agent)
    const pending = await f.stream(turn, agent)
    input.commit()
    const result = await f.execute(turn, pending, agent)
    const reply = await f.stream(turn, agent)
    f.commitReply(turn, reply)
    return { result, text: reply.text }
  }

  const first = await invoke(1, '读取')
  assert.equal(reads[0], undefined)
  assert.equal((await invoke(2, '复述')).text, 'mock-app')
  assert.equal(calls, 1)
  assert.deepEqual(reads[1], first.result.meta.graph_execution.trace)
  assert.notStrictEqual(reads[1], first.result.meta.graph_execution.trace)
  assert.ok(Object.isFrozen(reads[1]) && Object.isFrozen(reads[1][0].result))

  await invoke(3, '读取')
  assert.equal((await invoke(4, '失败')).result.value.ok, false)
  assert.equal((await invoke(5, '复述')).text, '没有可复用回执', '直接失败后不能回退到更早的成功回执')
  assert.equal(reads.at(-1), undefined)

  await invoke(6, '读取')
  const index = f.events.findLastIndex(event => event.type === 'tool/result')
  const receipt = f.events[index]
  f.events[index] = { ...receipt, data: { ...receipt.data, meta: { ...receipt.data.meta,
    graph_execution: { ...receipt.data.meta.graph_execution, esm_sha256: '0'.repeat(64) } } } }
  assert.equal((await invoke(7, '复述')).text, '没有可复用回执', '旧制品回执不能用作当前工作流输入')
  assert.equal(reads.at(-1), undefined)

  await invoke(8, '读取')
  const restored = { ...f.agent, session: { ...f.agent.session, id: 'other-native-session' } }
  assert.equal((await invoke(9, '复述', restored)).text, '没有可复用回执', '其他会话的原生历史不能作为证据')
  assert.equal(reads.at(-1), undefined)
  assert.equal(calls, 4)
})

test('混合工作流分别呈现模型配置失败与服务响应失败，落盘和恢复后保留同一原因', async t => {
  for (const providerFailure of [false, true]) {
    let tools = 0
    const f = codeOnlyFixture(t, async context => {
      await context.infer({ ...modelRoles.language, reasoningEffort: 'off' }, { messages: [] })
      tools++; await context.callTool('start_inspection', {})
      return { reply: '不得声称巡检已执行' }
    }, undefined, { async prepareCall(config) {
      if (!providerFailure) throw Object.assign(new Error('private-token-must-not-leak'), { code: 'MODEL_ROUTE_NOT_ALLOWED' })
      return { config, async *stream() {
        yield { type: 'finish', reason: { kind: 'error', failure: { message: 'private-provider-url-must-not-leak', code: 'QWEN_HTTP_503', status: 503 } } }
      } }
    } })
    const entered = await f.enter(1, '执行一次常规巡检'), first = await f.stream(1); entered.commit()
    const result = await f.execute(1, first)
    const cause = result.value.graph_execution.failure_context
    assert.equal(cause.kind, 'model')
    assert.equal(cause.phase, providerFailure ? 'response' : 'prepare')
    assert.equal(cause.tool_calls_started, 0)
    assert.equal(tools, 0)
    const reply = (await f.stream(1)).text
    assert.match(reply, /模型调用失败（qwen\/qwen3.5-2b）/)
    assert.match(reply, providerFailure ? /QWEN_HTTP_503，HTTP 503/ : /实例未启用该模型路由，MODEL_ROUTE_NOT_ALLOWED/)
    assert.match(reply, providerFailure ? /失败阶段：接收模型响应/ : /失败阶段：准备模型调用/)
    assert.match(reply, /尚未调用业务工具/)
    assert.doesNotMatch(reply, /private-|证据不符合|巡检已执行/)
    // 与原生 spill 相同：正文只剩预览，完整图身份由同一工具回执的 meta 保留。
    f.events.at(-1).data.message.content = [{ type: 'text', text: '[结果已落盘]' }]
    f.hook('agent/disposed', { agent: f.agent })
    assert.equal((await f.stream(1)).text, reply)
    f.hook('agent/disposed', { agent: f.agent })
    f.events.at(-1).data.meta = { ...f.events.at(-1).data.meta,
      graph_execution: { ...f.events.at(-1).data.meta.graph_execution, session_id: 'wrong-session' } }
    const mismatched = (await f.stream(1)).text
    assert.match(mismatched, /执行证据/)
    assert.doesNotMatch(mismatched, /模型调用失败|尚未调用/)
  }
})

test('工具返回错误和派发异常均标明具体工具；流程错误不误归因于先前已恢复的模型失败', async t => {
  for (const throws of [false, true]) {
    let calls = 0
    const f = codeOnlyFixture(t, async context => {
      await context.callTool('inspection_service', {})
      await context.callTool('must_not_run', {})
      return { reply: '不得伪报成功' }
    })
    if (throws) {
      const getTool = f.ctx.tools.get.bind(f.ctx.tools)
      f.ctx.tools.get = (name, ...args) => {
        if (name === 'inspection_service') throw Object.assign(new Error('private-endpoint'), { code: 'TOOL_TRANSPORT_FAILED' })
        return getTool(name, ...args)
      }
    }
    f.register('inspection_service', () => { calls++; return { isError: true, error: { code: 'INSPECTION_UNAVAILABLE' } } })
    f.register('must_not_run', () => assert.fail('失败后不得继续'))
    const entered = await f.enter(1, '巡检'), first = await f.stream(1); entered.commit()
    const result = await f.execute(1, first)
    assert.equal(result.value.graph_execution.failure_context.kind, 'tool')
    const reply = (await f.stream(1)).text
    assert.match(reply, /工具调用失败（inspection_service）/)
    assert.match(reply, throws ? /失败阶段：派发工具调用/ : /失败阶段：处理工具返回结果/)
    if (!throws) assert.match(reply, /INSPECTION_UNAVAILABLE/)
    assert.match(reply, /先核对回执/)
    assert.doesNotMatch(reply, /尚未调用|模型调用失败|private-/)
    assert.equal(calls, throws ? 0 : 1)
  }
  const f = codeOnlyFixture(t, async context => {
    try { await context.infer({ ...modelRoles.language, reasoningEffort: 'off' }, { messages: [] }) } catch { /* 业务显式恢复。 */ }
    return runWorkflow(context, [{ id: 'assemble_report', run() { throw new Error('private-input') } }])
  }, undefined, { prepareCall() { throw new Error('temporary-model-error') } })
  const entered = await f.enter(1, '报告'), first = await f.stream(1); entered.commit()
  await f.execute(1, first)
  const reply = (await f.stream(1)).text
  assert.match(reply, /工作流执行错误（assemble_report）/)
  assert.doesNotMatch(reply, /模型调用失败|private-/)
})

test('取消、未知结果及无效返回分别说明，不与模型或业务工具失败混淆', async t => {
  const f = codeOnlyFixture(t, async () => undefined)
  const entered = await f.enter(1, '执行'), first = await f.stream(1); entered.commit()
  await f.execute(1, first)
  assert.match((await f.stream(1)).text, /工作流执行错误：流程返回的数据格式无效，WORKFLOW_INVALID_RESULT/)
  const graph = structuredClone(f.events.at(-1).data.meta.graph_execution)
  f.events.at(-1).data.meta = { ...f.events.at(-1).data.meta, graph_execution: graph }
  for (const [patch, expected] of [[{ status: 'cancelled' }, /工作流已取消/], [{ complete: false }, /执行结果未知/], [{ status: 'unexpected' }, /执行结果未知/]]) {
    f.hook('agent/disposed', { agent: f.agent })
    const previous = { status: graph.status, complete: graph.complete }
    Object.assign(graph, patch)
    assert.match((await f.stream(1)).text, expected)
    Object.assign(graph, previous)
  }
})

// 与真实原生完成通知保持相同source与三段文本结构；正文保留证据不足的终态限定。
const nativeSettlement = () => ({ role: 'user', id: '3fc55a52-9bd7-408a-beb3-88ab496a017a', source: {
  kind: 'subagent-settled', form: 'notice',
  summary: 'Background subagent 7234629b-6616-43f9-976a-39c5ff083227 finished and will do no further work unless you send it more.',
  senderSessionId: '7234629b-6616-43f9-976a-39c5ff083227',
}, content: [
  { type: 'text', text: 'Background subagent 7234629b-6616-43f9-976a-39c5ff083227 finished and will do no further work unless you send it more.' },
  { type: 'text', text: 'Its closing message:' },
  { type: 'text', text: '排查查询已完成。核心结论：在当前可见的 SOC 数据源中，两端 IP 均无任何资产、拓扑或流量记录，无法据此定位故障原因。' },
] })

for (const mode of ['code-only', 'hybrid']) {
  const hybrid = mode === 'hybrid' ? { prepareCall: () => assert.fail('原生通知不能新增模型调用') } : undefined
  test(`${mode}按原生Preset投影识别SDK根，投影优先于空或陈旧Header且随选择变化`, async t => {
    const requests = [], f = codeOnlyFixture(t, async context => { requests.push(context.input.request); return { reply: context.input.request } }, undefined, hybrid)
    f.agent.session.header = {}
    f.selectedPresets.set(f.agent.session.id, 'code-preset')
    let entered = await f.enter(20, 'SDK根会话'), first = await f.stream(20); entered.commit()
    assert.equal(first.route.provider, mode === 'hybrid' ? 'harness-workflow' : 'harness-code-only')
    await f.execute(20, first)
    assert.equal((await f.stream(20)).text, 'SDK根会话')
    f.agent.session.header.agentPreset = 'stale-preset'
    entered = await f.enter(21, '已选择的当前Preset'); first = await f.stream(21); entered.commit(); await f.execute(21, first)
    assert.equal((await f.stream(21)).text, '已选择的当前Preset')
    f.agent.session.header.agentPreset = 'code-preset'
    f.selectedPresets.set(f.agent.session.id, 'ordinary-preset')
    f.agent.model.select({ provider: 'remote', model: 'remote' })
    assert.deepEqual((await f.stream(22)).route, { provider: 'remote', model: 'remote' }, '其他已选Preset不被陈旧Header接管')
    assert.deepEqual(requests, ['SDK根会话', '已选择的当前Preset'])
  })

  test(`${mode}既有Web和原生child的Header仍兼容，不接管尚无任何Preset身份的会话`, async t => {
    const f = codeOnlyFixture(t, async () => ({ reply: '完成' }), undefined, hybrid)
    const child = { ...f.agent, session: { ...f.agent.session, id: 'native-child', header: { agentPreset: 'code-preset', parentSession: f.agent.session.id } } }
    let entered = await f.enter(23, 'Web请求'), first = await f.stream(23); entered.commit()
    assert.equal(first.route.provider, mode === 'hybrid' ? 'harness-workflow' : 'harness-code-only')
    await f.execute(23, first)
    await f.enter(24, 'child请求', child)
    assert.equal((await f.stream(24, child)).route.provider, first.route.provider)
    const unknown = { ...f.agent, session: { ...f.agent.session, id: 'unselected-sdk', header: {} } }
    assert.deepEqual((await f.stream(25, unknown)).route, { provider: 'remote', model: 'remote' })
  })

  test(`${mode}原生子任务完成通知本地投递正文和来源，不重跑图或工具`, async t => {
    let graphs = 0
    const f = codeOnlyFixture(t, async () => { graphs++; return { reply: '不得执行' } }, undefined, hybrid)
    const message = nativeSettlement(), messages = [message, structuredClone(message)]
    const before = structuredClone(messages), entered = await f.enterMessages(2, messages)
    assert.equal(entered.decision.messages, messages)
    assert.deepEqual(messages, before)
    entered.commit()
    const response = await f.stream(2)
    assert.equal(response.route.provider, mode === 'hybrid' ? 'harness-workflow' : 'harness-code-only')
    assert.match(response.text, /子任务回执（7234629b-6616-43f9-976a-39c5ff083227）/)
    assert.equal(response.text.split('Its closing message:').length - 1, 1, '重复同一原生消息只投递一次')
    assert.ok(response.text.endsWith(message.content.at(-1).text))
    assert.equal(response.chunks.some(chunk => chunk.blockType === 'tool-call'), false)
    assert.equal(graphs, 0)
    assert.match((await f.stream(2)).text, /回执已投递/)
  })

  test(`${mode}通知恢复只消费当前回合，已投递正文和旧通知不可重放`, async t => {
    const f = codeOnlyFixture(t, async () => assert.fail('恢复通知不能执行图'), undefined, hybrid)
    const message = nativeSettlement(), entered = await f.enterMessages(3, [message]); entered.commit()
    f.hook('agent/disposed', { agent: f.agent })
    const response = await f.stream(3)
    assert.ok(response.text.endsWith(message.content.at(-1).text))
    f.commitReply(3, response)
    f.hook('agent/disposed', { agent: f.agent })
    assert.match((await f.stream(3)).text, /回执已投递/)
    f.hook('session/event', f.agent.session, { type: 'turn/end', data: { turn: 3 } })
    f.events.push({ type: 'turn/end', data: { turn: 3 } })
    const duplicate = await f.enterMessages(4, [structuredClone(message)]); duplicate.commit()
    assert.doesNotMatch((await f.stream(4)).text, /Its closing message:|无法据此定位/)
    assert.equal((await f.stream(4)).chunks.some(chunk => chunk.blockType === 'tool-call'), false)
  })

  test(`${mode}人类请求与原生通知并存时，图仅接收用户请求并保留通知正文`, async t => {
    const requests = [], f = codeOnlyFixture(t, async context => { requests.push(context.input.request); return { reply: '已处理用户新请求' } }, undefined, hybrid)
    const message = nativeSettlement(), user = { id: 'human-mixed', source: { kind: 'user' }, content: [{ type: 'text', text: '请查询新的台账' }] }
    const messages = [message, user], entered = await f.enterMessages(5, messages), first = await f.stream(5)
    assert.equal(entered.decision.messages, messages)
    assert.deepEqual(JSON.parse(first.chunks.find(chunk => chunk.type === 'tool-call-delta').argumentsDelta), { request: '请查询新的台账' })
    entered.commit(); await f.execute(5, first)
    f.hook('agent/disposed', { agent: f.agent })
    const response = await f.stream(5)
    assert.match(response.text, /^已处理用户新请求/)
    assert.ok(response.text.endsWith(message.content.at(-1).text))
    assert.deepEqual(requests, ['请查询新的台账'])
    f.commitReply(5, response); f.hook('agent/disposed', { agent: f.agent })
    assert.doesNotMatch((await f.stream(5)).text, /Its closing message:/)
    assert.deepEqual(requests, ['请查询新的台账'], '恢复只能消费原图回执')
  })
}

test('工作流在原生 Agent 创建时设默认路由，保留已经存在或后来显式选择的模型', async t => {
  const selected = { provider: 'harness-code-only', model: 'workflow-v1', reasoningEffort: 'off' }
  const explicit = { provider: 'remote', model: 'custom', reasoningEffort: 'high' }
  const f = codeOnlyFixture(t, async () => assert.fail('显式远端选择不应执行工作流'))
  f.init()
  assert.deepEqual(f.agent.model.current(), selected)
  f.agent.model.select(explicit)
  await f.enter(1, '保留已选模型')
  assert.deepEqual((await f.stream(1)).route, explicit)
  f.hook('agent/created', { agent: f.agent, source: 'resume' })
  assert.deepEqual(f.agent.model.current(), explicit)
  const existing = { ...f.agent, session: { ...f.agent.session, id: 'prior-native-selection' } }
  f.modelSelections.set(existing.session, explicit)
  f.init(existing)
  assert.deepEqual(existing.model.current(), explicit)
})

test('正在执行用户图时接收原生通知不覆盖原请求，取消终态不改成成功', async t => {
  let graphs = 0
  const f = codeOnlyFixture(t, async context => { graphs++; return { reply: `用户结果：${context.input.request}` } })
  const entered = await f.enter(6, '继续原任务'), first = await f.stream(6); entered.commit()
  const message = nativeSettlement()
  message.content[0].text = message.source.summary = 'Background subagent child was stopped before it finished.'
  message.content[2].text = '未取得完整结果，原业务操作状态未知。'
  const notified = await f.enterMessages(6, [message], { start: false }); notified.commit()
  await f.execute(6, first)
  const response = await f.stream(6)
  assert.match(response.text, /^用户结果：继续原任务/)
  assert.match(response.text, /was stopped before it finished/)
  assert.ok(response.text.endsWith('未取得完整结果，原业务操作状态未知。'))
  assert.equal(graphs, 1)
})

test('同回合用户接续保留尚未交付的通知；已交付通知不夹入后续普通请求', async t => {
  const requests = [], f = codeOnlyFixture(t, async context => { requests.push(context.input.request); return { reply: context.input.request } })
  const message = nativeSettlement(), notice = await f.enterMessages(7, [message]); notice.commit()
  const user = { id: 'human-after-notice', source: { kind: 'user' }, content: [{ type: 'text', text: '当前用户任务' }] }
  const entered = await f.enterMessages(7, [user], { start: false }), first = await f.stream(7); entered.commit()
  await f.execute(7, first)
  const response = await f.stream(7)
  assert.match(response.text, /^当前用户任务/)
  assert.ok(response.text.endsWith(message.content.at(-1).text))
  f.commitReply(7, response)
  const next = await f.enterMessages(7, [{ ...user, id: 'human-next', content: [{ type: 'text', text: '第二个用户任务' }] }], { start: false })
  const second = await f.stream(7); next.commit(); await f.execute(7, second)
  assert.equal((await f.stream(7)).text, '第二个用户任务')
  assert.deepEqual(requests, ['当前用户任务', '第二个用户任务'])
})

test('同子会话新完成通知即使正文相同也不能被旧回复吞掉，恢复仍按消息先后消费', async t => {
  const f = codeOnlyFixture(t, async () => assert.fail('原生通知不能执行图'))
  const first = nativeSettlement(), entered = await f.enterMessages(8, [first]); entered.commit()
  const response = await f.stream(8); f.commitReply(8, response)
  const second = { ...structuredClone(first), id: 'second-real-notice' }
  const next = await f.enterMessages(8, [second], { start: false }); next.commit()
  f.hook('agent/disposed', { agent: f.agent })
  const restored = await f.stream(8)
  assert.ok(restored.text.endsWith(second.content.at(-1).text), '新ID的通知不受之前同正文assistant消息影响')
  f.commitReply(8, restored); f.hook('agent/disposed', { agent: f.agent })
  assert.match((await f.stream(8)).text, /回执已投递/)
})

test('同回合新用户与通知已入日志但尚未发图调用时，恢复不消费旧用户的图回执', async t => {
  const requests = [], f = codeOnlyFixture(t, async context => { requests.push(context.input.request); return { reply: `结果：${context.input.request}` } })
  let entered = await f.enter(9, '第一个用户任务'), first = await f.stream(9); entered.commit(); await f.execute(9, first)
  f.commitReply(9, await f.stream(9))
  const message = nativeSettlement(), user = { id: 'human-restored-batch', source: { kind: 'user' }, content: [{ type: 'text', text: '第二个用户任务' }] }
  entered = await f.enterMessages(9, [user, message], { start: false }); entered.commit()
  f.hook('agent/disposed', { agent: f.agent })
  const restored = await f.stream(9)
  assert.deepEqual(JSON.parse(restored.chunks.find(chunk => chunk.type === 'tool-call-delta').argumentsDelta), { request: '第二个用户任务' })
  await f.execute(9, restored)
  const response = await f.stream(9)
  assert.match(response.text, /^结果：第二个用户任务/)
  assert.ok(response.text.endsWith(message.content.at(-1).text))
  assert.deepEqual(requests, ['第一个用户任务', '第二个用户任务'])
})

test('用户结果已交付后同回合恢复新通知，只投递通知而不重复旧用户结果', async t => {
  let graphs = 0
  const f = codeOnlyFixture(t, async () => { graphs++; return { reply: '旧用户结果' } })
  let entered = await f.enter(10, '原任务'), first = await f.stream(10); entered.commit(); await f.execute(10, first)
  f.commitReply(10, await f.stream(10))
  entered = await f.enterMessages(10, [nativeSettlement()], { start: false }); entered.commit()
  f.hook('agent/disposed', { agent: f.agent })
  const response = await f.stream(10)
  assert.match(response.text, /^### 子任务回执/)
  assert.doesNotMatch(response.text, /旧用户结果/)
  assert.equal(graphs, 1)
})

test('原生本地派发的tool-call assistant不是最终文本回复，恢复必须消费图结果并投递通知', async t => {
  let graphs = 0
  const f = codeOnlyFixture(t, async () => { graphs++; return { reply: '本轮用户图已完成' } })
  const user = { id: 'human-native-call', source: { kind: 'user' }, content: [{ type: 'text', text: '查询当前台账' }] }
  const message = nativeSettlement(), entered = await f.enterMessages(11, [user, message]), first = await f.stream(11); entered.commit()
  f.events.push({ type: 'assistant/message', data: { turn: 11, step: 1, message: { role: 'assistant',
    source: { kind: 'model', provider: first.route.provider, model: first.route.model },
    content: [first.chunks.find(chunk => chunk.type === 'block-end' && chunk.block.type === 'tool-call').block] } } })
  await f.execute(11, first)
  f.hook('agent/disposed', { agent: f.agent })
  const response = await f.stream(11)
  assert.match(response.text, /^本轮用户图已完成/)
  assert.ok(response.text.endsWith(message.content.at(-1).text))
  assert.equal(response.chunks.some(chunk => chunk.blockType === 'tool-call'), false)
  assert.equal(graphs, 1)
})

test('纯代码原生回合将当前输入交给LangGraph和真实工具，再按同轮回执本地回复', async t => {
  const f = codeOnlyFixture(t, context => runWorkflow(context, [
    { id: 'read', run: (_v, current) => current.callTool('read_ledger', { request: current.input.request }) },
    { id: 'answer', async run(values) { return { reply: `台账：${values.read.asset_id}` } } },
  ]), value => value.answer.reply)
  const childCalls = []
  f.register('read_ledger', (input, exec) => { childCalls.push({ input, exec }); return { asset_id: 'asset-0001' } })
  const entered = await f.enter(1, '请读取台账')
  const initial = await f.stream(1)
  entered.commit()
  assert.deepEqual(initial.route, { provider: 'harness-code-only', model: 'workflow-v1', reasoningEffort: 'off' })
  assert.deepEqual((await f.adapters.get('harness-code-only').listModels()).map(model => model.name), ['纯代码工作流'])
  const call = initial.chunks.find(chunk => chunk.type === 'block-end').block
  assert.deepEqual(JSON.parse(call.arguments), { request: '请读取台账' })
  const executed = await f.execute(1, initial)
  assert.equal(executed.isError, false)
  assert.equal(executed.value.graph_execution.execution_mode, 'code-only')
  assert.equal(executed.value.graph_execution.status, 'completed', JSON.stringify(executed.value.graph_execution))
  assert.deepEqual(executed.value.graph_execution.model_attempts, [])
  assert.equal(childCalls.length, 1)
  assert.equal(childCalls[0].exec.agent, f.agent)
  await f.enter(1)
  const final = await f.stream(1)
  assert.equal(final.text, '台账：asset-0001')
  assert.equal(final.chunks.at(-1).reason.kind, 'stop')
  assert.equal((await f.stream(1)).chunks.some(chunk => chunk.blockType === 'tool-call'), false)
})

for (const mode of ['code-only', 'hybrid']) test(`${mode}：原生大结果落盘后按同一回执回复并支持恢复，失败图不伪装成功`, async t => {
  const f = codeOnlyFixture(t, async context => {
    await context.callTool('large_catalog', {})
    if (context.input.request === '失败') throw new Error('受控业务失败')
    return { summary: '实际目录已查询，未启动巡检。' }
  }, value => value.summary, mode === 'hybrid' ? {} : undefined)
  f.agent.session.header.id = f.agent.session.id
  const saved = []
  f.ctx.provide('spillStore', { async saveText(input) {
    saved.push(input)
    return { locator: '/tmp/controlled-workflow-spill.txt', retrievalHint: 'Use read with offset/limit.' }
  } })
  await f.ctx.plugin(await import('@deepseek-ai/dsh-spill-policy'), { maxInlineTokens: 256 })
  f.register('large_catalog', () => ({ schema: '真实目录字段'.repeat(20000) }))
  let entered = await f.enter(1, '查询'), first = await f.stream(1); entered.commit()
  const executed = await f.execute(1, first)
  assert.equal(executed.isError, false)
  assert.ok(saved.length >= 1, '整图经原生策略落盘；原生策略不裁剪同进程子调用的值')
  assert.throws(() => JSON.parse(executed.content.map(block => block.text ?? '').join('')), SyntaxError)
  assert.equal((await f.stream(1)).text, '实际目录已查询，未启动巡检。')
  f.hook('agent/disposed', { agent: f.agent })
  assert.equal((await f.stream(1)).text, '实际目录已查询，未启动巡检。')
  f.hook('agent/disposed', { agent: f.agent })
  const receipt = f.events.at(-1).data
  receipt.meta = { ...receipt.meta, graph_execution: { ...receipt.meta.graph_execution, session_id: 'another-session' } }
  assert.match((await f.stream(1)).text, /执行证据/)
  entered = await f.enter(2, '失败'); first = await f.stream(2); entered.commit()
  await f.execute(2, first)
  assert.match((await f.stream(2)).text, /未完成|失败/)
})

test('身份和未知输入也通过图，原生Guard失败时本地停止且不重放工具', async t => {
  let graphs = 0
  const f = codeOnlyFixture(t, async context => {
    graphs++
    if (context.input.request === '身份') return { reply: '我是台账助手' }
    return context.callTool('blocked_ledger', {})
  })
  f.register('blocked_ledger', () => assert.fail('原生Guard应拦截工具'))
  f.ctx.tools.guard(exec => exec.name === 'blocked_ledger' ? '工具当前不可用' : undefined)
  let entered = await f.enter(1, '身份'), first = await f.stream(1); entered.commit()
  const identity = await f.execute(1, first)
  assert.equal(identity.value.graph_execution.complete, true)
  assert.equal((await f.stream(1)).text, '我是台账助手')
  f.hook('session/event', f.agent.session, { type: 'turn/end', data: { turn: 1 } })
  entered = await f.enter(2, '未知操作'); first = await f.stream(2); entered.commit()
  const failed = await f.execute(2, first)
  assert.equal(failed.value.ok, false)
  assert.equal(failed.value.graph_execution.trace[0].status, 'failed')
  assert.match((await f.stream(2)).text, /未完成|失败/)
  assert.equal((await f.stream(2)).chunks.some(chunk => chunk.blockType === 'tool-call'), false)
  assert.equal(graphs, 2)
})

test('会话恢复仅消费精确回执，其他Session或旧callId不能替代本轮结果', async t => {
  const f = codeOnlyFixture(t, async context => ({ reply: context.input.request }))
  const entered = await f.enter(4, '本轮请求'), first = await f.stream(4); entered.commit()
  await f.execute(4, first)
  f.hook('agent/disposed', { agent: f.agent })
  assert.equal((await f.stream(4)).text, '本轮请求', '恢复后应消费已有回执而非再次执行')
  f.hook('agent/disposed', { agent: f.agent })
  f.events.at(-1).data.message.source.callId = 'old-call'
  assert.match((await f.stream(4)).text, /结果未知/)
  const other = { ...f.agent, session: { ...f.agent.session, id: 'other-session', snapshotEvents: () => [] } }
  const unbound = await f.stream(4, other)
  assert.match(unbound.text, /结果未知/)
  assert.equal(unbound.chunks.some(chunk => chunk.blockType === 'tool-call'), false)
})

test('同一turn接受新的用户消息时执行新请求，不丢输入也不重放旧调用', async t => {
  const requests = [], f = codeOnlyFixture(t, async context => { requests.push(context.input.request); return { reply: context.input.request } })
  let entered = await f.enter(1, '第一个请求'), first = await f.stream(1); entered.commit()
  await f.execute(1, first)
  entered = await f.enter(1, '第二个请求'); const second = await f.stream(1); entered.commit()
  const firstId = first.chunks.find(chunk => chunk.type === 'block-end').block.id
  const secondId = second.chunks.find(chunk => chunk.type === 'block-end').block.id
  assert.notEqual(firstId, secondId)
  await f.execute(1, second)
  assert.equal((await f.stream(1)).text, '第二个请求')
  assert.deepEqual(requests, ['第一个请求', '第二个请求'])
})

test('取消和其他Preset不会重放纯代码请求或改写其模型路由', async t => {
  const f = codeOnlyFixture(t, async () => ({ reply: '完成' }))
  await f.enter(1, '已取消的请求')
  const controller = new AbortController(); controller.abort()
  await assert.rejects(() => f.stream(1, f.agent, controller.signal), { name: 'AbortError' })
  f.hook('session/event', f.agent.session, { type: 'turn/end', data: { turn: 1 } })
  assert.match((await f.stream(2)).text, /结果未知/)
  const other = { ...f.agent, session: { ...f.agent.session, header: { agentPreset: 'ordinary-preset' } } }
  assert.deepEqual((await f.stream(3, other)).route, { provider: 'remote', model: 'remote' })
})

test('混合原生回合只本地派发，图内语言推理与类型化决策含失败重试逐次结算，恢复不重放', async t => {
  let languageCalls = 0, decisionCalls = 0
  const f = codeOnlyFixture(t, async context => {
    const parsed = await context.infer({ ...modelRoles.language, reasoningEffort: 'off' }, { messages: [{ role: 'user', content: context.input.request }] })
    const decision = await context.decide('kev_decide', { state: parsed.content })
    return { reply: `决定：${decision.action}` }
  }, undefined, { async prepareCall(config) {
    languageCalls++
    return { config, async *stream() {
      yield { type: 'text-delta', text: '结构化输入' }
      yield { type: 'usage', usage: { inputTokens: 8, outputTokens: 2, totalTokens: 10 } }
      yield { type: 'finish', reason: { kind: 'stop' } }
    } }
  } })
  f.register('kev_decide', (args, exec) => {
    decisionCalls++
    assert.equal(args.state, '结构化输入')
    assert.equal(exec.agent, f.agent)
    assert.equal(args.model_execution.session_id, f.agent.session.id)
    const first = { ...modelRoles.decision, request_id: 'kev-retry-first', status: 'failed', model_invocation: true,
      usage: { inputTokens: 4, outputTokens: 0, totalTokens: 4 } }
    const second = { ...modelRoles.decision, request_id: 'kev-retry-second', status: 'completed', model_invocation: true,
      usage: { inputTokens: 4, outputTokens: 1, totalTokens: 5 } }
    return { typed_decision: { action: 'read_asset' }, model_execution: args.model_execution, model_requests: [first, first, second] }
  })
  const entered = await f.enter(1, '查询资产'), first = await f.stream(1); entered.commit()
  assert.deepEqual(first.route, { provider: 'harness-workflow', model: 'hybrid-v1', reasoningEffort: 'off' })
  assert.equal(languageCalls, 0)
  const executed = await f.execute(1, first)
  assert.equal(executed.value.ok, true)
  assert.equal(executed.value.graph_execution.execution_mode, 'hybrid')
  const attempts = executed.value.graph_execution.model_attempts
  const measured = measureModelUsage([], { attempts: [...attempts, ...attempts], requireSessionTrace: false })
  assert.equal(measured.actual_model_calls, 3)
  assert.equal(measured.failed_model_calls, 1)
  assert.deepEqual(measured.model_calls_by_model_role, { language: 1, decision: 2 })
  assert.equal(measured.token_usage, null, '失败重试的快照只能证明已观察用量下界')
  assert.equal(measured.observed_token_usage.total_tokens, 19)
  f.hook('agent/disposed', { agent: f.agent })
  assert.equal((await f.stream(1)).text, '决定：read_asset')
  assert.equal((await f.stream(1)).chunks.some(chunk => chunk.blockType === 'tool-call'), false)
  assert.equal(languageCalls, 1); assert.equal(decisionCalls, 1)
  const other = { ...f.agent, session: { ...f.agent.session, header: { agentPreset: 'ordinary-preset' } } }
  assert.deepEqual((await f.stream(2, other)).route, { provider: 'remote', model: 'remote' })
  const cancelled = new AbortController(); cancelled.abort()
  await assert.rejects(() => f.stream(2, f.agent, cancelled.signal), { name: 'AbortError' })
})

test('混合工作流拒绝未绑定路由、错产物、丢失和失败决策回执，不把未知请求算作零', async t => {
  const f = nativeFixture(t, { async prepareCall() { assert.fail('错误语言路由不得请求模型') } })
  let response
  f.register('kev_observed', args => typeof response === 'function' ? response(args) : response)
  const register = (name, run) => registerWorkflowTool(f.registration,
    defineWorkflow({ id: name, toolName: name, description: '角色核验', inputSchema: { type: 'object' }, run }), { executionMode: 'hybrid', modelRoles })
  register('bad_language', context => context.infer({ provider: 'large', model: 'fallback', reasoningEffort: 'off' }, { messages: [] }))
  assert.equal((await f.execute('bad_language')).value.ok, false)
  register('typed_receipt', context => context.decide('kev_observed', {}))
  for (const corrupt of ['missing', 'digest', 'identity']) {
    response = args => ({ typed_decision: { action: 'read' }, model_execution: { ...args.model_execution,
      ...(corrupt === 'identity' ? { execution_id: 'wrong-execution' } : {}) }, model_requests: corrupt === 'missing' ? [] : [
      { ...modelRoles.decision, ...(corrupt === 'digest' ? { checkpoint_sha256: 'd'.repeat(64) } : {}), request_id: 'request', status: 'completed', model_invocation: true },
    ] })
    const result = (await f.execute('typed_receipt')).value
    assert.equal(result.ok, false)
    const measured = measureModelUsage([], { attempts: result.graph_execution.model_attempts, requireSessionTrace: false })
    assert.equal(measured.actual_model_calls, null)
    assert.ok(measured.model_calls_unknown_reasons.includes('graph-attempt-invocation-unproven'))
  }
  response = args => ({ isError: true, typed_decision: null, model_execution: args.model_execution,
    model_requests: [{ ...modelRoles.decision, request_id: 'failed-request', status: 'failed', model_invocation: true }] })
  const failed = (await f.execute('typed_receipt')).value
  assert.equal(failed.ok, false)
  const measured = measureModelUsage([], { attempts: failed.graph_execution.model_attempts, requireSessionTrace: false })
  assert.equal(measured.actual_model_calls, 1)
  assert.equal(measured.failed_model_calls, 1)
  assert.equal(measured.token_usage, null)
  response = args => ({ typed_decision: { action: 'read' }, model_execution: args.model_execution,
    model_requests: [
      { ...modelRoles.decision, request_id: 'known-request', status: 'failed', model_invocation: true },
      { ...modelRoles.decision, request_id: 'uncertain-request', status: 'cancelled' },
    ] })
  const partial = (await f.execute('typed_receipt')).value
  assert.equal(partial.ok, false)
  const partialUsage = measureModelUsage([], { attempts: partial.graph_execution.model_attempts, requireSessionTrace: false })
  assert.equal(partialUsage.actual_model_calls, null)
  assert.equal(partialUsage.observed_model_calls, 1, '回执不完整仍保留已证明请求下界')
  const uncertain = partial.graph_execution.model_attempts.find(item => item.attempt_id.endsWith(':uncertain-request'))
  assert.equal(uncertain.status, 'cancelled', '派发未知也保留原始请求身份和取消事实')
  assert.equal(Object.hasOwn(uncertain, 'model_invocation'), false, '未知不写成false或undefined属性')
  response = args => ({ typed_decision: null, model_execution: args.model_execution,
    model_requests: [{ ...modelRoles.decision, request_id: 'pre-aborted', status: 'cancelled', model_invocation: false }] })
  const notDispatched = (await f.execute('typed_receipt')).value
  assert.equal(notDispatched.ok, false)
  assert.equal(measureModelUsage([], { attempts: notDispatched.graph_execution.model_attempts, requireSessionTrace: false }).actual_model_calls, 0)
})

test('混合语言模型装配改变路由时在stream前停止，不调用隐藏的大模型', async t => {
  let streams = 0
  const f = nativeFixture(t, { async prepareCall(config) {
    return { config: { ...config, model: 'large-fallback' }, async *stream() { streams++; yield { type: 'finish', reason: { kind: 'stop' } } } }
  } })
  registerWorkflowTool(f.registration, defineWorkflow({ id: 'resolved-route', toolName: 'resolved_route', description: '路由核对', inputSchema: { type: 'object' },
    run: context => context.infer({ provider: 'qwen', model: 'qwen3.5-2b', reasoningEffort: 'off' }, { messages: [] }) }), { executionMode: 'hybrid', modelRoles })
  const result = (await f.execute('resolved_route')).value
  assert.equal(result.ok, false)
  assert.equal(streams, 0)
  const measured = measureModelUsage([], { attempts: result.graph_execution.model_attempts, requireSessionTrace: false })
  assert.equal(measured.actual_model_calls, 0)
})

test('混合infer只向原生stream传递exec真实Session，自报身份不能替换或补造归属', async t => {
  const requests = []
  const f = nativeFixture(t, { async prepareCall(config) {
    return { config, async *stream(options) {
      requests.push(options)
      yield { type: 'text-delta', text: '原生身份已保留' }
      yield { type: 'finish', reason: { kind: 'stop' } }
    } }
  } })
  const definition = name => defineWorkflow({ id: name, toolName: name, description: '模型请求身份', inputSchema: { type: 'object' },
    run: context => context.infer({ provider: 'qwen', model: 'qwen3.5-2b', reasoningEffort: 'off', sessionId: 'forged-from-config' },
      { system: '真实请求', messages: [{ role: 'user', content: [] }], sessionId: 'forged-from-payload' }) })
  registerWorkflowTool(f.registration, definition('trusted_session_infer'), { executionMode: 'hybrid', modelRoles })
  const actual = await f.execute('trusted_session_infer')
  assert.equal(actual.value.ok, true, JSON.stringify(actual))
  assert.equal(requests[0].sessionId, f.agent.session.id)
  assert.equal(actual.value.graph_execution.model_attempts.at(-1).session_id, f.agent.session.id)

  const noAgent = (await f.ctx.tools.execute({ calls: [{ id: 'standalone-infer', name: 'trusted_session_infer', arguments: '{}' }], signal: new AbortController().signal })).results[0].result
  assert.equal(noAgent.value.ok, true, JSON.stringify(noAgent))
  assert.equal(requests[1].sessionId, undefined, '没有exec Session时不得采用config或payload自报身份')
  assert.equal(Object.hasOwn(noAgent.value.graph_execution, 'session_id'), false)

  registerWorkflowTool(f.registration, defineWorkflow({ id: 'identity-not-authority', toolName: 'identity_not_authority', description: '身份不改变模型角色', inputSchema: { type: 'object' },
    run: context => context.infer({ provider: 'unbound', model: 'fallback', reasoningEffort: 'off', sessionId: f.agent.session.id }, { messages: [] }) }), { executionMode: 'hybrid', modelRoles })
  const refused = await f.execute('identity_not_authority')
  assert.equal(refused.value.ok, false)
  assert.equal(requests.length, 2, '真实Session也不能授权计划外模型')
  assert.deepEqual(refused.value.graph_execution.model_attempts, [])
})
