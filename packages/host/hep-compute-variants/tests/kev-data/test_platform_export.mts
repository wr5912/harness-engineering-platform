import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test, { type TestContext } from 'node:test'
import { KEV_COMMIT, nativeRecordKey, nativeStateKey, type JsonRecord } from '../../src/kev-data/native-input.mts'
import { callKevUpstream, hasKevUpstream } from './upstream-oracle.mts'

const cli = new URL('../../contracts/platform-export.ts', import.meta.url).pathname
const partitions = ['train', 'development', 'calibration', 'test'] as const
type Partition = typeof partitions[number]
type FixtureRows = Record<Partition, ReturnType<typeof frozenRow>>
type Mutate = (rows: FixtureRows) => void
const hash = (value: string | Buffer) => createHash('sha256').update(value).digest('hex')
const stamp = '2026-11-22T11:16:00.000Z'
const read = (path: string) => JSON.parse(readFileSync(path, 'utf8'))
const normalized = (value: unknown): unknown => {
  if (Array.isArray(value)) return value.map(normalized)
  if (typeof value === 'string') return value.normalize('NFKC').replace(/\s+/g, ' ').trim()
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).sort(([a], [b]) => a < b ? -1 : a === b ? 0 : 1)
    .map(([key, item]) => [key, normalized(item)]))
  return value
}

const text = (path: string) => readFileSync(path, 'utf8')
const nativeRows = (path: string): JsonRecord[] => text(path).trim().split('\n').map(line => JSON.parse(line))

function reviewEvidence(row: JsonRecord, fragments = false) {
  const meta = row._meta, session = 'synthetic-reviewer'
  return { kind: 'ai_delegated', purpose: 'functional_validation', session_id: session,
    model: { provider: 'synthetic', model: 'reviewer', reasoningEffort: 'off' }, reviewed_at: stamp, input_evidence: {
      schema_version: 1, session_id: session, dataset_id: meta.dataset_id, record_id: meta.id, run_id: meta.run_id, path: meta.trace_path,
      trace_sha256: meta.trace_sha256, source_bundle_sha256: meta.source_bundle_sha256, state_sha256: hash(JSON.stringify(row.state)),
      read_method: fragments ? 'datasets/source-fragments' : 'datasets/read',
      ...(fragments ? { content_sha256: hash('synthetic-complete-document'), source_identity_sha256: hash('synthetic-source-identity') } : {}),
      receipt_refs: [{ call_id: 'synthetic-read', call_seq: 2, result_seq: 3 }],
    } }
}

function sourceGroup(row: JsonRecord) {
  const message = row.state.messages.find((item: JsonRecord) => item.role === 'user' && (!item.source || item.source.kind === 'user'))
  return 'task-' + hash(String(normalized(JSON.stringify(message.content)))).slice(0, 24)
}

function refreshContent(row: JsonRecord, refreshGroup = false) {
  row._meta.content_sha256 = hash(JSON.stringify(normalized([row.state, row.task.semantics, row.questions])))
  if (refreshGroup) {
    const group = sourceGroup(row)
    row._meta.source_group_id = group
    if (!row._meta.group_history.includes(group)) row._meta.group_history.push(group)
  }
  if (row.targets.weather.review?.input_evidence) row.targets.weather.review = reviewEvidence(row)
}

