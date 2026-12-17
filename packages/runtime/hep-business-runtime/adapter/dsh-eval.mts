import { randomUUID } from 'node:crypto'
import { existsSync, lstatSync, readFileSync, realpathSync, statSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { isDeepStrictEqual, parseArgs } from 'node:util'
import { selectEvaluationCases } from '@harness-engineering-platform/hep-evaluation/frozen-input'
import { analyze, sourceDiagnosisMode } from '@harness-engineering-platform/hep-evaluation/scenario-analysis'
import { expandUserPath } from '../../../host/hep-context/contracts/paths.ts'
import { EvaluationError, exportResponseArtifacts, normalizeRuntimeRows, readJson, readJsonLines, resultPayload, writeJson, writeUnfinishedEvidence,
  type EvaluationCase, type Executor, type RuntimeRow } from './evaluation-execution-evidence.mts'
import { EvaluationRuntime, instanceRuntimeBinding } from './evaluation-execution-runtime.mts'
import { loadEvaluation, readIndependentEvaluation } from './evaluation-input.mts'
import { assetRoot, workspaceId } from './evaluation-workspace.mts'
import { businessRootExclusions, candidateDigest, evaluationInstanceContract, evaluationPgEnabled, prepareReviewModelPolicy, readRunManifest,
  reviewModelContract, runInputFingerprint, runsRoot, utcNow, validateRequiredMcpTools, writeFlatYaml } from './run-record.mts'
import { instanceProvenAbsent, ProcessCleanupError, processErrorDetail, reviewFull } from './scenario-analysis.mts'
import { effectiveNode, resolveSource, selectedWorkspaceImage } from './source-contract.mts'

const adapter = import.meta.dirname
const runIdPattern = /^run-[0-9a-f]{8}-[0-9a-f]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/
const progress = (value: string) => process.stderr.write(value + '\n')
const print = (value: unknown, pretty = false) => process.stdout.write(JSON.stringify(value, null, pretty ? 2 : undefined) + '\n')

type Mode = 'fast' | 'full'
type SelectionMode = Mode | 'explicit'
type ReviewMode = 'ai' | 'none'
type Contract = Record<string, any>
type Schedule = { concurrency: number; parallel_cases: string[] }
type EvaluationArguments = {
  repo: string; source: string; runId?: string; instanceName?: string; sourceRef?: string; evaluationSource?: 'source' | 'current';
  independent?: string; mcpFixture?: string; requiredTools: string[]; mode: Mode; patterns: string[]; schedule: Schedule;
  executor: Executor; review?: ReviewMode; diagnosis: 'always' | 'on-failure'; model?: string; policyPath?: string;
  expectedInputs?: string; compareTo?: string; exportMarkdown?: string; dryRun: boolean; sourceCheck: boolean; timeout: number;
}

function optionChoice<const T extends string>(name: string, value: string, choices: readonly T[]): T {
  if (!choices.includes(value as T)) throw new EvaluationError(`${name} 必须是 ${choices.join('、')} 中的一个值`)
  return value as T
}

function integer(name: string, value: string) {
  const number = Number(value)
  if (!/^[+-]?\d+$/.test(value) || !Number.isSafeInteger(number)) throw new EvaluationError(`${name} 必须是整数`)
  return number
}

function getArguments(argv: string[]): EvaluationArguments | undefined {
  const { values } = parseArgs({ args: argv, options: {
    help: { type: 'boolean', short: 'h' }, repo: { type: 'string' }, source: { type: 'string' }, 'run-id': { type: 'string' },
    'instance-name': { type: 'string' }, 'source-ref': { type: 'string' }, 'evaluation-source': { type: 'string' },
    'independent-evaluation': { type: 'string' }, 'mcp-fixture': { type: 'string' },
    'required-mcp-tool': { type: 'string', multiple: true }, mode: { type: 'string', default: 'fast' },
    case: { type: 'string', multiple: true }, concurrency: { type: 'string', default: '1' }, 'parallel-case': { type: 'string', multiple: true },
    executor: { type: 'string', default: 'api' }, review: { type: 'string' }, 'source-diagnosis': { type: 'string', default: 'always' },
    model: { type: 'string' }, 'model-policy': { type: 'string' }, 'expected-inputs-sha256': { type: 'string' },
    'compare-to': { type: 'string' }, 'export-response-markdown': { type: 'string' }, 'dry-run': { type: 'boolean' },
    'source-check': { type: 'boolean' }, 'timeout-seconds': { type: 'string', default: '300' },
  } })
  if (values.help) {
    process.stdout.write(`dsh-eval --source business:<agent-id> [--repo PATH] [--mode fast|full] [--case GLOB] [--executor api|browser]
  --dry-run [--source-check]         预览评测或在免模型校验下检查来源和用例
  --run-id ID --instance-name NAME  指定 Run 或复用已核对的运行实例
  --source-ref git:<commit> --evaluation-source source|current
  --independent-evaluation SHA256 --mcp-fixture PATH --required-mcp-tool NAME
  --concurrency N --parallel-case ID --timeout-seconds N
  --review ai|none --source-diagnosis always|on-failure
  --model ID --model-policy PATH --expected-inputs-sha256 SHA256
  --compare-to RUN --export-response-markdown FILE
`)
    return
  }
  const source = values.source
  if (!source) throw new EvaluationError('缺少 --source')
  const allocated = process.env.HARNESS_EVAL_RUN_ID, explicit = values['run-id']
  if (allocated && explicit && allocated !== explicit) throw new EvaluationError('--run-id 与 HARNESS_EVAL_RUN_ID 不一致')
  const runId = explicit || allocated
  if (runId && !runIdPattern.test(runId)) throw new EvaluationError('run_id 必须是小写 run-UUIDv4')
  const timeout = integer('--timeout-seconds', values['timeout-seconds'])
  if (timeout < 10) throw new EvaluationError('--timeout-seconds 不能小于 10')
  const exportMarkdown = values['export-response-markdown']
  if (exportMarkdown && !/^[A-Za-z0-9][A-Za-z0-9._-]{0,120}\.md$/.test(exportMarkdown)) {
    throw new EvaluationError('--export-response-markdown 必须是不含目录的 .md 文件名')
  }
  const evaluationSource = values['evaluation-source'], review = values.review
  const fixture = values['mcp-fixture']
  return { repo: realpathSync(expandUserPath(values.repo ?? assetRoot())), source, runId, instanceName: values['instance-name'],
    sourceRef: values['source-ref'], evaluationSource: evaluationSource === undefined ? undefined : optionChoice('--evaluation-source', evaluationSource, ['source', 'current']),
    independent: values['independent-evaluation'], mcpFixture: fixture ? resolve(expandUserPath(fixture)) : undefined,
    requiredTools: values['required-mcp-tool'] ?? [], mode: optionChoice('--mode', values.mode, ['fast', 'full']), patterns: values.case ?? [],
    schedule: { concurrency: integer('--concurrency', values.concurrency), parallel_cases: values['parallel-case'] ?? [] },
    executor: optionChoice('--executor', values.executor, ['api', 'browser']), review: review === undefined ? undefined : optionChoice('--review', review, ['ai', 'none']),
    diagnosis: optionChoice('--source-diagnosis', values['source-diagnosis'], ['always', 'on-failure']), model: values.model,
    policyPath: values['model-policy'], expectedInputs: values['expected-inputs-sha256'], compareTo: values['compare-to'], exportMarkdown,
    dryRun: values['dry-run'] === true, sourceCheck: values['source-check'] === true, timeout }
}

class EvaluationInterrupted extends Error {}

function startCancellation(deadline?: string) {
  const controller = new AbortController()
  const signalInterrupt = () => controller.abort(new EvaluationInterrupted('evaluation-interrupted'))
  let timer: NodeJS.Timeout | undefined
  function arm(timestamp: number) {
    const remaining = timestamp - Date.now()
    if (remaining <= 0) controller.abort(new EvaluationInterrupted('budget-deadline-exceeded'))
    else timer = setTimeout(() => arm(timestamp), Math.min(remaining, 2_147_483_647)).unref()
  }
  if (deadline) {
    const timestamp = Date.parse(deadline)
    if (!/T.*(?:Z|[+-]\d{2}:\d{2})$/.test(deadline) || !Number.isFinite(timestamp)) throw new EvaluationError('评测截止时间必须包含时区')
    arm(timestamp)
  }
  process.on('SIGINT', signalInterrupt)
  process.on('SIGTERM', signalInterrupt)
  return { signal: controller.signal, close() {
    clearTimeout(timer)
    process.off('SIGINT', signalInterrupt)
    process.off('SIGTERM', signalInterrupt)
  } }
}

function previewCases(args: EvaluationArguments, contract: Contract): EvaluationCase[] {
  let evaluation
  if (args.independent) {
    const asset = readIndependentEvaluation(args.repo, args.independent, args.source, { sharedEvaluationStore: evaluationPgEnabled() })
    evaluation = asset.evaluation
    contract.independent_evaluation = asset.receipt
  } else {
    evaluation = loadEvaluation(contract.evaluation_path ?? join(args.repo, 'agents', contract.agent_id, 'evaluation.md'))
  }
  return selectEvaluationCases(evaluation, args.mode, { patterns: args.patterns })
}

function validateSchedule({ concurrency, parallel_cases: parallelCases }: Schedule, executor: Executor, cases?: EvaluationCase[]) {
  if (concurrency < 1 || concurrency > 8 || new Set(parallelCases).size !== parallelCases.length) {
    throw new EvaluationError('并发数须为 1–8，parallel-case 须为所选用例中互不影响的独立 Case ID，不能重复')
  }
  if (cases && !parallelCases.every(id => cases.some(item => item.case_id === id))) {
    throw new EvaluationError('parallel-case 须为所选用例中互不影响的独立 Case ID')
  }
  if (executor !== 'api' && (concurrency !== 1 || parallelCases.length)) throw new EvaluationError('Case 并发仅支持 API 执行器')
}

type EvaluationPlan = { contract: Contract; selection: SelectionMode; review: ReviewMode; diagnostic: string; requiredTools: string[];
  plan: Record<string, unknown>; missingEnv: string[]; cases?: EvaluationCase[]; instanceBinding?: ReturnType<typeof instanceRuntimeBinding> }

async function planEvaluation(args: EvaluationArguments, runtime: EvaluationRuntime): Promise<EvaluationPlan> {
  const requiredTools = validateRequiredMcpTools(args.requiredTools, args.executor)
  if (args.sourceCheck && (!args.dryRun || args.policyPath || args.model)) throw new EvaluationError('--source-check 只用于不指定模型的 --dry-run 来源与 Case 校验')
  const selection = args.patterns.length ? 'explicit' : args.mode
  if (args.executor === 'browser' && args.review === 'ai') throw new EvaluationError('浏览器通道仅执行 UI 冒烟；业务复核请使用 --executor api')
  const review = args.executor === 'browser' ? 'none' : args.review ?? (selection === 'full' ? 'ai' : 'none')
  const diagnostic = sourceDiagnosisMode(args.diagnosis, { executor: args.executor, reviewMode: review })
  if (args.sourceCheck && diagnostic === 'on-failure') throw new EvaluationError('--source-check 无法预览按失败诊断的实际评测输入')
  if (args.independent && (!args.sourceRef || args.evaluationSource || args.instanceName)) {
    throw new EvaluationError('独立评测必须固定 Git 提交、使用新实例并单独指定评测资产')
  }
  let contract = resolveSource(args.source, { repo: args.repo, sourceRef: args.sourceRef, evaluationSource: args.evaluationSource })
  if (contract.variant_id && !contract.source_ref) throw new EvaluationError('变体评测须使用已冻结的 Git 提交')
  if (!(args.sourceCheck || args.mcpFixture || args.instanceName)) contract = { ...contract, image: { ...contract.image, ...selectedWorkspaceImage(args.repo) } }
  const cases = args.dryRun ? previewCases(args, contract) : undefined
  validateSchedule(args.schedule, args.executor, cases)
  const required = runtime.requiredEnvironment(contract, args.policyPath, args.model, args.sourceCheck)
  const missingEnv = required.filter(name => !process.env[name])
  const plan: Record<string, unknown> = { schema_version: '1.0', preflight_scope: args.sourceCheck ? 'source-and-cases' : 'source-cases-and-model-policy',
    source_id: contract.source_id, experiment_id: contract.experiment_id, executor: args.executor, requested_mode: args.mode,
    selection_mode: selection, review_mode: review, case_ids: (cases ?? []).map(item => item.case_id), runtime_required: true,
    image: contract.image.local_image_tag, image_build_fingerprint: contract.image.build_fingerprint,
    required_env_names: required, missing_env_names: missingEnv, source_diagnosis: diagnostic,
    ...(requiredTools.length ? { required_mcp_tools: requiredTools } : {}), case_schedule: args.schedule }
  let instanceBinding
  if (args.instanceName) {
    const identity = await runtime.existingIdentity(args.instanceName, contract, args.policyPath, args.mcpFixture, args.sourceCheck)
    instanceBinding = instanceRuntimeBinding(identity)
    contract = evaluationInstanceContract(contract, args.instanceName, instanceBinding)
    const { instance_name, instance_owned, asset_status, generation, image_ref, workspace_path } = identity
    plan.instance = { instance_name, instance_owned, asset_status, generation, image_ref, workspace_path }
    plan.image = image_ref
    plan.image_build_fingerprint = identity.image_build_fingerprint
  }
  if (args.compareTo) plan.compare_to_run_id = args.compareTo
  if (contract.source_ref) Object.assign(plan, { source_ref: contract.source_ref, source_snapshot_root: contract.source_snapshot_root })
  if (contract.variant_id) Object.assign(plan, { variant_id: contract.variant_id, source_path: contract.source_path })
  if (args.evaluationSource) plan.evaluation_source = args.evaluationSource
  if (args.dryRun && args.independent) plan.independent_evaluation = contract.independent_evaluation
  if (args.mcpFixture) {
    const { stdout } = await runtime.checked([effectiveNode(), join(adapter, 'mcp-fixture.mts'), 'fixture', dirname(contract.candidate_root), args.mcpFixture], '核对 MCP Mock 映射', 30)
    plan.mcp_fixture = JSON.parse(stdout).metadata
  }
  return { contract, selection, review, diagnostic, requiredTools, plan, missingEnv, cases, instanceBinding }
}

function runRecordCommand(repo: string, ...operation: string[]) {
  return [effectiveNode(), '--experimental-transform-types', join(adapter, 'run-record.mts'), '--repo', repo, ...operation]
}

function option(args: string[], name: string, value: string | undefined) {
  if (value !== undefined && value !== '') args.push(name, value)
}

async function initializeRun(args: EvaluationArguments, planned: EvaluationPlan, runtime: EvaluationRuntime) {
  const command = runRecordCommand(args.repo, 'init', '--source', args.source, '--kind', 'research', '--executor', args.executor,
    '--selection-mode', planned.selection, '--review-mode', planned.review, '--resolve-cases')
  for (const [name, value] of Object.entries({ '--run-id': args.runId, '--model': args.model, '--compare-to': args.compareTo,
    '--source-ref': args.sourceRef, '--evaluation-source': args.evaluationSource, '--independent-evaluation': args.independent,
    '--mcp-fixture': args.mcpFixture, '--model-policy': args.policyPath, '--expected-inputs-sha256': args.expectedInputs,
    '--source-diagnosis': planned.diagnostic === 'always' ? undefined : planned.diagnostic, '--instance-name': args.instanceName,
    '--instance-runtime': planned.instanceBinding && JSON.stringify(planned.instanceBinding) })) option(command, name, value)
  command.push(...args.patterns.map(pattern => `--case-pattern=${pattern}`))
  if (args.schedule.concurrency !== 1 || args.schedule.parallel_cases.length) {
    command.push('--case-concurrency', String(args.schedule.concurrency))
    for (const id of args.schedule.parallel_cases) command.push('--parallel-case', id)
  }
  for (const name of planned.requiredTools) command.push('--required-mcp-tool', name)
  const result = await runtime.checked(command, '创建 Run', 180, { critical: true })
  const runId = result.stdout.trim()
  if (!runIdPattern.test(runId) || args.runId && runId !== args.runId) throw new EvaluationError('创建 Run 未返回有效 run_id')
  return runId
}

async function recordTrial(repo: string, runId: string, id: string, row: RuntimeRow, runtime: EvaluationRuntime) {
  const { execution_status, verdict, observation, evidence_ref, failure_reason } = row
  await runtime.checked(runRecordCommand(repo, 'record', '--run', runId, '-'), `记录 ${id}`, 60, { critical: true,
    inputText: JSON.stringify({ run_id: runId, trial_id: `trial-${randomUUID()}`, input_id: id, execution_status, verdict, observation, evidence_ref,
      ...(failure_reason ? { failure_reason } : {}) }) })
}

async function finalizeRun(repo: string, runId: string, status: string, runtime: EvaluationRuntime) {
  await runtime.checked(runRecordCommand(repo, 'finalize', '--run', runId, '--status', status), '封存 Run', 60, { critical: true })
}

function errorMessage(error: unknown) {
  return error instanceof Error ? error.message : String(error)
}

function pathExists(path: string) {
  try { lstatSync(path); return true } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false
    throw error
  }
}

