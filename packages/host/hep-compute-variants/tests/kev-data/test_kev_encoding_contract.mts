import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test, { type TestContext } from 'node:test'
import { saveJson, saveJsonl } from '../../src/kev-data/dataset-stage.mts'
import { type JsonRecord } from '../../src/kev-data/native-input.mts'
import { trainingPartitions } from '../../src/kev-data/training-plan-dataset.mts'
import { contextLimits, fileDigest } from '../../src/kev-data/training-plan-files.mts'
import { trainingArgv } from '../../src/kev-data/training-plan-recipe.mts'
import { makeSyntheticSnapshot } from './synthetic-snapshot.mts'

const cli = new URL('../../contracts/check-encoding.ts', import.meta.url).pathname
const home = process.env.HARNESS_MANAGER_DSH_HOME || new URL('../../../../../../platform-manager-dsh-home/', import.meta.url).pathname
const interpreter = process.env.HEP_PYTHON || '/usr/bin/python3'
const baseRevision = 'b'.repeat(40)
const readJson = (path: string) => JSON.parse(readFileSync(path, 'utf8')) as JsonRecord

function createCheckout(root: string) {
  const checkout = join(root, 'synthetic-checkout')
  mkdirSync(join(checkout, 'kev'), { recursive: true })
  const env = { ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' }
  const git = (...args: string[]) => {
    const result = spawnSync('git', args, { cwd: checkout, env, encoding: 'utf8', timeout: 10_000 })
    assert.equal(result.status, 0, result.stderr || String(result.error))
    return result.stdout.trim()
  }
  const commit = () => {
    git('add', 'kev')
    git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '--no-gpg-sign', '-qm', 'Fixture')
    return git('rev-parse', 'HEAD')
  }
  git('init', '--object-format=sha1', '-q')
  for (const module of ['api', 'data', 'model', 'train']) writeFileSync(join(checkout, 'kev', module + '.py'), '')
  return { checkout, env, git, commit, head: commit() }
}

function createPlan(root: string, checkout: string, head: string, metadata: string) {
  saveJson(metadata, { base_revision: baseRevision, args: {
    base: 'synthetic/base', base_revision: baseRevision, option_isolation: 0, weights_dtype: 'fp32',
  } })
  const files = Object.fromEntries(trainingPartitions.map(partition => {
    const path = join(root, partition + '.jsonl')
    saveJsonl(path, [{ state: `Synthetic ${partition}`, questions: { route: {
      type: 'choice', instructions: 'Choose a synthetic route', criteria: { read: 'Read', search: 'Search' }, label: 'read',
    } } }])
    return [partition, { path, sha256: fileDigest(path), records: 1 }]
  }))
  return {
    schema_version: 'kev-training-plan/v1', status: 'prepared', kev_commit: head,
    checkpoint: { base: 'synthetic/base', base_revision: baseRevision, option_isolation: 0, weights_dtype: 'fp32',
      init_from: 'synthetic/checkpoint@' + 'c'.repeat(40), lora: 16, head_dim: 256, lora_targets: 'all', special_embeddings: 0,
      metadata_path: metadata, metadata_sha256: fileDigest(metadata) },
    dataset: { files }, environment: { kev_root: checkout, run_root: join(root, 'job') },
    training: { recipe: 'cuda-bf16-lora', epochs: 1, lr: 2e-5, batch: 1, accum: 8, seed: 0 },
    commands: { train: { requires: ['CUDA/bf16/VRAM-checked'], argv: [] } },
    context_limits: { ...contextLimits },
    augmentation: { choice_shuffle: true, p_none: 0, p_none_distract: 0, p_distract: 0, p_none_pair: 0 },
  }
}

function fixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'zz-test-kev-encoding-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const { checkout, env, git, commit, head } = createCheckout(root)
  const metadata = join(root, 'checkpoint-config.json'), planPath = join(root, 'training-plan.json')
  const out = join(root, 'encoding-report.json'), sidecar = join(root, 'encoding-report.md')
  const nativeCalled = join(root, 'native-called'), python = join(root, 'python'), modules = join(root, 'native-fixtures')
  writeFileSync(python, '#!/bin/sh\n: > "$KEV_TEST_NATIVE_CALLED"\nexec "$KEV_TEST_PYTHON" -S "$@"\n', { mode: 0o700 })
  const plan: JsonRecord = createPlan(root, checkout, head, metadata)
  const rebuildCommand = () => {
    plan.commands.train.argv = trainingArgv(plan.checkpoint, plan.dataset, plan.training, plan.environment.run_root)
  }
  const run = (change = '') => {
    saveJson(planPath, plan)
    return spawnSync(process.execPath, [cli, '--plan', planPath, '--kev-root', checkout, '--out', out, '--json'], {
      cwd: root, encoding: 'utf8', timeout: 20_000,
      env: { ...env, HARNESS_MANAGER_DSH_HOME: home, VIRTUAL_ENV: '', HEP_PYTHON: python, PYTHONPATH: modules,
        KEV_TEST_PYTHON: interpreter, KEV_TEST_NATIVE_CALLED: nativeCalled, KEV_TEST_CHANGED_FILE: change },
    })
  }
  const invoke = (exitCode: number, change?: string) => {
    const result = run(change)
    assert.equal(result.status, exitCode, result.stdout + result.stderr + (result.error?.message ?? ''))
    return readJson(out)
  }
  const blocked = (code: string, exitCode = 2) => {
    const report = invoke(exitCode)
    assert.equal(report.status, 'blocked')
    assert.equal(report.checked_records, 0)
    assert.equal(report.failures[0].code, code)
    assert.equal(report.checks.native_imports, 'not_run')
    assert.equal(existsSync(nativeCalled), false)
    return report
  }
  rebuildCommand()
  return { root, checkout, metadata, plan, planPath, rebuildCommand, git, commit, out, sidecar, nativeCalled, modules, run, invoke, blocked }
}

type EncodingFixture = ReturnType<typeof fixture>

function updateMetadata(f: EncodingFixture, change: (args: JsonRecord) => void) {
  const metadata = readJson(f.metadata)
  change(metadata.args)
  saveJson(f.metadata, metadata)
  f.plan.checkpoint.metadata_sha256 = fileDigest(f.metadata)
}

function selectFp32(f: EncodingFixture) {
  f.plan.training.recipe = 'cuda-fp32-lora'
  f.plan.commands.train.requires = ['CUDA/fp32/VRAM-checked']
  f.rebuildCommand()
}

function useLocalCheckpoint(f: EncodingFixture) {
  const snapshot = makeSyntheticSnapshot(f.root, f.metadata, f.plan.checkpoint.init_from)
  f.plan.checkpoint.local_snapshot = snapshot
  f.rebuildCommand()
  return snapshot.path
}

function useLegacyDataset(f: EncodingFixture) {
  const audit: JsonRecord = { kind: 'recomputed_legacy_native_audit', ok: true }
  for (const name of ['source', 'reviews']) {
    const path = join(f.root, name + '.jsonl')
    saveJsonl(path, [{ synthetic_snapshot: name }])
    audit[name + '_sha256'] = fileDigest(path)
  }
  const manifest = join(f.root, 'split-manifest.json')
  saveJson(manifest, { synthetic_fixture: true })
  Object.assign(f.plan.dataset, { kind: 'legacy-native', directory: f.root, audit, manifest: { path: manifest, sha256: fileDigest(manifest) } })
}

