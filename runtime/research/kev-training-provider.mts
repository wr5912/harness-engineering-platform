import { spawnSync } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { linkSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { managerHome } from '../../platform/plugin/src/manager-home.ts'
import { readTrainingServerDirectory, type TrainingServer } from '../../platform/plugin/src/agents/training-servers.ts'
import { workspaceLocalPath } from '../../platform/paths.mts'
import { trainingRequestRepository, type TrainingRequestRepository } from '../../platform/store/compute-training.mts'
import { KEV_COMMIT } from './kev-serving.mts'
import { executeCard, inspectBoundTraining, inspectTrainingHost, shellQuote as quote } from './training-ssh.mts'

type Options = Record<string, string>
type FileBinding = { path: string; sha256: string }
type Card = { cwd: string; argv: string[]; env: Record<string, string>; unset_env: string[]; requires: string[] }
type Binding = {
  schema_version: 1; request_id: string; server: TrainingServer; plan: FileBinding; encoding_report: FileBinding
  request_sha256: string; card: Card; recipe: string; code_revision: string; run_root: string; inputs: FileBinding[]
  weights: { source: string; path?: string; metadata?: FileBinding }; base: string; base_revision: string
  max_seconds: number; min_vram_mib: number
}
const digest = (value: string | Buffer) => createHash('sha256').update(value).digest('hex')
const json = (file: string) => JSON.parse(readFileSync(file, 'utf8'))
function requireValue(value: unknown, message: string): asserts value { if (!value) throw new Error(message) }
function bindFile(file: string): FileBinding { const path = realpathSync(file); return { path, sha256: digest(readFileSync(path)) } }
function requireDigest(binding: FileBinding) {
  requireValue(/^[0-9a-f]{64}$/.test(binding.sha256) && bindFile(binding.path).sha256 === binding.sha256, 'TRAINING_INPUT_CHANGED')
}
function within(parent: string, child: string) {
  requireValue(typeof child === 'string' && isAbsolute(child) && !/[\x00-\x1f]/.test(child) && resolve(child).startsWith(resolve(parent) + '/'), 'TRAINING_PATH_OUTSIDE_SERVER_WORKDIR')
}
function positive(value: string) {
  const number = Number(value)
  requireValue(Number.isSafeInteger(number) && number > 0, 'POSITIVE_RESOURCE_LIMIT_REQUIRED')
  return number
}
function receiptDirectory(root: string, id: string) {
  requireValue(typeof id === 'string' && /^[A-Za-z0-9][A-Za-z0-9_-]{0,100}$/.test(id), 'TRAINING_REQUEST_ID_INVALID')
  return workspaceLocalPath(realpathSync(root), 'training-ssh', 'requests', id)
}
/** 建立一次性回执，竞争者只读取完整的原文件。 */
function seal(file: string, body: string, conflict: string) {
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 })
  const temp = file + '.' + randomUUID() + '.tmp'
  try {
    writeFileSync(temp, body, { mode: 0o600, flag: 'wx', flush: true })
    try { linkSync(temp, file) } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error }
    requireValue(readFileSync(file, 'utf8') === body, conflict)
  } finally { rmSync(temp, { force: true }) }
}
function trainedCard(root: string, plan: FileBinding, report: FileBinding) {
  const validator = join(managerHome(root), 'skills', 'kev-training', 'scripts', 'training_plan.py')
  const checked = spawnSync(process.env.HEP_PYTHON || 'python3', [validator, 'commands', '--plan', plan.path, '--encoding-report', report.path, '--json'], {
    encoding: 'utf8', timeout: 1800000, maxBuffer: 4 * 1024 * 1024,
  })
  requireValue(checked.status === 0, 'KEV_NATIVE_PLAN_OR_ENCODING_REJECTED')
  const admitted = JSON.parse(checked.stdout)
  requireValue(admitted.status === 'encoding_ready_execution_not_started', 'KEV_ENCODING_NOT_READY')
  requireDigest(plan); requireDigest(report)
  return admitted
}
function bind(root: string, options: Options): Binding {
  const plan = bindFile(options.plan), report = bindFile(options['encoding-report'])
  const native = trainedCard(root, plan, report), spec = json(plan.path), card: Card = native.command
  const server = readTrainingServerDirectory(root).servers.find(item => item.id === spec.environment.server_id)
  requireValue(server && server.id === options['server-id'], 'TRAINING_SERVER_BINDING_MISMATCH')
  requireValue(!spec.environment.credential_ref || spec.environment.credential_ref === server.credentialRef, 'TRAINING_CREDENTIAL_REFERENCE_MISMATCH')
  requireValue(spec.kev_commit === KEV_COMMIT && /^[a-f0-9]{64}$/.test(spec.request_sha256), 'KEV_REVISION_OR_REQUEST_MISMATCH')
  requireValue(card.cwd === spec.environment.kev_root && JSON.stringify(card.env) === JSON.stringify(spec.environment.env ?? {}) &&
    card.unset_env.length === 0, 'KEV_COMMAND_ENVIRONMENT_MISMATCH')
  within(server.workDir, spec.environment.run_root)
  requireValue(resolve(card.cwd) === resolve(server.workDir) || resolve(card.cwd).startsWith(resolve(server.workDir) + '/'), 'KEV_SOURCE_OUTSIDE_WORKDIR')
  const inputs = Object.values(spec.dataset.files).map(file => { const binding = file as FileBinding; within(server.workDir, binding.path); return { path: binding.path, sha256: binding.sha256 } })
  const local = spec.checkpoint.local_snapshot
  const weights = { source: spec.checkpoint.init_from, ...(local ? { path: local.path, metadata: { path: local.repository_metadata_path, sha256: local.repository_metadata_sha256 } } : {}) }
  requireValue(/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+@[a-f0-9]{40}$/.test(weights.source), 'TRAINING_WEIGHTS_REVISION_INVALID')
  return { schema_version: 1, request_id: options['request-id'], server, plan, encoding_report: report, card, recipe: native.training_recipe,
    request_sha256: spec.request_sha256, code_revision: spec.kev_commit, run_root: spec.environment.run_root, inputs,
    weights, base: spec.checkpoint.base, base_revision: spec.checkpoint.base_revision,
    max_seconds: positive(options['max-seconds']), min_vram_mib: positive(options['min-vram-mib']) }
}
const requiredWeights = ['adapter_model.safetensors', 'head.pt', 'adapter_config.json', 'training_config.json']
// 使用原生 Git 和文件工具读取远端事实。Python 仅用于调用已安装的第三方 HF / CUDA 库。
function hostProbe(b: Binding) {
  const env = Object.entries(b.card.env).map(([key, value]) => key + '=' + value)
  const python = ['env', ...env, b.card.argv[0]!, 'run', '--offline', '--no-sync', 'python', '-c'].map(quote).join(' ')
  const snapshot = quote('from huggingface_hub import snapshot_download; import sys; print(snapshot_download(repo_id=sys.argv[1], revision=sys.argv[2], local_files_only=True))')
  const check = (command: string, missing: string) => command + ' || missing ' + quote(missing)
  const lines = ['set -eu', `missing() { printf 'MISSING=%s\\n' "$1"; exit 0; }`,
    check('cd ' + quote(b.card.cwd), 'source_directory'),
    check('test "$(git rev-parse HEAD)" = ' + quote(b.code_revision), 'code_revision'),
    check('git_status=$(git status --porcelain --untracked-files=all) && test -z "$git_status"', 'dirty_trainer'),
    check('test ! -e ' + quote(b.run_root) + ' && test ! -L ' + quote(b.run_root) + ' && test -w ' + quote(dirname(b.run_root)), 'new_output_directory'),
    check('command -v timeout >/dev/null', 'wall_clock_limit')]
  const hashFile = (path: string, expected: string, label: string) => check('v=$(sha256sum < ' + quote(path) + ') && test "${v%% *}" = ' + quote(expected), label)
  for (const input of b.inputs) lines.push(hashFile(input.path, input.sha256, 'dataset_digest'))
  if (b.weights.metadata && b.weights.path) {
    requireDigest(b.weights.metadata)
    const meta = json(b.weights.metadata.path)
    lines.push(hashFile(b.weights.metadata.path, b.weights.metadata.sha256, 'weights_manifest'))
    for (const entry of meta.siblings) {
      requireValue(typeof entry.rfilename === 'string' && !entry.rfilename.split('/').some((part: string) => !part || part === '.' || part === '..'), 'CHECKPOINT_FILE_NAME_INVALID')
      const file = join(b.weights.path, entry.rfilename)
      lines.push(entry.lfs ? hashFile(file, entry.lfs.sha256, 'weights_digest') :
        check('test "$(git hash-object -- ' + quote(file) + ')" = ' + quote(entry.blobId), 'weights_git_blob'))
    }
  } else {
    const [repo, revision] = b.weights.source.split('@')
    lines.push(check('weights=$(' + python + ' ' + snapshot + ' ' + quote(repo!) + ' ' + quote(revision!) + ')', 'cached_weights_revision'))
    for (const name of requiredWeights) lines.push(check('test -s "$weights"/' + quote(name), 'checkpoint_files'))
  }
  lines.push(check('base=$(' + python + ' ' + snapshot + ' ' + quote(b.base) + ' ' + quote(b.base_revision) + ') && test -d "$base"', 'cached_base_revision'))
  const cuda = quote('import json,torch; print(json.dumps(dict(cuda=torch.version.cuda,gpu=torch.cuda.get_device_name(),free_vram_mib=torch.cuda.mem_get_info()[0]//1048576,bf16=torch.cuda.is_bf16_supported())))')
  lines.push(check('resources=$(' + python + ' ' + cuda + ')', 'cuda'), `printf '%s\\n' "$resources"`)
  return lines.join('\n') + '\n'
}
async function preflight(root: string, b: Binding) {
  const output = (await inspectTrainingHost(root, b.server.id, hostProbe(b), b.server)).trim()
  if (output.startsWith('MISSING=')) return { ready: false, missing: output.slice(8) }
  const gpu = JSON.parse(output)
  if (!Number.isFinite(gpu.free_vram_mib) || gpu.free_vram_mib < b.min_vram_mib) return { ready: false, missing: 'free_vram' }
  if (b.recipe === 'cuda-bf16-lora' && gpu.bf16 !== true) return { ready: false, missing: 'bf16' }
  return { ready: true, code_revision: b.code_revision, ...gpu }
}
function limitedCard(b: Binding) { return JSON.stringify({ ...b.card, argv: ['timeout', '--kill-after=10', String(b.max_seconds), ...b.card.argv] }) }
async function observe(root: string, binding: Binding, jobId: string, cancel = false) {
  try {
    const result = await inspectBoundTraining(root, binding.server.id, jobId, digest(limitedCard(binding)), cancel, binding.server)
    return { status: result.status, job_id: result.id, pid: result.pid, start_time: result.start_time, exit_code: result.exit_code }
  } catch (error) {
    if (error instanceof Error && /^SSH_/.test(error.message)) return { status: 'unavailable', job_id: jobId, reason: error.message }
    throw error
  }
}
const artifactFormats: Record<string, string> = { 'adapter_model.safetensors': 'safetensors', 'head.pt': 'pytorch', 'adapter_config.json': 'json', 'training_config.json': 'json', 'training_metrics.json': 'json', 'tokenizer.json': 'json', 'tokenizer_config.json': 'json' }
async function readArtifact(root: string, repository: TrainingRequestRepository, binding: Binding, job: string, name: string) {
  requireValue(Object.hasOwn(artifactFormats, name), 'KEV_ARTIFACT_NAME_UNSUPPORTED')
  const remote = join(binding.run_root, 'checkpoint', name), q = quote(remote)
  const format = artifactFormats[name]!
  const checkFormat: Record<string, string> = {
    json: 'import json,sys; json.load(open(sys.argv[1], encoding="utf-8"))',
    safetensors: 'import sys; from safetensors import safe_open; stream=safe_open(sys.argv[1], framework="pt", device="cpu"); assert stream.keys()',
    pytorch: 'import sys,torch; torch.load(sys.argv[1], map_location="meta", weights_only=True)',
  }
  const env = Object.entries(binding.card.env).map(([key, value]) => key + '=' + value)
  const validator = ['env', ...env, binding.card.argv[0]!, 'run', '--offline', '--no-sync', 'python', '-c', checkFormat[format]!, remote]
  const script = 'set -eu\n' + 'test "$(cat ' + quote(join(binding.run_root, '.hep-training-job')) + ')" = ' + quote(job) +
    '\ntest "$(realpath -- ' + q + ')" = ' + q + '\ntest -s ' + q + '\nbefore=$(sha256sum < ' + q + ')\ncd ' + quote(binding.card.cwd) + '\n' + validator.map(quote).join(' ') + ' >/dev/null || { echo INVALID_FORMAT; exit 0; }\n' +
    'test "$(sha256sum < ' + q + ')" = "$before"\necho "$before"\nstat --format=%s -- ' + q + '\n'
  const output = (await inspectTrainingHost(root, binding.server.id, script, binding.server)).trim().split('\n')
  requireValue(output[0] !== 'INVALID_FORMAT', 'KEV_ARTIFACT_FORMAT_INVALID')
  const sha = /^([0-9a-f]{64})\s/.exec(output[0]!)?.[1], bytes = Number(output[1])
  requireValue(sha && Number.isSafeInteger(bytes) && bytes > 0, 'TRAINING_ARTIFACT_UNAVAILABLE')
  const artifact = { job_id: job, location: remote, size_bytes: bytes, sha256: sha, format: artifactFormats[name], dependencies: {
    kev_revision: binding.code_revision, base: binding.base, base_revision: binding.base_revision, checkpoint_source: binding.weights.source, recipe: binding.recipe } }
  await repository.freezeArtifact(binding.request_id, name, artifact)
  return artifact
}
type TrainingRow = NonNullable<Awaited<ReturnType<TrainingRequestRepository['get']>>>

