import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test, { type TestContext } from 'node:test'
import { BridgeError, readJson, type JsonRecord } from '../../src/kev-data/native-input.mts'

const cli = new URL('../../contracts/audit-dataset.ts', import.meta.url).pathname
const partitions = ['train', 'development', 'calibration', 'test'] as const
const referenceDigests = [
  ['6223930a85f4434887a9e116e83b0358b9c64a1a027b519bb31c9b67cd497461', 'a1d984ee00a78223f52b8113787e5369e9e0672081dd6b1d14f9ec34d5dbe81d'],
  ['b61e769ccf1e2d3ffcb3df614acc8f5aa8c9b60f460ed4e1d46aaa0c881781b5', '32a9068c85d5383cb312b11ba6eae8548f1016d90d517f9bdc913f56b0484fae'],
  ['aac6aca048217c998b2f123ac8391dd84dbe035f9161218d3407b175b959c294', '756fe75c1265a1a546542fe512dc26764b223c752b0e5343b0a8b72c5144af51'],
  ['cecfe77ee88eb86dfed393ec623f86cbe813c6f58f8e35451aa7f6f2eb7d50d3', 'd752608a4869eb57d8bc57cf1d55ce35e9bb54b861596e298b47e8939a55d68f'],
]
const read = (path: string) => JSON.parse(readFileSync(path, 'utf8')) as JsonRecord
const partitionName = (name: string) => name + '.jsonl'

function compiled(index: number) {
  const decision_site_id = 'synthetic-choice', contract_version = 'synthetic/v1'
  const question: JsonRecord = { type: 'choice', instructions: 'Synthetic policy: choose respond.',
    criteria: { respond: 'Respond', clarify: 'Ask for context' }, label: 'respond', src: decision_site_id }
  const label: JsonRecord = { status: 'verified', value: 'respond', source: 'synthetic-test-policy', evidence_refs: ['synthetic-test-rule/v1'] }
  if (index === 1) {
    delete question.criteria
    Object.assign(question, { type: 'noul', instructions: 'Is the sky visible?', label: false,
      target: { false: 0.6930693069306931, true: 0.3069306930693069 } })
    Object.assign(label, { value: false, target: { false: 7, true: 3.1 }, target_semantics: 'fixed review' })
  } else if (index === 2) {
    Object.assign(question, { type: 'score', instructions: 'Weather confidence', criteria: ['low', 'medium', 'high'],
      label: 1, target: { 0: 0.5, 1: 0.5, 2: 5e-17 } })
    Object.assign(label, { value: 1, target: { 0: 1, 1: 1, 2: 1e-16 }, target_semantics: 'fixed review' })
  }
  const [input_sha256, native_input_sha256] = referenceDigests[index]!
  return { state: { request: 'Synthetic request ' + index, numbers: { ordered: 'legacy-float-token-order' }, nested: { label: 'normal weather tag' } },
    questions: { [decision_site_id]: question }, _meta: { id: 'synthetic-' + index, group_id: 'source-' + index, decision_site_id,
      contract_version, source: 'dsh-trace', variant: 'clean', label_status: 'verified', label, input_sha256, native_input_sha256,
      native_input_hash_algorithm: 'kev-rendered-input/v1', provenance: { trace_sha256: 'a'.repeat(64), session_id: 'session-' + index,
        source_group_id: 'source-' + index, decision_seq: 3, decision_line: 5, state_builder_version: 'synthetic-state/v1',
        candidate_builder_version: 'synthetic-candidates/v1', state_evidence_refs: [{ kind: 'event', seq: 0, line: 2 }],
        candidate_evidence_refs: [{ kind: 'contract', contract_version }] } } }
}

function wire(row: JsonRecord) {
  return JSON.stringify(row).replace('"legacy-float-token-order"', '[0.001,1.0,1e-06,-0.0,2e+22]')
}

function fixture(t: TestContext) {
  const folder = mkdtempSync(join(tmpdir(), 'zz-test-kev-dataset-audit-'))
  t.after(() => rmSync(folder, { recursive: true, force: true }))
  const dataset = join(folder, 'partitions'), out = join(folder, 'out')
  mkdirSync(dataset)
  const file = (name: string) => join(dataset, partitionName(name))
  const run = (output = out, json = true) => spawnSync(process.execPath,
    [cli, '--dataset-dir', dataset, '--out', output, ...(json ? ['--json'] : [])],
    { cwd: folder, encoding: 'utf8', timeout: 15_000, env: { ...process.env, HEP_PYTHON: join(folder, 'unavailable-python') } })
  partitions.forEach((name, index) => writeFileSync(file(name), wire(compiled(index)) + '\n'))
  return { folder, dataset, out, file, run }
}

test('Node 从任意工作目录审计四分区，复用旧编译器的原生与规范摘要', t => {
  const f = fixture(t), before = partitions.map(name => readFileSync(f.file(name)))
  const result = f.run()
  assert.equal(result.status, 0, result.stderr + result.stdout)
  const report = read(join(f.out, 'dataset-audit.json'))
  assert.deepEqual(JSON.parse(result.stdout), { out: f.out, report })
  assert.equal(report.ok, true)
  assert.deepEqual(report.partition_counts, { train: 1, development: 1, calibration: 1, test: 1 })
  assert.deepEqual(report.errors, [])
  assert.deepEqual(read(join(f.out, 'stage-status.json')), { stage: 'audit-dataset', status: 'requires_review',
    reason_codes: ['runtime_equivalence_not_evaluated', 'token_budget_not_checked'], next_allowed_stage: 'encoding-review' })
  assert.equal(report.training_handoff.runtime_equivalence, 'not_evaluated')
  assert.deepEqual(partitions.map(name => readFileSync(f.file(name))), before)
  const humanOut = join(f.folder, 'human')
  const human = f.run(humanOut, false)
  assert.equal(human.status, 0, human.stderr)
  assert.match(human.stdout, /还需复核/)
  for (const file of readdirSync(f.out)) assert.deepEqual(readFileSync(join(humanOut, file)), readFileSync(join(f.out, file)))
})

