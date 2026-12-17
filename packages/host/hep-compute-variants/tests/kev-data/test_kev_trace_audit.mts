import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test, { type TestContext } from 'node:test'
import { type JsonRecord } from '../../src/kev-data/native-input.mts'
import { auditTraceRows, parseTrace } from '../../src/kev-data/trace-audit.mts'
import { strictTraceJson, type TraceRow } from '../../src/kev-data/trace-evidence.mts'
import { buildTraceSample } from '../../contracts/trace-samples.ts'
import { traceTiming } from '../../src/kev-data/trace-timing.mts'

const cli = new URL('../../contracts/audit-trace.ts', import.meta.url).pathname
const fake = 'sk-' + 'synthetic-only-000000000000'
const read = (file: string) => JSON.parse(readFileSync(file, 'utf8')) as JsonRecord

function fixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'zz-test-kev-trace-audit-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const source = join(root, 'trace.jsonl'), out = join(root, 'audit')
  const records = [{ type: 'session', version: 4, id: 'fictional-session' },
    { type: 'turn/start', data: { turn: 1 }, time: 100 },
    { type: 'user/message', surfaceOp: 'append', data: { turn: 1, role: 'user', source: { kind: 'user' }, content: 'Fictional weather.' }, time: 110 },
    { type: 'request/header', data: { header: { tools: [{ name: 'display-label' }], config: { api_key: fake } } }, time: 120 },
    { type: 'step/start', data: { turn: 1, step: 1 }, time: 130 },
    { type: 'assistant/message', surfaceOp: 'append', data: { turn: 1, step: 1, usage: { totalTokens: 8 },
      message: { role: 'assistant', source: { kind: 'model' }, content: [{ type: 'tool-call', id: 'fixture-call', name: 'display-label', arguments: '{"weather":"sunny"}' }] } }, time: 150 },
    { type: 'tool/call', data: { turn: 1, step: 1, callId: 'fixture-call', name: 'display-label', arguments: { weather: 'sunny' } }, time: 155 },
    { type: 'tool/result', surfaceOp: 'append', sourceEventSeqs: [5], data: { turn: 1, step: 1,
      message: { toolCallId: 'fixture-call', source: { callId: 'fixture-call' }, content: [{ type: 'text', text: 'Synthetic recorded result.' }] } }, time: 180 },
    { type: 'turn/end', data: { turn: 1, reason: 'completed' }, time: 190 }]
  const trace = records.map((event, index) => ({ session_log: 'fixture.jsonl', event: index ? { ...event, seq: index - 1 } : event }))
  writeFileSync(source, trace.map(row => JSON.stringify(row)).join('\n') + '\n')
  const run = (input = source, target = out) => spawnSync(process.execPath, [cli, input, '--out', target, '--json'],
    { cwd: root, encoding: 'utf8', timeout: 20_000, env: { ...process.env, HEP_PYTHON: join(root, 'unavailable') } })
  return { root, source, out, run }
}

test('只读轨迹按原生事件构建决策快照，配对工具结果并脱敏证据', t => {
  const f = fixture(t), input = readFileSync(f.source)
  const result = f.run()
  assert.equal(result.status, 0, result.stdout + result.stderr)
  assert.deepEqual(JSON.parse(result.stdout), { out: f.out, traces: 1, boundaries: 1, errors: 0 })
  assert.deepEqual(read(join(f.out, 'stage-status.json')), { stage: 'audit', status: 'completed', reason_codes: [], next_allowed_stage: 'discover' })
  const summary = read(join(f.out, 'trace-audit.json')).traces[0]
  assert.equal(summary.sessions[0].calls[0].result_line, 8)
  assert.deepEqual(summary.decisions[0].observed_tool_names, ['display-label'])
  const snapshot = read(join(f.out, 'request-snapshots.jsonl'))
  assert.equal(snapshot.decision_seq, 4)
  assert.deepEqual(snapshot.visible_event_seqs, [1])
  assert.equal(snapshot.request_header.config.api_key, '[REDACTED]')
  const timing = read(join(f.out, 'timing.json')).traces[0].turns[0]
  assert.equal(timing.wall_ms, 80)
  assert.equal(timing.interval_union_ms.model_step, 20)
  assert.equal(timing.interval_union_ms.tool, 25)
  for (const file of readdirSync(f.out)) assert.doesNotMatch(readFileSync(join(f.out, file), 'utf8'), new RegExp(fake))
  assert.deepEqual(readFileSync(f.source), input)
})