function recoverInitialization(args: EvaluationArguments, contract: Contract, runDir: string) {
  try {
    const paths = ['.initialization.json', 'run.yaml', 'inputs.lock.json'].map(name => join(runDir, name))
    if (lstatSync(runDir).isSymbolicLink() || paths.some(path => !lstatSync(path).isFile()) || pathExists(join(runDir, 'execution.json'))) return false
    const [markerPath, manifestPath, lockedPath] = paths
    const marker = readJson(markerPath), manifest = readRunManifest(manifestPath), locked = readJson(lockedPath)
    return marker.schema_version === '1.0' && marker.parent_pid === process.pid && marker.run_id === args.runId
      && marker.asset_root === args.repo && marker.workspace_id === workspaceId(args.repo)
      && (marker.request_sha256 ?? null) === (process.env.HARNESS_EVAL_REQUEST_SHA256 ?? null)
      && manifest.run_id === args.runId && manifest.agent_id === contract.agent_id && manifest.source_id === contract.source_id
      && locked.run_id === args.runId && locked.source_id === contract.source_id && (locked.source_ref ?? null) === (contract.source_ref ?? null)
  } catch { return false }
}

function processStart() {
  try {
    const stat = readFileSync(`/proc/${process.pid}/stat`, 'utf8')
    return stat.slice(stat.lastIndexOf(')') + 2).split(/\s+/)[19] ?? null
  } catch { return null }
}

