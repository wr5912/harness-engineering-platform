import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { compileRecords } from '../../src/kev-data/dataset-compiler.mts'
import type { JsonRecord } from '../../src/kev-data/native-input.mts'
import { auditTraceRows, parseTrace } from '../../src/kev-data/trace-audit.mts'
import type { TraceRow } from '../../src/kev-data/trace-evidence.mts'
import { buildRoutingInput } from '@harness-engineering-platform/hep-compute-variants/trace-routing-profile'
import { routingContractDefinition, routingContractVersion, routingProfile, routingStateVersion } from '../../src/kev-data/trace-routing-profile.mts'
import type { TraceSnapshot } from '../../src/kev-data/trace-sample-record.mts'
import { buildTraceSample, extractSamples } from '../../contracts/trace-samples.ts'

const request = '请整理这份合成天气记录。'
const log = 'synthetic-weather.jsonl'
const syntheticRoutingRequest = '请研判这个人工合成的告警。'

function userMessage(text: string, kind = 'user', extraContent: JsonRecord[] = []): JsonRecord {
  return { type: 'user/message', surfaceOp: 'append', data: { role: 'user', source: { kind }, content: [{ type: 'text', text }, ...extraContent] } }
}

function assistantMessage(step: number, content: JsonRecord[], turn = 1): JsonRecord {
  return { type: 'assistant/message', surfaceOp: 'append', data: { turn, step,
    message: { role: 'assistant', source: { kind: 'model' }, content } } }
}

function traceEvents(input = userMessage(request), prefix: JsonRecord[] = [], weather = '晴', final = '合成结语甲。', recorded = {
  name: 'fictional-weather-tag', arguments: JSON.stringify({ weather }), response: `合成回执：${weather}`,
}): JsonRecord[] {
  const callId = 'archived-weather-tag'
  const { name, arguments: recordedArguments, response } = recorded
  // 此处只有人工编写的历史事件，不提供或执行任何工具。
  return [...prefix, input,
    { type: 'request/header', data: { header: { config: { model: 'synthetic' }, tools: [{ name, description: '合成天气标签', parameters: { type: 'object' } }] } } },
    assistantMessage(1, [{ type: 'tool-call', id: callId, name, arguments: recordedArguments }]),
    { type: 'tool/call', data: { turn: 1, step: 1, callId, name, arguments: recordedArguments } },
    { type: 'tool/result', surfaceOp: 'append', sourceEventSeqs: [prefix.length + 3], data: { turn: 1, step: 1,
      message: { role: 'tool', source: { kind: 'tool', callId }, toolCallId: callId, content: [{ type: 'text', text: response }], isError: false } } },
    assistantMessage(2, [{ type: 'text', text: final }]),
  ]
}

function syntheticRoutingEvents(name = 'synthetic_lookup') {
  return traceEvents(userMessage(syntheticRoutingRequest), [], '晴', 'Artificial result.', {
    name, arguments: '{}', response: '{"status":"COMPLETE","synthetic_result":"benign"}',
  })
}

function wrap(events: JsonRecord[], session: JsonRecord = {}): TraceRow[] {
  const header = { type: 'session', version: 4, id: log, isSeeded: false, ...session }
  return [{ line: 1, session_log: log, event: header },
    ...events.map((event, seq) => ({ line: seq + 2, session_log: log, event: { ...event, seq } }))]
}

function snapshots(events = traceEvents(), session?: JsonRecord) {
  return auditTraceRows(wrap(events, session)).snapshots
}

function sampleFor(snapshot: TraceSnapshot) {
  const [sample, refusal] = buildTraceSample(snapshot, routingProfile)
  assert.equal(refusal, null)
  assert.ok(sample)
  return sample
}

function refusalFor(snapshot: TraceSnapshot, reason: string) {
  const [sample, refusal] = buildTraceSample(snapshot, routingProfile)
  assert.equal(sample, null)
  assert.ok(refusal)
  assert.equal(refusal.reason, reason)
  return refusal
}

function frameworkMessage(role: 'system' | 'developer', kind: string, content: JsonRecord[]): JsonRecord {
  return { type: role + '/message', surfaceOp: 'append', data: { message: { role, source: { kind }, content } } }
}

