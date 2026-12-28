import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { build } from 'esbuild'
import { assertRetiredActions, createBusinessRepository, isolateBusinessEnvironment } from './fixtures/business-workspace.mjs'

isolateBusinessEnvironment(test)
const buildRoot = mkdtempSync(join(tmpdir(), 'compute-metrics-build-'))
await build({ stdin: { contents: "export { computeTraceMetrics } from './src/agents/compute-variants.ts'; export { createAgentsHandler } from './src/agents/index.ts'; export { measureRunModelUsage } from './src/evaluation/model-usage.ts'", resolveDir: new URL('../', import.meta.url).pathname, loader: 'ts' }, outfile: join(buildRoot, 'variants.mjs'), bundle: true, platform: 'node', format: 'esm', external: ['@deepseek-ai/dsh-client-connection'] })
const { createAgentsHandler, computeTraceMetrics, measureRunModelUsage } = await import(`file://${join(buildRoot, 'variants.mjs')}`)
test.after(() => rmSync(buildRoot, { recursive: true, force: true }))

function trace(calls, tokens = 100) {
  const rows = [{ type: 'turn/start', time: 1000, data: { turn: 1 } }]
  for (let index = 1; index <= calls; index++) rows.push(
    { type: 'step/start', time: 1000 + index, data: { turn: 1, step: index } },
    { type: 'request/header', data: { header: { config: { provider: 'deepseek', model: 'deepseek-flash', reasoningEffort: 'off' } } } },
    { type: 'assistant/message', time: 2000 + index, data: { turn: 1, step: index, usage: { inputTokens: tokens, outputTokens: 10, totalTokens: tokens + 10 }, message: { content: [{ type: 'text', text: '模拟资产状态正常。' }] } } },
    { type: 'tool/call', data: { callId: `call-${index}`, name: 'mock_status', arguments: '{}' } },
    { type: 'tool/result', data: { message: { source: { callId: `call-${index}` }, content: [{ type: 'text', text: '模拟资产状态正常。' }] } } },
    { type: 'step/end', time: 2000 + index, data: { turn: 1, step: index } },
  )
  rows.push({ type: 'turn/end', time: 1000 + calls * 1000, data: { turn: 1, reason: { kind: 'completed' } } })
  return rows.map(event => ({ session_log: 'root', event }))
}
function completeTrace(calls, tokens = 100, sessionId = 'fixture-session') {
  return [{ session_log: 'root', event: { type: 'session', id: sessionId, delegationDepth: 0 } },
    ...trace(calls, tokens).map((row, seq) => ({ ...row, event: { ...row.event, seq } }))]
}
test('输入资源使用完整 prompt，缓存命中差异不构成上下文优化', () => {
  const metrics = usage => {
    const rows = completeTrace(1)
    rows.find(row => row.event.type === 'assistant/message').event.data.usage = usage
    return computeTraceMetrics(rows, true).values
  }
  // 来自实际两个新 Session 的 DSH 归一分桶；输入总长相同。
  for (const [inputTokens, cacheReadTokens] of [[240, 2176], [496, 1920]]) {
    assert.equal(metrics({ inputTokens, cacheReadTokens, outputTokens: 50, totalTokens: 2466 }).input_tokens, 2416)
  }
  assert.equal(metrics({ inputTokens: 30, outputTokens: 10, totalTokens: 40 }).input_tokens, 30)
  assert.equal(metrics({ inputTokens: 20, cacheReadTokens: 5, cacheWriteTokens: 3, outputTokens: 10, reasoningTokens: 7 }).input_tokens, null)
  assert.equal(metrics({ inputTokens: 20, outputTokens: 10 }).input_tokens, null)
  for (const usage of [
    { inputTokens: 30, outputTokens: 10, totalTokens: 39 },
    { inputTokens: 20, cacheReadTokens: 5, cacheWriteTokens: 3, outputTokens: 10, totalTokens: 40 },
    { inputTokens: 20, cacheReadTokens: -1, outputTokens: 10, totalTokens: 30 },
    { inputTokens: 20.5, outputTokens: 10, totalTokens: 30.5 },
    { inputTokens: Number.MAX_SAFE_INTEGER, cacheReadTokens: 1, cacheWriteTokens: 0, outputTokens: 0 },
    { inputTokens: 20, outputTokens: 10, totalTokens: 30, reasoningTokens: 11 },
  ]) {
    const value = metrics(usage)
    assert.equal(value.input_tokens, null); assert.equal(value.total_tokens, null)
  }
})