function executionRecord(args: EvaluationArguments, runId: string, name: string) {
  return { schema_version: '1.0', workspace_id: workspaceId(args.repo), asset_root: args.repo, process_start: processStart(),
    request_sha256: process.env.HARNESS_EVAL_REQUEST_SHA256 ?? null, pid: process.pid, run_id: runId, instance_name: name,
    instance_owned: !args.instanceName, ...(args.instanceName ? {} : { instance_registration_id: randomUUID().replaceAll('-', '') }),
    status: 'running', deadline_at: process.env.HARNESS_EVAL_DEADLINE_AT ?? null }
}

async function failedInitialization(args: EvaluationArguments, runId: string, runDir: string, contract: Contract, error: unknown, runtime: EvaluationRuntime, caseCount: number) {
  const owned = !args.instanceName, reason = processErrorDetail(errorMessage(error), 'run-initialization-handoff-failed')
  progress(`Run 已创建，执行准备失败：${reason}`)
  try {
    writeJson(args.repo, join(runDir, 'execution.json'), { schema_version: '1.0', run_id: runId, status: 'failed', instance_owned: owned,
      instance_stopped: owned, cleanup_complete: true, failure_reason: reason })
  } catch { progress('执行失败回执暂时无法写入，已保留 Run。') }
  try { await finalizeRun(args.repo, runId, 'failed', runtime) }
  catch {
    try {
      const path = join(runDir, 'run.yaml'), manifest = readRunManifest(path)
      if (manifest.agent_id !== contract.agent_id || manifest.source_id !== contract.source_id) throw new Error('Run identity mismatch')
      writeFlatYaml(args.repo, path, { ...manifest, status: 'failed', finished_at: utcNow(), recovery_note: reason })
    } catch { progress('Run 封存暂未完成，已保留清单和冻结输入供核对。') }
  }
  print(resultPayload(args.repo, contract.experiment_id, caseCount, { runId, executor: args.executor, instanceOwned: owned,
    instanceStopped: owned, cleanupComplete: true }))
  return 2
}