function installSyntheticNativeModules(f: EncodingFixture) {
  mkdirSync(f.modules)
  for (const module of ['torch', 'datasets', 'pydantic']) writeFileSync(join(f.modules, module + '.py'), '')
  writeFileSync(join(f.modules, 'transformers.py'), `
import os
from pathlib import Path
from types import SimpleNamespace
class AutoTokenizer:
    unk_token_id = 0
    @classmethod
    def from_pretrained(cls, base, *, revision, local_files_only, trust_remote_code):
        assert (base, revision, local_files_only, trust_remote_code) == ('synthetic/base', 'b' * 40, True, False)
        if os.environ['KEV_TEST_CHANGED_FILE']:
            path = Path(os.environ['KEV_TEST_CHANGED_FILE'])
            raw = path.read_bytes()
            path.write_bytes(raw[:-1] + b'!')
        return cls()
    def convert_tokens_to_ids(self, token):
        return int(token)
    def __call__(self, token, *, add_special_tokens):
        assert not add_special_tokens
        return SimpleNamespace(input_ids=[int(token)])
`)
  writeFileSync(join(f.checkout, 'kev', 'data.py'), `
from copy import deepcopy
import json
def load_records(path):
    return [json.loads(line) for line in path.read_text().splitlines()]
def materialize(value):
    criteria = value['questions']['route']['criteria']
    keys = list(criteria)
    return {'questions': [dict(qid='route', qtype='choice', keys=keys, options=list(criteria.values()), label=keys.index('read'))]}
def augment(value, random, **kwargs):
    assert kwargs == dict(p_none=0, p_none_distract=0, p_distract=0)
    result = deepcopy(value)
    choices = list(result['questions']['route']['criteria'].items())
    random.shuffle(choices)
    result['questions']['route']['criteria'] = dict(choices)
    return result
`)
  writeFileSync(join(f.checkout, 'kev', 'model.py'), `
MAX_STATE, MAX_BRANCH, MAX_PACKED = 384, 1024, 2048
SPECIAL = ['1', '2', '3', '4', '5']
def encode(tokenizer, row, *, strict, max_state, max_branch, option_isolation):
    assert (strict, max_state, max_branch, option_isolation) == (True, 384, 1024, False)
    return dict(ids=[1, 2, 3], labels=[q['label'] for q in row['questions']], state_tokens=1, seg=[0, 1, 1], option_isolation=False)
def fits(row, tokenizer, **limits):
    return limits == dict(max_state=384, max_branch=1024, max_packed=2048)
`)
  f.plan.kev_commit = f.commit()
}

test('从独立工作目录读取编码检查帮助', () => {
  const result = spawnSync(process.execPath, [cli, '--help'], { cwd: tmpdir(), encoding: 'utf8',
    env: { ...process.env, HARNESS_PROGRAM_ROOT: '', HARNESS_MANAGER_DSH_HOME: '' } })
  assert.equal(result.status, 0, result.stderr)
  assert.match(result.stdout, /check-encoding\.ts/)
})

test('KEV 提交变化时拒绝进入原生编码', t => {
  const f = fixture(t)
  f.plan.kev_commit = 'c'.repeat(40)
  assert.equal(f.blocked('kev_commit_mismatch').failures[0].actual_head, f.git('rev-parse', 'HEAD'))
})

test('记录 FP32 配方而不声称核验过 GPU 或执行过训练', t => {
  const f = fixture(t)
  selectFp32(f)
  const report = f.invoke(2)
  assert.equal(report.checks.metadata, 'passed')
  assert.equal(report.training_recipe, 'cuda-fp32-lora')
  assert.ok(report.not_verified.includes('GPU_hardware'))
  assert.equal(report.training, 'not_run')
})

test('FP32 接受未声明权重精度的旧检查点并采用默认值', t => {
  const f = fixture(t)
  updateMetadata(f, args => {
    delete args.weights_dtype
    args.dtype = 'bf16'
  })
  selectFp32(f)
  const report = f.invoke(2)
  assert.equal(report.checks.metadata, 'passed')
  assert.equal(report.training_recipe, 'cuda-fp32-lora')
  assert.equal(report.checked_records, 0)
  assert.equal(report.training, 'not_run')
})

for (const dtype of [null, 'fp16']) {
  test(`BF16 拒绝显式权重精度 ${dtype}`, t => {
    const f = fixture(t)
    updateMetadata(f, args => Object.assign(args, { dtype: 'bf16', weights_dtype: dtype }))
    f.blocked('checkpoint_metadata_conflict')
  })
}

test('配方与命令精度不一致时拒绝进入原生编码', t => {
  const f = fixture(t)
  f.plan.training.recipe = 'cuda-fp32-lora'
  f.blocked('training_recipe_command_mismatch', 1)
})

test('追加命令参数覆盖约定精度时拒绝进入原生编码', t => {
  const f = fixture(t)
  selectFp32(f)
  f.plan.commands.train.argv.push('--dtype=bf16')
  f.blocked('training_recipe_command_mismatch', 1)
})

test('报告记录四个检查点快照文件的身份与执行路径', t => {
  const f = fixture(t), path = useLocalCheckpoint(f)
  const report = f.invoke(2)
  assert.equal(report.checks.metadata, 'passed')
  assert.equal(report.checkpoint_source.init_from, f.plan.checkpoint.init_from)
  assert.equal(report.checkpoint_source.execution_init_from, path)
  assert.equal(report.checkpoint_source.verified_files, 4)
  assert.equal(report.training, 'not_run')
  assert.ok(report.not_verified.includes('model_weights'))
})

