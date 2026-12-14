import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { extractGraphExecutions, measureModelUsage, normalizeTokenUsage, MODEL_LOCAL_OUTPUT_RECEIPT } from '../src/model-usage.ts'
import { hasPositiveTokenUsage, modelInvocationEvidence, observeLlm, MODEL_DELIVERY_RECEIPT } from '@harness-engineering-platform/hep-evaluation/model-attempts'

const usage = { inputTokens: 5, outputTokens: 2, totalTokens: 7 }
const event = (type, data = {}) => ({ type, data })

test('真实VAR50416的本地注册代理仍计Qwen/KEV推理，同attempt重复回执不重计', () => {
  const fixture = JSON.parse(readFileSync(new URL('./fixtures/model-usage-positive-local-registration.json', import.meta.url), 'utf8'))
  const actual = measureModelUsage(fixture.traces, { localModelRoutes: fixture.local_model_routes })
  assert.equal(actual.actual_model_calls, fixture.expected.total)
  assert.equal(actual.model_calls_by_role.target, fixture.expected.target)
  assert.equal(actual.model_calls_by_role.judge, fixture.expected.judge)
  assert.equal(actual.model_calls_by_model_role.language, fixture.expected.language)
  assert.equal(actual.model_calls_by_model_role.decision, fixture.expected.decision)
  assert.equal(actual.token_usage_complete, false)
  assert.equal(actual.token_usage, null)
})
function trace(id, body, path = '/run/evidence/U-CASE-001/trace.jsonl', seeded = false) {
  return { path, rows: [{ session_log: 'session.v4.jsonl', event: { type: 'session', id, isSeeded: seeded } },
    ...body.map((item, seq) => ({ session_log: 'session.v4.jsonl', event: { ...item, seq } }))] }
}
function turn(turn = 1, steps = 1) {
  return [event('turn/start', { turn }), ...Array.from({ length: steps }, (_, index) => {
    const step = index + 1
    return [event('step/start', { turn, step }), ...(step === 1 ? [event('request/header')] : []),
      event('assistant/message', { turn, step, usage }), event('step/end', { turn, step })]
  }).flat(), event('turn/end', { turn })]
}

const localRoute = { provider: 'deepseek-official', model: 'deepseek-flash-1017' }
const localText = ['资产编号：9106', '主机名：mock-app', '模拟数据：是']
const localOutput = (overrides = {}) => ({ ...event(MODEL_LOCAL_OUTPUT_RECEIPT, { turn: 1, step: 1, ...localRoute,
  reply_sha256: createHash('sha256').update(localText.join('\n')).digest('hex'), ...overrides }), ignorable: true })
const localReply = (overrides = {}) => ({ ...event('assistant/message', { turn: 1, step: 1, message: {
  id: 'native-reply-1', role: 'assistant', source: { kind: 'model', ...localRoute },
  content: localText.map(text => ({ type: 'text', text })),
}, ...overrides }), surfaceOp: 'append' })
const localTurn = body => trace('local-output', [event('turn/start', { turn: 1 }), event('step/start', { turn: 1, step: 1 }),
  ...body, event('step/end', { turn: 1, step: 1 }), event('turn/end', { turn: 1 })])

test('同一原生 Step 的唯一正文凭据确认可核对的零次推理', () => {
  const stream = [
    { type: 'text-chunks', time0: 1, index: 0, dt: [], texts: [localText[0]] },
    { type: 'chunk', time: 2, chunk: { type: 'finish', reason: { kind: 'stop' } } },
  ]
  const input = localTurn([localOutput(), localReply({ stream })])
  const measured = measureModelUsage([input, input])
  assert.equal(measured.actual_model_calls, 0)
  assert.equal(measured.model_calls_complete, true)
  assert.deepEqual(measured.token_usage, { input_tokens: 0, output_tokens: 0, total_tokens: 0 })
})

test('无凭据及范围、路由、正文、已提交状态或唯一性不符时保留未知', () => {
  for (const body of [
    [localReply()],
    [localOutput({ step: 2 }), localReply()],
    [localOutput({ provider: 'other-provider' }), localReply()],
    [localOutput({ reply_sha256: '0'.repeat(64) }), localReply()],
    [{ ...localOutput(), ignorable: false }, localReply()],
    [localOutput(), localReply({ interrupted: true })],
    [localOutput(), localReply({ interrupted: 'true' })],
    [localOutput(), localReply({ usage: { inputTokens: '5' } })],
    [localOutput(), localReply({ model_invocation: 'true' })],
    [localOutput(), localReply({ stream: {} })],
    [localOutput(), localReply({ stream: [{ type: 'usage', usage }] })],
    [localOutput(), localReply({ stream: [{ type: 'chunk', chunk: { type: 'usage' } }] })],
    [localOutput(), { ...localReply(), surfaceOp: 'replace' }],
    [localOutput(), localOutput(), localReply()],
    [localOutput(), localReply(), localOutput()],
  ]) {
    const result = measureModelUsage([localTurn(body)])
    assert.equal(result.actual_model_calls, null, JSON.stringify(body))
    assert.equal(result.observed_model_calls, 0)
    assert.equal(result.token_usage, null)
  }
})