type LockedRun = { id: string; directory: string; instanceName: string; cases: EvaluationCase[]; contract: Contract; inputs: Contract;
  record: ReturnType<typeof executionRecord> }

async function lockRun(args: EvaluationArguments, planned: EvaluationPlan, runtime: EvaluationRuntime): Promise<LockedRun | number> {
  let runId, runDir
  let contract = planned.contract, caseCount = 0
  const allocated = args.runId ? join(runsRoot(args.repo), args.runId) : undefined
  const existed = allocated !== undefined && pathExists(allocated)
  progress('创建并锁定 Research Run')
  try {
    runId = await initializeRun(args, planned, runtime)
    runDir = join(runsRoot(args.repo), runId)
    const inputs = readJson(join(runDir, 'inputs.lock.json')), cases: EvaluationCase[] = inputs.evaluation_cases
    if (!Array.isArray(cases) || !cases.every(item => /^U-[A-Z0-9-]+$/.test(item.case_id) && Array.isArray(item.inputs) && typeof item.expected_behavior === 'string')) {
      throw new EvaluationError('冻结评测用例无效')
    }
    caseCount = cases.length
    if (args.executor === 'api') contract = { ...contract, judge_model_route: (inputs.review_contract ?? inputs.judge_contract).model_route }
    const instanceName = args.instanceName || `${contract.agent_id}-eval-${randomUUID().slice(0, 8)}`
    const record = executionRecord(args, runId, instanceName)
    writeJson(args.repo, join(runDir, 'execution.json'), record)
    progress(`Research Run: ${runId}`)
    return { id: runId, directory: runDir, instanceName, cases, contract, record, inputs }
  } catch (error) {
    if (!runId && allocated && !existed && recoverInitialization(args, contract, allocated)) {
      runId = args.runId
      runDir = allocated
    }
    if (runId && runDir) return failedInitialization(args, runId, runDir, contract, error, runtime, caseCount)
    const owned = !args.instanceName
    progress(`创建 Run 失败：${errorMessage(error)}`)
    print(resultPayload(args.repo, contract.experiment_id, 0, { executor: args.executor, instanceOwned: owned,
      instanceStopped: owned, cleanupComplete: true }))
    return 2
  }
}

