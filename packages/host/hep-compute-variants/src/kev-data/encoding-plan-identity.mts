import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, lstatSync, readdirSync, statSync } from 'node:fs'
import { isAbsolute, join } from 'node:path'
import { resolveWorkspaceLocation } from '@harness-engineering-platform/hep-context/paths'
import { readDatasetFile } from './dataset-stage.mts'
import { nativeJson, object, readJson, sha, type JsonRecord } from './native-input.mts'
import { trainingPartitions } from './training-plan-dataset.mts'
import { contextLimits, hex40, hex64, integerField, LegacyEncodingIdentityError, verifyCheckpointSource, verifyLegacyTrainingIdentity } from './training-plan-files.mts'
import { verifiedTrainingRecipe } from './training-plan-recipe.mts'

export class EncodingFailure extends Error {
  readonly failure: { code: string; detail: string; [key: string]: unknown }
  readonly exitCode: 1 | 2
  constructor(code: string, detail: string, malformed = false, extra: Record<string, unknown> = {}) {
    super(detail)
    this.failure = { code, detail, ...extra }
    this.exitCode = malformed ? 1 : 2
  }
}

export function requireEncoding(condition: unknown, code: string, detail: string, malformed = false, extra: Record<string, unknown> = {}): asserts condition {
  if (!condition) throw new EncodingFailure(code, detail, malformed, extra)
}

const planSchema = 'kev-training-plan/v1'
const nativeFiles = ['api.py', 'data.py', 'model.py', 'train.py']
const equal = (left: unknown, right: unknown) => nativeJson(left, true) === nativeJson(right, true)
const json = (bytes: Buffer) => readJson(bytes, { losslessIntegers: true }) as unknown

export function encodingReport() {
  const checks = ['metadata', 'native_imports', 'tokenizer', 'native_loader', 'native_materialize', 'strict_encoding', 'native_fits', 'target_mapping', 'choice_shuffle']
  return { schema_version: 'kev-encoding-report/v1', status: 'blocked', plan_sha256: null, kev_commit: null,
    training_recipe: null, checkpoint_source: null, base: null, base_revision: null, files: {}, checked_records: 0,
    failures: [], tokenstats: { limits: contextLimits, shuffle_seeds: Array.from({ length: 8 }, (_, index) => index), partitions: {} },
    checks: Object.fromEntries(checks.map(key => [key, 'not_run'])), not_verified: ['model_weights', 'checkpoint_publisher_authenticity',
      'GPU_hardware', 'training_loss', 'label_semantic_correctness', 'calibration', 'full_Harness_equivalence'], training: 'not_run' } as JsonRecord
}

function pathFor(value: unknown, field: string) {
  requireEncoding(typeof value === 'string' && isAbsolute(value) && !/[\r\n\0]/.test(value), 'invalid_plan_path', `${field} must be an absolute path`, true)
  return resolveWorkspaceLocation(value)
}

function git(root: string, args: string[], missing = false) {
  const result = spawnSync('git', ['-C', root, ...args], { timeout: 20_000, maxBuffer: 16 * 1024 * 1024,
    env: { ...process.env, GIT_OPTIONAL_LOCKS: '0' } })
  if (result.error) throw new EncodingFailure('kev_checkout_unavailable', 'Git checkout verification failed: ' + result.error.name)
  if (missing && result.status === 1) return ''
  requireEncoding(result.status === 0, 'kev_checkout_unavailable', 'A full local Kev Git checkout is required')
  return new TextDecoder('utf-8', { fatal: true }).decode(result.stdout)
}

function checkoutBlob(root: string, entry: string) {
  const match = /^(100644|100755) blob ([0-9a-f]{40})\t([^\0]+)$/s.exec(entry)
  requireEncoding(match, 'kev_runtime_incomplete', 'Pinned runtime must contain ordinary readable files')
  const [, , expected, filename] = match, path = join(root, filename), stat = lstatSync(path, { throwIfNoEntry: false })
  requireEncoding(stat && stat.isFile() && !stat.isSymbolicLink(), 'kev_runtime_incomplete', 'Pinned runtime must contain ordinary readable files')
  const bytes = readDatasetFile(path), actual = createHash('sha1').update('blob ' + bytes.length + '\0').update(bytes).digest('hex')
  requireEncoding(actual === expected, 'kev_runtime_content_changed', 'Runtime bytes differ from the pinned commit', false, { file: filename })
  return filename
}