test('本地声明不能抵消正向用量、原生接受水位或既有供应商凭据', () => {
  const watermark = event('session-log-deepseek/delivery-accepted', { sessionId: 'local-output', sessionFormatVersion: 4, throughSeq: 1 })
  const remoteProof = { ...event(MODEL_DELIVERY_RECEIPT, { delivery_seq: 2, ...localRoute, usage: { input: 5, output: 2, total: 7 } }), ignorable: true }
  const accepted = measureModelUsage([localTurn([watermark, localOutput(), localReply()])])
  assert.equal(accepted.actual_model_calls, null)
  assert.ok(accepted.model_calls_unknown_reasons.includes('delivery-request-association-unproven'))
  const lateAccepted = measureModelUsage([localTurn([localOutput(), localReply(), watermark])])
  assert.equal(lateAccepted.actual_model_calls, null)
  const positive = measureModelUsage([localTurn([localOutput(), localReply({ usage })])])
  assert.equal(positive.actual_model_calls, null)
  assert.equal(positive.observed_model_calls, 1)
  assert.deepEqual(positive.observed_token_usage, { input_tokens: 5, output_tokens: 2, total_tokens: 7 })
  assert.ok(positive.model_calls_unknown_reasons.includes('model-invocation-evidence-conflict'))
  const remote = measureModelUsage([localTurn([watermark, remoteProof, localReply({ usage })])])
  assert.equal(remote.actual_model_calls, 1)
  const remoteConflicting = measureModelUsage([localTurn([watermark, remoteProof, localOutput(), localReply({ usage })])])
  assert.equal(remoteConflicting.actual_model_calls, null)
  assert.equal(remoteConflicting.observed_model_calls, 1)
})

test('原生 Step 只核销与当前供应商和用量相符的一份投递', () => {
  const delivery = throughSeq => event('session-log-deepseek/delivery-accepted', { sessionId: 'local-output', sessionFormatVersion: 4, throughSeq })
  const receipt = { ...event(MODEL_DELIVERY_RECEIPT, { delivery_seq: 2, ...localRoute, usage: { input: 5, output: 2, total: 7 } }), ignorable: true }
  const reply = localReply({ usage })
  const matched = measureModelUsage([localTurn([delivery(1), receipt, reply])])
  assert.equal(matched.actual_model_calls, 1)
  assert.deepEqual(matched.token_usage, { input_tokens: 5, output_tokens: 2, total_tokens: 7 })

  const additionalDelivery = measureModelUsage([localTurn([delivery(1), delivery(2), receipt, reply])])
  assert.equal(additionalDelivery.actual_model_calls, null)
  assert.equal(additionalDelivery.observed_model_calls, 1)
  assert.deepEqual(additionalDelivery.model_calls_unknown_reasons, ['delivery-request-association-unproven'])
  assert.deepEqual(additionalDelivery.observed_token_usage, { input_tokens: 5, output_tokens: 2, total_tokens: 7 })
})

test('原生尝试结算覆盖多Step；相同配置头只有一次也能计数，重复导出不重复收费', () => {
  const input = trace('target', turn(1, 2))
  const result = measureModelUsage([input, input])
  assert.equal(result.actual_model_calls, 2)
  assert.equal(result.observed_model_calls, 2)
  assert.deepEqual(result.token_usage, { input_tokens: 10, output_tokens: 4, total_tokens: 14 })
  assert.equal(result.hard_cap_supported, false)
})

test('失败重试、业务与评审同名导出文件按真正Session ID分别统计', () => {
  const target = trace('target', [event('turn/start', { turn: 1 }), event('step/start', { turn: 1, step: 1 }),
    event('assistant/attempt', { turn: 1, step: 1, stream: [{ chunk: { type: 'usage', usage } }] }),
    event('llm/retry', { turn: 1, step: 1 }), event('llm/retry-started', { turn: 1, step: 1 }),
    event('assistant/message', { turn: 1, step: 1, usage }), event('step/end', { turn: 1, step: 1 }), event('turn/end', { turn: 1 })])
  const judge = trace('judge', turn(), '/run/evidence/U-CASE-001/judge-trace.jsonl')
  const result = measureModelUsage([target, judge])
  assert.equal(result.actual_model_calls, 3)
  assert.equal(result.failed_model_calls, 1)
  assert.deepEqual(result.model_calls_by_role, { target: 2, judge: 1, analysis: 0 })
})

const emptyAttempt = () => event('assistant/attempt', { turn: 2, step: 1, stream: [] })
const delivery = (sessionId = 'failed', throughSeq = 6, sessionFormatVersion = 4) =>
  event('session-log-deepseek/delivery-accepted', { sessionId, throughSeq, sessionFormatVersion })
function failedTurn(body) {
  return trace('failed', [...turn(), event('turn/start', { turn: 2 }), event('step/start', { turn: 2, step: 1 }),
    ...body, event('step/end', { turn: 2, step: 1 }), event('turn/end', { turn: 2 })])
}

test('空attempt可能来自Provider前的中间件失败，既不补成一次调用也不按零结算', () => {
  const input = failedTurn([emptyAttempt()])
  const result = measureModelUsage([input, input])
  assert.equal(result.actual_model_calls, null)
  assert.equal(result.observed_model_calls, 1)
  assert.equal(result.failed_model_calls, null)
  assert.equal(result.observed_failed_model_calls, 0)
  assert.ok(result.model_calls_unknown_reasons.includes('attempt-invocation-unproven'))
  assert.equal(result.token_usage, null)
  assert.deepEqual(result.observed_token_usage, { input_tokens: 5, output_tokens: 2, total_tokens: 7 })
})

