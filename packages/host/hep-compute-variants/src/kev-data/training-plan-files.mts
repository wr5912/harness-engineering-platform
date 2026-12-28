import { createHash } from 'node:crypto'
import { closeSync, openSync, readSync, statSync } from 'node:fs'
import { isAbsolute, join } from 'node:path'
import { resolveWorkspaceLocation } from '@harness-engineering-platform/hep-context/paths'
import { readDatasetFile } from './dataset-stage.mts'
import { KEV_COMMIT, nativeJson, object, readJson, sha, type JsonRecord } from './native-input.mts'

export const hex40 = /^[0-9a-f]{40}$/
export const hex64 = /^[0-9a-f]{64}$/
export const contextLimits = { max_state: 384, max_branch: 1024, max_packed: 2048 }
export const fileDigest = (file: string) => sha(readDatasetFile(file))
export const trainingJson = (file: string): JsonRecord => readJson(readDatasetFile(file), { losslessIntegers: true })

export function requireTraining(value: unknown, message: string): asserts value {
  if (!value) throw new Error(message)
}

export function trainingText(value: unknown, name: string): string {
  requireTraining(typeof value === 'string' && value.trim(), name + ' is required')
  requireTraining(!/[\n\r\0]/.test(value), name + ' contains a control character')
  return value
}

export function trainingPath(value: unknown, name: string): string {
  requireTraining(typeof value === 'string' && isAbsolute(value), name + ' must be an absolute path')
  requireTraining(!/[\n\r\0]/.test(value), name + ' contains a control character')
  return resolveWorkspaceLocation(value)
}

export function integerField(owner: JsonRecord, key: string) {
  return (typeof owner[key] === 'number' || typeof owner[key] === 'bigint') && /^-?\d+$/.test(nativeJson(owner[key], false, owner, key))
}

export function verifyTrainingVendor(managerHome: string) {
  const root = join(trainingPath(managerHome, 'HARNESS_MANAGER_DSH_HOME'), 'skills', 'kev-training', 'references', '.upstream', 'kev-finetune')
  const manifestFile = join(root, 'UPSTREAM.json'), manifest = trainingJson(manifestFile)
  requireTraining(manifest.upstream?.commit === KEV_COMMIT, 'unexpected_vendor_revision: kev-finetune')
  for (const item of manifest.upstream_files) {
    requireTraining(safeRelative(item.path) && fileDigest(join(root, item.path)) === item.sha256, 'vendor_file_changed: kev-finetune/' + item.path)
  }
  return { 'kev-finetune': { commit: KEV_COMMIT, manifest_sha256: fileDigest(manifestFile) } }
}

function safeRelative(name: unknown): name is string {
  return typeof name === 'string' && !/[\\\r\n\0]/.test(name) && name.split('/').every(part => part && part !== '.' && part !== '..')
}

function checkpointBit(args: JsonRecord, key: string) {
  const value = args[key]
  const valid = typeof value === 'boolean' || integerField(args, key) && [0, 1].includes(value)
  requireTraining(valid, key + ' missing from checkpoint metadata')
  return Number(value)
}

function localSnapshot(value: unknown) {
  requireTraining(object(value) && Object.keys(value).length === 3
    && ['path', 'repository_metadata_path', 'repository_metadata_sha256'].every(key => Object.hasOwn(value, key)), 'invalid_local_snapshot_binding')
  requireTraining(typeof value.repository_metadata_sha256 === 'string' && hex64.test(value.repository_metadata_sha256), 'invalid_local_snapshot_metadata_hash')
  return { path: trainingPath(value.path, 'checkpoint.local_snapshot.path'),
    repository_metadata_path: trainingPath(value.repository_metadata_path, 'checkpoint.local_snapshot.repository_metadata_path'),
    repository_metadata_sha256: value.repository_metadata_sha256 }
}

export const executionInitFrom = (checkpoint: JsonRecord): string => checkpoint.local_snapshot?.path ?? checkpoint.init_from