export function verifyKevCheckout(root: string, expected: string) {
  requireEncoding(statSync(root, { throwIfNoEntry: false })?.isDirectory(), 'kev_checkout_unavailable', 'Kev checkout directory does not exist')
  const top = git(root, ['rev-parse', '--show-toplevel']).trim(), head = git(root, ['rev-parse', 'HEAD']).trim()
  requireEncoding(resolveWorkspaceLocation(top) === root, 'kev_checkout_root_mismatch', '--kev-root must name the checkout root')
  requireEncoding(head === expected, 'kev_commit_mismatch', 'Kev checkout HEAD differs from the prepared plan', false, { actual_head: head })
  const sparse = git(root, ['config', '--bool', 'core.sparseCheckout'], true).trim()
  requireEncoding(sparse !== 'true', 'kev_sparse_checkout', 'A complete runtime checkout is required')
  requireEncoding(!git(root, ['status', '--porcelain=v1', '-z', '--untracked-files=all', '--', 'kev/']), 'kev_runtime_dirty',
    'Tracked or untracked runtime files differ from the pinned checkout')
  const others = git(root, ['ls-files', '--others', '-z', '--', 'kev/']).split('\0')
    .filter(name => name && !name.split('/').includes('__pycache__') && !name.endsWith('.pyc'))
  requireEncoding(!others.length, 'kev_runtime_untracked', 'Untracked runtime files are not covered by the commit pin')
  const runtime = join(root, 'kev'), directory = lstatSync(runtime, { throwIfNoEntry: false })
  requireEncoding(!directory?.isSymbolicLink(), 'kev_runtime_symlink', 'Runtime code must be inside the pinned checkout')
  const tree = git(root, ['ls-tree', '-r', '-z', 'HEAD', '--', 'kev/']).split('\0').filter(Boolean)
  const tracked = new Set(tree.map(entry => checkoutBlob(root, entry)))
  for (const file of nativeFiles) requireEncoding(tracked.has('kev/' + file), 'kev_runtime_incomplete', 'Missing, untracked, or linked runtime module: ' + file)
  requireEncoding(!readdirSync(runtime, { recursive: true, withFileTypes: true }).some(entry => entry.isSymbolicLink()),
    'kev_runtime_symlink', 'Runtime symlinks cannot establish the identity of imported code')
}

function encodingPlan(path: string, report: JsonRecord) {
  let plan: unknown
  try {
    const bytes = readDatasetFile(path)
    report.plan_sha256 = sha(bytes)
    plan = json(bytes)
  } catch { throw new EncodingFailure('invalid_plan', 'Cannot read a strict JSON training plan', true) }
  requireEncoding(object(plan) && plan.schema_version === planSchema && plan.status === 'prepared', 'plan_not_prepared', 'Expected a prepared kev-training-plan/v1', true)
  try { report.training_recipe = verifiedTrainingRecipe(plan) }
  catch (error) { throw new EncodingFailure((error as Error).message, 'Training recipe, command dtype, and hardware requirements must agree', true) }
  return plan
}

function optionIsolation(owner: JsonRecord) {
  return typeof owner.option_isolation === 'boolean' || integerField(owner, 'option_isolation') && [0, 1].includes(owner.option_isolation)
}

function planSettings(plan: JsonRecord, report: JsonRecord) {
  const commit = plan.kev_commit, checkpoint = plan.checkpoint
  requireEncoding(typeof commit === 'string' && hex40.test(commit), 'invalid_kev_commit', 'kev_commit must be a full commit SHA', true)
  report.kev_commit = commit
  requireEncoding(object(checkpoint), 'invalid_checkpoint_contract', 'checkpoint must be an object', true)
  const { base, base_revision } = checkpoint
  requireEncoding(typeof base === 'string' && /^[A-Za-z0-9][A-Za-z0-9._-]*(\/[A-Za-z0-9][A-Za-z0-9._-]*)?$/.test(base),
    'invalid_tokenizer_base', 'checkpoint.base must identify a Hub repository, not a URL or local directory', true)
  requireEncoding(typeof base_revision === 'string' && hex40.test(base_revision), 'unpinned_tokenizer_revision',
    'checkpoint.base_revision must be a full commit SHA', true)
  requireEncoding(optionIsolation(checkpoint), 'invalid_option_isolation', 'checkpoint.option_isolation must be 0/1 or boolean', true)
  requireEncoding(equal(plan.context_limits, contextLimits), 'unsupported_context_limits', 'This check requires state/branch/packed limits 384/1024/2048', true)
  const augmentation = plan.augmentation
  requireEncoding(object(augmentation) && augmentation.choice_shuffle === true && ['p_none', 'p_none_distract', 'p_distract', 'p_none_pair']
    .every(key => augmentation[key] === 0), 'unsupported_augmentation', 'This preflight checks the explicit shuffle-only training recipe', true)
  Object.assign(report, { base, base_revision, option_isolation: Boolean(checkpoint.option_isolation) })
  requireEncoding(!existsSync(base), 'ambiguous_tokenizer_source', 'A local path shadows the pinned Hub tokenizer repository')
  return { checkpoint, commit }
}