function frozenRow(partition: Partition, id: number): JsonRecord {
  const state = { messages: [{ role: 'user', content: '固定天气样例 ' + partition }], available_tools: [] }
  const runId = `run-0000000${id}-1111-4111-8111-111111111111`
  const datasetId = `decision-dataset-0000000${id}-2222-4222-8222-222222222222`
  const tracePath = 'evidence/WEATHER-01/trace.jsonl', traceSha = hash(runId)
  const skill = 'skills/decision-sample-extraction/SKILL.md'
  const fixtures = ['AGENTS.md', skill, 'docs/harness-research/decision-samples.md'].map(path => ({ path, source_sha256: hash(path) }))
  const extractorModel = { provider: 'synthetic', model: 'fixture' }
  const extractor = { session_id: 'synthetic-extractor', model: extractorModel, skill: 'decision-sample-extraction',
    skill_path: skill, skill_sha256: fixtures[1].source_sha256, format: 'decision-dataset-v2', harness_sources: {
      files: fixtures, sha256: hash(JSON.stringify(fixtures)), skill_path: skill, skill_sha256: fixtures[1].source_sha256,
    } }
  const sourceGroup = 'task-' + hash(JSON.stringify(state.messages[0].content)).slice(0, 24), group = 'fixture-group-' + id
  const cutoff = { path: tracePath, source_sha256: traceSha, line: 9, seq: 8, line_sha256: hash('cutoff'), session_log: 'session-' + id }
  const task = { id: 'fixture-weather-task', semantics: 'recommended_decision' }
  const questions = {
    weather: { type: 'choice', instructions: '天气如何', criteria: { sunny: '晴天', rainy: '雨天' } },
    confident: { type: 'noul', instructions: '当前输入是否充分' },
    response: { type: 'score', instructions: '回答包含哪些信息', criteria: ['无', '全部'] },
  }
  const defaultTarget = { basis: '固定合成夹具', status: 'reviewed', decision_time_reviewed: true, reviewed_at: stamp,
    provenance: { kind: 'model_suggestion', session_id: extractor.session_id, model: extractorModel,
      skill_sha256: extractor.skill_sha256, calibration: 'uncalibrated' } }
  const targets: Record<string, JsonRecord> = {
    weather: { ...defaultTarget, label: 'sunny', probabilities: { sunny: 0.8, rainy: 0.2 } },
    confident: { ...defaultTarget, label: true },
    response: { ...defaultTarget, label: 1 },
  }
  const meta = { id: 'decision-' + String(id).padStart(32, '0'), dataset_id: datasetId, source: 'dsh_run', variant: 'clean', split: partition,
    content_sha256: hash(JSON.stringify(normalized([state, task.semantics, questions]))), source_record_content_sha256: hash('source-' + id),
    trace_sha256: traceSha, run_id: runId, trace_path: tracePath, decision_id: 'synthetic-weather-' + id, context_mode: 'actual_request',
    cutoff, evidence_refs: [{ ...cutoff, line: 1, seq: 1 }], observed_action: { name: 'fixture-observation' },
    outcome_refs: [], limitations: ['synthetic test'], group_id: group, source_group_id: sourceGroup, group_history: [sourceGroup, group],
    extractor, source_bundle_sha256: hash('bundle-' + id),
  }
  const row = { schema_version: 2, state, workflow: '固定测试天气流程', task, questions, targets, _meta: meta }
  if (partition === 'train') targets.weather.review = reviewEvidence(row)
  return row
}

function saveReceipt(directory: string, path: string, partition: Partition, rows: JsonRecord[]) {
  const mode = partition === 'train' ? 'training' : partition
  const dataset = rows[0]._meta.dataset_id
  const records = rows.map(row => {
    const names = Object.keys(row.questions)
    return { record_id: row._meta.id, legacy: false, reasons: [], export_modes: [mode], eligible_questions: names,
      question_reasons: Object.fromEntries(names.map(question => [question, []])) }
  })
  const receipt = { dataset_id: dataset, read_sha256: hash('read-' + path), mode, export: {
    schema_version: 2, blocked: [], filename: dataset + '-reviewed-' + mode + '.jsonl', content: rows.map(row => JSON.stringify(row)).join('\n') + '\n',
    count: rows.length, question_count: records.reduce((count, record) => count + record.eligible_questions.length, 0), omitted_question_count: 0,
    eligibility: { blocked: [], counts: { [mode]: rows.length }, records },
  } }
  const raw = JSON.stringify(receipt)
  writeFileSync(join(directory, path), raw)
  return { path, dataset_id: dataset, sha256: hash(raw), read_sha256: receipt.read_sha256 }
}

function fixture(t: TestContext, mutate: Mutate = () => {}) {
  const directory = mkdtempSync(join(tmpdir(), 'zz-test-h06-export-'))
  t.after(() => rmSync(directory, { recursive: true, force: true }))
  const source = Object.fromEntries(partitions.map((partition, i) => [partition, frozenRow(partition, i + 1)])) as FixtureRows
  mutate(source)
  const output = join(directory, 'output'), manifestPath = join(directory, 'manifest.json')
  const manifest = { schema_version: 'kev-platform-export-manifest/v1', partitions: {} as Record<Partition, JsonRecord[]> }
  for (const partition of partitions) manifest.partitions[partition] = [saveReceipt(directory, partition + '.json', partition, [source[partition]])]
  const saveManifest = () => writeFileSync(manifestPath, JSON.stringify(manifest))
  saveManifest()
  const addReceipt = (partition: Partition, row: JsonRecord) => {
    manifest.partitions[partition].push(saveReceipt(directory, 'extra-' + partition + '.json', partition, [row]))
    saveManifest()
  }
  const replaceRows = (partition: Partition, rows: JsonRecord[]) => {
    manifest.partitions[partition][0] = saveReceipt(directory, partition + '.json', partition, rows)
    saveManifest()
  }
  const rewriteReceipt = (partition: Partition, change: (value: JsonRecord) => void) => {
    const path = join(directory, partition + '.json'), value = read(path)
    change(value)
    const contents = JSON.stringify(value)
    writeFileSync(path, contents)
    manifest.partitions[partition][0].sha256 = hash(contents)
    saveManifest()
  }
  const execute = (destination = output, json = true) => spawnSync(process.execPath,
    [cli, manifestPath, '--out', destination, ...(json ? ['--json'] : [])],
    { encoding: 'utf8', timeout: 15_000, env: { ...process.env, HEP_PYTHON: join(directory, 'unavailable-python') } })
  return { directory, output, source, manifest, manifestPath, saveManifest, addReceipt, replaceRows, rewriteReceipt, execute }
}