test('历史结果回执及后续用户回合保持原决策边界', () => {
  const events = syntheticRoutingEvents()
  const { records, skipped, blocked } = extractSamples(snapshots(events), routingProfile)
  assert.equal(records.length, 1)
  assert.deepEqual(blocked, [])
  assert.deepEqual(skipped.map(item => [item.reason, item.disposition]), [['not_initial_routing_boundary', 'skip']])
  const [sample] = records
  assert.equal(sample.decision_site_id, 'agent_route')
  assert.equal(sample.contract_version, routingContractVersion)
  assert.deepEqual(Object.keys(sample.question.criteria), ['威胁研判', '响应处置', '策略生成', '安全巡检',
    '故障排查', '知识问答', '报告生成', '其他（兜底）'])
  assert.deepEqual(sample.state, { 用户输入指令: syntheticRoutingRequest, 背景信息: [] })
  assert.deepEqual(sample.label, { status: 'unlabeled', value: null, source: '', evidence_refs: [] })
  assert.equal(sample.observed_candidate, null)
  assert.equal(sample.review.rule_suggestion, null)
  assert.deepEqual(sample.candidate_bindings, {})
  assert.equal(sample.review.token_budget_status, 'requires_actual_encoding_preflight')
  assert.equal(sample.provenance.state_builder_version, routingStateVersion)

  const continued = [...events, { type: 'turn/start', data: { turn: 2 } }, userMessage('请继续整理合成记录。'),
    assistantMessage(1, [{ type: 'text', text: '合成的后续回复。' }], 2)]
  const after = snapshots(continued).at(-1)!
  assert.equal(refusalFor(after, 'not_initial_routing_boundary').disposition, 'skip')
})

test('改动合成历史工具名不生成路由候选绑定', () => {
  const before = sampleFor(snapshots(syntheticRoutingEvents())[0])
  const after = sampleFor(snapshots(syntheticRoutingEvents('unrelated_new_tool'))[0])
  assert.deepEqual(after.state, before.state)
  assert.deepEqual(after.question, before.question)
  assert.deepEqual(after.candidate_bindings, {})
  assert.deepEqual(after.provenance.candidate_evidence_refs, before.provenance.candidate_evidence_refs)
  assert.equal(after.review.deployment_ready, false)
})