async function prepareRequest(root: string, options: Options, store: TrainingRequestRepository, row: TrainingRow | undefined, signal?: AbortSignal) {
  const id = options['request-id']
  const binding = bind(root, options), body = JSON.stringify(binding)
  if (row) {
    requireValue(row.binding_text === body, 'TRAINING_REQUEST_INPUT_CONFLICT')
    return { status: 'prepared', request_id: id, binding_sha256: row.binding_sha256, reused: true }
  }
  const checked = await preflight(root, binding)
  if (!checked.ready) return { status: 'blocked', missing: checked.missing }
  signal?.throwIfAborted()
  const saved = await store.prepare(id, body)
  return { status: 'prepared', request_id: id, binding_sha256: saved.binding_sha256, resources: checked }
}

async function submitPrepared(root: string, dir: string, binding: Binding, store: TrainingRequestRepository, row: TrainingRow, signal?: AbortSignal) {
  const id = binding.request_id
  requireDigest(binding.plan); requireDigest(binding.encoding_report)
  const checked = await preflight(root, binding)
  if (!checked.ready && !(await store.get(id))?.admitted_at) return { status: 'blocked', missing: checked.missing }
  signal?.throwIfAborted()
  if (checked.ready && await store.admit(id, row.binding_sha256)) {
    const card = limitedCard(binding), path = join(dir, 'command.json')
    seal(path, card, 'TRAINING_COMMAND_CONFLICT')
    try {
      signal?.throwIfAborted()
      await executeCard(root, binding.server.id, path, join(dir, 'execution.json'), {
        detached: true, expectedCardSha256: digest(card), outputDirectory: binding.run_root, jobId: row.job_id, expectedServer: binding.server })
    } catch (error) {
      return { status: 'unknown', request_id: id, job_id: row.job_id, reason: error instanceof Error ? error.message : 'TRAINING_SUBMIT_OUTCOME_UNKNOWN' }
    }
  }
}