type Fixture = ReturnType<typeof fixture>

function platformTrainingRequest(fx: Fixture, extraCalibration: JsonRecord) {
  const home = join(fx.directory, 'home'), vendor = join(home, 'skills', 'kev-training', 'references', '.upstream', 'kev-finetune')
  const vendorReadme = 'Synthetic training metadata fixture\n'
  mkdirSync(vendor, { recursive: true })
  writeFileSync(join(vendor, 'README.md'), vendorReadme)
  writeFileSync(join(vendor, 'UPSTREAM.json'), JSON.stringify({ upstream: { commit: KEV_COMMIT },
    upstream_files: [{ path: 'README.md', sha256: hash(vendorReadme) }] }))
  const revision = 'b'.repeat(40), config = join(fx.directory, 'training-config.json')
  writeFileSync(config, JSON.stringify({ base_revision: revision, args: { base: 'synthetic/base', base_revision: revision, lora: 16,
    head_dim: 256, option_isolation: 0, special_embeddings: 0, lora_targets: 'all', weights_dtype: 'fp32', full_ft: 0 } }))
  const requestPath = join(fx.directory, 'request.json'), runRoot = join(fx.directory, 'unstarted-job')
  const runs = [...Object.values(fx.source), extraCalibration].map(row => row._meta.run_id)
  writeFileSync(requestPath, JSON.stringify({ schema_version: 'kev-training-request/v1', intent: 'prepare_training',
    source: { agent_id: 'weather', parent_experiment_id: 'synthetic-experiment', parent_ref: 'git:' + 'a'.repeat(40), source_run_ids: runs },
    dataset: { kind: 'platform-v2', directory: fx.output },
    checkpoint: { init_from: 'synthetic/checkpoint@' + 'c'.repeat(40), training_config_path: config,
      training_config_sha256: hash(readFileSync(config)) },
    environment: { kev_root: join(fx.directory, 'synthetic-kev'), run_root: runRoot }, training: { calibration_folds: 2 } }))
  const planner = new URL('../../contracts/training-plan.ts', import.meta.url).pathname
  const prepare = (output: string) => spawnSync(process.execPath, [planner, 'prepare', '--request', requestPath, '--out', output],
    { encoding: 'utf8', timeout: 15_000, env: { ...process.env, HARNESS_MANAGER_DSH_HOME: home, HEP_PYTHON: join(fx.directory, 'unavailable') } })
  return { prepare, runRoot }
}

function assertBlocked(fx: Fixture, diagnostic: string, output = fx.output) {
  const result = fx.execute(output)
  assert.equal(result.status, 1, result.error?.message ?? (result.stdout + result.stderr))
  assert.equal(JSON.parse(result.stdout).errors[0].code, diagnostic)
  const report = read(join(output, 'platform-bridge-report.json'))
  assert.equal(report.blocked, true)
  assert.equal(report.errors[0].code, diagnostic)
  assert.deepEqual(readdirSync(output).sort(), ['platform-bridge-report.json', 'report.md'])
}

function assertReady(fx: Fixture, output = fx.output, json = true) {
  const result = fx.execute(output, json)
  assert.equal(result.status, 0, result.error?.message ?? (result.stdout + result.stderr))
  if (json) assert.equal(JSON.parse(result.stdout).status, 'ready')
  const report = read(join(output, 'platform-bridge-report.json'))
  assert.equal(report.blocked, false)
  assert.deepEqual(report.errors, [])
  return { report, stdout: result.stdout }
}