test('合成路由样本须经复核才能编译，合同摘要无效时重新隔离', t => {
  const root = mkdtempSync(join(tmpdir(), 'zz-test-kev-routing-compile-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const file = join(root, 'synthetic.v4.jsonl')
  const lines = wrap(syntheticRoutingEvents()).map(({ session_log, event }) => JSON.stringify({ session_log, event }))
  writeFileSync(file, lines.join('\n') + '\n')
  const sample = sampleFor(parseTrace(file).snapshots[0])
  const waiting = compileRecords([sample])
  assert.deepEqual(waiting.compiled, [])
  assert.ok(waiting.quarantine[0].reason_codes.includes('label_unlabeled'))

  const reviewed = { ...sample, label: { status: 'verified', value: '威胁研判', source: 'synthetic-human-review',
    evidence_refs: [{ kind: 'review', note: 'Manually reviewed synthetic fixture.' }] } }
  const accepted = compileRecords([reviewed])
  assert.deepEqual(accepted.quarantine, [])
  assert.deepEqual(Object.keys(accepted.compiled[0].questions), ['agent_route'])

  const [evidence, ...otherEvidence] = reviewed.provenance.candidate_evidence_refs
  const changed = { ...reviewed, provenance: { ...reviewed.provenance, candidate_evidence_refs: [
    { ...(evidence as JsonRecord), contract_sha256: 'not-a-hash' }, ...otherEvidence,
  ] } }
  const rejected = compileRecords([changed])
  assert.deepEqual(rejected.compiled, [])
  assert.ok(rejected.quarantine[0].reason_codes.includes('invalid_contract_sha256'))
})

test('表面压缩仍保留先前响应证据，拒绝缺失边界证据和继承会话', () => {
  const events = traceEvents()
  events.splice(5, 0, {
    ...userMessage('合成的压缩摘要。'), surfaceOp: { op: 'replace', startSeq: 0, endSeq: 4 }, sourceEventSeqs: [0, 2, 4],
  })
  const compacted = snapshots(events).at(-1)!
  assert.equal(compacted.surface.length, 1)
  assert.equal(compacted.prefix_context.prior_model_response_count, 1)
  refusalFor(compacted, 'not_initial_routing_boundary')

  const missing: Partial<TraceSnapshot> = { ...snapshots()[0] }
  delete missing.prefix_context
  refusalFor(missing as TraceSnapshot, 'missing_routing_boundary_evidence')
  for (const header of [{ isSeeded: true }, { parentSession: 'synthetic-parent' }]) {
    refusalFor(snapshots(traceEvents(), header)[0], 'inherited_context_not_verified')
  }
})

test('当前归档动作和未来回执不进入输入，可见背景保留原始证据', () => {
  const [before] = snapshots()
  const [after] = snapshots(traceEvents(userMessage(request), [], '多云', '与前一份不同的合成结语。'))
  const left = sampleFor(before), right = sampleFor(after)
  assert.deepEqual(right.state, left.state)
  assert.deepEqual(right.question, left.question)
  assert.notDeepEqual(right.observed_action, left.observed_action)
  assert.equal(right.observed_candidate, null)
  assert.equal(right.label.value, null)

  const background = '合成背景甲：前一天的记录为晴。'
  const visible = sampleFor(snapshots(traceEvents(userMessage(request), [userMessage(background)]))[0])
  const changed = sampleFor(snapshots(traceEvents(userMessage(request), [userMessage('合成背景乙：前一天的记录为阴。')]))[0])
  assert.notDeepEqual(visible.state, changed.state)
  assert.deepEqual(visible.question, changed.question)
  assert.deepEqual(visible.state.背景信息, [background])
  const refs = visible.provenance.state_evidence_refs as Array<{ seq: number }>
  assert.deepEqual(refs.map(ref => ref.seq), [1, 0])
  assert.ok(refs.every(ref => ref.seq < visible.provenance.decision_seq))
})

test('长框架前缀留在审计证据里，改动说明只改变前缀摘要', () => {
  const framework = [
    frameworkMessage('system', 'system', [{ type: 'text', text: '合成天气说明。'.repeat(3000) }]),
    frameworkMessage('developer', 'agent-instructions', [{ type: 'text', text: '合成展示说明。'.repeat(3000) }]),
    ...Array.from({ length: 18 }, () => userMessage('合成运行说明。', 'runtime-context')),
    userMessage('合成资料目录。', 'skill-catalog'),
  ]
  const [snapshot] = snapshots(traceEvents(userMessage(request), framework))
  const original = structuredClone(snapshot)
  const visible = sampleFor(snapshot), basic = sampleFor(snapshots()[0])
  assert.deepEqual(snapshot, original)
  assert.equal(snapshot.surface.length, framework.length + 1)
  assert.deepEqual(visible.state, basic.state)
  assert.deepEqual(visible.question, basic.question)
  assert.deepEqual(visible.provenance.visible_event_seqs, snapshot.visible_event_seqs)
  assert.equal(visible.provenance.prefix_digest, snapshot.prefix_digest)
  assert.equal(visible.review.excluded_framework_message_count, framework.length)
  assert.equal(visible.provenance.excluded_context_evidence_refs!.length, framework.length)
  const refs = visible.provenance.state_evidence_refs as Array<{ seq: number }>
  assert.deepEqual(refs.map(ref => ref.seq), [framework.length])

  const revised = [framework[0], frameworkMessage('developer', 'agent-instructions', [{ type: 'text', text: '另一条合成展示说明。' }]), ...framework.slice(2)]
  const changed = sampleFor(snapshots(traceEvents(userMessage(request), revised))[0])
  assert.deepEqual(changed.state, visible.state)
  assert.deepEqual(changed.question, visible.question)
  assert.notEqual(changed.provenance.prefix_digest, visible.provenance.prefix_digest)
  assert.equal(visible.label.value, null)
  assert.equal(changed.label.value, null)
})

test('缺失的用户指代等待复核，框架文字不构成业务信息', () => {
  const referent = '继续整理刚才那条。'
  for (const prefix of [[], [userMessage('仅框架记录出现的合成天气解释。', 'runtime-context')]]) {
    const projected = sampleFor(snapshots(traceEvents(userMessage(referent), prefix))[0])
    assert.deepEqual(projected.state, { 用户输入指令: referent, 背景信息: [] })
    assert.equal(projected.review.context_sufficiency, 'requires_review')
    assert.equal(projected.review.business_context_sources, 'actual_user_messages_only')
    assert.equal(projected.review.missing_context_is_other, false)
    assert.equal(projected.label.value, null)
    assert.equal(projected.observed_candidate, null)
  }
})

test('缺失、空白、超界及含非文本记录的用户输入分别返回复核原因', () => {
  const maximum = routingContractDefinition().input_projection.max_total_text_characters
  const nontext = { type: 'tool-addition', toolName: 'fictional-weather-tag' }
  const cases = [
    { input: userMessage(request, 'runtime-context'), reason: 'missing_actual_user_message' },
    { input: userMessage('  \n'), reason: 'empty_user_request' },
    { input: userMessage('雨'.repeat(maximum + 1)), reason: 'routing_projection_scope_exceeded' },
    { input: userMessage(request, 'user', [nontext]), reason: 'unsupported_routing_context' },
  ]
  for (const { input, reason } of cases) {
    const [snapshot] = snapshots(traceEvents(input))
    const original = structuredClone(snapshot)
    const refusal = refusalFor(snapshot, reason)
    assert.equal(refusal.disposition, 'requires_review')
    assert.deepEqual(snapshot, original)
    if (reason === 'routing_projection_scope_exceeded') {
      assert.deepEqual([refusal.limit, refusal.observed, refusal.maximum], ['max_total_text_characters', maximum + 1, maximum])
    }
  }

  const prefix = [frameworkMessage('developer', 'runtime-context', [{ type: 'text', text: '合成框架说明。' }, nontext])]
  const scoped = sampleFor(snapshots(traceEvents(userMessage(request), prefix))[0])
  assert.deepEqual(scoped.state, sampleFor(snapshots()[0]).state)
  assert.equal(scoped.review.excluded_framework_message_count, 1)
})

test('直接投影与历史抽取结果一致，证据绑定实际静态合同字节', () => {
  const [snapshot] = snapshots(traceEvents(userMessage(request), [userMessage('合成的可见背景。')]))
  const original = structuredClone(snapshot)
  const [projection, refusal] = buildRoutingInput(snapshot.surface, snapshot.request_header,
    { decisionSeq: snapshot.decision_seq, prefixContext: snapshot.prefix_context })
  assert.equal(refusal, null)
  assert.ok(projection)
  assert.deepEqual(snapshot, original)
  const sample = sampleFor(snapshot)
  assert.deepEqual(projection.state, sample.state)
  assert.deepEqual(projection.question, sample.question)
  projection.question.criteria = {}
  assert.equal(Object.keys(sampleFor(snapshot).question.criteria).length, 8)

  const bytes = readFileSync(new URL('../../assets/kev-data/security-routing-contract.json', import.meta.url))
  const contract = JSON.parse(bytes.toString('utf8'))
  assert.deepEqual(sample.provenance.candidate_evidence_refs, [{ kind: 'contract', path: 'assets/security-routing-contract.json',
    contract_sha256: createHash('sha256').update(bytes).digest('hex'), contract_version: contract.contract_version }])
  assert.equal(Object.hasOwn(routingContractDefinition().question, 'label'), false)
})

test('历史轨迹的 JSON 错误保留完整来源、准确行号和原始异常', t => {
  const root = mkdtempSync(join(tmpdir(), 'zz-test-kev-routing-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const file = join(root, log)
  const header = wrap([])[0].event
  writeFileSync(file, JSON.stringify(header) + '\n{invalid\n')
  assert.throws(() => parseTrace(file), (error: Error) => error.message.includes(`${file}:2:`) && error.cause instanceof SyntaxError)
})