test('只有Session水位的HTTP接受不能归属当前step或并发标题，空失败保持未知', () => {
  // turn() 占 seq0..5，失败 Step 从 seq7 开始，标记必须覆盖本次边界。
  const result = measureModelUsage([failedTurn([delivery('failed', 7), emptyAttempt()])])
  assert.equal(result.actual_model_calls, null)
  assert.equal(result.observed_model_calls, 1)
  assert.equal(result.failed_model_calls, null)
  assert.ok(result.model_calls_unknown_reasons.includes('delivery-request-association-unproven'))
  assert.equal(result.token_usage, null)
  for (const marker of [delivery('other', 7), delivery('failed', 5), delivery('failed', 7, 3), delivery('failed', 8)]) {
    const invalid = measureModelUsage([failedTurn([marker, emptyAttempt()])])
    assert.equal(invalid.actual_model_calls, null)
    assert.equal(invalid.observed_model_calls, 1)
  }
  const auxiliary = measureModelUsage([failedTurn([titleRequest(), delivery('failed', 8), emptyAttempt(), titleResult()])])
  assert.equal(auxiliary.actual_model_calls, null, '只有Session身份的并发标题接受标记不能归到主尝试')
  assert.equal(auxiliary.observed_model_calls, 1)
})

test('retry可来自本地dispatch前失败，不能把未知attempt或替代请求补成调用', () => {
  const retry = [event('llm/retry', { turn: 2, step: 1 }), event('llm/retry-started', { turn: 2, step: 1 })]
  const completed = measureModelUsage([failedTurn([emptyAttempt(), ...retry, event('assistant/message', { turn: 2, step: 1, usage })])])
  assert.equal(completed.actual_model_calls, null)
  assert.equal(completed.observed_model_calls, 2)
  assert.equal(completed.observed_failed_model_calls, 0)
  assert.deepEqual(completed.observed_token_usage, { input_tokens: 10, output_tokens: 4, total_tokens: 14 })
  for (const prefix of [[], [delivery('failed', 7)]]) {
    const unresolved = measureModelUsage([failedTurn([...prefix, emptyAttempt(), ...retry, emptyAttempt()])])
    assert.equal(unresolved.actual_model_calls, null)
    assert.equal(unresolved.observed_model_calls, 1)
    assert.equal(unresolved.observed_failed_model_calls, 0)
    assert.ok(unresolved.model_calls_unknown_reasons.includes('attempt-invocation-unproven'))
  }
  const invalid = measureModelUsage([failedTurn([emptyAttempt(), event('llm/retry', { turn: 2, step: 2 })])])
  assert.equal(invalid.actual_model_calls, null)
  assert.equal(invalid.observed_model_calls, 1)
})

test('仅HTTP弱观察或retry-started不证明已发推理，保留在途未知', () => {
  const open = trace('failed', [event('turn/start', { turn: 1 }), event('step/start', { turn: 1, step: 1 }), delivery('failed', 1)])
  const result = measureModelUsage([open, open])
  assert.equal(result.actual_model_calls, null)
  assert.equal(result.observed_model_calls, 0)
  assert.equal(result.observed_failed_model_calls, 0)
  assert.ok(result.model_calls_unknown_reasons.includes('request-lifecycle-in-progress'))
  const retry = measureModelUsage([failedTurn([emptyAttempt(), event('llm/retry', { turn: 2, step: 1 }), event('llm/retry-started', { turn: 2, step: 1 })])])
  assert.equal(retry.actual_model_calls, null)
  assert.equal(retry.observed_model_calls, 1)
  assert.equal(retry.observed_failed_model_calls, 0)
})

test('明确调用或正用量证明失败调用，普通finish及HTTP错误阶段不明仍为unknown', () => {
  for (const attempt of [event('assistant/attempt', { turn: 2, step: 1, stream: [], model_invocation: true }),
    event('assistant/attempt', { turn: 2, step: 1, stream: [{ chunk: { type: 'usage', usage } }] })]) {
    const result = measureModelUsage([failedTurn([attempt])])
    assert.equal(result.actual_model_calls, 2)
    assert.equal(result.failed_model_calls, 1)
    assert.equal(result.token_usage, null)
    if (attempt.data.stream.some(item => item.chunk.type === 'usage'))
      assert.deepEqual(result.observed_token_usage, { input_tokens: 10, output_tokens: 4, total_tokens: 14 })
  }
  for (const failure of [{ status: 503 }, { requestId: 'provider-preflight-request' }]) {
    const result = measureModelUsage([failedTurn([event('assistant/attempt', { turn: 2, step: 1,
      stream: [{ chunk: { type: 'finish', reason: { kind: 'aborted', failure } } }] })])])
    assert.equal(result.actual_model_calls, null, 'Files API等推理之前的请求同样可能携HTTP错误')
    assert.equal(result.observed_model_calls, 1)
    assert.equal(result.observed_failed_model_calls, 0)
  }
  const local = measureModelUsage([failedTurn([event('assistant/attempt', { turn: 2, step: 1, stream: [], model_invocation: false })])])
  assert.equal(local.actual_model_calls, 1)
  assert.equal(local.failed_model_calls, 0)
  assert.deepEqual(local.token_usage, { input_tokens: 5, output_tokens: 2, total_tokens: 7 })
})

test('缺失失败结算或在途请求保留unknown，同时保留已观察请求下界', () => {
  const input = trace('target', [...turn(), event('turn/start', { turn: 2 }), event('step/start', { turn: 2, step: 1 })])
  const result = measureModelUsage([input])
  assert.equal(result.actual_model_calls, null)
  assert.equal(result.observed_model_calls, 1)
  assert.ok(result.model_calls_unknown_reasons.includes('request-lifecycle-in-progress'))
  const failed = trace('target', [event('turn/start', { turn: 1 }), event('step/start', { turn: 1, step: 1 }),
    event('step/end', { turn: 1, step: 1 }), event('turn/end', { turn: 1 })])
  assert.equal(measureModelUsage([failed]).actual_model_calls, null)
})

