import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test, { type TestContext } from 'node:test'
import { compileRecords } from '../../src/kev-data/dataset-compiler.mts'
import { auditPartitions } from '../../src/kev-data/dataset-partitions.mts'
import { splitRecords } from '../../src/kev-data/dataset-split.mts'
import { nativeJson, readJson, type JsonRecord } from '../../src/kev-data/native-input.mts'

const cli = new URL('../../contracts/dataset-compile.ts', import.meta.url).pathname
const splitCli = new URL('../../contracts/split-dataset.ts', import.meta.url).pathname
const read = (path: string) => JSON.parse(readFileSync(path, 'utf8')) as JsonRecord

function record(index: number) {
  return {
    schema_version: 'kev-decision-ir/v1', sample_id: `fixture-${index}`, decision_site_id: 'fixture-choice',
    contract_version: 'fixture/v1', implementation: 'model', state: { weather: `synthetic input ${index}` },
    question: { type: 'choice', instructions: 'Select a fictional weather display.', criteria: { banner: 'Banner', plain: 'Plain' } },
    label: { status: 'verified', value: 'banner', source: 'test rule', evidence_refs: ['fixed review'] },
    provenance: { trace_sha256: 'a'.repeat(64), session_id: `session-${index}`, source_group_id: `source-${index}`,
      decision_seq: 3, decision_line: 5, state_builder_version: 'fixture-state/v1', candidate_builder_version: 'fixture-candidate/v1',
      state_evidence_refs: [{ kind: 'event', line: 2, seq: 1 }], candidate_evidence_refs: [{ kind: 'contract', contract_version: 'fixture/v1' }] },
  }
}

function fixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'zz-test-kev-compile-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const write = (name: string, ...rows: unknown[]) => {
    const path = join(root, name)
    writeFileSync(path, rows.map(row => JSON.stringify(row)).join('\n') + '\n')
    return path
  }
  const run = (stage: string, name: string, ...args: string[]) => {
    const out = join(root, name)
    const command = stage === 'split' ? [splitCli] : [cli, stage]
    const result = spawnSync(process.execPath, [...command, ...args, '--out', out, '--json'],
      { cwd: root, encoding: 'utf8', timeout: 15_000, env: { ...process.env, HEP_PYTHON: join(root, 'unavailable') } })
    return { out, ...result }
  }
  return { root, write, run }
}

test('原生标注只更换标签，默认资格与实际编译相同', t => {
  const f = fixture(t), original = record(1)
  const unrevised = { ...original, label: { status: 'unlabeled', value: null } }
  const input = f.write('samples.jsonl', unrevised)
  const corrections = f.write('annotations.jsonl', { sample_id: original.sample_id, label: original.label })
  const annotated = f.run('annotate', 'labelled', '--samples', input, '--annotations', corrections)
  assert.equal(annotated.status, 0, annotated.stderr)
  const labeled = join(annotated.out, 'samples.labeled.jsonl')
  assert.deepEqual(read(labeled), original)
  assert.deepEqual(read(input), unrevised)
  assert.equal(read(join(annotated.out, 'stage-status.json')).next_allowed_stage, 'compile')
  const compiled = f.run('compile', 'compiled', '--input', labeled)
  assert.equal(compiled.status, 0, compiled.stderr)
  const row = read(join(compiled.out, 'compiled.jsonl'))
  assert.equal(row.questions['fixture-choice'].label, 'banner')
  assert.equal(row._meta.label_status, 'verified')
  assert.equal(read(join(compiled.out, 'stage-status.json')).next_allowed_stage, 'split')
})

