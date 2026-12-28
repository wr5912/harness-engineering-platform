import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test, { type TestContext } from 'node:test'
import { compileRecords } from '../../src/kev-data/dataset-compiler.mts'
import { splitRecords } from '../../src/kev-data/dataset-split.mts'
import { readDatasetJsonl, saveJson, saveJsonl } from '../../src/kev-data/dataset-stage.mts'
import { buildTrainingPlan, authorizedTrainingCard } from '../../contracts/training-plan.ts'
import { verifyCheckpointSource, verifyLegacyTrainingIdentity } from '../../src/kev-data/training-plan-files.mts'
import { trainingCard, verifiedTrainingRecipe } from '../../src/kev-data/training-plan-recipe.mts'
import { makeSyntheticSnapshot } from './synthetic-snapshot.mts'
import { KEV_COMMIT, renderNative, sha, type JsonRecord } from '../../src/kev-data/native-input.mts'

const cli = new URL('../../contracts/training-plan.ts', import.meta.url).pathname
const legacyCli = new URL('../../contracts/legacy-native.ts', import.meta.url).pathname
const read = (file: string) => JSON.parse(readFileSync(file, 'utf8')) as JsonRecord

function syntheticData(root: string) {
  const records = Array.from({ length: 8 }, (_, index) => ({ schema_version: 'kev-decision-ir/v1', sample_id: `case-${index}`,
    decision_site_id: 'weather', contract_version: 'fixture/v1', implementation: 'model', state: { number: index },
    question: { type: 'noul', instructions: 'Synthetic weather report.' },
    label: { status: 'verified', value: true, source: 'synthetic rule', evidence_refs: ['sample evidence'] },
    provenance: { trace_sha256: 'a'.repeat(64), session_id: `session-${index}`, source_group_id: `group-${index}`,
      decision_seq: 5, decision_line: 6, state_builder_version: 'a', candidate_builder_version: 'b',
      state_evidence_refs: [{ line: 1, seq: 0 }], candidate_evidence_refs: [{ kind: 'contract', contract_version: 'fixture/v1' }] } }))
  const { compiled, quarantine } = compileRecords(records)
  assert.deepEqual(quarantine, [])
  const { partitions, manifest } = splitRecords(compiled, { train: 0.25, development: 0.25, calibration: 0.25, test: 0.25 })
  assert.equal(manifest.status, 'ready')
  const directory = join(root, 'split')
  mkdirSync(directory)
  for (const [partition, rows] of Object.entries(partitions)) saveJsonl(join(directory, partition + '.jsonl'), rows)
  saveJson(join(directory, 'split-manifest.json'), manifest)
  return directory
}