test('明确标记的一次压缩请求计入，失败或未知压缩不猜测调用数', () => {
  const compact = trace('analysis', [event('compaction/start', { compactionId: 'compact' }),
    event('compaction/summary', { compactionId: 'compact', llmStreamCall: true, usage }),
    event('compaction/end', { compactionId: 'compact' }), ...turn()], '/run/evidence/analysis/scene-01/attempt-01/trace.jsonl')
  const result = measureModelUsage([compact])
  assert.equal(result.actual_model_calls, 2)
  assert.equal(result.model_calls_by_role.analysis, 2)
  const failed = trace('failed', [event('compaction/start', { compactionId: 'compact' }), event('compaction/end', { compactionId: 'compact', error: 'failed' })])
  assert.equal(measureModelUsage([failed]).actual_model_calls, null)
})

test('fork继承的历史请求不再次计数，缺Token用量不伪造费用', () => {
  const old = turn()
  const fresh = turn(2)
  const child = trace('child', [...old, event('session/end-seed', { inherited: true }), ...fresh], '/run/evidence/U-CASE-001/trace.jsonl', true)
  const result = measureModelUsage([trace('parent', old), child])
  assert.equal(result.actual_model_calls, 2)
  const noUsage = trace('no-usage', turn().map(item => item.type === 'assistant/message' ? event(item.type, { turn: 1, step: 1 }) : item))
  assert.equal(measureModelUsage([noUsage]).actual_model_calls, null)
  assert.equal(measureModelUsage([noUsage]).observed_model_calls, 0)
  assert.equal(measureModelUsage([noUsage]).token_usage, null)
})

const titleRequest = () => event('session/title-llm-request', { titleProvider: 'first-prompt', messageSeqs: [2], route: { provider: 'provider', model: 'model' } })
const titleResult = (proof = {}) => event('session/title', { ...proof, messageSeqs: [2], source: { kind: 'provider', provider: 'first-prompt', model: { provider: 'provider', model: 'model' } } })

test('带明确推理回执的业务/评审标题计入角色，重复导出不重计、缺Token仍未知', () => {
  const target = trace('target-title', [titleRequest(), ...turn(), titleResult({ model_invocation: true })])
  const judge = trace('judge-title', [titleRequest(), ...turn(), titleResult({ model_invocation: true })], '/run/evidence/U-CASE-001/judge-trace.jsonl')
  const result = measureModelUsage([target, judge, target])
  assert.equal(result.actual_model_calls, 4)
  assert.equal(result.auxiliary_model_calls, 2)
  assert.equal(result.auxiliary_requests_observed, 2)
  assert.deepEqual(result.model_calls_by_role, { target: 2, judge: 2, analysis: 0 })
  assert.equal(result.token_usage, null)
  assert.equal(result.token_usage_complete, false)
  assert.deepEqual(result.observed_token_usage, { input_tokens: 10, output_tokens: 4, total_tokens: 14 })
})

test('辅助标题只有预发送记录时不假定已发出或失败为零，保留主请求观测下界', () => {
  const result = measureModelUsage([trace('unsettled-title', [titleRequest(), ...turn()])])
  assert.equal(result.actual_model_calls, null)
  assert.equal(result.observed_model_calls, 1)
  assert.equal(result.auxiliary_model_calls, 0)
  assert.equal(result.failed_model_calls, null)
  assert.ok(result.model_calls_unknown_reasons.includes('auxiliary-title-request-outcome-missing'))
  assert.equal(result.token_usage, null)
  assert.deepEqual(result.observed_token_usage, { input_tokens: 5, output_tokens: 2, total_tokens: 7 })
  const retry = measureModelUsage([trace('title-retry', [titleRequest(), titleRequest(), ...turn(), titleResult()])])
  assert.equal(retry.actual_model_calls, null)
  assert.equal(retry.observed_model_calls, 1)
  const preparing = measureModelUsage([trace('title-preparing', [event('session/title', { source: { kind: 'fallback' } }), ...turn()])])
  assert.equal(preparing.actual_model_calls, null, '标题仍在prepareCall且尚未写请求记录，主Turn结束也不能宣称总调用已封闭')
  assert.equal(preparing.observed_model_calls, 1)
})

test('手动固定标题不增加模型调用，fork继承标题不重算', () => {
  const manual = trace('case-title', [event('session/title', { title: 'U-CASE-001', source: { kind: 'user' } }), ...turn()])
  assert.equal(measureModelUsage([manual]).actual_model_calls, 1)
  const child = trace('child-title', [titleRequest(), titleResult(), event('session/end-seed', { inherited: true }), ...turn()], '/run/evidence/U-CASE-001/trace.jsonl', true)
  assert.equal(measureModelUsage([child]).auxiliary_model_calls, 0)
})

test('受控无推理实现保持0；未知provider只有文字结算时不猜调用数', () => {
  const withRoute = route => trace('local', turn().map(item => item.type === 'request/header'
    ? event(item.type, { header: { config: route } }) : item.type === 'assistant/message' ? event(item.type, { turn: 1, step: 1 }) : item))
  for (const route of [{ provider: 'threat-analysis-delivery', model: 'fixed-summary' }, { provider: 'harness-code-only', model: 'workflow-v1', reasoningEffort: 'off' }, { provider: 'harness-workflow', model: 'hybrid-v1', reasoningEffort: 'off' }]) {
    const local = measureModelUsage([withRoute(route)])
    assert.equal(local.actual_model_calls, 0)
    assert.equal(local.model_calls_complete, true)
    assert.deepEqual(local.token_usage, { input_tokens: 0, output_tokens: 0, total_tokens: 0 })
  }
  const unknown = measureModelUsage([withRoute({ provider: 'unknown-local-looking-provider', model: 'fixed-summary' })])
  assert.equal(unknown.actual_model_calls, null)
  assert.equal(unknown.observed_model_calls, 0)
  assert.equal(unknown.token_usage, null)
})