test('检查点快照同长度字节漂移在原生编码前被拒绝', t => {
  const f = fixture(t), file = join(useLocalCheckpoint(f), 'head.pt')
  const raw = readFileSync(file)
  raw[raw.length - 1] = 0x21
  writeFileSync(file, raw)
  f.blocked('local_snapshot_file_hash_mismatch: head.pt')
})

test('检查点快照在原生编码期间漂移时终态保持阻断', t => {
  const f = fixture(t), file = join(useLocalCheckpoint(f), 'adapter_model.safetensors')
  installSyntheticNativeModules(f)
  const report = f.invoke(2, file)
  assert.equal(report.status, 'blocked')
  assert.equal(report.failures[0].code, 'local_snapshot_file_hash_mismatch: adapter_model.safetensors')
  assert.equal(report.checked_records, 4)
  assert.notEqual(report.checks.final_identity_recheck, 'passed')
})

test('FP32 配方拒绝用 BF16 权重精度执行命令', t => {
  const f = fixture(t)
  selectFp32(f)
  const argv = f.plan.commands.train.argv
  argv[argv.indexOf('--weights_dtype') + 1] = 'bf16'
  f.blocked('training_recipe_command_mismatch', 1)
})

test('FP32 配方核对原始检查点元数据声明的权重精度', t => {
  const f = fixture(t)
  selectFp32(f)
  updateMetadata(f, args => { args.weights_dtype = 'bf16' })
  f.blocked('checkpoint_metadata_conflict')
})

test('配方与硬件要求不匹配时拒绝进入原生编码', t => {
  const f = fixture(t)
  f.plan.commands.train.requires = ['CUDA/fp32/VRAM-checked']
  f.blocked('training_recipe_requirement_mismatch', 1)
})

test('拒绝未支持的训练配方', t => {
  const f = fixture(t)
  f.plan.training.recipe = 'cuda-fp16-lora'
  f.blocked('unsupported_training_recipe', 1)
})

test('兼容未显式命名的旧 BF16 配方', t => {
  const f = fixture(t)
  delete f.plan.training.recipe
  const report = f.invoke(2)
  assert.equal(report.checks.metadata, 'passed')
  assert.equal(report.training_recipe, 'cuda-bf16-lora')
})

test('编码失败生成可读说明并保留已有训练准备说明', t => {
  const f = fixture(t), previous = join(f.root, 'report.md')
  writeFileSync(previous, '已经保存的训练准备说明。')
  f.plan.kev_commit = 'c'.repeat(40)
  f.blocked('kev_commit_mismatch')
  const readable = readFileSync(f.sidecar, 'utf8')
  assert.match(readable, /当前不能继续/)
  assert.match(readable, /当前不能继续训练/)
  assert.match(readable, /kev_commit_mismatch/)
  assert.equal(readFileSync(previous, 'utf8'), '已经保存的训练准备说明。')
})

test('已有可读编码报告阻止新建 JSON 结果与启动原生测量', t => {
  const f = fixture(t), original = '以前的编码检查。'
  writeFileSync(f.sidecar, original)
  assert.equal(f.run().status, 1)
  assert.equal(readFileSync(f.sidecar, 'utf8'), original)
  assert.equal(existsSync(f.out), false)
  assert.equal(existsSync(f.nativeCalled), false)
})

test('数据文件摘要变化后报告实际分区', t => {
  const f = fixture(t)
  appendFileSync(f.plan.dataset.files.test.path, '\n')
  assert.equal(f.blocked('dataset_file_changed').failures[0].partition, 'test')
})

test('检查点元数据字节变化时拒绝进入原生编码', t => {
  const f = fixture(t)
  appendFileSync(f.metadata, '\n')
  f.blocked('checkpoint_metadata_changed')
})

test('旧数据的复核快照变化时拒绝进入原生编码', t => {
  const f = fixture(t)
  useLegacyDataset(f)
  saveJson(join(f.root, 'reviews.jsonl'), { synthetic_changed_review: true })
  assert.equal(f.blocked('legacy_snapshot_changed').failures[0].snapshot, 'reviews')
})