test('资源比较仅目标与子会话，HUD全Run按role核对而不把独立Judge并入比较', () => {
  const rows = completeTrace(1, 100, 'target-only')
  const target = { path: '/run/evidence/U-ONE-001/trace.jsonl', rows }
  const judge = { path: '/run/evidence/U-ONE-001/judge-trace.jsonl', rows: completeTrace(1, 100, 'independent-judge') }
  const inputs = { harness_trees: { managed: { files: [] } } }
  const targetMeasurement = measureRunModelUsage('/unused-run', inputs, [target])
  const hud = measureRunModelUsage('/unused-run', inputs, [target, judge])
  const metrics = computeTraceMetrics(rows, true, [], targetMeasurement)
  assert.equal(metrics.values.actual_model_calls, hud.model_calls_by_role.target)
  assert.equal(metrics.values.actual_model_calls, 1)
  assert.equal(hud.actual_model_calls, 2)
  assert.equal(hud.model_calls_by_role.judge, 1)
  assert.equal(metrics.values.total_tokens, 110)
  assert.equal(hud.token_usage.total_tokens, 220)
  const unknown = measureRunModelUsage('/unused-run', {}, [target, judge])
  assert.equal(unknown.actual_model_calls, null)
  assert.equal(unknown.observed_model_calls, null)
  const unavailable = computeTraceMetrics(rows, true, [], unknown)
  assert.ok(Object.values(unavailable.values).every(value => value === null))
  assert.ok(unavailable.missing.some(reason => reason.includes('local-model-routes-lock-missing')))
})

test('Token 计量沿用继承边界并去重原生事件，辅助标题缺少用量时保持未知', () => {
  const parentRows = completeTrace(1, 100, 'parent')
  const history = trace(1), current = trace(1).map(row => ({ ...row, event: { ...row.event, data: { ...row.event.data, turn: 2 } } }))
  const childRows = [{ session_log: 'child', event: { type: 'session', id: 'child', isSeeded: true } },
    ...[...history, { event: { type: 'session/end-seed', data: { inherited: true } } }, ...current].map((row, seq) => ({ session_log: 'child', event: { ...row.event, seq } }))]
  assert.equal(computeTraceMetrics([...parentRows, ...parentRows, ...childRows], true).values.total_tokens, 220)
  const title = completeTrace(1)
  title.push(...[
    { type: 'session/title-llm-request', data: { titleProvider: 'llm', messageSeqs: [1], route: { provider: 'fixture', model: 'model' } } },
    { type: 'session/title', data: { messageSeqs: [1], source: { kind: 'provider', provider: 'llm', model: { provider: 'fixture', model: 'model' } } } },
  ].map((event, index) => ({ session_log: 'root', event: { ...event, seq: title.length - 1 + index } })))
  assert.equal(computeTraceMetrics(title, true).values.actual_model_calls, null, '标题请求及本地可生成的结果未证明模型调用')
  assert.equal(computeTraceMetrics(title, true).values.total_tokens, null)
  title.at(-1).event.data.model_invocation = true
  assert.equal(computeTraceMetrics(title, true).values.actual_model_calls, 2)
  assert.equal(computeTraceMetrics(title, true).values.total_tokens, null)
})

test('轨迹按模型响应统计，配置头不增调用，重试/缺采集完整性不伪造费用', () => {
  const rows = trace(2)
  rows.push({ session_log: 'root', event: { type: 'request/header', data: {} } })
  assert.equal(computeTraceMetrics(rows, true).values.model_calls, 2)
  assert.equal(computeTraceMetrics(rows, false).values.model_calls, null)
  rows.push({ session_log: 'root', event: { type: 'assistant/attempt', data: { stream: [] } } })
  assert.equal(computeTraceMetrics(rows, true).values.model_calls, null)
  assert.equal(computeTraceMetrics(rows, true).values.total_tokens, null)
})

test('退休算力变体路线逐项拒绝且保留当前business资产与历史证据', async t => {
  const root = mkdtempSync(join(tmpdir(), 'compute-retired-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const fx = createBusinessRepository(root)
  mkdirSync(join(root, 'evolution/runs/run-11111111-1111-4111-8111-111111111111'), { recursive: true })
  const handler = createAgentsHandler(root)
  await assertRetiredActions(t, (action, body) => handler(action, body, new AbortController().signal), [root],
    ['context', 'source', 'preview', 'create', 'plan-preview', 'plan-apply', 'rename', 'compare', 'confirm', 'identity-preview', 'identity-apply']
      .map(method => `compute-variants/${method}`),
    { experiment_id: fx.source, parent_experiment_id: 'EXP-alpha-001-r111111111111', source_ref: `git:${fx.commit}`, variant_name: '固定变体', human_confirmed: true })
})