test('本地注册不证明无推理，根/子/标题的强阳性均保留，只有注册项无证据为unknown', () => {
  const registered = { provider: 'audit-local-proxy', model: 'remote-gpu-model' }
  const withRoute = (id, proof) => trace(id, turn().map(item => item.type === 'request/header'
    ? event(item.type, { header: { config: registered } })
    : item.type === 'assistant/message' ? event(item.type, { turn: 1, step: 1, ...proof }) : item))
  const root = withRoute('root-local', { usage }), child = withRoute('child-local', { model_invocation: true })
  child.rows.forEach(row => { row.session_log = 'subagents/child/session.v4.jsonl' })
  const title = trace('title-local', [
    event('session/title-llm-request', { titleProvider: 'first-prompt', messageSeqs: [2], route: registered }),
    event('session/title', { model_invocation: true, messageSeqs: [2], source: { kind: 'provider', provider: 'first-prompt', model: registered } }),
  ])
  const result = measureModelUsage([root, child, title], { localModelRoutes: [registered] })
  assert.equal(result.actual_model_calls, 3)
  assert.equal(result.auxiliary_model_calls, 1)
  assert.equal(result.auxiliary_requests_observed, 1)
  assert.equal(result.token_usage, null)
  for (const proof of [{}, { usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 } }]) {
    const uncertain = measureModelUsage([withRoute('only-registered', proof)], { localModelRoutes: [registered] })
    assert.equal(uncertain.actual_model_calls, null)
    assert.equal(uncertain.observed_model_calls, 0)
  }
  const none = measureModelUsage([withRoute('explicit-zero', { model_invocation: false })], { localModelRoutes: [registered] })
  assert.equal(none.actual_model_calls, 0)
})

test('graph强阳性胜过注册项，重复同attempt去重；相反事实为unknown不折0', () => {
  const registered = { provider: 'audit-local-proxy', model: 'remote-gpu-model' }
  const rows = (id, proof) => [
    { ...registered, attempt_id: id, execution_id: 'graph', role: 'target', time: 1, status: 'started' },
    { ...registered, attempt_id: id, execution_id: 'graph', role: 'target', time: 2, status: 'completed', ...proof },
  ]
  const attempts = rows('positive', { model_invocation: true, usage })
  const result = measureModelUsage([], { requireSessionTrace: false, localModelRoutes: [registered], attempts: [...attempts, ...attempts] })
  assert.equal(result.actual_model_calls, 1)
  assert.deepEqual(result.token_usage, { input_tokens: 5, output_tokens: 2, total_tokens: 7 })
  const conflict = measureModelUsage([], { requireSessionTrace: false, attempts: rows('conflict', { model_invocation: false, usage }) })
  assert.equal(conflict.actual_model_calls, null)
  assert.ok(conflict.model_calls_unknown_reasons.includes('model-invocation-evidence-conflict'))
  for (const proof of [{}, { usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 } }])
    assert.equal(measureModelUsage([], { requireSessionTrace: false, localModelRoutes: [registered], attempts: rows('unknown', proof) }).actual_model_calls, null)
  assert.equal(measureModelUsage([], { requireSessionTrace: false, attempts: rows('zero', { model_invocation: false }) }).actual_model_calls, 0)
})

test('压缩自身正用量不被注册项排除，llmStreamCall仅框架事实且边界仍核对', () => {
  const registered = { provider: 'audit-local-proxy', model: 'remote-gpu-model' }
  const compact = (route, proof, withStart = true) => trace('compact-declared', [
    ...(withStart ? [event('compaction/start', { compactionId: 'one' })] : []),
    event('compaction/summary', { compactionId: 'one', llmStreamCall: true, ...route, ...proof }),
    event('compaction/end', { compactionId: 'one' }),
  ])
  assert.equal(measureModelUsage([compact(registered, { usage })], { localModelRoutes: [registered] }).actual_model_calls, 1)
  assert.equal(measureModelUsage([compact(registered, {})], { localModelRoutes: [registered] }).actual_model_calls, null)
  const pure = { provider: 'harness-code-only', model: 'workflow-v1' }
  assert.equal(measureModelUsage([compact(pure, {})]).actual_model_calls, 0)
  const conflict = measureModelUsage([compact(registered, { usage, model_invocation: false })])
  assert.equal(conflict.actual_model_calls, null)
  assert.ok(conflict.model_calls_unknown_reasons.includes('model-invocation-evidence-conflict'))
  const missing = measureModelUsage([compact(registered, { usage }, false)])
  assert.equal(missing.actual_model_calls, null)
  assert.ok(missing.model_calls_unknown_reasons.includes('compaction-boundary-missing'))
})