test('旧数据的来源快照在原生编码期间漂移时终态保持阻断', t => {
  const f = fixture(t)
  useLegacyDataset(f)
  installSyntheticNativeModules(f)
  const report = f.invoke(2, join(f.root, 'source.jsonl'))
  assert.equal(report.status, 'blocked')
  assert.equal(report.failures[0].code, 'legacy_snapshot_changed')
  assert.equal(report.failures[0].snapshot, 'source')
  assert.equal(report.checked_records, 4)
  assert.notEqual(report.checks.final_identity_recheck, 'passed')
})

test('真实 Git 状态中有 KEV 运行文件改动时拒绝编码', t => {
  const f = fixture(t)
  writeFileSync(join(f.checkout, 'kev', 'model.py'), 'changed = True\n')
  f.blocked('kev_runtime_dirty')
})

test('即使 Git 忽略未跟踪的 KEV 文件也拒绝编码', t => {
  const f = fixture(t)
  appendFileSync(join(f.checkout, '.git', 'info', 'exclude'), '\n/kev/ignored-extra.py\n')
  writeFileSync(join(f.checkout, 'kev', 'ignored-extra.py'), '')
  assert.equal(f.git('status', '--porcelain', '--', 'kev/'), '')
  f.blocked('kev_runtime_untracked')
})

test('索引标记隐藏工作树变化时仍核对实际运行文件字节', t => {
  const f = fixture(t)
  f.git('update-index', '--assume-unchanged', 'kev/model.py')
  writeFileSync(join(f.checkout, 'kev', 'model.py'), 'changed = True\n')
  assert.equal(f.git('status', '--porcelain', '--', 'kev/'), '')
  assert.equal(f.blocked('kev_runtime_content_changed').failures[0].file, 'kev/model.py')
})

test('拒绝不符合原生合同的上下文限制', t => {
  const f = fixture(t)
  f.plan.context_limits.max_state = 999
  f.blocked('unsupported_context_limits', 1)
})

test('编码入口拒绝尚未准备的训练方案', t => {
  const f = fixture(t)
  f.plan.status = 'draft'
  f.blocked('plan_not_prepared', 1)
})

test('实测数据记录数量与训练方案声明相符后才进入原生编码', t => {
  const f = fixture(t)
  f.plan.dataset.files.train.records = 2
  f.blocked('dataset_count_mismatch')
})

test('缺少原生依赖时报告当前阶段和未验证项', t => {
  const f = fixture(t), report = f.invoke(2)
  assert.equal(report.status, 'blocked')
  assert.equal(report.failures[0].code, 'missing_dependencies')
  assert.equal(report.checks.metadata, 'passed')
  assert.equal(report.checks.tokenizer, 'not_run')
  assert.equal(report.checked_records, 0)
  assert.equal(report.plan_sha256, fileDigest(f.planPath))
  assert.deepEqual(new Set(Object.keys(report.files)), new Set(trainingPartitions))
  assert.ok(report.not_verified.includes('model_weights'))
  assert.equal(report.training, 'not_run')
  assert.equal(report.tokenizer_download_allowed, false)
  assert.ok(existsSync(f.nativeCalled))
})

test('正式编码命令经原生适配器汇总合成依赖的测量', t => {
  const f = fixture(t)
  installSyntheticNativeModules(f)
  const report = f.invoke(0)
  assert.equal(report.status, 'ready')
  assert.equal(report.checks.final_identity_recheck, 'passed')
  assert.equal(report.checked_records, 4)
  assert.deepEqual(report.failures, [])
  assert.deepEqual(report.tokenizer_special_tokens, { 1: 1, 2: 2, 3: 3, 4: 4, 5: 5 })
  for (const partition of trainingPartitions) {
    const stats = report.tokenstats.partitions[partition]
    assert.equal(stats.checked_records, 1)
    assert.equal(stats.encoded_variants, 9)
    assert.deepEqual(stats.branch_tokens_including_state, { count: 9, min: 3, p50: 3, p95: 3, max: 3 })
  }
})

test('既有 JSON 编码报告从真实入口保留原始字节', t => {
  const f = fixture(t), original = Buffer.from('{"sentinel":"previous evidence"}\n')
  writeFileSync(f.out, original)
  assert.equal(f.run().status, 1)
  assert.deepEqual(readFileSync(f.out), original)
  assert.equal(existsSync(f.nativeCalled), false)
})