test('现行技能来源与冻结回执可用 Node 独立转换，保留四份数据和来源、复核、软标签', t => {
  const fx = fixture(t)
  const frozenInputs = Object.fromEntries(readdirSync(fx.directory).map(name => [name, readFileSync(join(fx.directory, name))]))
  const { report } = assertReady(fx)
  const manifest = read(join(fx.output, 'split-manifest.json'))
  assert.equal(manifest.independent_groups, 4)
  assert.equal(manifest.allocation, 'preserved_platform_splits')
  assert.deepEqual(manifest.files, report.files)
  assert.equal(manifest.input_manifest_sha256, report.input_manifest_sha256)
  assert.deepEqual(manifest.source_receipts, report.receipts)
  assert.deepEqual(manifest.partition_records, Object.fromEntries(partitions.map(partition => [partition, 1])))
  for (const partition of partitions) {
    const bytes = readFileSync(join(fx.output, partition + '.jsonl'))
    assert.equal(hash(bytes), manifest.files[partition].sha256)
    const row = JSON.parse(bytes.toString('utf8')), saved = fx.source[partition]
    assert.deepEqual(Object.keys(row).sort(), ['_meta', 'questions', 'state'])
    assert.deepEqual(row.state, saved.state)
    assert.equal(nativeRecordKey(row), nativeRecordKey(saved))
    for (const key of ['id', 'source_group_id', 'group_history', 'split']) assert.deepEqual(row._meta[key], saved._meta[key])
    assert.equal(row._meta.group_id, row._meta.bridge_group_id)
    assert.equal(row._meta.variant, 'clean')
    assert.equal(row._meta.label_status, undefined)
    assert.equal(row._meta.platform.original_group_id, saved._meta.group_id)
    assert.deepEqual(row._meta.platform.targets, saved.targets)
    assert.deepEqual(row.questions.weather.target, { sunny: 0.8, rainy: 0.2 })
    assert.equal(row.questions.confident.label, true)
    assert.equal(row.questions.response.label, 1)
  }
  for (const [name, bytes] of Object.entries(frozenInputs)) assert.deepEqual(readFileSync(join(fx.directory, name)), bytes)
  const repeat = join(fx.directory, 'repeat')
  assertReady(fx, repeat)
  for (const file of readdirSync(fx.output)) assert.deepEqual(readFileSync(join(repeat, file)), readFileSync(join(fx.output, file)))
  const before = readFileSync(join(fx.output, 'train.jsonl'))
  const retry = fx.execute()
  assert.equal(retry.status, 1)
  assert.equal(JSON.parse(retry.stdout).errors[0].code, 'output_not_empty')
  assert.deepEqual(readFileSync(join(fx.output, 'train.jsonl')), before)
})

const invalid: Array<[string, Mutate]> = [
  ['cross_partition_group', source => {
    source.train._meta.group_history.push('共同原始来源')
    source.development._meta.group_history.push('共同原始来源')
  }],
  ['future_visible_evidence', source => { source.train._meta.evidence_refs[0].line = 20 }],
  ['review_input_mismatch', source => { source.train.targets.weather.review.input_evidence.state_sha256 = hash('tampered') }],
]
const trainInvalid = (diagnostic: string, change: (row: JsonRecord) => void): [string, Mutate] =>
  [diagnostic, source => change(source.train)]
for (const input of [null, {}, { kind: '' }, { kind: 'model', replayState: { private: true } }, { kind: 'context', label: 'sunny' }]) {
  invalid.push(trainInvalid('input_target_leakage', row => { row.state.messages[0].source = input; refreshContent(row) }))
}
invalid.push(
  trainInvalid('unreviewed_target', row => { row.targets.weather.status = 'suggested' }),
  trainInvalid('split_mismatch', row => { row._meta.split = 'unassigned' }),
  trainInvalid('unreviewed_target', row => { row.targets.weather.decision_time_reviewed = false }),
  trainInvalid('input_target_leakage', row => { row.state.targets = row.targets; refreshContent(row) }),
  trainInvalid('input_target_leakage', row => { row.questions.weather.label = 'sunny'; refreshContent(row) }),
  trainInvalid('input_target_leakage', row => { row.state.messages[0].provenance = { label: 'sunny' }; refreshContent(row) }),
  trainInvalid('future_visible_evidence', row => { row._meta.evidence_refs[0].seq = 10 }),
  trainInvalid('unsupported_question_type', row => { row.questions.weather.type = 'free_text'; refreshContent(row) }),
  trainInvalid('harness_hash_mismatch', row => { row._meta.extractor.skill_sha256 = hash('changed') }),
  trainInvalid('content_hash_mismatch', row => {
    row.state.messages[0].content = '改变后的普通天气输入'
    row.targets.weather.review = reviewEvidence(row)
  }),
)
for (const patch of [{ session_id: '' }, { model: {} }, { purpose: 'gold' }, { kind: 'human' }, { reviewed_at: '2026-10-28T00:00:00.000Z' }]) {
  invalid.push(trainInvalid('invalid_ai_review', row => Object.assign(row.targets.weather.review, patch)))
}
for (const field of ['session_id', 'dataset_id', 'record_id', 'run_id', 'path', 'trace_sha256', 'source_bundle_sha256', 'state_sha256']) {
  invalid.push(trainInvalid('review_input_mismatch', row => { row.targets.weather.review.input_evidence[field] = 'f'.repeat(64) }))
}
const repeatedRef = { call_id: 'synthetic', call_seq: 1, result_seq: 3 }
const invalidProofs = [null, { receipt_refs: [] }, { receipt_refs: [{ ...repeatedRef, call_seq: 3 }] },
  { receipt_refs: [{ ...repeatedRef, call_seq: true }] }, { receipt_refs: [repeatedRef, repeatedRef] },
  { read_method: 'datasets/source-fragments' }]