function snapshotFileHash(path: string, size: number, lfs: boolean) {
  const hash = createHash(lfs ? 'sha256' : 'sha1'), fd = openSync(path, 'r')
  if (!lfs) hash.update('blob ' + size + '\0')
  try {
    const buffer = Buffer.allocUnsafe(1024 * 1024)
    let count = readSync(fd, buffer)
    while (count > 0) { hash.update(buffer.subarray(0, count)); count = readSync(fd, buffer) }
    return hash.digest('hex')
  } finally { closeSync(fd) }
}

function snapshotFiles(root: string, value: unknown) {
  requireTraining(Array.isArray(value) && value.length, 'local_snapshot_repository_files_missing')
  const names = new Set<string>()
  for (const item of value) {
    requireTraining(object(item) && safeRelative(item.rfilename) && !names.has(item.rfilename), 'invalid_local_snapshot_repository_file')
    const name = item.rfilename, path = join(root, name), info = statSync(path, { throwIfNoEntry: false })
    names.add(name)
    requireTraining(info && info.isFile(), 'local_snapshot_file_missing: ' + name)
    requireTraining(integerField(item, 'size') && item.size === info.size, 'local_snapshot_file_size_mismatch: ' + name)
    const lfs = object(item.lfs), expected = lfs ? item.lfs.sha256 : item.blobId
    requireTraining(typeof expected === 'string' && (lfs ? hex64 : hex40).test(expected), 'invalid_local_snapshot_file_hash: ' + name)
    requireTraining(snapshotFileHash(path, info.size, lfs) === expected, 'local_snapshot_file_hash_mismatch: ' + name)
  }
  requireTraining(['adapter_model.safetensors', 'head.pt', 'adapter_config.json', 'training_config.json'].every(name => names.has(name)),
    'local_snapshot_checkpoint_incomplete')
  return names.size
}

export function verifyCheckpointSource(checkpoint: JsonRecord) {
  const identity = { init_from: checkpoint.init_from, execution_init_from: executionInitFrom(checkpoint) }
  if (checkpoint.local_snapshot == null) return identity
  const local = localSnapshot(checkpoint.local_snapshot), metadataPath = local.repository_metadata_path
  requireTraining(nativeJson(local, true) === nativeJson(checkpoint.local_snapshot, true), 'local_snapshot_path_changed')
  requireTraining(statSync(local.path, { throwIfNoEntry: false })?.isDirectory(), 'local_snapshot_directory_unavailable')
  try {
    requireTraining(fileDigest(metadataPath) === local.repository_metadata_sha256, 'local_snapshot_repository_metadata_changed')
    const metadata = trainingJson(metadataPath), [repository, revision] = identity.init_from.split('@')
    requireTraining(hex40.test(revision) && object(metadata) && metadata.id === repository && metadata.sha === revision, 'local_snapshot_source_identity_mismatch')
    const verified_files = snapshotFiles(local.path, metadata.siblings)
    requireTraining(fileDigest(join(local.path, 'training_config.json')) === checkpoint.metadata_sha256
      && fileDigest(checkpoint.metadata_path) === checkpoint.metadata_sha256, 'local_snapshot_training_config_mismatch')
    requireTraining(fileDigest(metadataPath) === local.repository_metadata_sha256, 'local_snapshot_repository_metadata_changed')
    return { ...identity, local_snapshot: local, verified_files }
  } catch (error) {
    if (typeof (error as NodeJS.ErrnoException).errno === 'number') throw new Error('local_snapshot_files_unavailable')
    throw error
  }
}