test('原生结算用实际source核对，图内或多份Header不能把当前外部响应折成零', () => {
  const pure = { provider: 'harness-workflow', model: 'hybrid-v1' }
  const external = { provider: 'actual-proxy', model: 'remote' }
  const input = trace('source-route', [event('turn/start', { turn: 1 }), event('step/start', { turn: 1, step: 1 }),
    event('request/header', { header: { config: pure } }),
    event('assistant/message', { turn: 1, step: 1, usage, message: { source: { kind: 'model', ...external } } }),
    event('step/end', { turn: 1, step: 1 }), event('turn/end', { turn: 1 })])
  assert.equal(measureModelUsage([input]).actual_model_calls, 1)
  const local = structuredClone(input)
  Object.assign(local.rows.find(row => row.event.type === 'assistant/message').event.data, {
    usage: undefined, message: { source: { kind: 'model', ...pure } },
  })
  assert.equal(measureModelUsage([local]).actual_model_calls, 0)
  const conflict = structuredClone(input)
  conflict.rows.find(row => row.event.type === 'assistant/message').event.data.model_invocation = false
  assert.ok(measureModelUsage([conflict]).model_calls_unknown_reasons.includes('model-invocation-evidence-conflict'))
  const ambiguous = trace('ambiguous-header', [event('turn/start', { turn: 1 }), event('step/start', { turn: 1, step: 1 }),
    event('request/header', { header: { config: pure } }), event('request/header', { header: { config: external } }),
    event('assistant/message', { turn: 1, step: 1 }), event('step/end', { turn: 1, step: 1 }), event('turn/end', { turn: 1 })])
  assert.equal(measureModelUsage([ambiguous]).actual_model_calls, null)
})

test('强用量严格核对数值，零快照与损坏快照均不升级为推理证据', () => {
  assert.equal(hasPositiveTokenUsage({ inputTokens: 1, outputTokens: 0 }), true)
  for (const value of [{ inputTokens: 0, outputTokens: 0, totalTokens: 0 },
    { ...usage, inputTokens: true }, { ...usage, outputTokens: -1 }, { ...usage, outputTokens: 0.5 },
    { ...usage, inputTokens: Number.MAX_SAFE_INTEGER + 1 }, { ...usage, reasoningTokens: true },
    { ...usage, totalTokens: 1 }]) assert.equal(hasPositiveTokenUsage(value), false)
  assert.equal(modelInvocationEvidence({}, [{ model_invocation: false, usage }]), 'conflict')
  assert.equal(modelInvocationEvidence({ provider: 'harness-code-only', model: 'workflow-v1' }, [{ usage }]), 'conflict')
  const started = { attempt_id: 'started-intent', execution_id: 'graph', time: 1, status: 'started', model_invocation: true }
  assert.equal(measureModelUsage([], { requireSessionTrace: false, attempts: [started, { ...started, time: 2, status: 'completed', model_invocation: undefined }] }).observed_model_calls, 0)
})

test('标题结算同样拒绝相反证据，实际阳性不被请求注册位置覆盖', () => {
  const result = measureModelUsage([trace('title-conflict', [titleRequest(), titleResult({ model_invocation: false, usage })])])
  assert.equal(result.actual_model_calls, null)
  assert.ok(result.model_calls_unknown_reasons.includes('model-invocation-evidence-conflict'))
})

test('同attempt前面的正用量不被末次零值或损坏快照覆盖，调用与Token完整性分开', () => {
  const input = proof => trace('all-usage', [event('turn/start', { turn: 1 }), event('step/start', { turn: 1, step: 1 }),
    event('assistant/message', { turn: 1, step: 1, ...proof }), event('step/end', { turn: 1, step: 1 }), event('turn/end', { turn: 1 })])
  const conflict = measureModelUsage([input({ model_invocation: false, usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
    stream: [{ chunk: { type: 'usage', usage } }] })])
  assert.equal(conflict.actual_model_calls, null)
  assert.ok(conflict.model_calls_unknown_reasons.includes('model-invocation-evidence-conflict'))
  const proven = measureModelUsage([input({ stream: [{ chunk: { type: 'usage', usage } },
    { chunk: { type: 'usage', usage: { inputTokens: -1, outputTokens: 0 } } }] })])
  assert.equal(proven.actual_model_calls, 1)
  assert.equal(proven.token_usage, null)
})

test('统一Token桶核对缓存、reasoning与缺失aggregate，缓存命中不是零输入', () => {
  assert.deepEqual(normalizeTokenUsage({ inputTokens: 20, cacheReadTokens: 5, cacheWriteTokens: 3, outputTokens: 10, reasoningTokens: 7, totalTokens: 38 }), { input: 28, output: 10, total: 38 })
  assert.deepEqual(normalizeTokenUsage({ inputTokens: 20, cacheReadTokens: 5, cacheWriteTokens: 3, outputTokens: 10 }), { input: 28, output: 10, total: null })
  assert.equal(normalizeTokenUsage({ inputTokens: 20, cacheReadTokens: 5, cacheWriteTokens: 3, outputTokens: 10, totalTokens: 40 }), null)
  assert.equal(normalizeTokenUsage({ inputTokens: 20, outputTokens: 10, reasoningTokens: 11, totalTokens: 30 }), null)
})