for (const patch of invalidProofs) {
  invalid.push(trainInvalid('invalid_review_input', row => {
    const review = row.targets.weather.review
    if (patch) Object.assign(review.input_evidence, patch)
    else delete review.input_evidence
  }))
}
for (const probabilities of [{ sunny: 1 }, { sunny: 0.2, rainy: 0.9 }, { sunny: true, rainy: 0 }]) {
  invalid.push(trainInvalid('invalid_probabilities', row => { row.targets.weather.probabilities = probabilities }))
}
for (const [diagnostic, mutate] of invalid) {
  test(`平台回执转换拒绝 ${diagnostic} 并只留下失败证据`, t => {
    assertBlocked(fixture(t, mutate), diagnostic)
  })
}

test('平台回执原始字节改变会阻断，不重写源清单', t => {
  const fx = fixture(t)
  const original = readFileSync(fx.manifestPath)
  const receiptPath = join(fx.directory, 'train.json')
  writeFileSync(receiptPath, Buffer.concat([readFileSync(receiptPath), Buffer.from('\n')]))
  const result = fx.execute()
  assert.equal(result.status, 1, result.stdout)
  assert.equal(JSON.parse(result.stdout).errors[0].code, 'file_hash_mismatch')
  assert.deepEqual(readFileSync(fx.manifestPath), original)
  assert.deepEqual(readdirSync(fx.output).sort(), ['platform-bridge-report.json', 'report.md'])
})

test('技能目录、原生委托与历史工具消息保持原样，并保留普通用户任务组', t => {
  const fx = fixture(t, source => {
    for (const partition of partitions) {
      const row = source[partition], original = row._meta.source_group_id
      const messages = row.state.messages
      messages[0].source = { kind: 'user' }
      messages.unshift({ role: 'user', source: { kind: 'skill-catalog', form: 'catalog' }, content: '固定天气技能目录' },
        { role: 'user', source: { kind: 'subagent', senderSessionId: 'synthetic-parent', delegationCallId: 'synthetic-call' }, content: '固定委托' })
      messages.push({ role: 'user', source: { kind: 'context', form: 'notice' }, content: '固定会话上下文' },
        { role: 'tool', source: { kind: 'tool', callId: 'synthetic-load' }, content: '<skill_content>固定天气规则</skill_content>' },
        { role: 'tool', content: { label: '业务标签', outcome: 'PARTIAL', result: { count: 2 } } })
      assert.equal(sourceGroup(row), original)
      refreshContent(row)
    }
  })
  assertReady(fx)
  for (const partition of partitions) {
    const [native] = nativeRows(join(fx.output, partition + '.jsonl')), saved = fx.source[partition]
    assert.deepEqual(native.state, saved.state)
    assert.equal(native._meta.source_group_id, saved._meta.source_group_id)
  }
})

test('委托复核与标注保留原始数据源和未校准状态', t => {
  const fx = fixture(t, source => {
    for (const [index, partition] of partitions.entries()) {
      const row = source[partition], target = row.targets.weather, review = reviewEvidence(row, index % 2 === 1)
      target.review = review
      target.provenance = { kind: 'ai_annotation', annotated_at: stamp, session_id: review.session_id,
        model: review.model, purpose: review.purpose, origin: target.provenance }
    }
  })
  assertReady(fx)
  for (const partition of partitions) {
    const [native] = nativeRows(join(fx.output, partition + '.jsonl'))
    const target = native._meta.platform.targets.weather
    assert.deepEqual(target, fx.source[partition].targets.weather)
    assert.equal(target.provenance.kind, 'ai_annotation')
    assert.equal(target.provenance.origin.calibration, 'uncalibrated')
    assert.equal(target.review.purpose, 'functional_validation')
  }
})

for (const [relation, link] of Object.entries({
  history(source: FixtureRows) {
    source.train._meta.group_history.push('previous-a')
    source.calibration._meta.group_history.push('previous-a', 'previous-b')
    source.development._meta.group_history.push('previous-b')
  },
  run(source: FixtureRows) { source.development._meta.run_id = source.train._meta.run_id },
  session(source: FixtureRows) {
    const meta = source.development._meta, session = source.train._meta.cutoff.session_log
    meta.cutoff.session_log = session
    meta.evidence_refs.forEach((ref: JsonRecord) => { ref.session_log = session })
  },
  canonical(source: FixtureRows) { source.development.state = structuredClone(source.train.state); refreshContent(source.development, true) },
})) {
  test('拒绝经历史关联、Run、会话或规范化输入跨分区 ' + relation, t => {
    assertBlocked(fixture(t, link), 'cross_partition_group')
  })
}