export async function trainingOperation(action: string, root: string, options: Options, repository?: TrainingRequestRepository, signal?: AbortSignal) {
  signal?.throwIfAborted()
  requireValue(['prepare', 'submit', 'status', 'cancel', 'readArtifact', 'restore'].includes(action), 'TRAINING_OPERATION_UNSUPPORTED')
  const id = options['request-id'], dir = receiptDirectory(root, id), store = repository ?? trainingRequestRepository(root)
  const row = await store.get(id)
  if (action === 'prepare') return prepareRequest(root, options, store, row, signal)
  requireValue(row, 'TRAINING_REQUEST_NOT_PREPARED')
  const binding: Binding = JSON.parse(row.binding_text)
  requireValue(digest(row.binding_text) === row.binding_sha256 && binding.request_id === id &&
    JSON.stringify(readTrainingServerDirectory(root).servers.find(s => s.id === binding.server.id)) === JSON.stringify(binding.server), 'TRAINING_SERVER_BINDING_MISMATCH')
  if (!row.admitted_at) {
    if (action !== 'submit') return { status: 'not_submitted', request_id: id, job_id: null }
    const receipt = await submitPrepared(root, dir, binding, store, row, signal)
    if (receipt) return receipt
  }
  signal?.throwIfAborted()
  const observed = await observe(root, binding, row.job_id, action === 'cancel')
  if (action === 'submit' && ['unknown', 'not_found', 'unavailable'].includes(observed.status)) {
    return { status: 'accepted', request_id: id, job_id: row.job_id, observation: observed }
  }
  if (action === 'readArtifact') {
    requireValue(observed.status === 'completed', 'TRAINING_JOB_NOT_COMPLETED')
    return readArtifact(root, store, binding, row.job_id, options.name)
  }
  return { request_id: id, ...observed }
}
async function main([action, ...args]: string[]) {
  if (action === '--help') {
    console.log('kev-training-provider.mts prepare|submit|status|cancel|readArtifact|restore --asset-root ROOT --request-id ID\nprepare 另需 --plan FILE --encoding-report FILE --server-id ID --min-vram-mib N --max-seconds N\nreadArtifact 另需 --name checkpoint内文件名')
    return
  }
  const allowed = ['asset-root', 'request-id']
  if (action === 'prepare') allowed.push('plan', 'encoding-report', 'server-id', 'max-seconds', 'min-vram-mib')
  if (action === 'readArtifact') allowed.push('name')
  const options: Options = {}
  for (let i = 0; i < args.length; i += 2) {
    const key = args[i]!.slice(2), value = args[i + 1]
    requireValue(args[i]!.startsWith('--') && value && allowed.includes(key) && !Object.hasOwn(options, key), 'TRAINING_ARGUMENT_INVALID')
    options[key] = value
  }
  requireValue(allowed.every(key => options[key]) && isAbsolute(options['asset-root']), 'TRAINING_ARGUMENT_REQUIRED')
  const result = await trainingOperation(action!, options['asset-root'], options)
  console.log(JSON.stringify(result))
  if ('status' in result && ['failed', 'blocked', 'unavailable', 'unknown', 'not_found'].includes(result.status)) process.exitCode = 1
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try { await main(process.argv.slice(2)) }
  catch (error) { console.error(JSON.stringify({ error: error instanceof Error ? error.message : 'TRAINING_PROVIDER_ERROR' })); process.exitCode = 1 }
}