test('prepared observer透传原生调用，累计usage只结算最后快照且原始事实不含输入或错误秘密', async () => {
  const records = [], config = { provider: 'real', model: 'model' }, signal = new AbortController().signal
  const preparedConfig = { ...config, model: 'resolved' }, request = { ...preparedConfig, signal, messages: [{ content: 'private-prompt' }] }
  const model = { async prepareCall(actual, receivedSignal) {
    assert.equal(actual, config); assert.equal(receivedSignal, signal)
    return { config: preparedConfig, async *stream(actualRequest) {
      assert.equal(actualRequest, request)
      yield { type: 'usage', usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 } }
      yield { type: 'usage', usage: { ...usage, private_key: 'private-extra-field' } }
      yield { type: 'finish', reason: { kind: 'stop' } }
    } }
  } }
  const observed = observeLlm(model, { execution_id: 'graph-one', role: 'target', recordAttempt() {} }, row => { records.push(structuredClone(row)) })
  const call = await observed.prepareCall(config, signal)
  for await (const chunk of call.stream(request)) assert.ok(chunk.type)
  const result = measureModelUsage([], { attempts: [...records, ...records], requireSessionTrace: false })
  assert.equal(result.actual_model_calls, 1)
  assert.deepEqual(result.token_usage, { input_tokens: 5, output_tokens: 2, total_tokens: 7 })
  assert.equal(records.at(-1).model, 'resolved')
  assert.equal(records.at(-1).model_invocation, true)
  assert.doesNotMatch(JSON.stringify(records), /private-prompt|private-extra-field|recordAttempt/)
  const failure = []
  const failing = observeLlm({ async prepareCall() { throw new Error('private-key-in-error') } }, { execution_id: 'prepare-failed' }, row => { failure.push(row) })
  await assert.rejects(() => failing.prepareCall(config, signal), /private-key-in-error/)
  assert.equal(measureModelUsage([], { attempts: failure, requireSessionTrace: false }).actual_model_calls, 0)
  assert.doesNotMatch(JSON.stringify(failure), /private-key-in-error/)
})

test('prepare成功后stream在Provider前失败或取消保留尝试，但实际调用数仍为未知下界', async () => {
  for (const kind of ['middleware', 'cancelled', 'local-error-finish']) {
    const attempts = [], controller = new AbortController()
    const model = observeLlm({ async prepareCall() { return { config: { provider: 'real', model: 'model' }, async *stream() {
      if (kind === 'cancelled') { controller.abort(); controller.signal.throwIfAborted() }
      if (kind === 'local-error-finish') { yield { type: 'finish', reason: { kind: 'error', failure: { code: 'LOCAL_INPUT_INVALID' } } }; return }
      throw new Error('中间件在Provider派发前失败')
    } } } }, { execution_id: `pre-dispatch-${kind}` }, row => attempts.push(row))
    const prepared = await model.prepareCall({}, controller.signal)
    try { for await (const _chunk of prepared.stream({ signal: controller.signal })) {} } catch {}
    assert.deepEqual(attempts.map(row => row.status), ['preparing', 'started', kind === 'cancelled' ? 'cancelled' : 'failed'])
    const result = measureModelUsage([], { attempts, requireSessionTrace: false })
    assert.equal(result.actual_model_calls, null)
    assert.equal(result.observed_model_calls, 0)
    assert.equal(result.failed_model_calls, null)
    assert.equal(result.token_usage, null)
    assert.ok(result.model_calls_unknown_reasons.includes('graph-attempt-invocation-unproven'))
    assert.equal(attempts.at(-1).model_invocation, undefined, '未证明已派发也未证明零调用')
  }
})

test('observer不凭文本、普通finish或调用意图造true，纯本地与相反用量分别保留', async () => {
  for (const mode of ['plain', 'intent', 'zero', 'contradiction', 'malformed']) {
    const attempts = []
    const context = { execution_id: mode, ...(mode === 'intent' ? { model_invocation: true }
      : ['zero', 'contradiction'].includes(mode) ? { model_invocation: false } : {}) }
    const observed = observeLlm({ async prepareCall() { return { config: { provider: 'registered', model: 'adapter' }, async *stream() {
      if (mode === 'contradiction') yield { type: 'usage', usage }
      if (mode === 'malformed') yield { type: 'usage', usage: { ...usage, reasoningTokens: 'private-invalid-value' } }
      yield { type: 'text-delta', text: '固定输出同样可产文字' }
      yield { type: 'finish', reason: { kind: 'stop' } }
    } } } }, context, row => attempts.push(row))
    const prepared = await observed.prepareCall({})
    for await (const _chunk of prepared.stream({})) {}
    const result = measureModelUsage([], { attempts, requireSessionTrace: false })
    assert.equal(result.actual_model_calls, mode === 'zero' ? 0 : null)
    if (mode === 'contradiction') assert.ok(result.model_calls_unknown_reasons.includes('model-invocation-evidence-conflict'))
    else assert.notEqual(attempts.at(-1).model_invocation, true)
    assert.doesNotMatch(JSON.stringify(attempts), /private-invalid-value|固定输出/)
  }
})

test('图内错误和取消保留调用阳性，单独HTTP状态或requestId不证明已发推理', async () => {
  for (const kind of ['http-error', 'request-id', 'chunk-then-error', 'consumer-close']) {
    const attempts = []
    const model = observeLlm({ async prepareCall() { return { config: {}, async *stream() {
      if (kind === 'http-error' || kind === 'request-id') {
        yield { type: 'finish', reason: { kind: 'error', failure: kind === 'http-error' ? { status: 503 } : { requestId: 'provider-request' } } }; return
      }
      yield { type: 'usage', usage }
      yield { type: 'text-delta', text: '实际响应' }
      throw new Error('响应中断')
    } } } }, { execution_id: `proven-${kind}` }, row => attempts.push(row))
    const prepared = await model.prepareCall({})
    try { for await (const _chunk of prepared.stream({})) { if (kind === 'consumer-close') break } } catch {}
    const proven = ['chunk-then-error', 'consumer-close'].includes(kind)
    assert.equal(attempts.at(-1).model_invocation, proven ? true : undefined)
    const result = measureModelUsage([], { attempts, requireSessionTrace: false })
    assert.equal(result.actual_model_calls, proven ? 1 : null)
    assert.equal(result.failed_model_calls, proven ? 1 : null)
    assert.equal(result.observed_model_calls, proven ? 1 : 0)
    assert.equal(result.token_usage, null)
    if (['chunk-then-error', 'consumer-close'].includes(kind))
      assert.deepEqual(result.observed_token_usage, { input_tokens: 5, output_tokens: 2, total_tokens: 7 })
  }
})