test('保留原模型实际渲染的输入冲突和重复记录身份门禁', t => {
  const duplicate = fixture(t, source => { source.development._meta.id = source.train._meta.id })
  assertBlocked(duplicate, 'duplicate_record_id')
  const rendered = fixture(t, ({ train, development }) => {
    train.state.messages = [{ role: 'user', content: '固定天气样例\n    name: fixture' }]
    development.state.messages = [{ role: 'user', content: '固定天气样例', name: 'fixture' }]
    for (const row of [train, development]) refreshContent(row, true)
    assert.notEqual(train._meta.source_group_id, development._meta.source_group_id)
    assert.notEqual(train._meta.content_sha256, development._meta.content_sha256)
    assert.equal(nativeStateKey(train.state), nativeStateKey(development.state))
  })
  assertBlocked(rendered, 'cross_partition_group')
})

test('同一训练分区的相同输入有相反的已复核标签时阻断转换', t => {
  const fx = fixture(t)
  delete fx.source.train.targets.weather.probabilities
  const duplicate = structuredClone(fx.source.train)
  duplicate._meta.id = 'decision-' + '5'.padStart(32, '0')
  duplicate._meta.decision_id = 'synthetic-weather-5'
  duplicate.questions.weather.criteria = Object.fromEntries(Object.entries(duplicate.questions.weather.criteria).reverse())
  duplicate.targets.weather.label = 'rainy'
  refreshContent(duplicate)
  fx.replaceRows('train', [fx.source.train, duplicate])
  assertBlocked(fx, 'conflicting_reviewed_labels')
})

test('平台回执的批次、资格、审查证据和前置阻断相互一致', async t => {
  const cases: [string, (receipt: JsonRecord) => void][] = [
    ['receipt_identity_mismatch', receipt => { receipt.read_sha256 = hash('changed-read') }],
    ['receipt_identity_mismatch', receipt => {
      const row = JSON.parse(receipt.export.content)
      row._meta.dataset_id = 'decision-dataset-ffffffff-2222-4222-8222-222222222222'
      row.targets.weather.review.input_evidence.dataset_id = row._meta.dataset_id
      receipt.export.content = JSON.stringify(row)
    }],
    ['eligibility_mismatch', receipt => { receipt.export.eligibility.records[0].eligible_questions = [] }],
    ['blocked_export', receipt => { receipt.export.blocked = [{ record_id: 'synthetic', reasons: ['待复核'] }] }],
  ]
  for (const [diagnostic, change] of cases) await t.test(diagnostic, t => {
    const fx = fixture(t)
    fx.rewriteReceipt('train', change)
    assertBlocked(fx, diagnostic)
  })
})

function addSoftTargets({ train }: FixtureRows) {
  const { weather, confident, response } = train.targets
  weather.probabilities = { sunny: 0.5, rainy: 0.5 }
  confident.label = false
  confident.probabilities = { false: 0.7, true: 0.3 }
  response.probabilities = { 0: 0.1, 1: 0.9 }
}

test('选择、真假和等级三类软标签保留原概率与标签类型', t => {
  const fx = fixture(t, addSoftTargets)
  assertReady(fx)
  const [native] = nativeRows(join(fx.output, 'train.jsonl'))
  for (const [name, target] of Object.entries(fx.source.train.targets) as [string, JsonRecord][]) {
    assert.deepEqual(native.questions[name].target, target.probabilities)
    assert.equal(native.questions[name].label, target.label)
    assert.equal(typeof native.questions[name].label, typeof target.label)
  }
})