test('空分区阻断交接，缺失分区保留可读和机器错误回执', t => {
  const f = fixture(t)
  writeFileSync(f.file('test'), '')
  const noRecords = f.run()
  assert.equal(noRecords.status, 2, noRecords.stdout + noRecords.stderr)
  const gate = read(join(f.out, 'stage-status.json'))
  assert.deepEqual(gate.reason_codes, ['empty_partition'])
  assert.equal(gate.next_allowed_stage, null)
  unlinkSync(f.file('calibration'))
  const out = join(f.folder, 'missing'), missing = f.run(out)
  assert.equal(missing.status, 1)
  assert.match(read(join(out, 'error-report.json')).error.message, /calibration/)
  assert.deepEqual(readdirSync(out).sort(), ['error-report.json', 'report.md', 'stage-status.json'])
})

test('校验跨分区来源闭包、原生渲染、标签一致性与证据时点', t => {
  const f = fixture(t)
  const duplicate = compiled(0)
  duplicate._meta.label.value = 'clarify'
  duplicate.questions['synthetic-choice'].label = 'clarify'
  writeFileSync(f.file('development'), wire(duplicate) + '\n')
  const late = compiled(3)
  late._meta.provenance.state_evidence_refs[0].seq = 3
  writeFileSync(f.file('test'), wire(late) + '\n')
  const result = f.run()
  assert.equal(result.status, 2, result.stderr)
  const report = read(join(f.out, 'dataset-audit.json'))
  const codes = report.errors.map((item: JsonRecord) => item.code)
  for (const expected of ['future_visible_evidence', 'duplicate_sample_id', 'cross_partition_overlap', 'conflicting_verified_labels']) {
    assert.ok(codes.includes(expected), JSON.stringify(report.errors))
  }
  assert.deepEqual(report.overlaps.filter((entry: JsonRecord) => entry.relation === 'rendered_question')[0].partitions,
    { train: ['synthetic-0'], development: ['synthetic-0'] })
})

test('不接受数值形式改变的等级标签、重复键，也不会覆盖输入或旧输出', t => {
  const f = fixture(t)
  const raw = wire(compiled(2))
  writeFileSync(f.file('calibration'), raw.replace('"label":1,', '"label":1.0,') + '\n')
  assert.equal(f.run().status, 2)
  assert.ok(read(join(f.out, 'dataset-audit.json')).errors.some((item: JsonRecord) => item.code === 'invalid_hard_label'))
  const before = readFileSync(join(f.out, 'dataset-audit.json'))
  assert.equal(f.run().status, 1)
  assert.deepEqual(readFileSync(join(f.out, 'dataset-audit.json')), before)
  writeFileSync(f.file('calibration'), '{"state":1,"state":2}\n')
  const duplicate = join(f.folder, 'duplicate')
  assert.equal(f.run(duplicate).status, 1)
  assert.equal(read(join(duplicate, 'error-report.json')).error.code, 'invalid_input')
  assert.match(read(join(duplicate, 'error-report.json')).error.message, /calibration\.jsonl:1:/)
  assert.equal(f.run(f.dataset).status, 1)
  assert.equal(existsSync(join(f.dataset, 'stage-status.json')), false)
})

test('审计保留旧编译器的大整数标识、原生摘要和循序证据边界', t => {
  const f = fixture(t), record = compiled(0)
  Object.assign(record.state.nested, { device_code: 'device-code-decimal', other: 'negative-decimal' })
  record._meta.input_sha256 = 'ff4352c79d15b3df3b995cdda6c4d24bb8113bdf1aa2edbea70aa0ff2a741866'
  record._meta.native_input_sha256 = '52fee7895ef022933f74a8b58fc6fe2ddaf334831019f9975d09c2f3901602da'
  const raw = wire(record).replace('"device-code-decimal"', '9007199254740993')
    .replace('"negative-decimal"', '-123456789012345678901234567890')
    .replace('"decision_seq":3', '"decision_seq":9223372036854775807')
    .replace('"seq":0', '"seq":9223372036854775806') + '\n'
  writeFileSync(f.file('train'), raw)
  const success = f.run()
  assert.equal(success.status, 0, success.stdout + success.stderr)
  assert.equal(read(join(f.out, 'dataset-audit.json')).ok, true)
  assert.throws(() => readJson(raw), error => error instanceof BridgeError && error.code === 'unsupported_number_precision')

  writeFileSync(f.file('train'), raw.replace('9223372036854775806', '9223372036854775807'))
  const late = join(f.folder, 'late')
  assert.equal(f.run(late).status, 2)
  assert.deepEqual(read(join(late, 'dataset-audit.json')).errors.map((item: JsonRecord) => item.code), ['future_visible_evidence'])

  writeFileSync(f.file('train'), raw.replace('"id":"synthetic-0"', '"id":9223372036854775807'))
  const invalid = join(f.folder, 'invalid')
  const rejected = f.run(invalid)
  assert.equal(rejected.status, 2, rejected.stdout + rejected.stderr)
  assert.match(rejected.stdout, /"id":9223372036854775807/)
  assert.match(readFileSync(join(invalid, 'dataset-audit.json'), 'utf8'), /"id": 9223372036854775807/)
})
