import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { appendFileSync, existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test, { type TestContext } from 'node:test'
import { buildLegacyDirectory, inspectLegacyFile } from '../../contracts/legacy-native.ts'
import { auditLegacyDirectory } from '../../src/kev-data/legacy-native-evidence.mts'
import { checkNativeRecord, strictLegacyJson } from '../../src/kev-data/legacy-native-records.mts'
import { sha, type JsonRecord } from '../../src/kev-data/native-input.mts'
import { inspectTrainingDataset } from '../../src/kev-data/training-plan-dataset.mts'

const cli = new URL('../../contracts/legacy-native.ts', import.meta.url).pathname
const partitions = ['train', 'development', 'calibration', 'test'] as const
const read = (file: string) => JSON.parse(readFileSync(file, 'utf8')) as JsonRecord
const readRows = (file: string) => readFileSync(file, 'utf8').trim().split('\n').map(line => JSON.parse(line) as JsonRecord)

function fixture(t: TestContext, records: JsonRecord[] = Array.from({ length: 8 }, (_, index) => ({
  state: { weather: `fictional display ${index}` },
  questions: { choice: { type: 'choice', instructions: 'Select the display.', criteria: { show: 'Show it.', hide: 'Hide it.' }, label: 'show' },
    bool: { type: 'noul', instructions: 'Is this a display?', label: true },
    score: { type: 'score', instructions: 'How visible?', criteria: ['less', 'more'], label: 1 } },
  _meta: { id: `historic-${index}`, source_group_id: `fixture-group-${index}`, variant: 'original' },
}))) {
  const root = mkdtempSync(join(tmpdir(), 'zz-test-legacy-native-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const writeRows = (file: string, values: unknown[]) => writeFileSync(file, values.map(value => JSON.stringify(value) + '\n').join(''))
  const input = join(root, 'source.jsonl')
  writeRows(input, records)
  const runCli = (...args: string[]) => spawnSync(process.execPath, [cli, ...args],
    { cwd: root, encoding: 'utf8', timeout: 20_000, env: { ...process.env, HEP_PYTHON: join(root, 'unavailable') } })
  const run = (...args: string[]) => runCli(...args, '--json')
  return { root, input, records, writeRows, run, runCli }
}

test('既有四分区构建绑定真实复核，原始报告重绑不能骗过重放', t => {
  const f = fixture(t), inspect = join(f.root, 'inspect'), build = join(f.root, 'build')
  const original = readFileSync(f.input)
  const inspected = f.run('inspect', '--input', f.input, '--out', inspect)
  assert.equal(inspected.status, 0, inspected.stdout + inspected.stderr)
  const proposed = readRows(join(inspect, 'reviews.todo.jsonl'))
  assert.equal(proposed.length, 8)
  assert.equal(proposed[0].questions.choice.label, null)
  assert.equal(proposed[0].questions.choice.original_label, 'show')
  assert.match(readFileSync(join(inspect, 'review-queue.md'), 'utf8'), /待复核/)
  for (const item of proposed) for (const q of Object.values<JsonRecord>(item.questions)) {
    Object.assign(q, { status: 'verified', label: q.original_label, source: 'fixture policy', basis: 'synthetic rule contract',
      review_method: 'rule', rule_id: 'fixture', rule_version: 'v1', evidence_refs: ['reviewed source'] })
  }
  const reviewed = join(f.root, 'reviewed.jsonl')
  f.writeRows(reviewed, proposed)
  const built = f.run('build', '--input', f.input, '--reviews', reviewed, '--out', build)
  assert.equal(built.status, 0, built.stdout + built.stderr)
  assert.deepEqual(readFileSync(join(build, 'source.jsonl')), original)
  assert.deepEqual(readFileSync(f.input), original)
  const initial = f.run('audit', '--dataset-dir', build)
  assert.equal(initial.status, 0, initial.stdout + initial.stderr)
  const manifestFile = join(build, 'split-manifest.json'), manifest = read(manifestFile)
  manifest.eligible_records++
  const altered = JSON.stringify(manifest)
  writeFileSync(manifestFile, altered)
  writeFileSync(join(build, 'report.json'), JSON.stringify({ ...manifest, manifest_sha256: sha(altered) }))
  const rejected = f.run('audit', '--dataset-dir', build)
  assert.equal(rejected.status, 1, rejected.stdout + rejected.stderr)
  const errors = JSON.parse(rejected.stdout).errors.map((item: JsonRecord) => item.code)
  assert.ok(errors.includes('manifest_replay_mismatch'))
  assert.ok(!errors.includes('report_binding_mismatch'))
})

test('旧 certainty 不生成标签，损坏输入有原行诊断且不覆盖输出目录', t => {
  const f = fixture(t), inspect = join(f.root, 'inspect')
  writeFileSync(f.input, '{"duplicate":true,"duplicate":false}\n' + JSON.stringify(f.records[0]) + '\n')
  const inspected = f.run('inspect', '--input', f.input, '--out', inspect)
  assert.equal(inspected.status, 1, inspected.stdout + inspected.stderr)
  const report = read(join(inspect, 'report.json'))
  assert.equal(report.errors[0].code, 'invalid_json')
  assert.equal(report.errors[0].line, 1)
  assert.equal(readRows(join(inspect, 'reviews.todo.jsonl'))[0].source_line, 2)
  const before = readdirSync(inspect)
  const collision = f.run('inspect', '--input', f.input, '--out', inspect)
  assert.equal(collision.status, 1, collision.stdout + collision.stderr)
  assert.equal(JSON.parse(collision.stdout).errors[0].code, 'input_or_output_error')
  assert.deepEqual(readdirSync(inspect), before)
  assert.equal(existsSync(join(inspect, 'train.jsonl')), false)
})

function syntheticRow(index: number, group = 'synthetic-group-' + index): JsonRecord {
  return {
    state: { request: '人工合成任务 ' + index, previous: { status: 'PARTIAL' } },
    questions: {
      route: { type: 'choice', instructions: '人工合成：选择路由。', criteria: { search: '搜索', read: '读取' }, label: 'search', src: 'synthetic' },
      ready: { type: 'noul', instructions: '人工合成：是否已就绪？', label: false },
      level: { type: 'score', instructions: '人工合成：选择等级。', criteria: ['低', '中', '高'], label: 1 },
    },
    _meta: { id: 'synthetic-' + index, group_id: group, source: 'synthetic-native-fixture', variant: 'original', annotation_certainty: 'low',
      provenance: { generation_batch: 'synthetic-test' }, legacy: { keep: 'existing namespace' } },
  }
}

function syntheticRows(count = 8) { return Array.from({ length: count }, (_, index) => syntheticRow(index)) }
const originalId = (row: JsonRecord) => row._meta.legacy.original_meta.id
const issueCodes = (issues: { code: string }[]) => issues.map(issue => issue.code)
const exported = (out: string) => partitions.flatMap(name => readRows(join(out, name + '.jsonl')))
const byOriginalId = (out: string) => new Map(exported(out).map(row => [originalId(row), row]))
const withoutLabel = ({ label: _label, ...rest }: JsonRecord) => rest

function dataset(t: TestContext, rows: JsonRecord[] = syntheticRows()) {
  const f = fixture(t, rows)
  let inspection = 0
  function prepare() {
    f.writeRows(f.input, rows)
    const out = join(f.root, 'prepare-' + ++inspection)
    inspectLegacyFile(f.input, out)
    const reviews = readRows(join(out, 'reviews.todo.jsonl'))
    assert.equal(reviews.length, rows.length)
    for (const [i, review] of reviews.entries()) for (const [qid, question] of Object.entries<JsonRecord>(review.questions)) {
      Object.assign(question, { status: 'verified', label: structuredClone(rows[i].questions[qid].label),
        review_method: 'human', reviewer: 'synthetic-reviewer', source: 'synthetic-fixture-spec/v1',
        basis: '与人工合成测试合同逐项核对，满足此分支的全部前提。', evidence_refs: ['synthetic-spec#case-' + review.record_id] })
    }
    return reviews
  }
  function build(reviews: JsonRecord[], suffix = 'built') {
    const out = join(f.root, suffix), review = join(f.root, 'reviewed.jsonl')
    f.writeRows(review, reviews)
    const report = buildLegacyDirectory(f.input, review, out, 0, '0.7,0.1,0.1,0.1')
    return { out, report }
  }
  return { ...f, rows, prepare, build }
}

test('原生格式通过后，未复核标签仍为空且四分区构建被阻断', t => {
  const f = dataset(t), source = readFileSync(f.input), out = join(f.root, 'inspect')
  const report = inspectLegacyFile(f.input, out)
  assert.equal(report.native_valid_records, 8)
  assert.deepEqual(Object.keys(report.question_types).sort(), ['choice', 'noul', 'score'])
  const todo = readRows(join(out, 'reviews.todo.jsonl'))
  assert.ok(todo.every(row => Object.values<JsonRecord>(row.questions).every(question =>
    question.status === 'unreviewed' && question.label === null)))
  assert.deepEqual(readFileSync(f.input), source)
  assert.match(readFileSync(join(out, 'report.md'), 'utf8'), /真实复核/)
  const blocked = f.build(todo)
  assert.equal(blocked.report.status, 'blocked')
  assert.equal(blocked.report.quarantined_records, 8)
  assert.equal(existsSync(join(blocked.out, 'train.jsonl')), false)
})

test('三种原生题型与原始元数据往返，规则复核只更改导出标签', t => {
  const f = dataset(t), reviews = f.prepare(), original = readFileSync(f.input)
  Object.assign(reviews[0].questions.route, { review_method: 'rule', reviewer: null, rule_id: 'synthetic-exact-route', rule_version: 'v1' })
  reviews[1].questions.route.label = 'read'
  const { out, report } = f.build(reviews)
  assert.equal(report.status, 'ready', JSON.stringify(report.errors))
  const audited = auditLegacyDirectory(out)
  assert.equal(audited.ok, true, JSON.stringify(audited.errors))
  assert.ok(partitions.every(name => report.partition_records[name] > 0))
  const rows = byOriginalId(out)
  for (const old of f.rows) {
    const current = rows.get(old._meta.id)!
    assert.deepEqual(current.state, old.state)
    assert.deepEqual(current._meta.legacy.original_meta, old._meta)
    assert.equal(current._meta.source, old._meta.source)
    assert.deepEqual(current._meta.provenance, old._meta.provenance)
    assert.equal(current._meta.variant, 'clean')
    assert.equal(current._meta.legacy.original_meta.variant, 'original')
    assert.equal(current._meta.legacy.variant_scope, 'derived-reviewed-export')
    assert.equal(current._meta.id, current._meta.legacy.record_id)
    assert.notEqual(current._meta.id, old._meta.id)
    assert.equal(Object.hasOwn(current._meta, 'session_id'), false)
    for (const [qid, question] of Object.entries<JsonRecord>(old.questions)) {
      assert.deepEqual(withoutLabel(current.questions[qid]), withoutLabel(question))
    }
  }
  assert.deepEqual(readFileSync(join(out, 'source.jsonl')), original)
  assert.deepEqual(readFileSync(f.input), original)
  assert.equal(rows.get('synthetic-1')!.questions.route.label, 'read')
})

for (const text of ['{"x":1,"x":2}', '{"x":{"a":1,"a":2}}', '{"x":NaN}', '{"x":Infinity}', '{"x":1e999}']) {
  test('严格 JSON 拒绝 ' + text, () => assert.throws(() => strictLegacyJson(text)))
}

test('原生题目拒绝布尔权重、非有限数、负权重和布尔分值', () => {
  for (const value of [true, Infinity, -1, 10n ** 400n]) {
    const row = syntheticRow(0)
    row.questions.route.target = { search: value, read: 1 }
    assert.ok(checkNativeRecord(row).length, String(value))
  }
  const row = syntheticRow(0)
  row.questions.level.label = true
  assert.ok(checkNativeRecord(row).length)
})

test('软权重需要明确复核和语义才能写入导出', t => {
  const rows = syntheticRows()
  rows[0].questions.route.target = { search: 3, read: 1 }
  const f = dataset(t, rows), reviews = f.prepare()
  const original = f.build(reviews)
  assert.equal(original.report.status, 'ready')
  assert.equal(Object.hasOwn(byOriginalId(original.out).get('synthetic-0')!.questions.route, 'target'), false)
  const question = reviews[0].questions.route
  Object.assign(question, { target: { search: 3, read: 1 }, target_semantics: '人工合成：四次独立标注的频数，非接受集合。' })
  const approved = f.build(reviews, 'soft')
  assert.deepEqual(byOriginalId(approved.out).get('synthetic-0')!.questions.route.target, { search: .75, read: .25 })
  question.target_semantics = null
  const rejected = f.build(reviews, 'no-semantics')
  assert.equal(rejected.report.quarantined_records, 1)
  assert.ok(issueCodes(readRows(join(rejected.out, 'quarantine.jsonl'))[0].reasons).includes('missing_target_semantics'))
})

test('复核绑定原文件字节、行号和规范记录身份', t => {
  const f = dataset(t), reviews = f.prepare()
  for (const [field, value] of [['record_sha256', 'a'.repeat(64)], ['source_sha256', 'b'.repeat(64)], ['source_line', true]] as const) {
    const changed = structuredClone(reviews)
    changed[0][field] = value
    const { report } = f.build(changed, 'wrong-' + field)
    assert.equal(report.status, 'blocked')
    assert.ok(issueCodes(report.errors).includes('review_binding_mismatch'))
  }
  appendFileSync(f.input, '\n')
  assert.equal(f.build(reviews, 'changed-bytes').report.status, 'blocked')
})

test('隔离一条桥接记录仍保留传递同源关系和分区', t => {
  const rows = syntheticRows(9)
  rows[0]._meta.group_id = 'bridge-left'
  Object.assign(rows[1]._meta, { group_id: 'bridge-left', session_id: 'bridge-session' })
  Object.assign(rows[2]._meta, { group_id: 'bridge-right', session_id: 'bridge-session' })
  const f = dataset(t, rows), reviews = f.prepare()
  Object.assign(reviews[1].questions.route, { status: 'ambiguous', label: null })
  const { out, report } = f.build(reviews)
  assert.equal(report.status, 'ready', JSON.stringify(report.errors))
  const selected = byOriginalId(out)
  assert.equal(selected.has('synthetic-1'), false)
  const left = selected.get('synthetic-0')!._meta, right = selected.get('synthetic-2')!._meta
  assert.equal(left.group_id, right.group_id)
  assert.equal(left.split, right.split)
  assert.equal(auditLegacyDirectory(out).ok, true)
})

test('同状态下的多题、改单题编号及不同题仍同组同分区', t => {
  const rows = syntheticRows()
  rows[1].state = structuredClone(rows[0].state)
  rows[1].questions = { renamed: structuredClone(rows[0].questions.route) }
  rows[2].state = structuredClone(rows[0].state)
  rows[2].questions = { different: { type: 'noul', instructions: '另一道题。', label: true } }
  const f = dataset(t, rows), { out, report } = f.build(f.prepare())
  assert.equal(report.status, 'ready')
  const byId = byOriginalId(out)
  const selected = ['synthetic-0', 'synthetic-1', 'synthetic-2'].map(id => byId.get(id)!._meta)
  assert.equal(new Set(selected.map(meta => meta.split)).size, 1)
  assert.equal(new Set(selected.map(meta => meta.group_id)).size, 1)
})

test('部分题目输入相同而已复核标签冲突时阻断导出', t => {
  const rows = syntheticRows()
  rows[1].state = structuredClone(rows[0].state)
  rows[1].questions = { other_qid: structuredClone(rows[0].questions.route) }
  const f = dataset(t, rows), reviews = f.prepare()
  reviews[1].questions.other_qid.label = 'read'
  const { out, report } = f.build(reviews)
  assert.equal(report.status, 'blocked')
  assert.ok(issueCodes(report.errors).includes('conflicting_verified_labels'))
  assert.equal(existsSync(join(out, 'train.jsonl')), false)
})

test('保留已有分区，隔离冲突记录仍阻断同源跨分区', t => {
  const rows = syntheticRows()
  for (const [i, partition] of partitions.entries()) rows[i]._meta.split = partition
  const f = dataset(t, rows), existing = f.build(f.prepare())
  assert.equal(existing.report.status, 'ready')
  const selected = byOriginalId(existing.out)
  for (const [i, partition] of partitions.entries()) assert.equal(selected.get('synthetic-' + i)!._meta.split, partition)
  rows[1]._meta.group_id = rows[0]._meta.group_id
  const reviews = f.prepare()
  reviews[1].questions.route.status = 'invalid'
  const { report } = f.build(reviews, 'split-conflict')
  assert.equal(report.status, 'blocked')
  assert.ok(issueCodes(report.errors).includes('existing_split_conflict'))
})

test('生成的记录 ID 不代表样本独立，使用有依据的家族映射后才可导出', t => {
  const rows = syntheticRows()
  for (const row of rows) delete row._meta
  const f = dataset(t, rows), reviews = f.prepare()
  assert.equal(f.build(reviews).report.status, 'blocked')
  for (const [i, review] of reviews.entries()) {
    Object.assign(review.grouping, { family_id: 'synthetic-independent-family-' + i,
      basis: '人工合成夹具明确定义的独立任务。', evidence_refs: ['synthetic-fixture#family-' + i] })
  }
  const { out, report } = f.build(reviews, 'with-family-map')
  assert.equal(report.status, 'ready', JSON.stringify(report.errors))
  for (const row of exported(out)) {
    assert.equal(row._meta.legacy.id_generated, true)
    assert.equal(Object.hasOwn(row._meta, 'source'), false)
    assert.equal(Object.hasOwn(row._meta, 'provenance'), false)
  }
})

test('模型建议、置信表述或无规则身份的复核均留在隔离区', t => {
  const f = dataset(t), reviews = f.prepare()
  reviews[0].questions.route.review_method = 'model_suggestion'
  reviews[1].questions.route.basis = '高确定性'
  Object.assign(reviews[2].questions.route, { review_method: 'rule', rule_id: null, rule_version: null })
  const { out, report } = f.build(reviews)
  assert.equal(report.quarantined_records, 3)
  const ids = byOriginalId(out)
  for (const id of ['synthetic-0', 'synthetic-1', 'synthetic-2']) assert.equal(ids.has(id), false)
})

function editTrainAndRebind(f: ReturnType<typeof dataset>, out: string, edit: (row: JsonRecord) => void) {
  const trainFile = join(out, 'train.jsonl'), train = readRows(trainFile)
  edit(train[0])
  f.writeRows(trainFile, train)
  const manifestFile = join(out, 'split-manifest.json'), manifest = read(manifestFile)
  manifest.files.train.sha256 = sha(readFileSync(trainFile))
  const bytes = JSON.stringify(manifest, null, 2) + '\n'
  writeFileSync(manifestFile, bytes)
  writeFileSync(join(out, 'report.json'), JSON.stringify({ ...manifest, manifest_sha256: sha(bytes) }))
}

test('分区标签变化后重绑文件与报告摘要仍被重放拒绝', t => {
  const f = dataset(t), { out } = f.build(f.prepare())
  editTrainAndRebind(f, out, row => { row.questions.route.label = 'read' })
  const audit = auditLegacyDirectory(out)
  assert.equal(audit.ok, false)
  assert.ok(issueCodes(audit.errors).includes('partition_replay_mismatch'))
})

test('重放区分数字与同值布尔量，即使文件与报告摘要一致', t => {
  const rows = syntheticRows()
  for (const row of rows) row.state.numeric_count = 1
  const f = dataset(t, rows), { out } = f.build(f.prepare())
  editTrainAndRebind(f, out, row => { row.state.numeric_count = true })
  const audit = auditLegacyDirectory(out)
  assert.equal(audit.ok, false)
  assert.ok(issueCodes(audit.errors).includes('partition_replay_mismatch'))
})

const occurrences = (text: string, phrase: string) => text.split(phrase).length - 1

test('人审预览限三十条，已标记需复核的原行优先', t => {
  const rows = syntheticRows(40)
  for (const row of rows) row._meta.annotation_certainty = '高'
  Object.assign(rows[39]._meta, { annotation_certainty: '低', difficulty: 'uncertain' })
  Object.assign(rows[38]._meta, { difficulty: 'uncertain', uncertain: true })
  rows[0]._meta.difficulty = 'low'
  const f = dataset(t, rows), out = join(f.root, 'queue-inspect')
  const report = inspectLegacyFile(f.input, out)
  const queue = readFileSync(join(out, 'review-queue.md'), 'utf8')
  assert.equal(report.priority_review_records, 2)
  assert.equal(report.preview_records, 30)
  assert.equal(occurrences(queue, '## 原文件第 '), 30)
  for (const line of [39, 40]) {
    const index = queue.indexOf('## 原文件第 ' + line + ' 行')
    assert.ok(index >= 0 && index < queue.indexOf('## 原文件第 1 行'))
  }
  assert.match(queue, /不是错标率/)
  assert.doesNotMatch(queue, /接入引用|legacy-/)
  assert.match(queue, /输入状态摘录/)
  assert.match(queue, /原标签/)
  const text = readFileSync(join(out, 'report.md'), 'utf8')
  assert.match(text, /原生格式检查通过，标签尚未复核/)
  assert.doesNotMatch(text, /unreviewed|hard label|verified|tokenizer|trace\/session\/provenance/)
  assert.equal(readRows(join(out, 'reviews.todo.jsonl')).length, 40)
})

for (const field of ['gold_label', 'future_tool_result']) {
  test('根输入字段 ' + field + ' 触发隔离并保留原始文件', t => {
    const rows = syntheticRows()
    for (const row of rows) row.state[field] = 'synthetic-supervision-or-future-value'
    const f = dataset(t, rows), reviews = f.prepare(), source = readFileSync(f.input)
    const inspected = inspectLegacyFile(f.input, join(f.root, 'inspect-' + field))
    assert.equal(inspected.native_valid_records, 8)
    assert.ok(issueCodes(inspected.errors).includes('input_leakage'))
    const { out, report } = f.build(reviews, field)
    assert.equal(report.status, 'blocked')
    assert.equal(report.quarantined_records, 8)
    assert.equal(report.quarantine_by_reason.input_leakage, 8)
    assert.ok(readRows(join(out, 'quarantine.jsonl')).every(row => Object.hasOwn(row.record.state, field)))
    assert.deepEqual(readFileSync(f.input), source)
    assert.deepEqual(readFileSync(join(out, 'source.jsonl')), source)
  })
}

test('人审队列复用题目定义并展示可定位的原文、状态和标签', t => {
  const f = dataset(t), source = readFileSync(f.input), out = join(f.root, 'readable-queue')
  inspectLegacyFile(f.input, out)
  const queue = readFileSync(join(out, 'review-queue.md'), 'utf8')
  for (const phrase of ['人工合成：选择路由。', '人工合成：是否已就绪？', '人工合成：选择等级。', '候选名称：search、read。']) {
    assert.equal(occurrences(queue, phrase), 1, phrase)
  }
  for (const phrase of ['用户输入指令：人工合成任务 0', '此前状态：status: PARTIAL', '否（false）', '1（中）', '首次定位：原文件第 1 行，原题 route']) {
    assert.ok(queue.includes(phrase), phrase)
  }
  assert.equal(queue.includes(String.raw`\{"request"`), false)
  assert.equal(occurrences(queue, '## 原文件第 '), 8)
  assert.deepEqual(readFileSync(f.input), source)
  assert.equal(readRows(join(out, 'reviews.todo.jsonl')).length, 8)
})

test('旧导出混入保留字段时审计和数据准入均拒绝', t => {
  const f = dataset(t), { out, report } = f.build(f.prepare())
  assert.equal(report.status, 'ready')
  for (const partition of partitions) {
    const file = join(out, partition + '.jsonl'), rows = readRows(file)
    for (const row of rows) Object.assign(row.state, { gold_label: 'search', future_tool_result: 'synthetic future' })
    f.writeRows(file, rows)
  }
  const audit = auditLegacyDirectory(out)
  assert.equal(audit.ok, false)
  assert.ok(issueCodes(audit.errors).includes('input_leakage'))
  assert.throws(() => inspectTrainingDataset(out, 'legacy-native'), /legacy_native_audit_failed/)
})

test('嵌套业务字段和文本提及保留词仍保留在正常输入', t => {
  const rows = syntheticRows()
  for (const row of rows) {
    row.state.business = { status: 'PARTIAL', result: 'already visible', label: 'business label' }
    row.state.request += ' 用户文本提到 gold_label 和 future_tool_result。'
  }
  const f = dataset(t, rows), { out, report } = f.build(f.prepare())
  assert.equal(report.status, 'ready', JSON.stringify(report.errors))
  assert.equal(auditLegacyDirectory(out).ok, true)
})

for (const value of [null, 12, 'same-id']) {
  test('旧 ID ' + JSON.stringify(value) + ' 保留原值并派生唯一消费 ID', t => {
    const rows = syntheticRows()
    for (const row of rows) row._meta.id = value
    const f = dataset(t, rows), { out, report } = f.build(f.prepare())
    assert.equal(report.status, 'ready', JSON.stringify(report.errors))
    const current = exported(out), ids = current.map(row => row._meta.id)
    assert.ok(ids.every(id => typeof id === 'string' && id.length > 0))
    assert.equal(new Set(ids).size, ids.length)
    assert.ok(current.every(row => originalId(row) === value))
    assert.equal(auditLegacyDirectory(out).ok, true)
    assert.equal(inspectTrainingDataset(out, 'legacy-native').kind, 'legacy-native')
  })
}

test('渲染等价状态不能跨已有分区', t => {
  const rows = syntheticRows()
  rows[0].state = { request: 'same' }
  rows[1].state = 'request: same'
  rows[0]._meta.split = 'train'
  rows[1]._meta.split = 'test'
  const f = dataset(t, rows), { report } = f.build(f.prepare())
  assert.equal(report.status, 'blocked')
  assert.ok(issueCodes(report.errors).includes('existing_split_conflict'))
})

test('渲染等价指令仍检测已复核标签冲突并报告原生身份', t => {
  const rows = syntheticRows()
  rows[1].state = structuredClone(rows[0].state)
  rows[0].questions.route.instructions = { task: 'route' }
  rows[1].questions.route.instructions = 'task: route'
  const f = dataset(t, rows), reviews = f.prepare()
  reviews[1].questions.route.label = 'read'
  const { report } = f.build(reviews)
  assert.equal(report.status, 'blocked')
  assert.ok((report.errors as JsonRecord[]).some(issue => issue.code === 'conflicting_verified_labels' && issue.identity_kind === 'native-render'))
})

test('导出保留对象顺序，重新绑定摘要的重排仍被重放拒绝', t => {
  const rows = syntheticRows()
  for (const [i, row] of rows.entries()) {
    row.state = { 'z-request': 'synthetic-' + i, 'a-details': { last: 2, first: 1 } }
    row.questions.route.criteria = { 'z-route': '搜索', 'a-route': '读取' }
    row.questions.route.label = 'z-route'
  }
  const f = dataset(t, rows), { out, report } = f.build(f.prepare())
  assert.equal(report.status, 'ready')
  for (const row of exported(out)) {
    assert.deepEqual(Object.keys(row.state), ['z-request', 'a-details'])
    assert.deepEqual(Object.keys(row.state['a-details']), ['last', 'first'])
    assert.deepEqual(Object.keys(row.questions.route.criteria), ['z-route', 'a-route'])
  }
  assert.equal(auditLegacyDirectory(out).ok, true)
  editTrainAndRebind(f, out, row => { row.state = Object.fromEntries(Object.entries(row.state).reverse()) })
  const audit = auditLegacyDirectory(out)
  assert.equal(audit.ok, false)
  assert.ok(issueCodes(audit.errors).includes('partition_replay_mismatch'))
})

test('分区需要独立分组，全部已固定为训练分区的样本不得重拆', t => {
  const single = dataset(t, Array.from({ length: 8 }, (_, i) => syntheticRow(i, 'only-source')))
  const blocked = single.build(single.prepare())
  assert.equal(blocked.report.status, 'blocked')
  assert.equal(blocked.report.eligible_groups, 1)
  const rows = syntheticRows()
  for (const row of rows) row._meta.split = 'train'
  const fixed = dataset(t, rows)
  assert.equal(fixed.build(fixed.prepare()).report.status, 'blocked')
})

test('CLI 默认中文，显式 JSON 可机器读取，输出目录必须全新', t => {
  const f = dataset(t), textOut = join(f.root, 'cli'), jsonOut = join(f.root, 'cli-json')
  const human = f.runCli('inspect', '--input', f.input, '--out', textOut)
  assert.equal(human.status, 0, human.stderr)
  assert.match(human.stdout, /原生格式检查通过，标签尚未复核/)
  assert.doesNotMatch(human.stdout.trimStart(), /^\{/)
  const machine = f.run('inspect', '--input', f.input, '--out', jsonOut)
  assert.equal(machine.status, 0, machine.stderr)
  assert.equal(JSON.parse(machine.stdout).status, 'needs_review')
  assert.throws(() => inspectLegacyFile(f.input, textOut), { code: 'EEXIST' })
  assert.equal(auditLegacyDirectory(join(f.root, 'absent')).ok, false)
})
