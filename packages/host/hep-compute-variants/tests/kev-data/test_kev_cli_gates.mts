import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test, { type TestContext } from 'node:test'
import { fileURLToPath } from 'node:url'
import type { JsonRecord } from '../../src/kev-data/native-input.mts'

const entry = (name: string) => fileURLToPath(new URL('../../contracts/' + name + '.ts', import.meta.url))
const stages = {
  audit: [entry('audit-trace')],
  discover: [entry('trace-samples'), 'discover'],
  extract: [entry('trace-samples'), 'extract'],
  annotate: [entry('dataset-compile'), 'annotate'],
  compile: [entry('dataset-compile'), 'compile'],
  split: [entry('split-dataset')],
  'audit-dataset': [entry('audit-dataset')],
}
const summaries = { completed: '完成当前检查', requires_review: '还需复核', blocked: '当前不能继续' }

function traceRows(number: number, { actualUser = true, corrupt = false } = {}): JsonRecord[] {
  const header = { type: 'session', version: 4, id: `synthetic-session-${number}` }
  const events: JsonRecord[] = [
    { type: 'user/message', surfaceOp: 'append', data: {
      role: 'user', source: { kind: actualUser ? 'user' : 'runtime-context' },
      content: [{ type: 'text', text: `Synthetic request ${number}.` }],
    } },
    { type: 'request/header', data: { header: {
      config: { model: 'synthetic' },
      tools: [{ name: 'lookup', description: 'Look up a fact', parameters: { type: 'object' } }],
    } } },
    { type: 'assistant/message', surfaceOp: 'append', data: { turn: 1, step: 1, message: {
      role: 'assistant', source: { kind: 'model' }, content: [{ type: 'text', text: 'Synthetic response.' }],
    } } },
  ]
  if (corrupt) events.splice(2, 0, { type: 'plugin/unknown-required-event', data: {} })
  return [header, ...events.map((event, seq) => ({ ...event, seq }))]
}

function decisionRecord(number: number | string, { session = `session-${number}`, status = 'verified' } = {}): JsonRecord {
  const verified = status === 'verified'
  return {
    schema_version: 'kev-decision-ir/v1', sample_id: `synthetic-${number}`,
    decision_site_id: 'synthetic-choice', contract_version: 'synthetic/v1',
    implementation: 'model', state: { request: `Synthetic request ${number}` },
    question: { type: 'choice', instructions: 'Synthetic policy: choose respond.',
      criteria: { respond: 'Respond', clarify: 'Ask for context' } },
    label: { status, value: verified ? 'respond' : null, source: verified ? 'synthetic-test-policy' : '',
      evidence_refs: verified ? ['synthetic-test-rule/v1'] : [] },
    provenance: {
      trace_sha256: 'a'.repeat(64), session_id: session, source_group_id: `source-${number}`,
      decision_seq: 3, decision_line: 5, state_builder_version: 'synthetic-state/v1',
      candidate_builder_version: 'synthetic-candidates/v1',
      state_evidence_refs: [{ kind: 'event', seq: 0, line: 2 }],
      candidate_evidence_refs: [{ kind: 'contract', contract_version: 'synthetic/v1' }],
    },
  }
}

function read(path: string): JsonRecord {
  return JSON.parse(readFileSync(path, 'utf8'))
}

function readRows(path: string): JsonRecord[] {
  return readFileSync(path, 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line))
}

function fixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'zz-test-kev-cli-gates-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const writeRows = (name: string, rows: unknown[]) => {
    const path = join(root, name)
    writeFileSync(path, rows.map(row => JSON.stringify(row) + '\n').join(''))
    return path
  }
  const exec = (args: string[], code: number) => {
    const result = spawnSync(process.execPath, args, {
      cwd: root, encoding: 'utf8', timeout: 15_000, env: { ...process.env, HEP_PYTHON: join(root, 'unavailable') },
    })
    if (result.error) throw result.error
    assert.equal(result.status, code, result.stdout + result.stderr)
    return result
  }
  const run = (stage: keyof typeof stages, args: string[], { name = stage, code = 0 }: { name?: string; code?: number } = {}) => {
    const out = join(root, name)
    const result = exec([...stages[stage], ...args, '--out', out], code)
    const gate = read(join(out, 'stage-status.json'))
    assert.deepEqual(Object.keys(gate).sort(), ['next_allowed_stage', 'reason_codes', 'stage', 'status'])
    assert.equal(gate.stage, stage)
    if (code !== 0) {
      assert.equal(gate.status, 'blocked')
      assert.equal(gate.next_allowed_stage, null)
    }
    const report = join(out, 'report.md')
    assert.ok(statSync(report).isFile())
    if (!args.includes('--json')) {
      assert.ok(Object.hasOwn(summaries, gate.status))
      assert.ok(result.stdout.includes(summaries[gate.status as keyof typeof summaries]), result.stdout)
      assert.ok(result.stdout.includes(report), result.stdout)
      assert.doesNotMatch(result.stdout, /^\s*\{/)
      assert.doesNotMatch(result.stdout + result.stderr, /Traceback/)
    }
    return { out, gate, stdout: result.stdout }
  }
  return { root, writeRows, exec, run }
}

test('同一来源最多形成一个独立组，划分拒绝且保留编译结果', t => {
  const f = fixture(t)
  const input = f.writeRows('single-source.jsonl', Array.from({ length: 6 }, (_, index) => decisionRecord(index, { session: 'one-source-session' })))
  const compiled = f.run('compile', ['--input', input])
  const output = join(compiled.out, 'compiled.jsonl')
  const before = readFileSync(output)
  const { out, gate } = f.run('split', ['--input', output], { code: 2 })
  const manifest = read(join(out, 'split-manifest.json'))
  assert.equal(manifest.status, 'blocked')
  assert.equal(manifest.independent_groups, 1)
  assert.ok(gate.reason_codes.includes('insufficient_independent_groups'))
  assert.equal(existsSync(join(out, 'train.jsonl')), false)
  assert.deepEqual(readFileSync(output), before)
})

test('编译、划分和审计保留数据实际字段顺序', t => {
  const f = fixture(t)
  const rows = Array.from({ length: 8 }, (_, index) => {
    const row = decisionRecord(index)
    row.state = { z_request: row.state.request, a_background: { z: 'first', a: 'second' } }
    return row
  })
  const input = f.writeRows('ordered-source.jsonl', rows)
  const compiled = f.run('compile', ['--input', input])
  const output = join(compiled.out, 'compiled.jsonl')
  const [first] = readRows(output)
  assert.deepEqual(Object.keys(first.state), ['z_request', 'a_background'])
  assert.deepEqual(Object.keys(first.questions['synthetic-choice'].criteria), ['respond', 'clarify'])
  const split = f.run('split', ['--input', output])
  f.run('audit-dataset', ['--dataset-dir', split.out])
})

test('无可编译记录时保留未标注样本的隔离结果', t => {
  const f = fixture(t)
  const input = f.writeRows('unlabeled.jsonl', [decisionRecord(1, { status: 'unlabeled' })])
  const { out, gate } = f.run('compile', ['--input', input], { code: 2 })
  const report = read(join(out, 'compile-report.json'))
  assert.equal(report.status, 'blocked')
  assert.equal(report.compiled_records, 0)
  assert.deepEqual(readRows(join(out, 'compiled.jsonl')), [])
  assert.equal(readRows(join(out, 'quarantine.jsonl')).length, 1)
  assert.ok(gate.reason_codes.includes('label_unlabeled'))
})

test('审计拒绝结构错误并保留请求快照和严重级别', t => {
  const f = fixture(t)
  const input = f.writeRows('corrupt-trace.jsonl', traceRows(1, { corrupt: true }))
  const { out, gate } = f.run('audit', [input], { code: 2 })
  const audit = read(join(out, 'trace-audit.json'))
  assert.ok(gate.reason_codes.includes('unsupported_event'))
  assert.ok(audit.traces[0].issues.some((issue: JsonRecord) => issue.severity === 'error'))
  assert.ok(existsSync(join(out, 'request-snapshots.jsonl')))
})