function fixture(t: TestContext, kind: 'trace-ir' | 'legacy-native' = 'trace-ir') {
  const root = mkdtempSync(join(tmpdir(), 'zz-test-kev-planner-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const home = join(root, 'home'), vendor = join(home, 'skills', 'kev-training', 'references', '.upstream', 'kev-finetune')
  mkdirSync(vendor, { recursive: true })
  writeFileSync(join(vendor, 'README.md'), 'fixture reference\n')
  saveJson(join(vendor, 'UPSTREAM.json'), { upstream: { commit: KEV_COMMIT }, upstream_files: [{ path: 'README.md', sha256: sha('fixture reference\n') }] })
  const metadata = join(root, 'training_config.json'), path = join(root, 'request.json')
  saveJson(metadata, { base_revision: 'b'.repeat(40), args: { base: 'synthetic/base', lora: 16, head_dim: 256, option_isolation: 0,
    special_embeddings: 0, lora_targets: 'all' } })
  const request: JsonRecord = { schema_version: 'kev-training-request/v1', intent: 'prepare_training', source: { agent_id: 'weather',
    parent_experiment_id: 'local-fixture', parent_ref: 'git:' + 'c'.repeat(40), source_run_ids: ['inert-run'] },
    dataset: { kind, directory: kind === 'trace-ir' ? syntheticData(root) : join(root, 'legacy-data') },
    checkpoint: { init_from: 'synthetic/checkpoint@' + 'd'.repeat(40),
      training_config_path: metadata, training_config_sha256: sha(readFileSync(metadata)) },
    environment: { kev_root: join(root, 'fake-native'), run_root: join(root, 'unstarted job') }, training: { calibration_folds: 2 } }
  saveJson(path, request)
  const command = (entry: string, ...args: string[]) => spawnSync(process.execPath, [entry, ...args], { cwd: root, encoding: 'utf8', timeout: 20_000,
    env: { ...process.env, HARNESS_MANAGER_DSH_HOME: home, HEP_PYTHON: join(root, 'unavailable') } })
  const build = () => { saveJson(path, request); return buildTrainingPlan(request, path, home) }
  const changeMetadata = (change: (value: JsonRecord) => void) => {
    const value = read(metadata)
    change(value)
    saveJson(metadata, value)
    request.checkpoint.training_config_sha256 = sha(readFileSync(metadata))
  }
  const useSnapshot = () => {
    const snapshot = makeSyntheticSnapshot(root, metadata, request.checkpoint.init_from)
    request.checkpoint.local_snapshot = snapshot
    return snapshot
  }
  return { root, path, request, metadata, build, changeMetadata, useSnapshot,
    run: (...args: string[]) => command(cli, ...args, '--json'), human: (...args: string[]) => command(cli, ...args),
    legacy: (...args: string[]) => command(legacyCli, ...args, '--json') }
}

function syntheticEncodingReceipt(plan: JsonRecord, path: string) {
  const checks = ['metadata', 'native_imports', 'tokenizer', 'native_loader', 'native_materialize', 'strict_encoding', 'native_fits',
    'target_mapping', 'choice_shuffle', 'final_identity_recheck']
  const files = Object.entries<JsonRecord>(plan.dataset.files)
  return { schema_version: 'kev-encoding-report/v1', status: 'ready', plan_sha256: sha(readFileSync(path)), kev_commit: plan.kev_commit,
    training_recipe: plan.training.recipe, base: plan.checkpoint.base, base_revision: plan.checkpoint.base_revision, failures: [],
    checks: Object.fromEntries(checks.map(check => [check, 'passed'])), checked_records: files.reduce((sum, [, row]) => sum + row.records, 0),
    files: plan.dataset.files, tokenstats: { limits: plan.context_limits,
      partitions: Object.fromEntries(files.map(([name, row]) => [name, { checked_records: row.records }])) } }
}

function commandRelease(f: ReturnType<typeof fixture>) {
  const plan = f.build(), planPath = join(f.root, 'plan.json'), reportPath = join(f.root, 'encoding.json')
  saveJson(planPath, plan)
  const report = syntheticEncodingReceipt(plan, planPath)
  return { plan, planPath, report, reportPath, release: () => authorizedTrainingCard(planPath, reportPath) }
}

test('从正式命令准备和发令并复核每个文件，未启动训练任务', t => {
  const f = fixture(t), out = join(f.root, 'plan')
  const prepared = f.run('prepare', '--request', f.path, '--out', out)
  assert.equal(prepared.status, 0, prepared.stdout + prepared.stderr)
  const path = join(out, 'training-plan.json'), plan = read(path)
  assert.equal(plan.training.recipe, 'cuda-bf16-lora')
  assert.equal(plan.execution.training, 'not_run')
  assert.ok(plan.commands.train.argv.includes(plan.dataset.files.train.path))
  assert.equal(plan.commands.train.argv.includes(plan.dataset.files.test.path), false)
  assert.equal(existsSync(f.request.environment.run_root), false)
  const encoding = join(f.root, 'encoding-result.json')
  saveJson(encoding, syntheticEncodingReceipt(plan, path))
  const commands = f.run('commands', '--plan', path, '--encoding-report', encoding)
  assert.equal(commands.status, 0, commands.stdout + commands.stderr)
  const admitted = JSON.parse(commands.stdout)
  assert.deepEqual(admitted.command, plan.commands.train)
  assert.equal(admitted.status, 'encoding_ready_execution_not_started')
  writeFileSync(plan.dataset.files.train.path, '\n', { flag: 'a' })
  const rejected = f.run('commands', '--plan', path, '--encoding-report', encoding)
  assert.equal(rejected.status, 2, rejected.stdout + rejected.stderr)
  assert.match(JSON.parse(rejected.stdout).reason, /dataset_changed_after_encoding: train/)
})

function prepareLegacyData(f: ReturnType<typeof fixture>) {
  const input = join(f.root, 'source.jsonl'), review = join(f.root, 'legacy-review')
  saveJsonl(input, Array.from({ length: 24 }, (_, index) => ({
    state: { display: `fictional weather sample ${index}` },
    questions: { visible: { type: 'noul', instructions: 'Is the weather display visible?', label: true } },
    _meta: { id: `fixture-${index}`, source_group_id: `fixture-group-${index}`, variant: 'original' },
  })))
  const queued = f.legacy('inspect', '--input', input, '--out', review)
  assert.equal(queued.status, 0, queued.stdout + queued.stderr)
  const reviews = readFileSync(join(review, 'reviews.todo.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line) as JsonRecord)
  assert.equal(reviews.length, 24)
  for (const row of reviews) for (const question of Object.values<JsonRecord>(row.questions)) {
    Object.assign(question, { status: 'verified', label: question.original_label, source: 'fixture policy', basis: 'synthetic rule contract',
      review_method: 'rule', rule_id: 'fixture', rule_version: 'v1', evidence_refs: ['reviewed source'] })
  }
  const reviewed = join(f.root, 'reviewed.jsonl')
  saveJsonl(reviewed, reviews)
  const data = f.request.dataset.directory
  const built = f.legacy('build', '--input', input, '--reviews', reviewed, '--out', data, '--fractions', '0.25,0.25,0.25,0.25')
  assert.equal(built.status, 0, built.stdout + built.stderr)
  const audit = f.legacy('audit', '--dataset-dir', data)
  assert.equal(audit.status, 0, audit.stdout + audit.stderr)
  f.request.source.source_run_ids = []
  saveJson(f.path, f.request)
  return data
}

test('KEV 旧数据真实命令交接按来源及复核快照准入', async t => {
  const f = fixture(t, 'legacy-native'), data = prepareLegacyData(f), out = join(f.root, 'plan')
  const planPath = join(out, 'training-plan.json'), snapshot = join(data, 'reviews.jsonl')
  const reviewBytes = readFileSync(snapshot)
  const prepared = f.run('prepare', '--request', f.path, '--out', out)
  assert.equal(prepared.status, 0, prepared.stdout + prepared.stderr)
  const plan = read(planPath)
  assert.equal(plan.dataset.kind, 'legacy-native')
  await t.test('保留旧数据来源并准备真实训练命令', () => {
    assert.deepEqual(plan.source.source_run_ids, [])
    assert.equal(plan.execution.training, 'not_run')
    const argv = plan.commands.train.argv
    assert.equal(argv[argv.indexOf('--data') + 1], join(data, 'train.jsonl'))
    assert.match(readFileSync(join(out, 'report.md'), 'utf8'), /尚未启动训练/)
  })
  await t.test('复核快照变化阻断新计划', () => {
    writeFileSync(snapshot, '\n', { flag: 'a' })
    const changed = join(f.root, 'changed-plan')
    const rejected = f.run('prepare', '--request', f.path, '--out', changed)
    assert.equal(rejected.status, 2, rejected.stdout + rejected.stderr)
    assert.equal(JSON.parse(rejected.stdout).status, 'blocked')
    assert.equal(existsSync(join(changed, 'training-plan.json')), false)
    writeFileSync(snapshot, reviewBytes)
  })
  await t.test('编码回执和实际发令继续绑定复核身份', () => {
    const receipt = syntheticEncodingReceipt(plan, planPath), encoding = join(f.root, 'synthetic-encoding.json')
    const issue = () => f.run('commands', '--plan', planPath, '--encoding-report', encoding)
    saveJson(encoding, receipt)
    const missing = issue()
    assert.equal(missing.status, 2, missing.stdout + missing.stderr)
    assert.match(JSON.parse(missing.stdout).reason, /encoding_legacy_review_identity_mismatch/)
    saveJson(encoding, { ...receipt, legacy_review_identity: verifyLegacyTrainingIdentity(plan.dataset) })
    const ready = issue()
    assert.equal(ready.status, 0, ready.stdout + ready.stderr)
    assert.equal(JSON.parse(ready.stdout).status, 'encoding_ready_execution_not_started')
    const reviews = reviewBytes.toString('utf8').trim().split('\n').map(line => JSON.parse(line) as JsonRecord)
    const first = Object.values<JsonRecord>(reviews[0].questions)[0]
    first.status = 'invalid'
    saveJsonl(snapshot, reviews)
    assert.equal(f.legacy('audit', '--dataset-dir', data).status, 1)
    const rejected = issue()
    assert.equal(rejected.status, 2, rejected.stdout + rejected.stderr)
    assert.match(JSON.parse(rejected.stdout).reason, /legacy_snapshot_changed/)
  })
  assert.equal(existsSync(f.request.environment.run_root), false)
})

function option(argv: string[], name: string) {
  const index = argv.indexOf('--' + name)
  assert.notEqual(index, -1, name)
  return argv[index + 1]
}

test('KEV 准备帮助不依赖管理 HOME，中文摘要与机器文件一致', t => {
  const f = fixture(t)
  const help = spawnSync(process.execPath, [cli, '--help'], { encoding: 'utf8', env: { ...process.env, HARNESS_MANAGER_DSH_HOME: '' } })
  assert.equal(help.status, 0, help.stderr)
  assert.match(help.stdout, /training-plan\.ts/)
  const dir = join(f.root, 'prepared-human')
  const result = f.human('prepare', '--request', f.path, '--out', dir)
  assert.equal(result.status, 0, result.stderr)
  assert.match(result.stdout, /训练方案已保存，尚未启动训练/)
  assert.doesNotMatch(result.stdout, /"schema_version"/)
  const report = readFileSync(join(dir, 'report.md'), 'utf8')
  assert.match(report, /训练集/)
  assert.match(report, /cuda-bf16-lora/)
  const planPath = join(dir, 'training-plan.json')
  assert.equal(read(planPath).execution.training, 'not_run')
  const blocked = f.human('commands', '--plan', planPath, '--encoding-report', join(f.root, 'absent.json'))
  assert.equal(blocked.status, 2, blocked.stderr)
  assert.match(blocked.stdout, /当前不能继续/)
  assert.match(blocked.stdout, /尚未启动训练/)

  f.request.training.recipe = 'cuda-fp32-lora'
  saveJson(f.path, f.request)
  const machineDir = join(f.root, 'prepared-json')
  const machine = f.run('prepare', '--request', f.path, '--out', machineDir)
  assert.equal(machine.status, 0, machine.stdout + machine.stderr)
  assert.equal(JSON.parse(machine.stdout).training, 'not_run')
  assert.equal(JSON.parse(machine.stdout).training_recipe, 'cuda-fp32-lora')
  assert.match(readFileSync(join(machineDir, 'report.md'), 'utf8'), /cuda-fp32-lora/)
})

test('KEV LoRA 保留默认精度、训练预算和增强约束', t => {
  const f = fixture(t)
  const baseline = f.build()
  assert.equal(baseline.training.recipe, 'cuda-bf16-lora')
  assert.equal(option(baseline.commands.train.argv, 'dtype'), 'bf16')
  assert.ok(baseline.commands.train.requires.includes('CUDA/bf16/VRAM-checked'))
  delete (baseline.training as JsonRecord).recipe
  assert.equal(verifiedTrainingRecipe(baseline), 'cuda-bf16-lora')
  f.request.training.dtype = 'fp32'
  const plan = f.build()
  assert.equal(verifiedTrainingRecipe(plan), 'cuda-fp32-lora')
  const { argv, requires } = plan.commands.train
  const expected = { dtype: 'fp32', weights_dtype: 'fp32', device: 'cuda', epochs: '1', lr: '2e-05', batch: '1',
    accum: '8', checkpointing: '1', max_state: '384', p_none: '0', p_none_distract: '0', p_distract: '0', p_none_pair: '0' }
  for (const [key, value] of Object.entries(expected)) assert.equal(option(argv, key), value, key)
  assert.equal(option(argv, 'data'), plan.dataset.files.train.path)
  for (const unsupported of ['--suite', '--replay', '--full_ft']) assert.ok(!argv.includes(unsupported), unsupported)
  assert.ok(requires.includes('CUDA/fp32/VRAM-checked'))
  assert.ok(!requires.includes('CUDA/bf16/VRAM-checked'))
  assert.deepEqual(plan.context_limits, { max_state: 384, max_branch: 1024, max_packed: 2048 })
  assert.deepEqual(plan.augmentation, { p_none: 0, p_none_distract: 0, p_distract: 0, p_none_pair: 0, choice_shuffle: true })
  assert.ok(plan.warnings.some(warning => warning.includes('cuda-fp32-lora') && warning.includes('CUDA/fp32')))
  assert.equal(plan.execution.training, 'not_run')
  assert.equal(existsSync(f.request.environment.run_root), false)
  delete (plan.training as JsonRecord).recipe
  assert.equal(verifiedTrainingRecipe(plan), 'cuda-fp32-lora')
  plan.commands.train.argv.push('--dtype=bf16')
  assert.throws(() => verifiedTrainingRecipe(plan), /training_recipe_command_mismatch/)
})

test('KEV 拒绝训练命令的非规范覆盖及精度冲突', t => {
  const f = fixture(t)
  f.request.training.recipe = 'cuda-fp32-lora'
  const plan = f.build()
  for (const override of [['--dtype=bf16'], ['--dty', 'bf16'], ['--weights_dtype=bf16'], ['--device=cpu'],
    ['--dtype', 'fp32'], ['--dtype=fp32'], ['--max_state=8192'], ['--init_from=other/checkpoint'],
    ['--checkpointing', '0'], ['--full_ft', '1'], ['--']]) {
    const changed = structuredClone(plan)
    changed.commands.train.argv.push(...override)
    assert.throws(() => verifiedTrainingRecipe(changed), /training_recipe_command_mismatch/, override.join(' '))
  }
  for (const recipe of ['cuda-fp16-lora', 'cpu-fp32-lora', null, []]) {
    f.request.training = { recipe }
    assert.throws(f.build, /unsupported_training_recipe/, JSON.stringify(recipe))
  }
  f.request.training = { recipe: 'cuda-bf16-lora', dtype: 'fp32' }
  assert.throws(f.build, /training_recipe_dtype_mismatch/)
  f.request.training = { dtype: 'fp16' }
  assert.throws(f.build, /invalid_training_dtype/)
})

test('KEV 旧 checkpoint 权重精度独立于 autocast，明确的无效权重被拒绝', t => {
  const f = fixture(t)
  f.changeMetadata(config => { config.args.dtype = 'bf16'; delete config.args.weights_dtype })
  const original = readFileSync(f.metadata)
  for (const dtype of ['bf16', 'fp32']) {
    f.request.training.recipe = 'cuda-' + dtype + '-lora'
    const plan = f.build()
    assert.equal(plan.checkpoint.weights_dtype, 'fp32')
    assert.equal(plan.checkpoint.metadata_sha256, sha(original))
    assert.equal(option(plan.commands.train.argv, 'weights_dtype'), 'fp32')
    assert.equal(option(plan.commands.train.argv, 'dtype'), dtype)
    assert.deepEqual(readFileSync(f.metadata), original)
  }
  for (const weights of [null, 'fp16']) {
    f.changeMetadata(config => { config.args.weights_dtype = weights })
    assert.throws(f.build, /invalid_checkpoint_weights_dtype/, JSON.stringify(weights))
  }
  f.changeMetadata(config => { config.args.weights_dtype = 'bf16' })
  f.request.training.recipe = 'cuda-bf16-lora'
  assert.equal(f.build().checkpoint.weights_dtype, 'bf16')
  f.request.training = { dtype: 'fp32' }
  assert.throws(f.build, /fp32_recipe_requires_fp32_checkpoint_weights/)
})

test('KEV 拒绝缺少来源、固定版本、独立标签组或过期配置的训练请求', t => {
  const f = fixture(t)
  f.request.intent = 'plan_only'
  assert.throws(f.build, /plan_only/)
  f.request.intent = 'prepare_training'
  const source = f.request.source.source_run_ids
  f.request.source.source_run_ids = []
  assert.throws(f.build, /real_source_run_ids_required/)
  f.request.source.source_run_ids = source
  f.request.training.calibration_folds = 100
  assert.throws(f.build, /calibration_folds_exceed_independent_groups/)
  f.request.training.calibration_folds = 2
  const initFrom = f.request.checkpoint.init_from
  f.request.checkpoint.init_from = 'unresolvable@' + 'c'.repeat(40)
  assert.throws(f.build, /owner_repo/)
  f.request.checkpoint.init_from = initFrom
  writeFileSync(f.metadata, ' ', { flag: 'a' })
  assert.throws(f.build, /hash_mismatch/)
  f.changeMetadata(config => { config.args.full_ft = 1 })
  assert.throws(f.build, /full_weight/)
})

test('KEV 数据分区拒绝来源组冲突和渲染相同的跨区输入', t => {
  const f = fixture(t)
  const data = f.request.dataset.directory
  const path = join(data, 'test.jsonl')
  const rows = readDatasetJsonl(path) as JsonRecord[]
  const [train] = readDatasetJsonl(join(data, 'train.jsonl')) as JsonRecord[]
  const overlap = structuredClone(rows)
  overlap[0]._meta.group_id = train._meta.group_id
  saveJsonl(path, overlap)
  assert.throws(f.build, /cross_partition_group/)
  rows[0].state = renderNative(train.state)
  rows[0].questions = structuredClone(train.questions)
  saveJsonl(path, rows)
  assert.throws(f.build, /cross_partition_identical_rendered_input/)
})

test('KEV 离线快照固定模型来源，命令和用户报告显示实际路径', t => {
  const f = fixture(t)
  const binding = f.useSnapshot()
  const plan = f.build()
  const initFrom: string = f.request.checkpoint.init_from
  assert.equal(plan.checkpoint.init_from, initFrom)
  assert.deepEqual(plan.checkpoint.local_snapshot, binding)
  assert.equal(Object.hasOwn(plan.checkpoint.local_snapshot, 'files'), false)
  assert.equal(option(plan.commands.train.argv, 'init_from'), binding.path)
  assert.deepEqual(verifyCheckpointSource(plan.checkpoint),
    { init_from: initFrom, execution_init_from: binding.path, local_snapshot: binding, verified_files: 4 })
  const output = join(f.root, 'local-plan')
  const prepared = f.run('prepare', '--request', f.path, '--out', output)
  assert.equal(prepared.status, 0, prepared.stdout + prepared.stderr)
  assert.deepEqual(JSON.parse(prepared.stdout).checkpoint_source, { init_from: initFrom, execution_init_from: binding.path })
  const report = readFileSync(join(output, 'report.md'), 'utf8')
  assert.ok(report.includes(initFrom) && report.includes(binding.path))
  const argv = plan.commands.train.argv
  argv[argv.indexOf('--init_from') + 1] = initFrom
  assert.throws(() => verifiedTrainingRecipe(plan), /training_recipe_command_mismatch/)
})

test('KEV 离线快照拒绝元数据、来源、权重和训练配置漂移', t => {
  const f = fixture(t)
  const binding = f.useSnapshot()
  const metadata = binding.repository_metadata_path
  const original = read(metadata)
  writeFileSync(metadata, '\n', { flag: 'a' })
  assert.throws(f.build, /local_snapshot_repository_metadata_changed/)
  const update = (change: JsonRecord) => {
    saveJson(metadata, { ...original, ...change })
    binding.repository_metadata_sha256 = sha(readFileSync(metadata))
  }
  for (const change of [{ id: 'other/checkpoint' }, { sha: 'e'.repeat(40) }]) {
    update(change)
    assert.throws(f.build, /local_snapshot_source_identity_mismatch/)
  }
  update({ siblings: original.siblings.filter((row: JsonRecord) => row.rfilename !== 'head.pt') })
  assert.throws(f.build, /local_snapshot_checkpoint_incomplete/)
  update({})
  const weights = join(binding.path, 'adapter_model.safetensors')
  const raw = readFileSync(weights)
  writeFileSync(weights, Buffer.concat([raw.subarray(0, -1), Buffer.from('!')]))
  assert.throws(f.build, /local_snapshot_file_hash_mismatch/)
  unlinkSync(weights)
  assert.throws(f.build, /local_snapshot_file_missing/)
  writeFileSync(weights, raw)
  f.changeMetadata(config => { config.args.head_dim = 128 })
  assert.throws(f.build, /local_snapshot_training_config_mismatch/)
})

test('KEV 命令发放复核离线快照与编码来源的共同身份', t => {
  const f = fixture(t)
  const binding = f.useSnapshot()
  const { plan, report: synthetic, reportPath, release } = commandRelease(f)
  const report = { ...synthetic, checkpoint_source: undefined as JsonRecord | undefined }
  saveJson(reportPath, report)
  assert.throws(release, /encoding_checkpoint_source_mismatch/)
  report.checkpoint_source = verifyCheckpointSource(plan.checkpoint)
  saveJson(reportPath, report)
  const released = release()
  assert.equal(released.checkpoint_source.init_from, plan.checkpoint.init_from)
  assert.equal(released.checkpoint_source.execution_init_from, binding.path)
  const weights = join(binding.path, 'head.pt')
  const raw = readFileSync(weights)
  writeFileSync(weights, Buffer.concat([raw.subarray(0, -1), Buffer.from('!')]))
  assert.throws(release, /local_snapshot_file_hash_mismatch/)
})

test('KEV 校准与最终验收使用独立命令，并固定预测环境', t => {
  const f = fixture(t)
  const baseline = f.build()
  assert.equal(Object.hasOwn(baseline.commands, 'calibration-write'), false)
  assert.ok(baseline.commands['calibration-report'].requires.includes('report-only-does-not-write-checkpoint-temperature'))
  const final = baseline.commands['final-test']
  assert.ok(final.requires.includes('independent-final-acceptance-authorized'))
  assert.ok(final.unset_env.includes('KEV_TEMPERATURE'))
  assert.ok(final.unset_env.includes('KEV_MERGE'))
  assert.equal(final.env.KEV_LORA_SCALE, '1')
  assert.equal(final.env.KEV_BACKEND, 'torch')
  assert.equal(final.env.KEV_DTYPE, 'fp32')
  f.request.training.calibration_policy = 'workload_heldout'
  const plan = f.build()
  const write = plan.commands['calibration-write'].argv
  assert.ok(write.includes('--allow-in-distribution'))
  assert.match(write.join(' '), /calibration-raw\/rows\.json/)
  assert.ok(!write.includes(plan.dataset.files.test.path))
})

test('KEV 显式缓存与虚拟环境传入每个阶段，阶段内参数优先', t => {
  const f = fixture(t)
  Object.assign(f.request.training, { recipe: 'cuda-fp32-lora', calibration_policy: 'workload_heldout' })
  const baseline = f.build()
  const venv = join(f.root, 'task venv')
  const environment = { HF_HUB_CACHE: join(f.root, 'hub'), HF_HUB_OFFLINE: '1', TRANSFORMERS_OFFLINE: '1',
    USE_HUB_KERNELS: 'NO', UV_PROJECT_ENVIRONMENT: venv, UV_NO_SYNC: '1' }
  const requestedEnvironment = { ...environment }
  f.request.environment.env = environment
  const plan = f.build()
  const commands = Object.entries(plan.commands)
  assert.equal(commands.length, 7)
  assert.deepEqual(plan.environment.env, environment)
  assert.equal(Object.hasOwn(baseline.environment, 'env'), false)
  for (const [name, command] of commands) {
    const previous = baseline.commands[name]
    assert.deepEqual(previous.argv.slice(0, 3), ['uv', 'run', 'python'], name)
    assert.deepEqual(command.argv, [join(venv, 'bin/uv'), ...previous.argv.slice(1)], name)
    assert.deepEqual(command.env, { ...environment, ...previous.env }, name)
    assert.equal(Object.hasOwn(command.env, 'PATH'), false, name)
    for (const key of ['cwd', 'unset_env', 'requires'] as const) assert.deepEqual(command[key], previous[key], name)
  }
  assert.equal(verifiedTrainingRecipe(plan), 'cuda-fp32-lora')
  assert.deepEqual(plan.checkpoint, baseline.checkpoint)
  assert.deepEqual(plan.context_limits, baseline.context_limits)
  assert.deepEqual(plan.augmentation, baseline.augmentation)
  for (const name of ['calibration-raw', 'development-raw', 'final-test']) {
    const command = plan.commands[name]
    const merged = trainingCard(command.cwd, command.argv, command.requires, command.env, { HF_HUB_OFFLINE: '0' }, command.unset_env)
    assert.equal(merged.env.HF_HUB_OFFLINE, '0')
    assert.deepEqual(merged.unset_env, command.unset_env)
  }
  plan.commands.train.env.HF_HUB_OFFLINE = '0'
  assert.equal(plan.commands['calibration-raw'].env.HF_HUB_OFFLINE, '1')
  assert.deepEqual(f.request.environment.env, requestedEnvironment)
  plan.commands.train.argv[0] = 'uv'
  assert.throws(() => verifiedTrainingRecipe(plan), /training_recipe_command_mismatch/)
})

test('KEV 拒绝失效或越权的环境变量，CLI 诊断不泄漏值', t => {
  const f = fixture(t)
  const privateValue = 'UNIT_ONLY_PRIVATE_VALUE'
  const invalid = [null, [], 'offline', { HF_HUB_OFFLINE: true }, { HF_HUB_OFFLINE: 'true' },
    { USE_HUB_KERNELS: privateValue }, { HF_HUB_CACHE: 'relative/cache' },
    { UV_PROJECT_ENVIRONMENT: '/venv\n' + privateValue }, { KEV_DTYPE: 'bf16' }, { KEV_BASE_REVISION: 'd'.repeat(40) },
    { KEV_MAX_STATE: '8192' }, { HOME: '/other-home' }, { PATH: '/other-bin' }, { UV_ENV_FILE: '/credentials' }]
  for (const env of invalid) {
    f.request.environment.env = env
    assert.throws(f.build, (error: Error) => !error.message.includes(privateValue), JSON.stringify(env))
  }
  for (const key of ['HF_TOKEN', 'OPENAI_API_KEY', 'SSH_PASSWORD', 'API_KEY', 'TOKEN']) {
    f.request.environment.env = { [key]: privateValue }
    saveJson(f.path, f.request)
    const output = join(f.root, 'blocked-' + key)
    const result = f.run('prepare', '--request', f.path, '--out', output)
    assert.equal(result.status, 2, key)
    assert.equal(existsSync(join(output, 'training-plan.json')), false, key)
    assert.ok(!(result.stdout + result.stderr).includes(privateValue), key)
    for (const file of readdirSync(output)) assert.ok(!readFileSync(join(output, file), 'utf8').includes(privateValue), file)
  }
  delete f.request.environment.env
  f.request.environment.password = privateValue
  assert.throws(f.build, /literal credentials/)
})

test('KEV 命令发放复核报告摘要、原生检查、文件和逐分区计数', t => {
  const f = fixture(t)
  f.request.environment.env = { UV_NO_SYNC: '1' }
  const { plan, planPath, report, reportPath, release } = commandRelease(f)
  saveJson(reportPath, { ...report, plan_sha256: 'd'.repeat(64) })
  assert.throws(release, /encoding_report_plan_mismatch/)
  saveJson(reportPath, { ...report, checks: {} })
  assert.throws(release, /encoding_native_checks_incomplete/)
  saveJson(reportPath, { ...report, checked_records: report.checked_records - 1 })
  assert.throws(release, /encoding_population_mismatch/)
  const wrongFile = structuredClone(report)
  wrongFile.files.train.sha256 = 'e'.repeat(64)
  saveJson(reportPath, wrongFile)
  assert.throws(release, /encoding_file_identity_mismatch: train/)
  const incompletePartition = structuredClone(report)
  incompletePartition.tokenstats.partitions.train.checked_records = 0
  saveJson(reportPath, incompletePartition)
  assert.throws(release, /encoding_partition_not_fully_checked: train/)
  saveJson(reportPath, report)
  assert.equal(release().status, 'encoding_ready_execution_not_started')
  plan.environment.env!.UV_NO_SYNC = '0'
  plan.commands.train.env.UV_NO_SYNC = '0'
  saveJson(planPath, plan)
  assert.throws(release, /encoding_report_plan_mismatch/)
  saveJson(planPath, f.build())
  assert.equal(release().status, 'encoding_ready_execution_not_started')
  writeFileSync(plan.dataset.files.train.path, '\n', { flag: 'a' })
  assert.throws(release, /dataset_changed_after_encoding: train/)
})

test('KEV FP32 命令发放兼容旧计划且拒绝错误配方和变更摘要', t => {
  const f = fixture(t)
  f.request.training.recipe = 'cuda-fp32-lora'
  f.request.environment.env = { HF_HUB_OFFLINE: '1', UV_NO_SYNC: '1', UV_PROJECT_ENVIRONMENT: join(f.root, 'venv') }
  const { plan, planPath, report, reportPath, release } = commandRelease(f)
  for (const training_recipe of [undefined, 'cuda-bf16-lora']) {
    saveJson(reportPath, { ...report, training_recipe })
    assert.throws(release, /encoding_training_recipe_mismatch/)
  }
  saveJson(reportPath, report)
  const result = release()
  assert.equal(result.training_recipe, 'cuda-fp32-lora')
  assert.deepEqual(result.command.env, f.request.environment.env)
  assert.match(result.remaining[0], /CUDA\/fp32\/VRAM\/budget/)
  Object.assign(plan.training, { dtype: 'fp32' })
  delete (plan.training as JsonRecord).recipe
  saveJson(planPath, plan)
  report.plan_sha256 = sha(readFileSync(planPath))
  saveJson(reportPath, { ...report, training_recipe: undefined })
  assert.equal(release().training_recipe, 'cuda-fp32-lora')
  saveJson(reportPath, { ...report, training_recipe: 'cuda-bf16-lora' })
  assert.throws(release, /encoding_training_recipe_mismatch/)
  const argv = plan.commands.train.argv
  argv[argv.indexOf('--dtype') + 1] = 'bf16'
  saveJson(planPath, plan)
  assert.throws(release, /encoding_report_plan_mismatch/)
})