test('平台回执的四个分区由锁定 KEV 原生装载并物化', { skip: !hasKevUpstream }, t => {
  const fx = fixture(t, addSoftTargets)
  assertReady(fx)
  const paths = Object.fromEntries(partitions.map(partition => [partition, join(fx.output, `${partition}.jsonl`)]))
  const observed = callKevUpstream<Record<Partition, Array<{ request: JsonRecord; record: JsonRecord }>>>(`
import ast
import hashlib

source = root / "kev/data.py"
names = {"load_records", "api_request", "materialize"}
functions = [node for node in ast.parse(source.read_text()).body if isinstance(node, ast.FunctionDef) and node.name in names]
namespace = {"Path": Path, "json": json, "hashlib": hashlib,
             "SystemOneRequest": api.SystemOneRequest, "to_record": api.to_record}
exec(compile(ast.Module(body=functions, type_ignores=[]), str(source), "exec"), namespace)
result = {partition: [{"request": namespace["api_request"](row), "record": namespace["materialize"](row)}
                     for row in namespace["load_records"](path)] for partition, path in request.items()}
`, paths)
  for (const partition of partitions) {
    assert.equal(observed[partition].length, 1)
    const [{ request, record }] = observed[partition]
    assert.deepEqual(Object.keys(request).sort(), ['questions', 'state'])
    for (const question of Object.values(request.questions) as JsonRecord[]) {
      assert.ok(Object.keys(question).every(key => ['type', 'instructions', 'criteria'].includes(key)))
    }
    assert.deepEqual(record.questions.map((question: JsonRecord) => question.qid), Object.keys(request.questions))
  }
  const [train] = observed.train
  const targets = Object.fromEntries(train.record.questions.map(({ qid, label, target }: JsonRecord) => [qid, { label, target }]))
  assert.deepEqual(targets, {
    weather: { label: 0, target: [0.5, 0.5] },
    confident: { label: 0, target: [0.7, 0.3] },
    response: { label: 1, target: [0.1, 0.9] },
  })
})

test('观察动作语义只接受匹配实际动作的选择硬标签', t => {
  const fx = fixture(t, ({ train }) => {
    train.task.semantics = 'observed_action'
    train._meta.observed_action.name = 'sunny'
    const target = train.targets.weather
    delete target.probabilities
    delete target.review
    train.targets = { weather: target }
    train.questions = { weather: train.questions.weather }
    target.provenance = { kind: 'observed_action', run_id: train._meta.run_id,
      decision_id: train._meta.decision_id, trace_sha256: train._meta.trace_sha256, ref: train._meta.cutoff }
    refreshContent(train)
  })
  assertReady(fx)
  const [native] = nativeRows(join(fx.output, 'train.jsonl'))
  assert.equal(native._meta.platform.task.semantics, 'observed_action')
  assert.equal(native.questions.weather.target, undefined)
  fx.source.train.targets.weather.label = 'rainy'
  fx.replaceRows('train', [fx.source.train])
  assertBlocked(fx, 'observed_action_mismatch', join(fx.directory, 'mismatch'))
})

test('缺分区保留失败报告，重试拒绝覆盖现有输出', t => {
  const fx = fixture(t)
  fx.manifest.partitions.test = []
  fx.saveManifest()
  const failed = fx.execute(fx.output, false)
  assert.equal(failed.status, 1, failed.stderr)
  assert.match(failed.stdout, /当前不能继续/)
  assert.match(failed.stdout, /empty_partition/)
  assert.equal(read(join(fx.output, 'platform-bridge-report.json')).blocked, true)
  const files = readdirSync(fx.output).sort()
  assert.deepEqual(files, ['platform-bridge-report.json', 'report.md'])
  const before = files.map(file => readFileSync(join(fx.output, file)))
  const retry = fx.execute()
  assert.equal(retry.status, 1)
  assert.equal(JSON.parse(retry.stdout).errors[0].code, 'output_not_empty')
  assert.deepEqual(files.map(file => readFileSync(join(fx.output, file))), before)
})

test('默认可读输出与机器输出保留同一字节，已有目录不会重写', t => {
  const fx = fixture(t)
  const { stdout } = assertReady(fx, fx.output, false)
  assert.match(stdout, /还需复核/)
  assert.match(stdout, /转换 4 条记录、12 道题/)
  assert.match(stdout, /编码长度尚未检查，训练尚未执行/)
  assert.ok(!stdout.includes(fx.source.train._meta.trace_sha256))
  const machine = join(fx.directory, 'machine')
  assertReady(fx, machine)
  const files = readdirSync(machine)
  const bytes = files.map(file => readFileSync(join(machine, file)))
  assert.deepEqual(files.map(file => readFileSync(join(fx.output, file))), bytes)
  const report = text(join(machine, 'report.md'))
  assert.match(report, /模型建议及未校准等原始状态保持原样/)
  assert.doesNotMatch(report, /\]\(http/)
  const retry = fx.execute(fx.output, false)
  assert.equal(retry.status, 1)
  assert.match(retry.stdout, /当前不能继续/)
  assert.match(retry.stdout, /output_not_empty/)
  assert.match(retry.stdout, /未保存新的可读报告/)
  assert.deepEqual(files.map(file => readFileSync(join(fx.output, file))), bytes)
})

test('无效 JSON 与缺失清单在 CLI 留下可读诊断', t => {
  const fx = fixture(t)
  writeFileSync(fx.manifestPath, '{broken}\n')
  const invalid = fx.execute(fx.output, false)
  assert.equal(invalid.status, 1)
  assert.match(invalid.stdout, /当前不能继续/)
  assert.doesNotMatch(invalid.stdout + invalid.stderr, /Traceback/)
  const report = read(join(fx.output, 'platform-bridge-report.json'))
  assert.equal(report.errors[0].code, 'invalid_input')
  assert.ok(text(join(fx.output, 'report.md')).includes(report.errors[0].message))
  unlinkSync(fx.manifestPath)
  assertBlocked(fx, 'io_error', join(fx.directory, 'missing'))
})