test('缺少真实用户消息时抽取拒绝且零样本', t => {
  const f = fixture(t)
  const input = f.writeRows('context-only.jsonl', traceRows(1, { actualUser: false }))
  const { out, gate } = f.run('extract', [input], { code: 2 })
  assert.ok(gate.reason_codes.includes('no_usable_samples'))
  assert.ok(gate.reason_codes.includes('missing_actual_user_message'))
  assert.equal(read(join(out, 'extraction-report.json')).samples, 0)
  assert.deepEqual(readRows(join(out, 'annotations.todo.jsonl')), [])
})

test('抽取遇到一份坏轨迹仍保留未受影响的样本', t => {
  const f = fixture(t)
  const good = f.writeRows('good.jsonl', traceRows(1))
  const bad = f.writeRows('bad.jsonl', traceRows(2, { corrupt: true }))
  const { out, gate } = f.run('extract', [good, bad], { code: 2 })
  const report = read(join(out, 'extraction-report.json'))
  assert.equal(report.samples, 1)
  assert.equal(report.blocked[0].reason, 'trace_integrity')
  assert.equal(readRows(join(out, 'samples.jsonl')).length, 1)
  assert.ok(gate.reason_codes.includes('trace_audit_errors'))
})

test('路由抽取跳过后续响应并为首个未标注样本保留复核入口', t => {
  const f = fixture(t)
  const rows = traceRows(1)
  rows.push({ type: 'assistant/message', surfaceOp: 'append', seq: 3, data: {
    turn: 1, step: 2, message: { role: 'assistant', source: { kind: 'model' },
      content: [{ type: 'text', text: 'Synthetic follow-up, outside initial routing.' }] },
  } })
  const input = f.writeRows('routing-with-follow-up.jsonl', rows)
  const args = [input, '--profile', 'cybersecurity-routing-v1']
  const extracted = f.run('extract', args)
  const report = read(join(extracted.out, 'extraction-report.json'))
  assert.equal(report.samples, 1)
  assert.deepEqual(report.blocked, [])
  assert.deepEqual(report.skipped.map((item: JsonRecord) => item.reason), ['not_initial_routing_boundary'])
  assert.deepEqual([extracted.gate.status, extracted.gate.next_allowed_stage], ['requires_review', 'annotate'])
  assert.equal(readRows(join(extracted.out, 'samples.jsonl'))[0].label.status, 'unlabeled')
  assert.ok(extracted.stdout.includes('跳过 1 个后续处理时点'))
  const discovery = f.run('discover', args)
  const inventory = read(join(discovery.out, 'decision-inventory.json'))
  assert.equal(inventory.candidates.length, 1)
  assert.ok(inventory.candidates[0].next_evidence_needed.includes('Pin target Skill version and decision-time loaded context; compare normative branches with observed coverage'))
  assert.deepEqual(inventory.blocked, [])
  assert.equal(inventory.skipped.length, 1)
})

test('暂无新标注时维持复核状态且原样记录标签统计', t => {
  const f = fixture(t)
  const input = f.writeRows('unlabeled.jsonl', [decisionRecord(1, { status: 'unlabeled' })])
  const annotations = f.writeRows('no-new-labels.jsonl', [])
  const { out, gate } = f.run('annotate', ['--samples', input, '--annotations', annotations])
  assert.equal(gate.status, 'requires_review')
  assert.equal(gate.next_allowed_stage, 'annotate')
  assert.ok(gate.reason_codes.includes('no_default_export_eligible_labels'))
  assert.deepEqual(read(join(out, 'annotation-report.json')).labels, { unlabeled: 1 })
})