function writeImageEvidence(repo: string, run: LockedRun, identity: Contract, owned: boolean) {
  const image = { schema_version: '1.0', source_id: run.contract.source_id, local_image_tag: identity.image_tag, local_image_id: identity.image_id,
    image_ref: identity.image_ref, image_build_fingerprint: identity.image_build_fingerprint, platform: identity.platform, workspace_path: identity.workspace_path,
    instance_name: run.instanceName, instance_owned: owned, ...(!owned ? { asset_status: identity.asset_status, generation: identity.generation } : {}),
    ...(identity.business_control ? { business_control: Object.fromEntries(['source_digest', 'runtime_generation', 'identity_mode', 'access_mode']
      .map(key => [key, identity.business_control[key]])), entry_kind: 'business-gateway' } : {}),
    scope: 'actual DSH evaluation runtime image identity; no semantic verdict' }
  writeJson(repo, join(run.directory, 'evidence', 'dsh-image.json'), image)
}

function verifyLockedImage(run: LockedRun, planned: EvaluationPlan, identity: Contract, owned: boolean) {
  const selected = run.inputs.runtime_image ?? run.contract.image
  if (run.inputs.mcp_fixture && !isDeepStrictEqual(identity.mcp_fixture, run.inputs.mcp_fixture)) {
    throw new EvaluationError('实际 MCP Mock 投影与冻结 Run 输入不一致')
  }
  if (owned && (identity.image_build_fingerprint !== selected.build_fingerprint || selected.image_id && identity.image_id !== selected.image_id)) {
    throw new EvaluationError('DSH 实际镜像身份与冻结评测输入不一致')
  }
  if (!owned && (!isDeepStrictEqual(instanceRuntimeBinding(identity), planned.instanceBinding)
    || !isDeepStrictEqual(run.inputs.evaluation_instance, run.contract.evaluation_instance)
    || !isDeepStrictEqual(selected, run.contract.image))) {
    throw new EvaluationError('指定实例的实际镜像、运行代次或资产在评测启动前变化')
  }
}