test('无效 JSON 保留文件和行号诊断，输出目录不能覆盖来源', t => {
  const f = fixture(t)
  writeFileSync(f.source, '{broken\n')
  assert.throws(() => parseTrace(f.source), (error: Error) => error.cause instanceof SyntaxError && error.message.includes('trace.jsonl:1:'))
  writeFileSync(f.source, '{"type":"session","type":"ambiguous"}\n')
  const result = f.run()
  assert.equal(result.status, 1, result.stdout + result.stderr)
  assert.match(read(join(f.out, 'error-report.json')).error.message, /trace\.jsonl:1:/)
  const overwritten = f.run(f.source, f.source)
  assert.equal(overwritten.status, 1)
  assert.deepEqual(JSON.parse(overwritten.stdout).reason_codes, ['output_conflicts_with_input'])
})

test('发现与抽取从相同前缀生成未复核证据，且不泄漏原始轨迹字段', t => {
  const f = fixture(t), discovery = join(f.root, 'discover'), extraction = join(f.root, 'extract')
  const samples = new URL('../../contracts/trace-samples.ts', import.meta.url).pathname
  const source = readFileSync(f.source, 'utf8').replace('Fictional weather.', 'Fictional weather. ' + fake)
  writeFileSync(f.source, source)
  for (const [stage, out] of [['discover', discovery], ['extract', extraction]]) {
    const result = spawnSync(process.execPath, [samples, '--json', stage, f.source, '--out', out],
      { cwd: f.root, encoding: 'utf8', timeout: 20_000, env: { ...process.env, HEP_PYTHON: join(f.root, 'unavailable') } })
    assert.equal(result.status, 0, result.stdout + result.stderr)
    assert.equal(read(join(out, 'stage-status.json')).status, 'requires_review')
    for (const file of readdirSync(out)) assert.doesNotMatch(readFileSync(join(out, file), 'utf8'), new RegExp(fake))
  }
  const sample = read(join(extraction, 'samples.jsonl'))
  assert.equal(read(join(discovery, 'decision-inventory.json')).candidates[0].sample_id, sample.sample_id)
  assert.equal(sample.label.status, 'unlabeled')
  assert.match(sample.state.context, /\[REDACTED\]/)
  assert.deepEqual(read(join(extraction, 'annotations.todo.jsonl')), { sample_id: sample.sample_id, label: sample.label })
  assert.equal(readFileSync(f.source, 'utf8'), source)
})

function traceRows(events: JsonRecord[], session: JsonRecord = { id: 'fictional-session' }): TraceRow[] {
  const session_log = 'fixture.jsonl'
  return [{ line: 1, session_log, event: { type: 'session', version: 4, ...session } },
    ...events.map((event, seq) => ({ line: seq + 2, session_log, event: { ...event, seq } }))]
}

const userSource = { kind: 'user' }
const firstStep = { turn: 1, step: 1 }
const complete = { turn: 1, reason: { kind: 'completed' } }

function userMessage(text: string, kind = 'user') {
  return { type: 'user/message', data: { role: 'user', source: { kind }, content: [{ type: 'text', text }] }, surfaceOp: 'append' }
}