function graphTrace(overrides = {}, attemptOverrides = {}) {
  const identity = { execution_id: 'graph-a', session_id: 'target-graph', tool_call_id: 'call-a', role: 'target' }
  const model_attempts = [{ ...identity, attempt_id: 'attempt-a', time: 1, status: 'started', ...attemptOverrides },
    { ...identity, attempt_id: 'attempt-a', time: 2, status: 'completed', usage, ...attemptOverrides }]
  const graph_execution = { ...identity, complete: true, model_attempts, ...overrides }
  return trace('target-graph', [...turn(), event('tool/call', { callId: 'call-a', name: 'workflow' }),
    event('tool/result', { meta: { graph_execution }, message: { source: { callId: 'call-a' }, content: [{ type: 'text', text: JSON.stringify({ graph_execution }) }] } })])
}

test('原始工具回执验证Session/call关联，meta与JSON重复图事实和重复导出只计一次', () => {
  const input = graphTrace()
  const graph = extractGraphExecutions(input.rows)
  assert.equal(graph.executions.length, 1)
  assert.deepEqual(graph.unknown_reasons, [])
  const result = measureModelUsage([input, input], { attempts: graph.attempts })
  assert.equal(result.actual_model_calls, 2)
  assert.deepEqual(result.token_usage, { input_tokens: 10, output_tokens: 4, total_tokens: 14 })
  assert.equal(measureModelUsage([graphTrace({ session_id: 'other' })]).actual_model_calls, null)
  assert.equal(measureModelUsage([graphTrace({ complete: false })]).actual_model_calls, null)
  assert.equal(measureModelUsage([graphTrace({}, { tool_call_id: 'another-call' })]).actual_model_calls, null)
})

test('已证明派发的图内失败和取消仍计调用，无usage不当零；未结算与相同ID冲突保留未知', () => {
  const start = { attempt_id: 'one', execution_id: 'graph', role: 'target', time: 1, status: 'started', model_invocation: true }
  const failed = { ...start, time: 2, status: 'cancelled' }
  const result = measureModelUsage([], { attempts: [start, failed], requireSessionTrace: false })
  assert.equal(result.actual_model_calls, 1); assert.equal(result.failed_model_calls, 1); assert.equal(result.token_usage, null)
  assert.equal(measureModelUsage([], { attempts: [start], requireSessionTrace: false }).actual_model_calls, null)
  assert.equal(measureModelUsage([], { attempts: [start, failed, { ...failed, status: 'completed', usage }], requireSessionTrace: false }).actual_model_calls, null)
})

test('fork继承的图保持父身份且不重新关联收费，新图只计seed分界之后', () => {
  const parent = graphTrace()
  const inherited = parent.rows.filter(row => row.event.type !== 'session').map(row => { const { seq, ...event } = row.event; return event })
  const graph_execution = { execution_id: 'child-graph', session_id: 'child-session', tool_call_id: 'new-call', complete: true, model_attempts: [] }
  const child = trace('child-session', [...inherited, event('session/end-seed', { inherited: true }), ...turn(2),
    event('tool/call', { callId: 'new-call', name: 'workflow' }), event('tool/result', { meta: { graph_execution }, message: { source: { callId: 'new-call' } } })], '/run/evidence/U-CASE-002/trace.jsonl', true)
  const graphs = extractGraphExecutions(child.rows)
  assert.deepEqual(graphs.unknown_reasons, [])
  assert.deepEqual(graphs.executions.map(item => item.execution_id), ['child-graph'])
  assert.equal(extractGraphExecutions(parent.rows).executions[0].session_id, 'target-graph')
  const result = measureModelUsage([parent, child, child])
  assert.equal(result.actual_model_calls, 3, '父版原生1+图内1，子版仅新原生1')
  const missing = trace('child-without-boundary', [...inherited, ...turn(2)], '/run/evidence/U-CASE-002/trace.jsonl', true)
  assert.ok(extractGraphExecutions(missing.rows).unknown_reasons.includes('seed-boundary-missing'))
  assert.equal(extractGraphExecutions(missing.rows).executions.length, 0)
  assert.equal(measureModelUsage([missing]).actual_model_calls, null)
})

test('原生嵌套工具trace的子图按各自call身份递归计量，关联错误不按零', () => {
  const identity = { execution_id: 'child-graph', session_id: 'target-graph', tool_call_id: 'child-call', role: 'target' }
  const child = { ...identity, complete: true, model_attempts: [
    { ...identity, attempt_id: 'child-attempt', time: 1, status: 'started' },
    { ...identity, attempt_id: 'child-attempt', time: 2, status: 'completed', usage },
  ] }
  const parent = graphTrace({ trace: [{ call_id: 'child-call', meta: { graph_execution: child } }] })
  assert.equal(extractGraphExecutions(parent.rows).executions.length, 2)
  assert.equal(measureModelUsage([parent, parent]).actual_model_calls, 3)
  assert.equal(measureModelUsage([graphTrace({ trace: [{ call_id: 'wrong', meta: { graph_execution: child } }] })]).actual_model_calls, null)
  assert.equal(measureModelUsage([graphTrace({ trace: {} })]).actual_model_calls, null)
  assert.equal(measureModelUsage([graphTrace({ model_attempts: [null] })]).actual_model_calls, null)
})