async function analyzeRun(args: EvaluationArguments, planned: EvaluationPlan, run: LockedRun, signal: AbortSignal) {
  const inputs = readJson(join(run.directory, 'inputs.lock.json')), rows = readJsonLines(join(run.directory, 'results.jsonl'))
  let analysis
  if (planned.review === 'ai') {
    progress('核对评测证据，准备独立业务复核')
    analysis = await reviewFull(run.directory, rows, inputs, { timeoutSeconds: args.timeout, repo: args.repo, signal })
  } else analysis = analyze(run.directory, rows, inputs, { status: 'completed' })
  writeJson(args.repo, join(run.directory, 'analysis.json'), analysis)
  if (planned.review === 'ai' && analysis.review_status !== 'completed') throw new EvaluationError(analysis.review_reason)
}

async function executeLockedRun(args: EvaluationArguments, planned: EvaluationPlan, run: LockedRun, runtime: EvaluationRuntime, signal: AbortSignal) {
  const owned = !args.instanceName, recorded = new Set<string>()
  let attempted = false, confirmed = false, interrupted = false, processCleanupFailed = false
  let fatalReason: string | undefined
  let rows = new Map<string, RuntimeRow>()
  const persist = async (id: string, row: RuntimeRow, checkCancel = true) => {
    if (!recorded.has(id)) {
      await recordTrial(args.repo, run.id, id, row, runtime)
      recorded.add(id)
    }
    if (checkCancel) signal.throwIfAborted()
  }
  let instanceCleanupConfirmed = true
  const startedInstanceId = run.record.instance_registration_id
  try {
    signal.throwIfAborted()
    let identity: Contract
    if (owned) {
      progress('启动独立 DSH 评测实例')
      attempted = true
      identity = await runtime.startInstance(args.source, run.instanceName, { sourceRef: args.sourceRef, modelPolicy: args.policyPath, instanceId: startedInstanceId,
        ...(run.inputs.mcp_fixture ? { mcpFixture: join(run.directory, 'evidence/mcp-fixture.json'), frozenImage: run.inputs.runtime_image } : {}) })
      confirmed = true
    } else {
      progress('核对并复用指定 DSH 评测实例；仅创建本次 Case 的会话')
      identity = await runtime.existingIdentity(run.instanceName, run.contract, args.policyPath)
    }
    verifyLockedImage(run, planned, identity, owned)
    writeImageEvidence(args.repo, run, identity, owned)
    const authentication = await runtime.authenticationUrl(run.instanceName)
    const result = await runtime.runDriver(args.executor, authentication, run.cases, { ...run.contract,
      workspace_path: identity.workspace_path, required_mcp_tools: run.inputs.required_mcp_tools }, join(run.directory, 'evidence'),
    args.timeout, identity.image_ref, persist, run.inputs.case_schedule)
    const normalized = normalizeRuntimeRows(result, run.cases, args.executor)
    rows = normalized.rows
    if (normalized.stopReason) progress(`${args.executor} 执行器停止：${normalized.stopReason}`)
    for (const item of run.cases) {
      await persist(item.case_id, rows.get(item.case_id) ?? writeUnfinishedEvidence(args.repo, run.directory, item, normalized.stopReason!, 'skipped'))
    }
    if (args.exportMarkdown) exportResponseArtifacts(args.repo, run.directory, run.cases, rows, args.exportMarkdown)
    await analyzeRun(args, planned, run, signal)
    if (!owned) {
      const current = await runtime.existingIdentity(run.instanceName, run.contract, args.policyPath)
      if (!isDeepStrictEqual(current.generation, identity.generation) || current.asset_status.current_digest !== identity.asset_status.current_digest) {
        throw new EvaluationError('评测期间指定实例或来源资产发生变化，不能确认同一装载的结果')
      }
    }
  } catch (error) {
    if (error instanceof ProcessCleanupError) {
      processCleanupFailed = true
      interrupted = signal.aborted
      fatalReason = error.message
    } else if (signal.aborted) {
      interrupted = true
      fatalReason = errorMessage(signal.reason)
    } else if (error instanceof EvaluationError) fatalReason = error.message
    else fatalReason = `evaluation-runtime-${error instanceof Error ? error.name : 'Error'}`
  } finally {
    if (attempted && (confirmed || process.env.DSH_EVAL_DSH_DEV !== undefined || !instanceProvenAbsent(run.instanceName, { repo: args.repo }))) {
      instanceCleanupConfirmed = await runtime.stopInstance(run.instanceName, startedInstanceId)
    }
    if (!instanceCleanupConfirmed && !fatalReason) fatalReason = 'instance-stop-unconfirmed'
  }
  if (signal.aborted && !fatalReason) {
    interrupted = true
    fatalReason = errorMessage(signal.reason)
  }
  const cleanupComplete = instanceCleanupConfirmed && !processCleanupFailed
  const stopped = owned && instanceCleanupConfirmed, summaryPath = join(run.directory, 'summary.json')
  const result = { runId: run.id, instanceStopped: stopped, instanceOwned: owned, cleanupComplete, executor: args.executor }
  const persistenceErrors: string[] = []
  if (fatalReason) {
    progress(`评测未完整执行：${fatalReason}`)
    for (const item of run.cases) {
      if (recorded.has(item.case_id)) continue
      try {
        const receipt = join(run.directory, 'evidence', item.case_id, 'case-result.json')
        const row = existsSync(receipt) && statSync(receipt).isFile()
          ? normalizeRuntimeRows({ rows: [readJson(receipt)] }, [item], args.executor).rows.get(item.case_id)!
          : writeUnfinishedEvidence(args.repo, run.directory, item, fatalReason, interrupted ? 'skipped' : 'error')
        await persist(item.case_id, row, false)
      } catch (error) { persistenceErrors.push(`${item.case_id}: ${errorMessage(error)}`) }
    }
  }
  const terminal = fatalReason ? interrupted && cleanupComplete && !persistenceErrors.length ? 'cancelled' : 'failed' : 'completed'
  const executionPath = join(run.directory, 'execution.json')
  const execution = { ...run.record, status: terminal, instance_stopped: stopped, cleanup_complete: cleanupComplete,
    ...(fatalReason ? { failure_reason: fatalReason } : {}) }
  try { writeJson(args.repo, executionPath, execution) }
  catch (error) { persistenceErrors.push(`execution.json: ${errorMessage(error)}`) }
  let summary: Contract | undefined
  try {
    await finalizeRun(args.repo, run.id, terminal, runtime)
    summary = readJson(summaryPath)
    const counts = summary?.machine_trial_verdict_counts ?? summary?.verdict_counts
    if (!counts || !['passed', 'failed', 'inconclusive'].every(key => Number.isSafeInteger(counts[key]))) throw new EvaluationError('Run 汇总判定计数不完整')
  } catch (error) { persistenceErrors.push(`Run 封存：${errorMessage(error)}`) }
  if (persistenceErrors.length) {
    for (const error of persistenceErrors) progress(error)
    try { writeJson(args.repo, executionPath, { ...execution, status: 'failed', failure_reason: fatalReason ?? 'run-persistence-failed', persistence_errors: persistenceErrors }) }
    catch { progress('Run 执行回执仍无法写入，已保留 Run 身份和资源核对结果。') }
    print(resultPayload(args.repo, run.contract.experiment_id, run.cases.length, { ...result, verdict: 'inconclusive', cancelled: interrupted }))
    return 2
  }
  print(resultPayload(args.repo, run.contract.experiment_id, run.cases.length, { ...result, summaryPath,
    ...(fatalReason ? { verdict: 'inconclusive', cancelled: interrupted } : {}) }))
  if (fatalReason) return 2
  if (args.executor === 'browser') return [...rows.values()].every(row => row.execution_status === 'completed') ? 0 : 1
  return (summary?.effective_verdict ?? summary?.overall_verdict) === 'passed' ? 0 : 1
}