test('同一 seed 复现旧分组顺序，弱标签关联组件只能进入训练', t => {
  const f = fixture(t)
  const samples = Array.from({ length: 8 }, (_item, index) => {
    const row = record(index + 1)
    if (index % 2 === 1) row.label.value = 'plain'
    if (index === 6) row.label.status = 'weak'
    if (index === 7) row.provenance.session_id = 'session-7'
    return row
  })
  const input = f.write('samples.jsonl', ...samples)
  const compiled = f.run('compile', 'compiled', '--allow-weak-train', '--input', input)
  assert.equal(compiled.status, 0, compiled.stderr + compiled.stdout)
  const source = join(compiled.out, 'compiled.jsonl'), original = readFileSync(source)
  const expected = new Map<string, number[][]>([
    ['20261026', [[7, 8, 3, 2, 4], [1], [6], [5]]],
    ['-17', [[5, 7, 8, 1, 4], [6], [2], [3]]],
    ['12345678901234567890123456789', [[7, 8, 3, 2, 4], [1], [5], [6]]],
  ])
  for (const [seed, members] of expected) {
    const split = f.run('split', 'split-' + seed, '--input', source, '--seed', seed)
    assert.equal(split.status, 0, split.stderr + split.stdout)
    const manifest = read(join(split.out, 'split-manifest.json'))
    assert.equal(manifest.status, 'ready')
    assert.equal(manifest.train_only_groups, 1)
    assert.equal(manifest.independent_groups, 7)
    assert.match(readFileSync(join(split.out, 'split-manifest.json'), 'utf8'), new RegExp(`"seed": ${seed},`))
    assert.deepEqual(readdirSync(split.out).sort(), ['calibration.jsonl', 'development.jsonl', 'partition-audit.json',
      'report.md', 'split-manifest.json', 'stage-status.json', 'test.jsonl', 'train.jsonl'])
    for (const [index, name] of ['train', 'development', 'calibration', 'test'].entries()) {
      const rows = readFileSync(join(split.out, name + '.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line))
      assert.deepEqual(rows.map(row => row._meta.id), members[index].map(id => `fixture-${id}`))
      assert.ok(rows.every(row => row._meta.split === name && manifest.group_partition[row._meta.group_id] === name))
    }
    assert.ok(read(join(split.out, 'partition-audit.json')).ok)
  }
  assert.deepEqual(readFileSync(source), original)
})

test('切分失败保留原编译数据与原因，输出目录不伪造四个分区', t => {
  const f = fixture(t), source = f.write('samples.jsonl', record(1), record(2), record(3))
  const compiled = f.run('compile', 'compiled', '--input', source)
  const path = join(compiled.out, 'compiled.jsonl'), before = readFileSync(path)
  const split = f.run('split', 'blocked', '--input', path)
  assert.equal(split.status, 2, split.stderr + split.stdout)
  const manifest = read(join(split.out, 'split-manifest.json'))
  assert.equal(manifest.status, 'blocked')
  assert.ok(manifest.blocked_reasons.includes('insufficient_independent_groups'))
  assert.deepEqual(readdirSync(split.out).sort(), ['report.md', 'split-manifest.json', 'stage-status.json'])
  assert.deepEqual(readFileSync(path), before)
})

test('多文件编译保留弱标签与纯代码的显式开关，隔离矛盾强标签', t => {
  const f = fixture(t), first = record(1), against = record(2), weak = record(3), code = record(4)
  against.state = first.state
  against.label.value = 'plain'
  weak.label.status = 'weak'
  code.implementation = 'code'
  const path1 = f.write('first.jsonl', first, weak), path2 = f.write('second.jsonl', against, code)
  const defaultResult = f.run('compile', 'default', '--input', path1, path2)
  assert.equal(defaultResult.status, 2, defaultResult.stderr)
  assert.deepEqual(read(join(defaultResult.out, 'compile-report.json')).quarantine_by_reason,
    { weak_label_not_enabled: 1, code_site_excluded: 1, conflicting_verified_labels: 2 })
  const explicit = f.run('compile', 'explicit', '--allow-weak-train', '--input', path1, path2, '--include-code')
  assert.equal(explicit.status, 0, explicit.stderr)
  const report = read(join(explicit.out, 'compile-report.json'))
  assert.equal(report.compiled_records, 2)
  assert.equal(report.weak_train_only_records, 1)
  assert.deepEqual(report.verified_label_conflicts[0].related_verified_ids, ['fixture-1', 'fixture-2'])
  const eligible = readFileSync(join(explicit.out, 'compiled.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line))
  assert.deepEqual(eligible.map(row => row._meta.id), [weak.sample_id, code.sample_id])
  assert.equal(eligible[0]._meta.training_only, true)
  assert.equal(eligible[0]._meta.gold_eligible, false)
  assert.equal(eligible[1]._meta.implementation, 'code')
})

test('精确保留 JSON 大整数、浮点类型与候选顺序，供四分区检查复用', t => {
  const f = fixture(t), row = record(1)
  const input = join(f.root, 'numeric.jsonl')
  const source = JSON.stringify(row)
    .replace('"synthetic input 1"', '[9007199254740993,1.0,-0.0]')
    .replace('"implementation":"model"', '"implementation":"model","observed_action":1.0')
    .replace('{"banner":"Banner","plain":"Plain"}', '{"10":"Ten","2":"Two"}')
    .replace('"value":"banner"', '"value":"10"')
  writeFileSync(input, source + '\n')
  const result = f.run('compile', 'compiled', '--input', input)
  assert.equal(result.status, 0, result.stderr)
  const wire = readFileSync(join(result.out, 'compiled.jsonl'), 'utf8')
  assert.match(wire, /\[9007199254740993,1\.0,-0\.0\]/)
  assert.match(wire, /"observed_action":1\.0,/)
  assert.match(wire, /"criteria":\{"10":"Ten","2":"Two"\}/)
  assert.match(JSON.parse(wire)._meta.native_input_sha256, /^[a-f0-9]{64}$/)
})

test('错误仍保留诊断和阶段回执，拒绝覆盖来源与非空目标', t => {
  const f = fixture(t), row = record(1)
  const input = f.write('samples.jsonl', row)
  const corrections = f.write('annotations.jsonl', { sample_id: row.sample_id, label: { ...row.label, value: 'absent' } })
  const broken = f.run('annotate', 'broken', '--samples', input, '--annotations', corrections)
  assert.equal(broken.status, 1, broken.stderr)
  assert.match(read(join(broken.out, 'error-report.json')).error.message, /Annotation target does not match/)
  assert.equal(read(join(broken.out, 'stage-status.json')).next_allowed_stage, null)
  assert.equal(existsSync(join(broken.out, 'samples.labeled.jsonl')), false)
  const malformed = f.write('malformed.jsonl', { sample_id: row.sample_id, label: { ...row.label, status: ['verified'] } })
  const rejected = f.run('annotate', 'malformed', '--samples', input, '--annotations', malformed)
  assert.equal(rejected.status, 1, rejected.stderr)
  assert.match(read(join(rejected.out, 'error-report.json')).error.message, /Explicit supported label\.status required/)
  const collision = f.run('compile', 'samples.jsonl', '--input', input)
  assert.equal(collision.status, 1, collision.stderr)
  assert.deepEqual(JSON.parse(collision.stdout).reason_codes, ['output_conflicts_with_input'])
  assert.deepEqual(read(input), row)
})

function compileRows(records: JsonRecord[], allowWeak = false) {
  const { compiled, quarantine } = compileRecords(records, { allowWeak })
  assert.deepEqual(quarantine, [])
  assert.equal(compiled.length, records.length)
  return compiled
}

function withQuestion(index: number, question: JsonRecord, value: unknown) {
  const row = record(index)
  return { ...row, question: { instructions: '人工合成题目', ...question }, label: { ...row.label, value } }
}

function rejectRecord(row: unknown, code: string) {
  const { compiled, quarantine, report } = compileRecords([row])
  assert.deepEqual(compiled, [])
  assert.equal(report.status, 'blocked')
  assert.equal(quarantine.length, 1)
  assert.ok(quarantine[0].reason_codes.includes(code), `${code}: ${quarantine[0].reason_codes.join(', ')}`)
  return quarantine[0]
}

test('编译保留三种硬标签类型和软权重，将复核元数据留在模型输入外', () => {
  const rows = [
    { question: { type: 'choice', criteria: { false: '字面字符串', 0: '字面零' } }, value: 'false', target: { false: 3, 0: 1 } },
    { question: { type: 'noul', criteria: { false: '不成立', true: '成立' } }, value: false, target: { false: 3, true: 1 } },
    { question: { type: 'score', criteria: ['low', 'high'] }, value: 0, target: { 0: 3, 1: 1 } },
  ].map(({ question, value, target }, index) => {
    const row = withQuestion(index, question, value)
    return { ...row, label: { ...row.label, source: '合成功能复核', target, target_semantics: '人工合成的复核权重' },
      review: { scope: 'functional_ai_labels', business_effect: 'inconclusive' } }
  })
  const compiled = compileRows(rows)
  for (const [index, original] of rows.entries()) {
    const result = compiled[index]
    const question = result.questions[original.decision_site_id]
    assert.equal(question.label, original.label.value)
    assert.equal(question.target[String(original.label.value)], 0.75)
    assert.deepEqual(result._meta.ir_extra.review, original.review)
    assert.equal(Object.hasOwn(result.state, 'review'), false)
  }
  assert.equal(auditPartitions({ train: compiled }, []).ok, true)
  const bare = withQuestion(4, { type: 'noul' }, true)
  assert.equal(compileRows([bare])[0].questions[bare.decision_site_id].label, true)
})

test('硬标签拒绝用布尔值、整数或字符串代换，也拒绝表示为浮点数的等级', () => {
  const cases = [
    { question: { type: 'choice', criteria: { false: '否', 0: '零' } }, invalid: [false, 0, true] },
    { question: { type: 'noul' }, invalid: [0, 1, 'false', 'true'] },
    { question: { type: 'score', criteria: ['low', 'high'] }, invalid: [false, true, '0', -1, 2] },
  ]
  for (const { question, invalid } of cases) {
    for (const value of invalid) rejectRecord(withQuestion(1, question, value), 'invalid_hard_label')
  }
  const score = withQuestion(1, { type: 'score', criteria: ['low', 'high'] }, 0)
  const float = readJson(JSON.stringify(score).replace('"value":0', '"value":0.0'))
  rejectRecord(float, 'invalid_hard_label')
})

test('真假与等级题校验选项结构，审计再次核对已编译的硬标签类型', () => {
  for (const criteria of [['no', 'yes'], { yes: '成立' }, { false: [] }]) {
    rejectRecord(withQuestion(1, { type: 'noul', criteria }, false), 'invalid_criteria')
  }
  for (const criteria of [{ low: '低', high: '高' }, ['only'], ['low', ''], ['low', 1]]) {
    rejectRecord(withQuestion(1, { type: 'score', criteria }, 0), 'invalid_criteria')
  }
  const [compiled] = compileRows([withQuestion(1, { type: 'noul' }, false)])
  compiled._meta.label.value = 0
  const audit = auditPartitions({ train: [compiled] }, [])
  assert.ok(audit.errors.some(error => error.code === 'invalid_hard_label'))
})

test('软标签要求有效硬标签与语义说明，并按选项名验证和归一化权重', () => {
  const row = withQuestion(1, { type: 'choice', criteria: { plain: '普通', banner: '横幅' } }, 'banner')
  const weights = { banner: 3, plain: 1 }
  const target = { ...row, label: { ...row.label, target: weights, target_semantics: '合成复核权重' } }
  rejectRecord({ ...target, label: { ...target.label, value: null } }, 'invalid_hard_label')
  rejectRecord({ ...row, label: { ...row.label, target: weights } }, 'missing_target_semantics')
  assert.deepEqual(compileRows([target])[0].questions[row.decision_site_id].target, { plain: 0.25, banner: 0.75 })
  for (const plain of [Number.NaN, Number.POSITIVE_INFINITY, true, -1]) {
    const input = { ...target, label: { ...target.label, target: { banner: 3, plain } } }
    const quarantine = rejectRecord(input, 'invalid_target_weight')
    assert.doesNotThrow(() => nativeJson(quarantine))
  }
  rejectRecord({ ...target, label: { ...target.label, target: { ...weights, other: 1 } } }, 'unknown_target_key')

  const bool = withQuestion(2, { type: 'noul' }, false)
  const label = { ...bool.label, target_semantics: '合成真假复核权重' }
  rejectRecord({ ...bool, label: { ...label, target: { 0: 1 } } }, 'unknown_target_key')
  const disagreeing = compileRecords([{ ...bool, label: { ...label, target: { false: 1, true: 3 } } }])
  assert.deepEqual(disagreeing.quarantine, [])
  assert.ok(disagreeing.report.warnings.some(warning => warning.code === 'hard_soft_disagreement'))
})

test('编译命令隔离有观察动作但无标注的样本', t => {
  const f = fixture(t), row = record(1)
  const unlabelled = { ...row, observed_action: { choice: 'banner' }, label: { status: 'unlabeled', value: null } }
  const input = f.write('unlabelled.jsonl', unlabelled)
  const compiled = f.run('compile', 'blocked', '--input', input)
  assert.equal(compiled.status, 2, compiled.stderr + compiled.stdout)
  assert.equal(readFileSync(join(compiled.out, 'compiled.jsonl'), 'utf8'), '')
  assert.ok(read(join(compiled.out, 'quarantine.jsonl')).reason_codes.includes('label_unlabeled'))
  assert.equal(read(join(compiled.out, 'compile-report.json')).status, 'blocked')
  assert.deepEqual(read(input), unlabelled)
})

test('后续标签复核证据留在元数据，模型可见证据必须早于决策', () => {
  const row = record(1)
  const input = { ...row, observed_action: { choice: 'banner' }, label: { ...row.label, evidence_refs: [{ kind: 'review', line: 20, seq: 20 }] } }
  const original = structuredClone(input)
  const [compiled] = compileRows([input])
  assert.deepEqual(input, original)
  assert.deepEqual(compiled.state, input.state)
  assert.equal(compiled._meta.variant, 'clean')
  assert.equal(compiled._meta.label.evidence_refs[0].seq, 20)
  assert.equal(Object.hasOwn(compiled.state, 'observed_action'), false)
  assert.equal(Object.hasOwn(compiled.state, 'provenance'), false)
  assert.deepEqual(Object.keys(compiled.questions[row.decision_site_id]).sort(), ['criteria', 'instructions', 'label', 'src', 'type'])

  for (const field of ['state_evidence_refs', 'candidate_evidence_refs']) {
    for (const seq of [row.provenance.decision_seq, row.provenance.decision_seq + 1]) {
      rejectRecord({ ...row, provenance: { ...row.provenance, [field]: [{ line: 6, seq }] } }, 'future_visible_evidence')
    }
  }
  rejectRecord({ ...row, provenance: { ...row.provenance, state_evidence_refs: [{ line: 2, seq: true }] } }, 'invalid_evidence_seq')
})

test('八类根级保留字段进入隔离，保留合法的历史业务对象和文本', () => {
  const row = record(1)
  const fields = ['verified_target', 'soft_target', 'observed_action', 'annotation_note', 'future_outcome',
    'future_tool_result', '_meta', 'split']
  for (const field of fields) rejectRecord({ ...row, state: { ...row.state, [field]: '合成保留字段' } }, 'input_leakage')

  const state = { ...row.state, previous_step: { label: '业务标签', outcome: 'PARTIAL', reward: 1, result: { businessSummary: '过去观察' } },
    label: '业务字段，需要合同依据', request: '合成文字可提及 observed_action、annotation_note。' }
  const { compiled, quarantine, report } = compileRecords([{ ...row, state }])
  assert.equal(compiled.length, 1)
  assert.deepEqual(compiled[0].state, state)
  assert.deepEqual(quarantine, [])
  assert.ok(report.warnings.some(warning => warning.code === 'ambiguous_business_field'))
})

test('重复样本全数隔离，异常状态和实现类型也阻断编译', () => {
  const duplicate = compileRecords([record(1), record(1)])
  assert.deepEqual(duplicate.compiled, [])
  assert.deepEqual(duplicate.quarantine.map(row => row.reason_codes), [['duplicate_sample_id'], ['duplicate_sample_id']])
  const row = record(1)
  const malformed = rejectRecord({ ...row, label: { ...row.label, status: [] }, implementation: [] }, 'invalid_label_status')
  assert.ok(malformed.reason_codes.includes('invalid_implementation'))
})

test('真假与等级题的已复核标签冲突时隔离两条记录', () => {
  const cases = [
    { question: { type: 'noul' }, labels: [false, true] },
    { question: { type: 'score', criteria: ['low', 'high'] }, labels: [0, 1] },
  ]
  for (const { question, labels } of cases) {
    const left = withQuestion(1, question, labels[0]), right = withQuestion(2, question, labels[1])
    const result = compileRecords([left, { ...right, state: left.state }])
    assert.deepEqual(result.compiled, [])
    assert.equal(result.quarantine.length, 2)
    assert.equal(result.report.verified_label_conflicts.length, 1)
  }
})

test('相反的已复核标签只隔离冲突证据，独立审计也阻断先前导出的冲突', () => {
  const left = record(1), right = record(2), weak = record(3), unrelated = record(4)
  right.state = weak.state = left.state
  right.question.criteria = { plain: 'Plain', banner: 'Banner' }
  right.label.value = weak.label.value = 'plain'
  weak.label.status = 'weak'
  const { compiled, quarantine, report } = compileRecords([left, right, weak, unrelated], { allowWeak: true })
  assert.deepEqual(compiled.map(row => row._meta.id), [weak.sample_id, unrelated.sample_id])
  assert.deepEqual(quarantine.map(row => row.sample_id), [left.sample_id, right.sample_id])
  assert.equal(report.status, 'partial')
  assert.equal(report.quarantine_by_reason.conflicting_verified_labels, 2)
  const [conflict] = report.verified_label_conflicts
  assert.deepEqual(conflict.verified_label_ids, { banner: [left.sample_id], plain: [right.sample_id] })
  assert.deepEqual(conflict.related_verified_ids, [left.sample_id, right.sample_id])
  assert.equal((quarantine[0].record as JsonRecord).sample_id, quarantine[0].sample_id)

  const audit = auditPartitions({ train: [...compileRows([left]), ...compileRows([right])] }, [])
  assert.equal(audit.ok, false)
  assert.ok(audit.errors.some(error => error.code === 'conflicting_verified_labels'))
  const blocked = compileRecords([left, right])
  assert.deepEqual(blocked.compiled, [])
  assert.equal(blocked.report.status, 'blocked')
})

test('弱标签分歧保留可编译记录并在编译和审计中提示', () => {
  for (const firstStatus of ['weak', 'verified']) {
    const left = record(1), right = record(2)
    left.label.status = firstStatus
    right.state = left.state
    Object.assign(right.label, { status: 'weak', value: 'plain' })
    const { compiled, quarantine, report } = compileRecords([left, right], { allowWeak: true })
    assert.equal(compiled.length, 2)
    assert.deepEqual(quarantine, [])
    assert.deepEqual(report.verified_label_conflicts, [])
    assert.ok(report.warnings.some(warning => warning.code === 'conflicting_input_labels'))
    const audit = auditPartitions({ train: compiled }, [])
    assert.equal(audit.ok, true)
    assert.ok(audit.warnings.some(warning => warning.code === 'conflicting_input_labels'))
  }
})

test('分区统计分别保留字符串 false、布尔 false 和整数 0', () => {
  const questions = [
    { type: 'choice', criteria: { false: 'Literal false', 0: 'Literal zero' }, value: 'false' },
    { type: 'noul', criteria: { false: 'No', true: 'Yes' }, value: false },
    { type: 'score', criteria: ['low', 'high'], value: 0 },
  ]
  const rows = Array.from({ length: 5 }, (_, index) => questions.map(({ type, criteria, value }) => {
    const row = record(index)
    return { ...row, sample_id: `${row.sample_id}-${type}`,
      question: { type, instructions: 'Synthetic weather', criteria }, label: { ...row.label, value } }
  })).flat()
  const { partitions, manifest } = splitRecords(compileRows(rows),
    { train: 0.2, development: 0.2, calibration: 0.4, test: 0.2 })
  assert.equal(manifest.status, 'ready')
  assert.equal(manifest.partition_groups!.calibration, 2)
  assert.equal(auditPartitions(partitions).ok, true)
  const definitions = manifest.question_definitions!
  assert.equal(Object.keys(definitions).length, 3)
  for (const [partition, counts] of Object.entries(manifest.partition_labels!)) {
    const byType = Object.fromEntries(Object.entries(counts).map(([key, labels]) => [definitions[key].type, labels]))
    const groups = manifest.partition_groups![partition]
    assert.deepEqual(byType, { choice: { false: groups }, noul: { false: groups }, score: { 0: groups } })
  }
  assert.equal(Object.hasOwn(manifest, 'missing_label_coverage'), false)
  assert.deepEqual(JSON.parse(JSON.stringify(manifest)), manifest)
})

test('标签覆盖缺口按题目计算，即使其他题目拥有该标签', () => {
  const rows = Array.from({ length: 4 }, (_, index) => {
    const row = record(index)
    return { ...row, decision_site_id: `weather-${index % 2}`,
      question: { type: 'noul', instructions: 'Is the sky visible?' }, label: { ...row.label, value: false } }
  })
  const { manifest } = splitRecords(compileRows(rows))
  const absentByPartition = Object.values(manifest.missing_label_coverage!)
  assert.equal(absentByPartition.length, 4)
  for (const missing of absentByPartition) assert.deepEqual(Object.values(missing), [['false']])
})

test('原生渲染相同的输入不能跨分区，也不能有不同的已核验标签', () => {
  const left = record(1), right = { ...record(2), state: 'weather: synthetic input 1' }
  const [first, second] = compileRows([left, right])
  const audit = auditPartitions({ train: [first], test: [second] }, [])
  assert.equal(audit.ok, false)
  assert.ok(audit.overlaps.some(entry => entry.relation === 'rendered_question'))

  right.label.value = 'plain'
  const conflict = compileRecords([left, right])
  assert.deepEqual(conflict.compiled, [])
  assert.equal(conflict.quarantine.length, 2)
  assert.equal(conflict.report.verified_label_conflicts.length, 1)
})

test('字段重排保持规范摘要，但改变原生输入摘要', () => {
  const input = record(1)
  const [row] = compileRows([{ ...input, state: { ...input.state, display: 'compact' } }])
  row.state = Object.fromEntries(Object.entries(row.state).reverse())
  const audit = auditPartitions({ train: [row] }, [])
  assert.ok(audit.errors.some(issue => issue.code === 'native_input_hash_mismatch'))
  assert.ok(!audit.errors.some(issue => issue.code === 'input_hash_mismatch'))
})

test('只有一个会话或已核验分组不足时，四个目标分区保持为空', () => {
  const singleSession = Array.from({ length: 6 }, (_, index) => {
    const row = record(index)
    row.provenance.session_id = 'single-weather-session'
    return row
  })
  const sessionSplit = splitRecords(compileRows(singleSession))
  assert.equal(sessionSplit.manifest.status, 'blocked')
  assert.equal(sessionSplit.manifest.independent_groups, 1)
  assert.ok(sessionSplit.manifest.blocked_reasons!.includes('insufficient_independent_groups'))
  assert.deepEqual(sessionSplit.partitions, { train: [], calibration: [], development: [], test: [] })

  const fewVerified = Array.from({ length: 4 }, (_, index) => {
    const row = record(index)
    if (index < 3) row.label.status = 'weak'
    return row
  })
  const goldSplit = splitRecords(compileRows(fewVerified, true))
  assert.equal(goldSplit.manifest.status, 'blocked')
  assert.equal(goldSplit.manifest.independent_groups, 4)
  assert.ok(goldSplit.manifest.blocked_reasons!.includes('insufficient_gold_groups_for_heldout_partitions'))
  assert.deepEqual(goldSplit.partitions, { train: [], calibration: [], development: [], test: [] })
})

test('来源、会话和相同输入的传递关联分在一起，输入顺序不影响分配', () => {
  const [a, b, c, d] = [1, 2, 3, 4].map(record)
  b.provenance.source_group_id = a.provenance.source_group_id
  c.provenance.session_id = b.provenance.session_id
  d.state = { ...a.state }
  d.decision_site_id = 'another-weather-site'
  const rows = compileRows([a, b, c, d, ...[5, 6, 7, 8].map(record)])
  const before = structuredClone(rows)
  const { partitions, manifest } = splitRecords(rows)
  assert.deepEqual(rows, before)
  assert.equal(manifest.status, 'ready')
  assert.equal(manifest.independent_groups, 5)
  const assigned = Object.fromEntries(Object.entries(partitions).flatMap(([name, records]) =>
    records.map(row => [row._meta.id, name])))
  const relatedPartitions = [a, b, c, d].map(row => assigned[row.sample_id])
  assert.ok(relatedPartitions.every(Boolean))
  assert.equal(new Set(relatedPartitions).size, 1)
  assert.equal(auditPartitions(partitions).ok, true)
  assert.deepEqual(splitRecords([...rows].reverse()).manifest.group_partition, manifest.group_partition)
})

test('同一来源关联的弱标签和已核验标签只能进入训练分区', () => {
  const weak = record(1), verified = record(2)
  weak.label.status = 'weak'
  verified.provenance.source_group_id = weak.provenance.source_group_id
  const rows = compileRows([weak, verified, ...[3, 4, 5].map(record)], true)
  const { partitions, manifest } = splitRecords(rows)
  assert.equal(manifest.status, 'ready')
  assert.equal(manifest.independent_groups, 4)
  assert.equal(manifest.train_only_groups, 1)
  assert.deepEqual(new Set(partitions.train.map(row => row._meta.id)), new Set([weak.sample_id, verified.sample_id]))
  assert.equal(auditPartitions(partitions).ok, true)
})

test('审计检查跨分区会话、重复样本、评测弱标签和输入摘要变化', () => {
  const one = record(1), two = record(2)
  two.provenance.session_id = one.provenance.session_id
  const [left, right] = compileRows([one, two])
  const related = auditPartitions({ train: [left], test: [right] }, [])
  assert.equal(related.ok, false)
  assert.ok(related.overlaps.some(entry => entry.relation === 'session'))

  const duplicated = auditPartitions({ train: [left], test: [structuredClone(left)] }, [])
  assert.ok(duplicated.errors.some(issue => issue.code === 'duplicate_sample_id'))

  const third = record(3)
  third.label.status = 'weak'
  const [weak] = compileRows([third], true)
  const heldout = auditPartitions({ test: [weak] }, [])
  assert.ok(heldout.errors.some(issue => issue.code === 'non_gold_in_evaluation'))

  const stateChanged = structuredClone(left)
  stateChanged.state.display = 'changed after compilation'
  assert.ok(auditPartitions({ train: [stateChanged] }, []).errors.some(issue => issue.code === 'input_hash_mismatch'))

  const nonfinite = structuredClone(left)
  nonfinite.questions[one.decision_site_id].target = { banner: Number.NaN }
  assert.ok(auditPartitions({ train: [nonfinite] }, []).errors.some(issue => issue.code === 'nonfinite_number'))
})