function weatherEvents(): JsonRecord[] {
  return [
    userMessage('Display fictional weather.'),
    { type: 'request/header', data: { header: { config: { model: 'synthetic' }, tools: [
      { name: 'lookup', description: 'Find a weather label', parameters: { type: 'object' } },
      { name: 'display', description: 'Display a known weather label', parameters: { type: 'object' } },
    ] } } },
    { type: 'assistant/message', data: { ...firstStep, message: { role: 'assistant', source: { kind: 'model' },
      content: [{ type: 'tool-call', id: 'recorded-call', name: 'lookup', arguments: '{}' }] } }, surfaceOp: 'append' },
    { type: 'tool/call', data: { ...firstStep, callId: 'recorded-call', name: 'lookup', arguments: '{}' } },
    { type: 'tool/result', data: { ...firstStep, message: { role: 'tool', toolCallId: 'recorded-call',
      source: { kind: 'tool', callId: 'recorded-call' }, content: [{ type: 'text', text: '{"weather":"sunny"}' }] } },
      sourceEventSeqs: [3], surfaceOp: 'append' },
    { type: 'assistant/message', data: { turn: 1, step: 2, message: { role: 'assistant', source: { kind: 'model' },
      content: [{ type: 'text', text: 'Fictional result.' }] } }, surfaceOp: 'append' },
    { type: 'turn/end', data: complete },
  ]
}

function analyze(events: JsonRecord[]) {
  return auditTraceRows(traceRows(events))
}

function sampleFor(snapshot: ReturnType<typeof analyze>['snapshots'][number]) {
  const [sample, reason] = buildTraceSample(snapshot)
  assert.ok(sample, JSON.stringify(reason))
  return sample
}

test('重试、重叠工具区间和压缩分别计时，只计原始用户边界', () => {
  const entry = (type: string, time: number, data: JsonRecord) => ({ type, time, data })
  const result = (callId: string, time: number) => entry('tool/result', time, { ...firstStep, message: { toolCallId: callId } })
  const rows = traceRows([
    entry('turn/start', 0, { turn: 1 }),
    entry('user/message', 10, { source: userSource }),
    entry('step/start', 20, firstStep),
    entry('assistant/attempt', 40, firstStep),
    entry('llm/retry', 40, { ...firstStep, retryId: 'retry' }),
    entry('llm/retry-started', 50, { ...firstStep, retryId: 'retry' }),
    entry('assistant/message', 100, { ...firstStep, message: { content: [{ text: 'done' }] } }),
    entry('tool/call', 100, { ...firstStep, callId: 'a' }),
    entry('tool/call', 110, { ...firstStep, callId: 'b' }),
    result('a', 150), result('b', 160), result('a', 190),
    entry('compaction/start', 120, { turn: 1, compactionId: 'fold' }),
    entry('compaction/end', 180, { turn: 1, compactionId: 'fold' }),
    { ...entry('user/message', 190, { source: userSource }), sourceEventSeqs: [1] },
    entry('turn/end', 210, complete),
  ])
  const [turn] = traceTiming(rows).turns
  assert.deepEqual(turn.user_event_seqs, [1])
  assert.equal(turn.wall_ms, 200)
  assert.deepEqual(turn.interval_union_ms, { model_step: 80, tool: 60, compaction: 60, retry_wait: 10 })
  assert.deepEqual([turn.tool_calls, turn.retry_count, turn.incomplete_intervals], [2, 1, 0])
  assert.deepEqual(turn.model_steps, [{ step: 1, duration_ms: 80, output_chars: 4 }])
})

test('父子会话独立保留缺失的计时边界，后续用户消息不补录首次时间', () => {
  const start = { type: 'turn/start', time: 0, data: { turn: 1 } }
  const firstUser = { type: 'user/message', data: { source: userSource } }
  const end = { type: 'turn/end', time: 4, data: complete }
  const parent = traceRows([start, { ...firstUser, time: 1 },
    { type: 'tool/call', time: 2, data: { ...firstStep, callId: 'shared-id' } }], { id: 'parent' })
  const child = traceRows([start, firstUser,
    { type: 'tool/result', time: 3, data: { ...firstStep, message: { toolCallId: 'shared-id' } } }, end],
    { id: 'child', parentSession: { id: 'parent' }, isSeeded: false })
  const { sessions, turns } = traceTiming([...parent, ...child])
  assert.deepEqual(sessions[1].parent_session, { id: 'parent' })
  assert.deepEqual(turns.map(turn => turn.wall_ms), [null, null])
  assert.equal(turns[0].incomplete_intervals, 1)
  assert.equal(turns[1].interval_union_ms.tool, 0)
  assert.equal(turns[1].missing_timestamps, 1)
  assert.equal(traceTiming(traceRows([start, firstUser, { ...firstUser, time: 2 }, end])).turns[0].wall_ms, null)
})