function verifyEncodingCheckpoint(checkpoint: JsonRecord, report: JsonRecord) {
  const path = pathFor(checkpoint.metadata_path, 'checkpoint.metadata_path'), sha256 = checkpoint.metadata_sha256
  requireEncoding(typeof sha256 === 'string' && hex64.test(sha256), 'invalid_metadata_hash', 'checkpoint.metadata_sha256 must be a SHA-256 hash', true)
  let metadata: unknown
  try {
    const bytes = readDatasetFile(path)
    requireEncoding(sha(bytes) === sha256, 'checkpoint_metadata_changed', 'Checkpoint metadata no longer matches the prepared plan')
    metadata = json(bytes)
  } catch (error) {
    if (error instanceof EncodingFailure) throw error
    throw new EncodingFailure('checkpoint_metadata_unavailable', 'Checkpoint metadata cannot be read as strict JSON')
  }
  requireEncoding(object(metadata) && object(metadata.args), 'invalid_checkpoint_metadata', 'Checkpoint metadata must contain its original training args')
  const args = metadata.args, revision = metadata.base_revision || args.base_revision
  requireEncoding(args.base === checkpoint.base && revision === checkpoint.base_revision && (!args.base_revision || args.base_revision === revision)
    && optionIsolation(args) && Boolean(args.option_isolation) === Boolean(checkpoint.option_isolation), 'checkpoint_metadata_conflict',
  'Base, revision, or option isolation differs from checkpoint metadata')
  const dtype = Object.hasOwn(args, 'weights_dtype') ? args.weights_dtype : 'fp32'
  requireEncoding(['fp32', 'bf16'].includes(dtype) && dtype === checkpoint.weights_dtype, 'checkpoint_metadata_conflict', 'Backbone weights dtype differs from checkpoint metadata')
  try { report.checkpoint_source = verifyCheckpointSource(checkpoint) }
  catch (error) { throw new EncodingFailure((error as Error).message, 'Pinned checkpoint source or local snapshot bytes no longer match the plan') }
  report.checkpoint_metadata = { path, sha256 }
}

function partitionIdentity(item: unknown, partition: string, paths: Set<string>, report: JsonRecord) {
  const extra = { partition }
  requireEncoding(object(item), 'invalid_file_contract', 'Dataset file contract must be an object', true, extra)
  const path = pathFor(item.path, `dataset.files.${partition}.path`)
  requireEncoding(!paths.has(path), 'shared_partition_path', 'Partitions must have separate physical files', false, extra)
  paths.add(path)
  requireEncoding(typeof item.sha256 === 'string' && hex64.test(item.sha256) && integerField(item, 'records') && item.records > 0,
    'invalid_file_contract', 'Every file needs a SHA-256 hash and positive record count', true, extra)
  let data: Buffer
  try { data = readDatasetFile(path) }
  catch { throw new EncodingFailure('dataset_file_unavailable', 'Cannot read dataset file', false, extra) }
  const sha256 = sha(data)
  report.files[partition] = { path, sha256, records: item.records }
  requireEncoding(sha256 === item.sha256, 'dataset_file_changed', 'Dataset hash differs from the prepared plan', false, extra)
  let count: number
  try {
    const rows = new TextDecoder('utf-8', { fatal: true }).decode(data).split(/\r\n|[\n\r\v\f\u001c-\u001e\u0085\u2028\u2029]/u).filter(line => line.trim())
    for (const line of rows) readJson(line, { losslessIntegers: true })
    count = rows.length
  } catch { throw new EncodingFailure('invalid_dataset_json', 'Dataset is not strict JSONL', false, extra) }
  requireEncoding(count === item.records, 'dataset_count_mismatch', 'Physical record count differs from the prepared plan', false, extra)
}

function verifyEncodingDataset(dataset: unknown, report: JsonRecord) {
  requireEncoding(object(dataset) && object(dataset.files) && Object.keys(dataset.files).length === trainingPartitions.length &&
    trainingPartitions.every(name => Object.hasOwn(dataset.files, name)), 'invalid_dataset_files',
  'dataset.files must contain train, development, calibration, and test', true)
  const paths = new Set<string>()
  for (const name of trainingPartitions) partitionIdentity(dataset.files[name], name, paths, report)
  if (dataset.kind !== 'legacy-native') return
  try { report.legacy_review_identity = verifyLegacyTrainingIdentity(dataset) }
  catch (error) {
    if (!(error instanceof LegacyEncodingIdentityError)) throw error
    throw new EncodingFailure(error.code, error.detail, error.code === 'invalid_legacy_audit_identity',
      error.snapshot ? { snapshot: error.snapshot } : {})
  }
}

export function verifyEncodingMetadata(planPath: string, kevRoot: string, report: JsonRecord) {
  const plan = encodingPlan(planPath, report), { checkpoint, commit } = planSettings(plan, report)
  if (object(plan.environment) && plan.environment.kev_root != null) {
    requireEncoding(pathFor(plan.environment.kev_root, 'environment.kev_root') === kevRoot, 'kev_root_mismatch', '--kev-root differs from the prepared execution environment')
  }
  verifyKevCheckout(kevRoot, commit)
  verifyEncodingCheckpoint(checkpoint, report)
  verifyEncodingDataset(plan.dataset, report)
  report.checks.metadata = 'passed'
  return plan
}