test('混合类型贯穿标注、编译、划分及审计，保留 false 字符串、布尔值和整数零', t => {
  const f = fixture(t)
  const definitions = [
    { kind: 'choice', criteria: { false: '字面否', 0: '字面零' }, value: 'false' },
    { kind: 'noul', criteria: { false: '不成立', true: '成立' }, value: false },
    { kind: 'score', criteria: ['low', 'high'], value: 0 },
  ]
  const rows = [], annotations = []
  for (let group = 0; group < 5; group++) {
    for (const { kind, criteria, value } of definitions) {
      const row = decisionRecord(`${group}-${kind}`, { session: `session-${group}`, status: 'unlabeled' })
      row.provenance.source_group_id = `source-${group}`
      row.state = { request: `Synthetic independent task ${group}` }
      row.decision_site_id = `synthetic-${kind}`
      row.question = { type: kind, instructions: 'Synthetic typed question', criteria }
      rows.push(row)
      annotations.push({ sample_id: row.sample_id, label: { status: 'verified', value,
        source: 'synthetic-ai-functional-review', evidence_refs: ['synthetic-review-only'] } })
    }
  }
  const input = f.writeRows('typed-unlabeled.jsonl', rows)
  const reviews = f.writeRows('typed-annotations.jsonl', annotations)
  const annotated = f.run('annotate', ['--samples', input, '--annotations', reviews])
  const compiled = f.run('compile', ['--input', join(annotated.out, 'samples.labeled.jsonl')])
  const output = join(compiled.out, 'compiled.jsonl')
  const labels = Object.fromEntries(readRows(output).map(row => {
    const [question] = Object.values<JsonRecord>(row.questions)
    return [question.type, question.label]
  }))
  assert.equal(labels.choice, 'false')
  assert.equal(labels.noul, false)
  assert.ok(Number.isInteger(labels.score))
  assert.equal(labels.score, 0)
  const split = f.run('split', ['--input', output, '--fractions', '0.2,0.2,0.4,0.2'])
  assert.equal(read(join(split.out, 'split-manifest.json')).partition_groups.calibration, 2)
  const audited = f.run('audit-dataset', ['--dataset-dir', split.out])
  assert.deepEqual([audited.gate.status, audited.gate.next_allowed_stage], ['requires_review', 'encoding-review'])
  assert.equal(read(join(audited.out, 'dataset-audit.json')).ok, true)
  assert.deepEqual(readRows(input), rows)
})

test('标注拒绝用整数代替布尔值或用布尔值代替分数', t => {
  const f = fixture(t)
  for (const [kind, value] of [['noul', 0], ['score', false]] as const) {
    const row = decisionRecord(kind, { status: 'unlabeled' })
    row.question = { type: kind, instructions: 'Synthetic typed question' }
    if (kind === 'score') row.question.criteria = ['low', 'high']
    const input = f.writeRows(`${kind}.jsonl`, [row])
    const reviews = f.writeRows(`${kind}-review.jsonl`, [{ sample_id: row.sample_id, label: {
      status: 'verified', value, source: 'synthetic-review', evidence_refs: ['synthetic'],
    } }])
    const { gate } = f.run('annotate', ['--samples', input, '--annotations', reviews], { name: `${kind}-invalid`, code: 1 })
    assert.deepEqual(gate.reason_codes, ['invalid_input'])
  }
})

test('部分编译成功时保留隔离记录并要求复核', t => {
  const f = fixture(t)
  const input = f.writeRows('mixed-labels.jsonl', [decisionRecord(1), decisionRecord(2, { status: 'unlabeled' })])
  const { out, gate } = f.run('compile', ['--input', input])
  assert.equal(gate.status, 'requires_review')
  assert.equal(gate.next_allowed_stage, 'split')
  assert.equal(read(join(out, 'compile-report.json')).status, 'partial')
  assert.equal(readRows(join(out, 'compiled.jsonl')).length, 1)
  assert.equal(readRows(join(out, 'quarantine.jsonl')).length, 1)
})

test('损坏输入写入排查明细和阻断状态，保留原文件', t => {
  const f = fixture(t), input = join(f.root, 'malformed.jsonl')
  writeFileSync(input, '{broken json}\n')
  const before = readFileSync(input)
  const { out, gate } = f.run('audit', [input], { code: 1 })
  assert.ok(gate.reason_codes.includes('invalid_input'))
  assert.deepEqual(readFileSync(input), before)
  const { error } = read(join(out, 'error-report.json'))
  assert.equal(error.code, 'invalid_input')
  assert.ok(error.message.includes(input))
  const report = readFileSync(join(out, 'report.md'), 'utf8')
  assert.ok(report.includes('排查明细'))
  assert.ok(report.includes(error.message))
})