test('首次决策只使用可见前缀，后续结果和当前答案不进入输入', () => {
  const events = weatherEvents()
  const audit = analyze(events)
  assert.equal(audit.snapshots.length, 2)
  assert.equal(audit.sessions[0].tool_call_count, 1)
  assert.equal(audit.sessions[0].tool_result_count, 1)
  assert.deepEqual(audit.issues.filter(issue => issue.severity === 'error'), [])
  assert.equal(audit.snapshots[0].surface.length, 1)

  const original = sampleFor(audit.snapshots[0])
  const future = structuredClone(events)
  future[4].data.message.content[0].text = '{"weather":"cloudy"}'
  future[5].data.message.content[0].text = 'Different future answer.'
  const revised = sampleFor(analyze(future).snapshots[0])
  assert.deepEqual([revised.state, revised.question], [original.state, original.question])

  const differentChoice = structuredClone(events)
  differentChoice[2].data.message.content[0].name = 'display'
  differentChoice[3].data.name = 'display'
  const choice = sampleFor(analyze(differentChoice).snapshots[0])
  assert.deepEqual([choice.state, choice.question], [original.state, original.question])
  assert.notEqual(choice.observed_candidate, original.observed_candidate)
})

test('技能目录、正文和压缩摘要按各自可见时点进入上下文', () => {
  const events = weatherEvents()
  events[4].data.message.content[0].text = '<skill_content>SKILL_BODY_V1</skill_content>'
  events[4].sourceEventSeqs = [4]
  const catalog = userMessage('Fictional weather skill catalog.', 'skill-catalog')
  events.splice(1, 0, { ...catalog, data: { ...catalog.data, source: { kind: 'skill-catalog', form: 'catalog' } } })
  const notice = userMessage('SKILL_SUMMARY', 'context')
  events.splice(6, 0, { ...notice, data: { ...notice.data, source: { kind: 'context', form: 'notice' } },
    surfaceOp: { op: 'replace', startSeq: 5, endSeq: 5 }, sourceEventSeqs: [5] })
  const [initial, compacted] = analyze(events).snapshots.map(sampleFor)
  assert.equal(JSON.parse(initial.state.context)[1].source.kind, 'skill-catalog')
  assert.doesNotMatch(JSON.stringify(initial.state), /SKILL_BODY/)
  assert.doesNotMatch(JSON.stringify(compacted.state), /SKILL_BODY/)
  assert.match(JSON.stringify(compacted.state), /SKILL_SUMMARY/)

  const loaded = sampleFor(analyze([...events.slice(0, 6), ...events.slice(7)]).snapshots[1])
  assert.match(JSON.stringify(loaded.state), /SKILL_BODY_V1/)
  const changed = structuredClone(events)
  changed[5].data.message.content[0].text = 'SKILL_BODY_V2'
  const [early, later] = analyze(changed).snapshots.map(sampleFor)
  assert.deepEqual([early.state, early.question], [initial.state, initial.question])
  assert.deepEqual([later.state, later.question], [compacted.state, compacted.question])
})

test('后续快照使用新工具列表，保留非文本工具移除消息', () => {
  const events = weatherEvents()
  const update = structuredClone(events[1])
  update.data.header.tools = update.data.header.tools.slice(0, 1)
  const [first, second] = analyze([...events.slice(0, 5), update, ...events.slice(5)]).snapshots
  assert.deepEqual([first.request_header?.tools.length, second.request_header?.tools.length], [2, 1])

  const removal = { type: 'developer/message', data: { message: { role: 'developer',
    content: [{ type: 'tool-removal', toolName: 'display' }] } }, surfaceOp: 'append' }
  const removed = analyze([...events.slice(0, 5), removal, ...events.slice(5)]).snapshots[1]
  assert.equal(removed.surface.at(-1)?.message.content[0].type, 'tool-removal')
})