async function runEvaluation(args: EvaluationArguments, signal: AbortSignal) {
  signal.throwIfAborted()
  const runtime = new EvaluationRuntime(args.repo, signal)
  const planned = await planEvaluation(args, runtime)
  if (args.dryRun) {
    if (!args.sourceCheck) {
      const { contract, review, cases, diagnostic, requiredTools } = planned
      if (reviewModelContract(args.executor, review)) prepareReviewModelPolicy(args.repo, contract.agent_id, args.policyPath, { contract })
      const digest = candidateDigest(dirname(contract.candidate_root), businessRootExclusions(contract))
      planned.plan.inputs_sha256 = runInputFingerprint(contract, digest, cases!, args.policyPath, { sourceDiagnosis: diagnostic, requiredMcpTools: requiredTools })
    }
    print(planned.plan, true)
    return 0
  }
  if (planned.missingEnv.length) {
    const cases = previewCases(args, planned.contract)
    const owned = !args.instanceName
    progress(`缺少运行时环境变量：${planned.missingEnv.join('、')}`)
    print(resultPayload(args.repo, planned.contract.experiment_id, cases.length, { executor: args.executor, instanceOwned: owned,
      instanceStopped: owned, cleanupComplete: true }))
    return 2
  }
  const run = await lockRun(args, planned, runtime)
  return typeof run === 'number' ? run : executeLockedRun(args, planned, run, runtime, signal)
}

export async function main(argv = process.argv.slice(2)) {
  let args
  try { args = getArguments(argv) }
  catch (error) { progress(`dsh-eval: ${errorMessage(error)}`); return 2 }
  if (!args) return 0
  process.env.HEP_DATA_ROOT = args.repo
  process.env.HARNESS_ASSET_ROOT = args.repo
  let cancellation
  try {
    cancellation = startCancellation(args.dryRun ? undefined : process.env.HARNESS_EVAL_DEADLINE_AT)
    return await runEvaluation(args, cancellation.signal)
  } catch (error) {
    const cancelled = error instanceof EvaluationInterrupted || cancellation?.signal.aborted === true
    if (!cancelled) progress(`dsh-eval failed: ${errorMessage(error)}`)
    const owned = !args.instanceName
    print(resultPayload(args.repo, args.source.replace(cancelled ? /^experiment:/ : /^business:/, ''), 0, {
      instanceOwned: owned, instanceStopped: owned, cleanupComplete: true, executor: args.executor, cancelled }))
    return 2
  } finally { cancellation?.close() }
}

if (import.meta.main) process.exitCode = await main()