test('缺失输入和非法记录分别产生可读与机器可解析诊断', t => {
  const f = fixture(t)
  const missing = f.run('audit', [join(f.root, 'missing.jsonl')], { code: 1, name: 'missing' })
  assert.deepEqual(missing.gate.reason_codes, ['io_error'])
  assert.equal(read(join(missing.out, 'error-report.json')).error.type, 'FileNotFoundError')
  const input = f.writeRows('scalar.jsonl', [null])
  const shaped = f.run('audit', [input], { code: 1, name: 'bad-shape' })
  assert.deepEqual(shaped.gate.reason_codes, ['invalid_input'])
  assert.ok(read(join(shaped.out, 'error-report.json')).error.message)
})

test('非空输出目录保留原件并返回明确的 JSON 失败', t => {
  const f = fixture(t), out = join(f.root, 'existing')
  const source = f.writeRows('trace.jsonl', traceRows(1))
  mkdirSync(out)
  const marker = join(out, 'keep.txt')
  writeFileSync(marker, 'keep this existing result')
  const command = [...stages.audit, source, '--out', out]
  const human = f.exec(command, 1)
  for (const text of ['当前不能继续', 'output_not_empty', '未保存新的可读报告']) {
    assert.ok(human.stdout.includes(text), human.stdout)
  }
  assert.deepEqual(readdirSync(out), ['keep.txt'])
  const machine = f.exec([...command, '--json'], 1)
  assert.equal(JSON.parse(machine.stdout).error.code, 'output_not_empty')
  assert.equal(readFileSync(marker, 'utf8'), 'keep this existing result')
})

test('输出父路径为文件时报告实际 I/O 错误，不误报保存成功', t => {
  const f = fixture(t)
  const source = f.writeRows('trace.jsonl', traceRows(1))
  const parent = join(f.root, 'parent-is-a-file')
  writeFileSync(parent, 'keep')
  const destination = join(parent, 'output')
  const result = f.exec([...stages.audit, source, '--out', destination], 1)
  for (const text of ['io_error', '未保存新的可读报告', '原始诊断']) {
    assert.ok(result.stdout.includes(text), result.stdout)
  }
  assert.doesNotMatch(result.stdout + result.stderr, /Traceback/)
  assert.equal(existsSync(destination), false)
  assert.equal(readFileSync(parent, 'utf8'), 'keep')
})

test('JSON 模式和人读模式生成字节一致的编译、隔离和门禁报告', t => {
  const f = fixture(t)
  const input = f.writeRows('reviewed.jsonl', [decisionRecord(1), decisionRecord(2, { status: 'unlabeled' })])
  const human = f.run('compile', ['--input', input], { name: 'human-compile' })
  const machine = f.run('compile', ['--input', input, '--json'], { name: 'machine-compile' })
  const payload = JSON.parse(machine.stdout)
  assert.equal(payload.compiled, 1)
  assert.equal(payload.quarantine, 1)
  assert.deepEqual(payload.report, read(join(machine.out, 'compile-report.json')))
  assert.deepEqual(human.gate, machine.gate)
  for (const name of ['compiled.jsonl', 'quarantine.jsonl', 'compile-report.json', 'stage-status.json', 'report.md']) {
    assert.deepEqual(readFileSync(join(human.out, name)), readFileSync(join(machine.out, name)), name)
  }
  assert.ok(human.stdout.includes('共检查 2 条样本，编译通过 1 条，隔离 1 条'))
  assert.ok(human.stdout.includes('尚未检查编码长度，也未运行训练'))
  assert.equal(human.stdout.includes('a'.repeat(64)), false)
  assert.equal(readRows(join(human.out, 'compiled.jsonl'))[0]._meta.label_status, 'verified')
  assert.equal(readRows(join(human.out, 'quarantine.jsonl'))[0].record.label.status, 'unlabeled')
})

test('全局 JSON 参数保证失败输出可解析并与原始诊断一致', t => {
  const f = fixture(t)
  const input = join(f.root, 'invalid.jsonl'), out = join(f.root, 'global-json')
  writeFileSync(input, '{bad}\n')
  const result = f.exec([...stages.audit, '--json', input, '--out', out], 1)
  const payload = JSON.parse(result.stdout)
  assert.deepEqual(payload.reason_codes, ['invalid_input'])
  assert.deepEqual(payload, read(join(out, 'error-report.json')))
  assert.ok(statSync(join(out, 'report.md')).isFile())
})