test('必需未知事件阻断后续快照，可忽略扩展保持快照有效', () => {
  const events = weatherEvents()
  const start = events.slice(0, 5), rest = events.slice(5)
  const [before, after] = analyze([...start, { type: 'plugin/unknown', data: {} }, ...rest]).snapshots
  assert.deepEqual(before.blocking_issues, [])
  assert.ok(after.blocking_issues.length)
  assert.equal(buildTraceSample(after)[0], null)

  const ignored = analyze([...start, { type: 'plugin/telemetry', data: {}, ignorable: true }, ...rest])
  assert.deepEqual(ignored.snapshots[1].blocking_issues, [])
})

test('审计标记格式错误的参数、孤立工具回执与未来来源引用', () => {
  const malformed = weatherEvents()
  malformed[2].data.message.content[0].arguments = '{broken'
  assert.ok(analyze(malformed).snapshots[0].blocking_issues.length)

  const orphaned = weatherEvents()
  orphaned[4].data.message.toolCallId = 'unmatched-call'
  assert.ok(analyze(orphaned).issues.some(issue => issue.code === 'orphan_tool_result'))

  const future = weatherEvents()
  future[4].sourceEventSeqs = [99]
  const audit = analyze(future)
  assert.ok(audit.issues.some(issue => issue.code === 'invalid_source_event_seqs'))
  assert.ok(audit.snapshots[1].blocking_issues.length)
})

test('上下文替换维护当前可见范围并保留原始用户边界', () => {
  const events = weatherEvents()
  const first = events.slice(0, 5), rest = events.slice(5)
  const replace = { ...userMessage('New fictional request.'), surfaceOp: { op: 'replace', startSeq: 0, endSeq: 4 },
    sourceEventSeqs: [0, 2, 4] }
  assert.deepEqual(analyze([...first, replace, ...rest]).snapshots[1].surface.map(node => node.seq), [5])

  const guidance = userMessage('Fictional runtime context.', 'runtime-context')
  const guided = sampleFor(analyze([...first, guidance, ...rest]).snapshots[1])
  assert.equal((guided.provenance.state_evidence_refs[0] as JsonRecord).seq, 0)

  const system = { type: 'system/message', data: { message: { role: 'system', content: [{ type: 'text', text: 'System contract' }] } },
    surfaceOp: 'append' }
  const denied = analyze([system, ...first.slice(1), replace, ...rest])
  assert.ok(denied.issues.some(issue => issue.code === 'invalid_surface_replace'))

  const empty = { type: 'developer/message', data: { message: { role: 'developer', content: [] } },
    surfaceOp: { op: 'replace', startSeq: 2, endSeq: 4 }, sourceEventSeqs: [2, 4] }
  assert.deepEqual(analyze([...first, empty, ...rest]).snapshots[1].surface.map(node => node.seq), [0])
})

test('轨迹 JSON 拒绝重复键和非有限数字', () => {
  assert.throws(() => strictTraceJson('{"a":1,"a":2}'))
  assert.throws(() => strictTraceJson('{"a":NaN}'))
})

test('历史样本缺少当前已声明的工具时拒绝抽取', () => {
  const [first, second] = analyze(weatherEvents()).snapshots
  const [missingSkill, skillReason] = buildTraceSample(first, 'inspection-v1')
  assert.equal(missingSkill, null)
  assert.equal(skillReason?.reason, 'skill_tool_unavailable')

  second.surface[1].message.content[0].name = 'mcp__inspection__list_executable_inspections'
  second.surface[2].message.content[0].text = '[]'
  const [missingStart, startReason] = buildTraceSample(second, 'inspection-v1')
  assert.equal(missingStart, null)
  assert.equal(startReason?.reason, 'inspection_start_tool_unavailable')
})