export function checkpointContract(request: JsonRecord) {
  const init = trainingText(request.init_from, 'checkpoint.init_from')
  requireTraining(/^[A-Za-z0-9][A-Za-z0-9._-]*\/[A-Za-z0-9][A-Za-z0-9._-]*@[0-9a-f]{40}$/.test(init), 'checkpoint_requires_owner_repo_and_exact_hub_revision')
  const metadata_path = trainingPath(request.training_config_path, 'checkpoint.training_config_path'), metadata_sha256 = request.training_config_sha256
  requireTraining(typeof metadata_sha256 === 'string' && hex64.test(metadata_sha256)
    && fileDigest(metadata_path) === metadata_sha256, 'checkpoint_training_config_hash_mismatch')
  const config = trainingJson(metadata_path), args = config.args ?? {}
  const fullFt = Object.hasOwn(args, 'full_ft') ? args.full_ft : 0
  requireTraining(fullFt === false || fullFt === 0 && (!Object.hasOwn(args, 'full_ft') || integerField(args, 'full_ft')),
    'full_weight_checkpoint_not_supported_by_lora_recipe')
  const revision = config.base_revision || args.base_revision
  requireTraining(typeof revision === 'string' && hex40.test(revision), 'base_revision_must_be_pinned')
  requireTraining(!args.base_revision || args.base_revision === revision, 'base_revision_conflict')
  for (const key of ['lora', 'head_dim']) requireTraining(integerField(args, key) && args[key] > 0, key + ' requires positive checkpoint metadata (LoRA recipe only)')
  const option_isolation = checkpointBit(args, 'option_isolation'), special_embeddings = checkpointBit(args, 'special_embeddings')
  requireTraining(['all', 'dense', 'attn', 'qv'].includes(args.lora_targets), 'invalid_checkpoint_lora_targets')
  const weights_dtype = Object.hasOwn(args, 'weights_dtype') ? args.weights_dtype : 'fp32'
  requireTraining(['fp32', 'bf16'].includes(weights_dtype), 'invalid_checkpoint_weights_dtype')
  const checkpoint: JsonRecord = { init_from: init, base: trainingText(args.base, 'checkpoint base'), base_revision: revision,
    metadata_path, metadata_sha256, lora: args.lora, head_dim: args.head_dim, option_isolation, special_embeddings,
    lora_targets: args.lora_targets, weights_dtype }
  if (request.local_snapshot != null) {
    checkpoint.local_snapshot = localSnapshot(request.local_snapshot)
    verifyCheckpointSource(checkpoint)
  }
  checkpoint.metadata_identity = 'caller must obtain this file from the pinned init checkpoint; hash checks integrity, not publisher authenticity'
  return checkpoint
}

export class LegacyEncodingIdentityError extends Error {
  readonly code: string
  readonly detail: string
  readonly snapshot?: string

  constructor(code: string, detail: string, snapshot?: string) {
    super(code + ': ' + detail)
    this.code = code
    this.detail = detail
    this.snapshot = snapshot
  }
}

function legacySnapshotIdentity(root: string, name: string, expected: unknown, manifest: JsonRecord) {
  const path = name === 'manifest' ? trainingPath(manifest.path, 'dataset.manifest.path') : join(root, name + '.jsonl')
  if (name !== 'manifest' && !(typeof expected === 'string' && hex64.test(expected))) {
    throw new LegacyEncodingIdentityError('invalid_legacy_audit_identity', 'Legacy source and review snapshots need SHA-256 identities')
  }
  let actual: string
  try { actual = fileDigest(path) }
  catch { throw new LegacyEncodingIdentityError('legacy_snapshot_unavailable', `Cannot read the audited legacy ${name === 'manifest' ? 'manifest' : 'snapshot'}`, name) }
  if (actual !== expected) throw new LegacyEncodingIdentityError('legacy_snapshot_changed', name === 'manifest'
    ? 'Legacy split manifest changed after preparation' : 'Legacy source or review snapshot changed after preparation; rebuild and prepare again', name)
  return { path, sha256: actual }
}

export function verifyLegacyTrainingIdentity(dataset: JsonRecord) {
  if (dataset.kind !== 'legacy-native') return null
  const root = trainingPath(dataset.directory, 'dataset.directory'), audit = dataset.audit, manifest = dataset.manifest
  if (!object(audit) || audit.kind !== 'recomputed_legacy_native_audit' || audit.ok !== true) {
    throw new LegacyEncodingIdentityError('invalid_legacy_audit_identity', 'Legacy training needs the replayed source/review audit identity')
  }
  if (!object(manifest)) throw new LegacyEncodingIdentityError('invalid_legacy_audit_identity', 'Legacy dataset needs its audited split manifest')
  return Object.fromEntries(['source', 'reviews', 'manifest'].map(name => [name,
    legacySnapshotIdentity(root, name, name === 'manifest' ? manifest.sha256 : audit[name + '_sha256'], manifest)]))
}