test('数据集审计阻断跨分区重复记录', t => {
  const f = fixture(t)
  const input = f.writeRows('independent.jsonl', Array.from({ length: 4 }, (_, number) => decisionRecord(number)))
  const compiled = f.run('compile', ['--input', input])
  const split = f.run('split', ['--input', join(compiled.out, 'compiled.jsonl')])
  appendFileSync(join(split.out, 'test.jsonl'), readFileSync(join(split.out, 'train.jsonl')))
  const { out, gate } = f.run('audit-dataset', ['--dataset-dir', split.out], { code: 2 })
  assert.equal(read(join(out, 'dataset-audit.json')).ok, false)
  assert.ok(gate.reason_codes.includes('cross_partition_overlap'))
})

test('数据集审计阻断空分区并保留实际记录数', t => {
  const f = fixture(t)
  const input = f.writeRows('independent.jsonl', Array.from({ length: 4 }, (_, number) => decisionRecord(number)))
  const compiled = f.run('compile', ['--input', input])
  const split = f.run('split', ['--input', join(compiled.out, 'compiled.jsonl')])
  writeFileSync(join(split.out, 'test.jsonl'), '')
  const { out, gate, stdout } = f.run('audit-dataset', ['--dataset-dir', split.out], { code: 2 })
  const audit = read(join(out, 'dataset-audit.json'))
  assert.equal(audit.ok, false)
  assert.equal(audit.partition_counts.test, 0)
  assert.equal(audit.records, 3)
  assert.ok(gate.reason_codes.includes('empty_partition'))
  assert.ok(stdout.includes('独立测试 0 条'))
})

test('完整合成数据流停在编码复核，保持训练和运行等效性待验证', t => {
  const f = fixture(t)
  const traces = Array.from({ length: 4 }, (_, number) => f.writeRows(`trace-${number}.jsonl`, traceRows(number)))
  const audit = f.run('audit', traces)
  assert.deepEqual([audit.gate.status, audit.gate.next_allowed_stage], ['completed', 'discover'])
  const discovery = f.run('discover', traces)
  assert.deepEqual([discovery.gate.status, discovery.gate.next_allowed_stage], ['requires_review', 'contract-review'])
  const extraction = f.run('extract', traces)
  assert.deepEqual([extraction.gate.status, extraction.gate.next_allowed_stage], ['requires_review', 'annotate'])
  const report = read(join(extraction.out, 'extraction-report.json'))
  assert.equal(report.ready_for_training, false)
  assert.equal(report.token_budget, 'not_checked')
  const input = join(extraction.out, 'samples.jsonl')
  const samples = readRows(input)
  assert.deepEqual([...new Set(samples.map(row => row.label.status))], ['unlabeled'])
  const annotations = f.writeRows('synthetic-reviewed-labels.jsonl', samples.map(row => ({
    sample_id: row.sample_id, label: { status: 'verified', value: 'respond', source: 'synthetic-test-policy',
      evidence_refs: ['synthetic-test-rule/v1'] },
  })))
  const annotated = f.run('annotate', ['--samples', input, '--annotations', annotations])
  assert.deepEqual([annotated.gate.status, annotated.gate.next_allowed_stage], ['requires_review', 'compile'])
  const compiled = f.run('compile', ['--input', join(annotated.out, 'samples.labeled.jsonl')])
  assert.equal(compiled.gate.next_allowed_stage, 'split')
  const split = f.run('split', ['--input', join(compiled.out, 'compiled.jsonl')])
  assert.equal(split.gate.next_allowed_stage, 'audit-dataset')
  assert.equal(read(join(split.out, 'split-manifest.json')).independent_groups, 4)
  const dataset = f.run('audit-dataset', ['--dataset-dir', split.out])
  assert.deepEqual([dataset.gate.status, dataset.gate.next_allowed_stage], ['requires_review', 'encoding-review'])
  const final = read(join(dataset.out, 'dataset-audit.json'))
  assert.equal(final.ok, true)
  assert.equal(final.training_handoff.token_budget, 'not_checked')
  assert.equal(final.training_handoff.runtime_equivalence, 'not_evaluated')
})