test('多份平台回执保留行与题映射，校准历史关联使用同一原生组', t => {
  const fx = fixture(t)
  const train = frozenRow('train', 5), calibration = frozenRow('calibration', 6)
  calibration._meta.group_history.push(fx.source.calibration._meta.group_id)
  fx.addReceipt('train', train)
  fx.addReceipt('calibration', calibration)
  const { report } = assertReady(fx)
  assert.equal(report.records, 6)
  assert.equal(report.files.train.records, 2)
  const expectedQuestionNames = Object.keys(train.questions)
  const mappings = report.mappings.filter((mapping: JsonRecord) => mapping.partition === 'train')
  assert.deepEqual(mappings.map((mapping: JsonRecord) => mapping.output_line), [1, 2])
  assert.deepEqual(mappings.map((mapping: JsonRecord) => mapping.record_id), [fx.source.train._meta.id, train._meta.id])
  for (const mapping of mappings) assert.deepEqual(mapping.questions, expectedQuestionNames)
  const [first, second] = nativeRows(join(fx.output, 'calibration.jsonl'))
  assert.notEqual(first._meta.platform.original_group_id, second._meta.platform.original_group_id)
  assert.equal(first._meta.group_id, second._meta.group_id)
  assert.equal(first._meta.group_id, first._meta.bridge_group_id)
  assert.deepEqual(second._meta.group_history, calibration._meta.group_history)
  const attached = report.mappings.filter((mapping: JsonRecord) => mapping.partition === 'calibration')
  assert.deepEqual(attached.map((mapping: JsonRecord) => mapping.original_group_id),
    [first._meta.platform.original_group_id, second._meta.platform.original_group_id])
  const manifest = read(join(fx.output, 'split-manifest.json'))
  assert.equal(manifest.partition_groups.calibration, 1)
  assert.deepEqual(manifest.group_members[first._meta.group_id], [first._meta.id, second._meta.id].sort())
})

test('平台回执实际转换后生成分区训练交接，源文件保持原样且篡改会阻断', t => {
  const fx = fixture(t), calibration = frozenRow('calibration', 5)
  calibration.state.messages[0].content = '固定天气样例 校准第二组'
  calibration._meta.group_history = [calibration._meta.group_id]
  refreshContent(calibration, true)
  fx.addReceipt('calibration', calibration)
  const originals = readdirSync(fx.directory).map(name => join(fx.directory, name)).map(path => ({ path, bytes: readFileSync(path) }))
  assertReady(fx, fx.output, false)
  for (const { path, bytes } of originals) assert.deepEqual(readFileSync(path), bytes)

  const { prepare, runRoot } = platformTrainingRequest(fx, calibration)
  const output = join(fx.directory, 'handoff'), result = prepare(output)
  assert.equal(result.status, 0, result.error?.message ?? (result.stdout + result.stderr))
  const plan = read(join(output, 'training-plan.json'))
  assert.equal(plan.dataset.kind, 'platform-v2')
  assert.equal(plan.dataset.files.calibration.groups, 2)
  assert.equal(plan.dataset.audit.sha256, hash(readFileSync(join(fx.output, 'platform-bridge-report.json'))))
  for (const partition of partitions) {
    assert.equal(plan.dataset.files[partition].sha256, hash(readFileSync(join(fx.output, partition + '.jsonl'))))
  }
  assert.ok(plan.commands.train.argv.includes(join(fx.output, 'train.jsonl')))
  assert.ok(plan.commands['final-test'].argv.includes(join(fx.output, 'test.jsonl')))
  assert.ok(!plan.commands.train.argv.includes(join(fx.output, 'test.jsonl')))
  assert.equal(plan.execution.training, 'not_run')
  assert.equal(plan.execution.calibration, 'not_run')
  assert.equal(existsSync(runRoot), false)
  assert.equal(read(join(output, 'stage-status.json')).status, 'requires_review')

  writeFileSync(join(fx.output, 'train.jsonl'), '\n', { flag: 'a' })
  const blocked = join(fx.directory, 'blocked-handoff'), rejected = prepare(blocked)
  assert.equal(rejected.status, 2, rejected.error?.message ?? (rejected.stdout + rejected.stderr))
  assert.ok(read(join(blocked, 'stage-status.json')).reason_codes.includes('platform_bridge_file_changed: train'))
  assert.equal(existsSync(join(blocked, 'training-plan.json')), false)
})
