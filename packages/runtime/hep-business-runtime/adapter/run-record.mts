import { spawnSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { chmodSync, closeSync, constants, mkdirSync, openSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { basename, dirname, join, relative, resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { createRequire } from 'node:module'
import { pathToFileURL } from 'node:url'
import { compareFrozenRunsWithReport, type View } from '@harness-engineering-platform/hep-evaluation/comparison'
import { casesDigest, selectEvaluationCases } from '@harness-engineering-platform/hep-evaluation/frozen-input'
import { renderRunReport } from '@harness-engineering-platform/hep-evaluation/run-report'
import { readRunEvidenceFile, readRunIndex, readRunSummary, readRunView, compareRunViews } from '@harness-engineering-platform/hep-evaluation/runs'
import { analyze, missingToolReceipt, sourceDiagnosisMode, SOURCE_DIAGNOSIS_MODES,
  summarizeReview, summarizeSourceDiagnosis } from '@harness-engineering-platform/hep-evaluation/scenario-analysis'
import { businessSourceIdentity, PROGRAM_ROOT, platformServiceRoot, assetRoot, workspaceId, workspaceLocalPath } from './evaluation-workspace.mts'
import { effectiveNode, resolveSource, safeRelativePath, selectedWorkspaceImage } from './source-contract.mts'
import { loadEvaluation, readIndependentEvaluation } from './evaluation-input.mts'
import { evaluationImplementationFiles, evaluationIoEntry } from './evaluation-implementation.mts'
import { processErrorDetail } from './scenario-analysis-process.mts'
import { validateAnalysis } from './scenario-analysis-source.mts'
import { prepareReviewModelPolicy, reviewModelContract } from './run-record-policy.mts'
import { businessSourcePaths } from './business.ts'
import { writeWorkspaceFile } from '../../../host/hep-context/contracts/paths.ts'
import { appendJsonLine, candidateDigest, containedRelative, digest, EXECUTION_STATUSES, externalTreeDigest, FINAL_STATUSES, GAP_CLASSIFICATIONS, gitVersion, has, isFile, isObject,
  isOn, jsonText, objectKeysAre, pathInfo, readFlatYaml, RUN_ID, RUN_STATUSES, sortedJson, textValue, trialRows, utcNow, validateEvidenceRef, VERDICTS, writeFlatYaml, type JsonMap } from './run-record-files.mts'

export { candidateDigest, prepareReviewModelPolicy, reviewModelContract, utcNow, writeFlatYaml }
const ADAPTER = import.meta.dirname
const yaml = createRequire(pathToFileURL(join(PROGRAM_ROOT, 'packages/tooling/hep-deploy/platform-support/plugin/package.json')))('js-yaml') as { load(text: string): unknown }
const hex = /^[0-9a-f]{64}$/
const identity = /^[a-z0-9]+(?:-[a-z0-9]+)*$/
const selectionModes = ['fast', 'full', 'explicit'] as const
type SelectionMode = typeof selectionModes[number]

function nodeCommand(entry: string, args: string[], { env = process.env, timeout = 60_000 }: { env?: NodeJS.ProcessEnv, timeout?: number } = {}) {
  const result = spawnSync(effectiveNode(), ['--experimental-transform-types', entry, ...args], { env, timeout, encoding: 'utf8', maxBuffer: 32 * 1024 * 1024 })
  if (result.error) throw result.error
  if (result.status !== 0) throw new Error(result.stderr.trim() || `命令失败（退出码 ${result.status ?? result.signal}）`)
  return result.stdout.trim() ? JSON.parse(result.stdout) : null
}

function evaluationStore(repo: string, command: string, ...args: string[]) {
  const service = platformServiceRoot(PROGRAM_ROOT)
  const entry = evaluationIoEntry(service)
  if (!entry) {
    if (command === 'mode' && !process.env.HARNESS_PLATFORM_SERVICE_ROOT) return false
    throw new Error(`评测存储 CLI 入口缺失：${service}`)
  }
  return nodeCommand(entry.file, [command, '--data-root', repo, ...args], {
    env: { ...process.env, HEP_ROOT: service, HARNESS_PROGRAM_ROOT: service },
  })
}

let pgMode: boolean | undefined
export function evaluationPgEnabled() {
  if (pgMode === undefined) {
    pgMode = evaluationStore(assetRoot(), 'mode') === true
  }
  return pgMode
}

export function runsRoot(repo: string) {
  return evaluationPgEnabled() ? workspaceLocalPath(repo, 'evaluation-staging') : join(repo, 'evolution', 'runs')
}

function storeSealedRun(repo: string, runId: string) {
  if (!evaluationPgEnabled()) return
  const receipt = evaluationStore(repo, 'seal', '--run', runId)
  writeWorkspaceFile(repo, join(runsRoot(repo), runId, '.postgres-sealed.json'), JSON.stringify(receipt) + '\n')
}

export function evaluationImplementation() {
  return Object.fromEntries(evaluationImplementationFiles(PROGRAM_ROOT, platformServiceRoot(PROGRAM_ROOT))
    .map(([name, path]) => [name, isFile(path) ? digest(readFileSync(path)) : null]))
}

export const businessRootExclusions = (contract: JsonMap) => contract.variant_id ? ['variant.json'] : ['variants']
const harnessTreeNames = ['workspace', 'presets', 'managed'] as const

function harnessTree(contract: JsonMap, name: typeof harnessTreeNames[number]) {
  const source = businessSourcePaths(contract)
  const path = source[name]
  const missingWorkspace = name === 'workspace' && path === undefined
  const missingOptionalPlugins = name === 'managed' && source.optionalManaged && (!path || !pathInfo(path))
  if (missingWorkspace || missingOptionalPlugins) {
    const empty = 'sha256:' + digest('[]')
    return { tree_sha256: empty, directory_sha256: empty, file_count: 0, total_bytes: 0, files: [], directories: [] }
  }
  if (!path) throw new Error('评测资产目录缺失：' + name)
  return externalTreeDigest(path)
}

export function validateRequiredMcpTools(value: string[], executor?: string | null) {
  if (!Array.isArray(value) || value.some(name => typeof name !== 'string' || !/^mcp__[A-Za-z0-9_-]{1,59}$/.test(name)) || new Set(value).size !== value.length) throw new Error('必需 MCP 工具须使用唯一的原生公开工具名')
  if (value.length && executor !== 'api') throw new Error('必需 MCP 工具的会话就绪检查仅支持 API 评测')
  return [...value].sort()
}

export function runInputFingerprint(contract: JsonMap, sourceDigest: string, cases: JsonMap[], modelPolicy?: string | null,
  { sourceDiagnosis = 'always', requiredMcpTools }: { sourceDiagnosis?: string, requiredMcpTools?: string[] } = {}) {
  const inputs: unknown[] = [contract.source_id, contract.source_ref ?? null, sourceDigest, casesDigest(cases),
    modelPolicy ? digest(readFileSync(modelPolicy)) : null, contract.image ?? {}]
  if ('evaluation_instance' in contract) inputs.push(contract.evaluation_instance)
  if ('independent_evaluation' in contract) inputs.push(['independent_evaluation', contract.independent_evaluation])
  if (sourceDiagnosis !== 'always') inputs.push(['source_diagnosis_mode', sourceDiagnosis])
  if (requiredMcpTools?.length) inputs.push(['required_mcp_tools', requiredMcpTools])
  return digest(JSON.stringify(inputs))
}

export function evaluationInstanceContract(contract: JsonMap, name: string, binding: JsonMap): JsonMap {
  const fields = ['name', 'container_id', 'started_at', 'asset_digest', 'runtime_generation'], imageFields = ['local_image_tag', 'image_id', 'build_fingerprint', 'platform']
  if (!objectKeysAre(binding, [...fields, 'image']) || binding.name !== name) throw new Error('既有实例评测缺少实际运行身份')
  const image = binding.image, sha = /^sha256:[0-9a-f]{64}$/
  if (!objectKeysAre(image, imageFields) || ![...Object.values(image), ...fields.map(field => binding[field])].every(textValue)
    || !hex.test(binding.container_id) || ![binding.asset_digest, image.image_id, image.build_fingerprint].every(value => sha.test(value))) throw new Error('既有实例评测的镜像或运行身份无效')
  return { ...contract, image: Object.fromEntries(imageFields.map(field => [field, image[field]])),
    evaluation_instance: Object.fromEntries(fields.map(field => [field, binding[field]])) }
}

function validateFrozenIdentity(manifest: JsonMap, inputs?: JsonMap) {
  let parsed: ReturnType<typeof businessSourceIdentity>
  try { parsed = businessSourceIdentity(manifest.source_id) }
  catch { throw new Error('Run 清单的业务来源身份无效') }
  const [agent, variant, revision] = parsed
  if (manifest.agent_id !== agent) throw new Error('Run 清单的 Agent 与业务来源身份冲突')
  const expected: JsonMap = { agent_id: agent, source_id: manifest.source_id, experiment_id: manifest.source_id, run_id: manifest.run_id }
  if (variant) {
    if (!revision) throw new Error('变体 Run 须绑定固定 Git 提交')
    Object.assign(expected, { variant_id: variant, source_ref: 'git:' + revision, source_path: `agents/${agent}/variants/${variant}` })
    if (inputs && ['variant_id', 'source_ref', 'source_path'].some(key => inputs[key] !== expected[key])) throw new Error('变体 Run 缺少匹配的冻结来源记录')
  }
  for (const record of [manifest, inputs]) {
    if (record && Object.entries(expected).some(([key, value]) => key in record && record[key] !== value)) throw new Error('冻结来源 Agent、版本或 Run 身份与实际 Run 不一致')
  }
}

export function readRunManifest(path: string) {
  if (pathInfo(path)?.isSymbolicLink() || pathInfo(dirname(path))?.isSymbolicLink()) throw new Error('Run 清单不能是符号链接')
  const manifest = readFlatYaml(path), runId = basename(dirname(path))
  if (!RUN_ID.test(runId) || manifest.run_id !== runId) throw new Error('run.yaml 的 run_id 缺失或与目录不一致')
  if (!isOn(RUN_STATUSES, manifest.status)) throw new Error('run.yaml 的 status 缺失或无效')
  validateFrozenIdentity(manifest)
  return manifest
}

export function readFrozenInputs(runDir: string, manifest = readRunManifest(join(runDir, 'run.yaml'))) {
  const path = join(runDir, 'inputs.lock.json')
  if (pathInfo(path)?.isSymbolicLink()) throw new Error('inputs.lock.json 不能是符号链接')
  const inputs: unknown = JSON.parse(readFileSync(path, 'utf8'))
  if (!isObject(inputs)) throw new Error('inputs.lock.json 必须是对象')
  validateFrozenIdentity(manifest, inputs)
  return inputs
}

function loadRun(repo: string, runId: string) {
  if (!RUN_ID.test(runId)) throw new Error('run 必须是 run-<UUIDv4>')
  const run = join(runsRoot(repo), runId)
  if (!pathInfo(run)?.isDirectory()) throw new Error(`unknown run: ${runId}`)
  return { run, manifest: readRunManifest(join(run, 'run.yaml')) }
}

function selectedInputIds(inputs: JsonMap) {
  const cases = inputs.evaluation_cases
  if (!Array.isArray(cases) || !cases.length || cases.some(item => !textValue(item?.case_id))) throw new Error('inputs.lock.json 缺少有效的 Case 锁定')
  return new Set<string>(cases.map(item => item.case_id))
}

function validateTrialRow(runId: string, row: JsonMap, cases: Set<string>, run: string) {
  const fields = ['run_id', 'trial_id', 'input_id', 'execution_status', 'verdict', 'observation', 'evidence_ref']
  const missing = fields.filter(field => !Object.hasOwn(row, field))
  if (missing.length) throw new Error('trial row missing fields: ' + missing.join(', '))
  if (row.run_id !== runId) throw new Error('trial row run_id must match the selected Run')
  for (const field of ['trial_id', 'input_id', 'observation']) if (!textValue(row[field])) throw new Error(`${field} must be a non-empty string`)
  if (!cases.has(row.input_id)) throw new Error("input_id must be selected by this Run's evaluation contract")
  if (!isOn(EXECUTION_STATUSES, row.execution_status)) throw new Error('execution_status must be one of completed/error/skipped')
  if (!isOn(VERDICTS, row.verdict)) throw new Error('verdict must be one of passed/failed/inconclusive')
  if (row.execution_status !== 'completed' && row.verdict !== 'inconclusive') throw new Error('error/skipped execution must have inconclusive verdict')
  if (row.execution_status === 'error' && !textValue(row.failure_reason)) throw new Error('error execution must carry failure_reason')
  validateEvidenceRef(run, row.evidence_ref)
}

function loadGaps(runDir: string, runId: string) {
  const rows = trialRows(join(runDir, 'gaps.jsonl')), names = new Set<string>()
  const required = ['gap_id', 'run_id', 'classification', 'title', 'observed', 'next_step']
  for (const row of rows) {
    if (!has(row, required) || Object.keys(row).some(key => key !== 'evidence_ref' && !required.includes(key)) || !textValue(row.gap_id)
      || !row.gap_id.startsWith('gap-') || names.has(row.gap_id) || row.run_id !== runId || !isOn(GAP_CLASSIFICATIONS, row.classification)
      || ![row.title, row.observed, row.next_step].every(textValue)) throw new Error('gaps.jsonl 包含无效研究缺口')
    if ('evidence_ref' in row) validateEvidenceRef(runDir, row.evidence_ref)
    names.add(row.gap_id)
  }
  return rows
}

function freezeReviewContract(repo: string, agentId: string, run: string, modelPolicy: string | undefined, contract: JsonMap) {
  const [projected, policy] = prepareReviewModelPolicy(repo, agentId, modelPolicy, { contract })
  const content = Buffer.from(jsonText(projected)), path = 'evidence/analysis/model-policy.json', target = join(run, path)
  mkdirSync(dirname(target), { recursive: true })
  writeFileSync(target, content, { flag: 'wx' })
  chmodSync(target, 0o444)
  return { schema_version: 1, effect_scope: 'business-evidence', source_scope: 'frozen-harness', model_route: policy.default,
    model_policy_sha256: policy.sha256, model_policy_snapshot: { path, sha256: digest(content) } }
}

function freezeHarnessReview(repo: string, contract: JsonMap, candidate: string, sourceDigest: string) {
  const manifest = join(candidate, 'harness.yaml')
  if (!isFile(manifest)) return
  const document = yaml.load(readFileSync(manifest, 'utf8'))
  const declared = isObject(document) ? document.asset_builds : undefined
  if (declared === undefined) return
  if (!isObject(declared)) throw new Error('受控构建审读声明格式无效')
  const expected = new Set<string>()
  const plugins = relative(candidate, contract.managed) + '/'
  for (const [entry, receipt] of Object.entries(declared)) {
    const output = safeRelativePath(entry).replace(/\.ts$/, '.mjs')
    if (!entry.startsWith(plugins) || !entry.endsWith('.ts') || entry.endsWith('.d.ts')
      || !isObject(receipt) || receipt.entry_path !== entry || receipt.output_path !== output) {
      throw new Error('受控构建审读声明格式无效')
    }
    expected.add(output)
  }
  if (!expected.size) return
  let evidence: JsonMap
  try { evidence = nodeCommand(join(ADAPTER, 'harness-runtime.mts'), ['--build-evidence', repo, contract.source_id], { timeout: 30_000 }) }
  catch (error) { throw new Error('无法核验已声明的受控制品，评审尚未开始。' + processErrorDetail((error as Error).message, '核验命令未提供错误说明')) }
  if (!isObject(evidence) || evidence.schema_version !== 1 || !Array.isArray(evidence.generated) || !Array.isArray(evidence.sources)) throw new Error('受控构建审读证据格式无效')
  if (evidence.generated.length !== expected.size || evidence.generated.some((item: JsonMap) => !expected.delete(item?.path))) throw new Error('未能核验全部已声明的受控制品，评审尚未开始，请重新构建后再预览')
  if (evidence.candidate_sha256 !== sourceDigest) throw new Error('受控构建审读证据与本次 Candidate 不一致，评审尚未开始')
  return evidence
}

function baselineRef(value: string) {
  return value === 'none:first-business-run' || /^(?:git:[0-9a-f]{40}|release:[a-z0-9]+(?:-[a-z0-9]+)*-v[0-9]+\.[0-9]+\.[0-9]+(?:-[0-9A-Za-z.-]+)?)$/.test(value)
}

type Init = {
  runId?: string, source: string, sourceRef?: string, evaluationSource?: 'source' | 'current', independent?: string,
  mcpFixture?: string, requiredMcpTools: string[], caseIds: string[], patterns: string[], resolveCases: boolean, kind: string,
  baseline?: string, model?: string, modelPolicy?: string, expectedInputs?: string, instanceName?: string, instanceRuntime?: string,
  concurrency: number, parallelCases: string[], executor?: string, comparison?: string, selectionMode: SelectionMode,
  reviewMode?: 'ai' | 'none', sourceDiagnosis: string
}

function initialCases(evaluation: ReturnType<typeof loadEvaluation>, args: Init): JsonMap[] {
  if (args.resolveCases) {
    if (args.caseIds.length || Boolean(args.patterns.length) !== (args.selectionMode === 'explicit')) throw new Error('Run 必须明确使用档位或 Case 模式选择')
    return selectEvaluationCases(evaluation, args.selectionMode, { patterns: args.patterns })
  }
  if (args.patterns.length) throw new Error('Case 模式须从评测入口传给 Run 初始化')
  return selectEvaluationCases(evaluation, args.selectionMode, { caseIds: args.caseIds })
}

function initializeRunDirectory(runs: string, run: string, independent: boolean) {
  if (independent) {
    mkdirSync(dirname(runs), { recursive: true, mode: 0o700 })
    mkdirSync(runs, { recursive: true, mode: 0o700 })
  } else mkdirSync(runs, { recursive: true })
  const descriptor = directoryLock(runs)
  try { mkdirSync(run, { mode: independent ? 0o700 : 0o777 }) }
  finally { closeSync(descriptor) }
}

function directoryLock(path: string) {
  const descriptor = openSync(path, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW)
  try {
    const result = spawnSync('flock', ['--exclusive', '3'], { stdio: ['ignore', 'ignore', 'pipe', descriptor] })
    if (result.error) throw result.error
    if (result.status !== 0) throw new Error('评测 Run 文件锁失败')
    return descriptor
  } catch (error) { closeSync(descriptor); throw error }
}

async function requireComparisonSource(repo: string, runId: string, agentId?: string, caseId?: string) {
  const view = await withPlatformOwner(() => readRunView(repo, runId, caseId))
  if (agentId && view.manifest.agent_id !== agentId) throw new Error('只能比较同一 Agent 的 Run')
  if (!isOn(FINAL_STATUSES, view.manifest.status)) throw new Error('对照 Run 必须已封存')
  for (const [field, name] of [['results_sha256', 'results.jsonl'], ['summary_sha256', 'summary.json'], ['analysis_sha256', 'analysis.json'], ['report_sha256', 'report.md']]) {
    const expected = (view.manifest as JsonMap)[field]
    if (typeof expected !== 'string' || !hex.test(expected)) throw new Error(`对照 Run 缺少有效 ${field}`)
    let observed: string
    try { observed = (await withPlatformOwner(() => readRunEvidenceFile(repo, runId, name))).source_sha256 }
    catch (error) {
      if (name !== 'results.jsonl' || (error as { code?: string }).code !== 'not_found') throw new Error(`对照 Run 缺少有效 ${name}`, { cause: error })
      observed = digest(Buffer.alloc(0))
    }
    if (expected !== observed) throw new Error(`对照 Run ${name} 摘要不匹配`)
  }
  const fixture = (view.source as JsonMap).mcp_fixture
  if (fixture && fixture.sha256 !== (await withPlatformOwner(() => readRunEvidenceFile(repo, runId, 'evidence/mcp-fixture.json'))).source_sha256) {
    throw new Error('对照 Run MCP fixture 原始字节缺失或摘要不匹配')
  }
  return view
}

function writeInputFixtures(run: string, candidate: string, contract: JsonMap, inputs: JsonMap, fixturePath?: string) {
  if (fixturePath) {
    const frozen = readFileSync(fixturePath)
    const projected = nodeCommand(join(ADAPTER, 'mcp-fixture.mts'), ['fixture', candidate, fixturePath], { timeout: 30_000 })
    inputs.mcp_fixture = projected.metadata
    if (inputs.mcp_fixture.sha256 !== digest(frozen)) throw new Error('MCP fixture 在创建 Run 时变化')
    mkdirSync(join(run, 'evidence'), { recursive: true })
    writeFileSync(join(run, 'evidence/mcp-fixture.json'), frozen)
  }
  const external = join(contract.managed, 'compute-workflow/fixtures.json'), stat = pathInfo(external)
  if (!stat) return
  if (!stat.isFile()) throw new Error('外部输入样本必须是 Candidate 内普通文件')
  const frozen = readFileSync(external), mode = JSON.parse(frozen.toString('utf8')).mode
  if (!['mock-replay', 'replay'].includes(mode)) throw new Error('外部输入样本必须明确标记 mock-replay 或 replay')
  inputs.external_inputs = { mode, fixture_sha256: digest(frozen) }
  mkdirSync(join(run, 'evidence'), { recursive: true })
  writeFileSync(join(run, 'evidence/external-inputs.json'), frozen)
}

function writeRoleSnapshot(run: string, inputs: JsonMap, managed: string) {
  const role = join(managed, 'role-tool-matrix.yaml'), stat = pathInfo(role)
  const declarations = inputs.harness_trees.managed.files.filter((item: JsonMap) => item.path === 'role-tool-matrix.yaml')
  if (!stat && !declarations.length) return
  if (!stat?.isFile() || declarations.length !== 1) throw new Error('本地能力声明必须与已锁 Harness 中的普通文件一致')
  const bytes = readFileSync(role)
  if (bytes.length !== declarations[0].size || digest(bytes) !== declarations[0].sha256) throw new Error('本地能力声明在创建 Run 时变化')
  const snapshot = 'evidence/managed/role-tool-matrix.yaml'
  const target = join(run, snapshot)
  mkdirSync(dirname(target), { recursive: true })
  writeFileSync(target, bytes)
  inputs.managed_role_snapshot = snapshot
}

function readRequestedIndependent(repo: string, args: Init) {
  if (!args.independent) return
  if (!args.sourceRef || args.evaluationSource || args.instanceName) throw new Error('独立评测必须固定 Git 提交、使用新实例并单独指定评测资产')
  if (!args.expectedInputs) throw new Error('独立评测须使用原预览的冻结输入摘要')
  return readIndependentEvaluation(repo, args.independent, args.source, { sharedEvaluationStore: evaluationPgEnabled() })
}

function resolveRunSource(repo: string, args: Init) {
  let contract = resolveSource(args.source, { repo, sourceRef: args.sourceRef, evaluationSource: args.evaluationSource })
  if (args.instanceName) {
    if (!args.instanceRuntime) throw new Error('复用既有实例需从评测入口取得实际运行身份')
    contract = evaluationInstanceContract(contract, args.instanceName, JSON.parse(args.instanceRuntime))
  } else if (args.instanceRuntime) throw new Error('实际运行身份必须绑定既有评测实例')
  else if (!args.mcpFixture) contract.image = { ...contract.image, ...selectedWorkspaceImage(repo) }
  const { agent_id: agent, source_id: source } = contract
  if (contract.source_kind !== 'business' || !textValue(source) || !source.startsWith('business:')) throw new Error('当前评测只接受固定 business:<agent-id>@<commit> 来源')
  if (!textValue(agent)) throw new Error('business 来源缺少 Agent 身份')
  if (contract.variant_id && !contract.source_ref) throw new Error('变体评测须使用已冻结的 Git 提交')
  return { contract, agent, source }
}

function checkCaseSchedule(args: Init, cases: JsonMap[]) {
  const selected = new Set(cases.map(item => item.case_id))
  if (!Number.isInteger(args.concurrency) || args.concurrency < 1 || args.concurrency > 8 || new Set(args.parallelCases).size !== args.parallelCases.length
    || args.parallelCases.some(id => !selected.has(id))) throw new Error('Case 调度参数无效')
  if ((args.concurrency !== 1 || args.parallelCases.length) && args.executor !== 'api') throw new Error('Case 并发仅支持 API 执行器')
}

async function planRunInputs(repo: string, args: Init) {
  const reviewMode = args.reviewMode ?? (args.selectionMode === 'full' ? 'ai' : 'none')
  const sourceDiagnosis = sourceDiagnosisMode(args.sourceDiagnosis, { executor: args.executor, reviewMode })
  const requiredMcpTools = validateRequiredMcpTools(args.requiredMcpTools, args.executor)
  const independent = readRequestedIndependent(repo, args)
  if (evaluationPgEnabled()) evaluationStore(repo, 'verify')
  const allocatedId = process.env.HARNESS_EVAL_RUN_ID
  if (args.runId && allocatedId && args.runId !== allocatedId) throw new Error('--run-id 与 HARNESS_EVAL_RUN_ID 不一致')
  const runId = args.runId || allocatedId || 'run-' + randomUUID()
  if (!RUN_ID.test(runId) || runId !== runId.toLowerCase()) throw new Error('run_id 必须是小写 run-UUIDv4')
  const { contract, agent, source } = resolveRunSource(repo, args)
  const baseline = args.baseline || 'none:first-business-run'
  if (!baselineRef(baseline)) throw new Error('baseline_ref must be git:<commit>, release:<id> or none:first-business-run')
  const evaluationPath = independent?.path ?? contract.evaluation_path ?? join(contract.reference_root ?? repo, 'evaluation.md')
  const evaluationRef = independent ? containedRelative(repo, evaluationPath) : (contract.evaluation_source_path ?? `agents/${agent}/evaluation.md`)
  if (independent) contract.independent_evaluation = independent.receipt
  const evaluation = independent?.evaluation ?? loadEvaluation(evaluationPath), cases = initialCases(evaluation, args)
  checkCaseSchedule(args, cases)
  if (args.comparison) await requireComparisonSource(repo, args.comparison, agent)
  const candidate = dirname(contract.candidate_root), exclusions = businessRootExclusions(contract)
  const frozenDigest = candidateDigest(candidate, exclusions)
  if (args.expectedInputs && args.expectedInputs !== runInputFingerprint(contract, frozenDigest, cases, args.modelPolicy, { sourceDiagnosis, requiredMcpTools })) {
    throw new Error('评测来源、用例、模型策略、源码诊断策略、必需 MCP 工具或 Runtime 在预览后已变化，请重新预览')
  }
  return { reviewMode, sourceDiagnosis, requiredMcpTools, independent, runId, contract, agent, source, baseline,
    evaluationPath, evaluationRef, evaluation, cases, candidate, exclusions, frozenDigest }
}

function freezeRunInputs(repo: string, run: string, args: Init, plan: Awaited<ReturnType<typeof planRunInputs>>, variant: JsonMap) {
  const { reviewMode, sourceDiagnosis, requiredMcpTools, independent, runId, contract, agent, source, baseline,
    evaluationPath, evaluation, cases, candidate, exclusions, frozenDigest } = plan
  const version = gitVersion(repo), businessVersion = gitVersion(contract.business_repository)
  const inputs: JsonMap = {
    schema_version: '2.0', run_id: runId, source_id: source, source_kind: contract.source_kind, ...variant,
    baseline_ref: baseline, candidate_sha256: frozenDigest, runtime_image: contract.image ?? {},
    ...(args.instanceName ? { evaluation_instance: contract.evaluation_instance } : {}), created_at: utcNow(),
    harness_trees: Object.fromEntries(harnessTreeNames.map(name => [name, harnessTree(contract, name)])),
    reference_tree: contract.reference_root ? externalTreeDigest(contract.reference_root, exclusions) : null,
    evaluation_sha256: casesDigest(cases), evaluation_cases: cases, case_catalog: evaluation.catalog, selection_mode: args.selectionMode, review_mode: reviewMode,
    ...(sourceDiagnosis !== 'always' ? { source_diagnosis_mode: sourceDiagnosis } : {}), ...(requiredMcpTools.length ? { required_mcp_tools: requiredMcpTools } : {}),
    configured_capabilities: contract.config_markers, declared_guard: contract.guard ?? null,
    ...('business_entry' in contract ? { business_entry: contract.business_entry } : {}), evaluation_implementation: evaluationImplementation(),
    dependency_env: Object.fromEntries([...contract.required_env_names, ...contract.optional_env_names].map((name: string) => [name, Boolean(process.env[name])])),
    git_version: version, program_origin: { ...gitVersion(PROGRAM_ROOT), root: PROGRAM_ROOT },
    asset_origin: { ...version, workspace_id: workspaceId(repo), candidate_sha256: frozenDigest }, evaluation_path: evaluationPath,
  }
  const model = reviewModelContract(args.executor, reviewMode)
  if (model) inputs[model] = freezeReviewContract(repo, agent, run, args.modelPolicy, contract)
  if (model === 'review_contract') {
    const review = freezeHarnessReview(repo, contract, candidate, frozenDigest)
    if (review) inputs.harness_review = review
  }
  if (args.evaluationSource) inputs.evaluation_source = args.evaluationSource
  if (independent) inputs.independent_evaluation = independent.receipt
  writeRoleSnapshot(run, inputs, contract.managed)
  if (contract.source_ref) Object.assign(inputs, { source_ref: contract.source_ref,
    source_snapshot_root: containedRelative(repo, contract.source_snapshot_root), candidate_path: containedRelative(repo, candidate) })
  inputs.business_origin = { repository: contract.business_repository, tag: contract.source_tag ?? null,
    commit: contract.source_ref || businessVersion.commit, dirty: contract.source_tag ? false : businessVersion.dirty }
  if (candidateDigest(candidate, exclusions) !== frozenDigest) throw new Error('Candidate changed while locking review inputs')
  writeInputFixtures(run, candidate, contract, inputs, args.mcpFixture)
  if (args.model) inputs.model = args.model
  if (args.executor) inputs.executor = args.executor
  if (args.concurrency !== 1 || args.parallelCases.length) inputs.case_schedule = { concurrency: args.concurrency, parallel_cases: args.parallelCases }
  if (args.comparison) inputs.compare_to_run_id = args.comparison
  return inputs
}

export async function initializeRun(repo: string, args: Init) {
  const plan = await planRunInputs(repo, args)
  const { runId, independent, contract, agent, source, baseline, evaluationRef } = plan
  const runs = runsRoot(repo), run = join(runs, runId)
  initializeRunDirectory(runs, run, Boolean(independent))
  const marker = join(run, '.initialization.json')
  try {
    let processStart: string | null = null
    try { processStart = readFileSync(`/proc/${process.pid}/stat`, 'utf8').match(/\) (.*)/)?.[1].split(/\s+/)[19] ?? null } catch { /* /proc is unavailable outside Linux */ }
    writeFileSync(marker, jsonText({ schema_version: '1.0', run_id: runId, workspace_id: workspaceId(repo), asset_root: realpathSync(repo),
      pid: process.pid, parent_pid: process.ppid, process_start: processStart, request_sha256: process.env.HARNESS_EVAL_REQUEST_SHA256 ?? null }))
    const variant = contract.variant_id ? { source_path: contract.source_path, variant_id: contract.variant_id } : {}
    const inputs = freezeRunInputs(repo, run, args, plan, variant)
    writeFileSync(join(run, 'inputs.lock.json'), jsonText(inputs), { flag: 'wx' })
    const manifest: Record<string, string> = { schema_version: '2.0', run_id: runId, experiment_id: source, agent_id: agent,
      kind: args.kind, status: 'planned', created_at: utcNow(), source_id: source, baseline_ref: baseline, evaluation_ref: evaluationRef }
    if (contract.variant_id) Object.assign(manifest, variant, { source_ref: contract.source_ref })
    writeFlatYaml(repo, join(run, 'run.yaml'), manifest)
  } catch (error) {
    if (!pathInfo(join(run, 'run.yaml'))) rmSync(run, { recursive: true, force: true })
    throw error
  }
  try { rmSync(marker, { force: true }) } catch { /* A committed Run can retain the initialization marker for recovery. */ }
  return runId
}

async function withPlatformOwner<T>(read: () => Promise<T>): Promise<T> {
  const service = platformServiceRoot(PROGRAM_ROOT)
  if (service === PROGRAM_ROOT) return read()
  const names = ['HEP_ROOT', 'HARNESS_PROGRAM_ROOT'] as const
  const previous = names.map(name => [name, process.env[name]] as const)
  try {
    for (const name of names) process.env[name] = service
    return await read()
  } finally {
    for (const [name, value] of previous) {
      if (value === undefined) delete process.env[name]
      else process.env[name] = value
    }
  }
}

async function withRunLock<T>(repo: string, runId: string, action: (run: string, manifest: Record<string, string>) => Promise<T> | T): Promise<T> {
  const { run } = loadRun(repo, runId)
  const descriptor = directoryLock(run)
  try { return await action(run, readRunManifest(join(run, 'run.yaml'))) }
  finally { closeSync(descriptor) }
}

export function recordTrial(repo: string, runId: string, trial: unknown) {
  return withRunLock(repo, runId, (run, manifest) => {
    if (isOn(FINAL_STATUSES, manifest.status)) throw new Error('finalized Run refuses new results')
    if (!isObject(trial)) throw new Error('trial must be a JSON object')
    const inputs = readFrozenInputs(run, manifest)
    validateTrialRow(runId, trial, selectedInputIds(inputs), run)
    if (trial.verdict === 'passed') {
      const required = inputs.evaluation_cases.find((item: JsonMap) => item.case_id === trial.input_id)
      const gap = missingToolReceipt(run, required)
      if (gap) Object.assign(trial, { verdict: 'inconclusive', observation: gap })
    }
    const results = join(run, 'results.jsonl')
    if (pathInfo(results)?.isSymbolicLink()) throw new Error('results.jsonl 不能是符号链接')
    if (trialRows(results).some(row => row.trial_id === trial.trial_id)) throw new Error('trial_id duplicated inside the Run')
    appendJsonLine(results, trial)
    if (manifest.status === 'planned') writeFlatYaml(repo, join(run, 'run.yaml'), { ...manifest, status: 'running' })
    return runId
  })
}

export function recordGap(repo: string, runId: string, { classification, title, observed, nextStep, evidence }: {
  classification: string, title: string, observed: string, nextStep: string, evidence?: string
}) {
  return withRunLock(repo, runId, (run, manifest) => {
    if (isOn(FINAL_STATUSES, manifest.status)) throw new Error('finalized Run refuses new gaps')
    if (!isOn(GAP_CLASSIFICATIONS, classification)) throw new Error('研究缺口分类无效')
    if (![title, observed, nextStep].every(textValue)) throw new Error('gap 必须提供非空标题、观察和下一步')
    const gap = { gap_id: 'gap-' + randomUUID(), run_id: runId, classification, title: title.trim(), observed: observed.trim(),
      next_step: nextStep.trim(), ...(evidence ? { evidence_ref: evidence.trim() } : {}) }
    if (evidence) validateEvidenceRef(run, evidence)
    appendJsonLine(join(run, 'gaps.jsonl'), gap)
    return gap.gap_id
  })
}

function verifyRunSource(repo: string, manifest: JsonMap, inputs: JsonMap) {
  const checks: JsonMap[] = []
  function check(component: string, expected: unknown, read: () => string) {
    try {
      if (typeof expected !== 'string' || !hex.test(expected)) throw new Error('Run did not record a source digest')
      const actual = read()
      checks.push({ component, status: actual === expected ? 'matched' : 'changed', expected_sha256: expected, actual_sha256: actual })
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      checks.push({ component, status: 'unavailable', expected_sha256: expected ?? null, actual_sha256: null,
        error_type: code === 'ENOENT' ? 'FileNotFoundError' : code === 'EACCES' ? 'PermissionError' : 'ValueError' })
    }
  }
  let selected: JsonMap | undefined
  try { selected = resolveSource(inputs.source_id, { repo, sourceRef: inputs.source_ref }) }
  catch { /* A disappeared or invalid source is an unavailable observation. */ }
  check('candidate', inputs.candidate_sha256, () => {
    if (!selected) throw new Error('Run source can no longer be resolved')
    return candidateDigest(dirname(selected.candidate_root), businessRootExclusions(selected))
  })
  if (inputs.independent_evaluation != null) {
    const individual = inputs.independent_evaluation
    check('independent_evaluation', individual.evaluation_sha256, () => readIndependentEvaluation(repo, individual.manifest_sha256, inputs.source_id,
      { sharedEvaluationStore: evaluationPgEnabled() }).receipt.evaluation_sha256)
  }
  if (inputs.mcp_fixture) check('mcp_fixture', inputs.mcp_fixture.sha256, () => digest(readFileSync(join(runsRoot(repo), manifest.run_id, 'evidence/mcp-fixture.json'))))
  for (const name of harnessTreeNames) {
    const tree = inputs.harness_trees?.[name]
    check(name, isObject(tree) ? digest(sortedJson(tree)) : null, () => {
      if (!selected) throw new Error('Run source can no longer be resolved')
      return digest(sortedJson(harnessTree(selected, name)))
    })
  }
  if (isObject(inputs.evaluation_implementation)) check('evaluation_implementation', digest(sortedJson(inputs.evaluation_implementation)), () => digest(sortedJson(evaluationImplementation())))
  const status = checks.some(item => item.status === 'changed') ? 'changed' : checks.some(item => item.status === 'unavailable') ? 'unavailable' : 'matched'
  return { status, reason: status === 'matched' ? null : 'source-' + status, checks }
}

function countsFor<T extends string>(keys: readonly T[]): Record<T, number> {
  return Object.fromEntries(keys.map(key => [key, 0])) as Record<T, number>
}

function trialOutcomes(runId: string, run: string, status: string, trials: JsonMap[], inputs: JsonMap) {
  const cases = selectedInputIds(inputs), execution = countsFor(EXECUTION_STATUSES), verdicts = countsFor(VERDICTS)
  const observed = new Set<string>(), evidenceGaps = new Set<string>(inputs.evaluation_cases.filter((item: JsonMap) => missingToolReceipt(run, item)).map((item: JsonMap) => item.case_id))
  for (const trial of trials) {
    validateTrialRow(runId, trial, cases, run)
    observed.add(trial.input_id)
    execution[trial.execution_status as keyof typeof execution]++
    verdicts[trial.verdict as keyof typeof verdicts]++
  }
  if (status === 'completed' && observed.size !== cases.size) throw new Error('completed Run must record every selected Case')
  if (trials.some(trial => trial.verdict === 'passed' && evidenceGaps.has(trial.input_id))) throw new Error('缺少冻结用例要求的成功工具回执，无法封存通过结论')
  const overall = verdicts.failed ? 'failed' : verdicts.inconclusive || !trials.length ? 'inconclusive' : 'passed'
  return { execution, verdicts, overall }
}

export function finalizeRun(repo: string, runId: string, status: string) {
  if (!isOn(FINAL_STATUSES, status)) throw new Error('Run 终态无效')
  return withRunLock(repo, runId, async (run, manifest) => {
    if (isOn(FINAL_STATUSES, manifest.status)) {
      if (!evaluationPgEnabled()) throw new Error('Run is already finalized')
      storeSealedRun(repo, runId)
      return runId
    }
    const results = join(run, 'results.jsonl'), trials = trialRows(results), inputs = readFrozenInputs(run, manifest)
    const machine = trialOutcomes(runId, run, status, trials, inputs), source = verifyRunSource(repo, manifest, inputs)
    const finalStatus = status === 'completed' && source.status !== 'matched' ? 'failed' : status
    const analysisPath = join(run, 'analysis.json'), hasAnalysis = isFile(analysisPath)
    if (pathInfo(analysisPath)?.isSymbolicLink()) throw new Error('analysis.json 不能是符号链接')
    const analysis = hasAnalysis ? JSON.parse(readFileSync(analysisPath, 'utf8')) : await analyze(run, trials, inputs, { status: finalStatus })
    await validateAnalysis(analysis, run, trials, inputs, { repo })
    const reviewMode = inputs.review_mode ?? (inputs.selection_mode === 'full' ? 'ai' : 'none')
    if (finalStatus === 'completed' && reviewMode === 'ai' && analysis.review_status !== 'completed') throw new Error('已请求 AI 复核的 Run 必须完成全部已选 Case 的证据复核后才能标记 completed')
    if (!hasAnalysis) writeWorkspaceFile(repo, analysisPath, jsonText(analysis))
    const review = summarizeReview(analysis)
    const effective = finalStatus !== 'completed' ? 'inconclusive'
      : review.status === 'completed' ? review.overall_verdict : review.status === 'not_requested' ? machine.overall : 'inconclusive'
    const summary: JsonMap = { schema_version: 'review_contract' in inputs ? '4.0' : '3.0', run_id: runId, trial_count: trials.length,
      execution_status_counts: machine.execution, machine_trial_verdict_counts: machine.verdicts, machine_overall_verdict: machine.overall,
      review_status: review.status, reviewed_case_count: review.case_count, reviewed_case_verdict_counts: review.verdict_counts,
      reviewed_overall_verdict: review.overall_verdict, effective_verdict: effective, source_verification: source }
    if ('review_contract' in inputs) summary.source_diagnosis = summarizeSourceDiagnosis(analysis)
    const gaps = loadGaps(run, runId), summaryPath = join(run, 'summary.json')
    writeWorkspaceFile(repo, summaryPath, jsonText(summary))
    Object.assign(manifest, { status: finalStatus, finished_at: utcNow() })
    let comparison: string | undefined
    if (inputs.compare_to_run_id) {
      const left = await requireComparisonSource(repo, inputs.compare_to_run_id, manifest.agent_id)
      const right = await withPlatformOwner(() => readRunView(repo, runId))
      comparison = compareFrozenRunsWithReport(left as unknown as View, right as unknown as View).markdown
    }
    const report = join(run, 'report.md')
    if (pathInfo(report)?.isSymbolicLink()) throw new Error('report.md 不能是符号链接')
    writeWorkspaceFile(repo, report, renderRunReport(manifest, summary, trials, inputs, analysis, gaps, comparison))
    Object.assign(manifest, {
      results_sha256: digest(isFile(results) ? readFileSync(results) : Buffer.alloc(0)), summary_sha256: digest(readFileSync(summaryPath)),
      report_sha256: digest(readFileSync(report)), analysis_sha256: digest(readFileSync(analysisPath)),
    })
    const artifacts = join(run, 'artifacts/index.json'), manual = join(run, 'gaps.jsonl')
    if (isFile(artifacts)) manifest.artifacts_sha256 = digest(readFileSync(artifacts))
    if (isFile(manual)) manifest.gaps_sha256 = digest(readFileSync(manual))
    writeFlatYaml(repo, join(run, 'run.yaml'), manifest)
    storeSealedRun(repo, runId)
    if (source.status !== 'matched') process.stderr.write(`${source.reason}: Run ${runId} 已按 ${finalStatus} 封存，有效结论 inconclusive\n`)
    return runId
  })
}

class UsageError extends Error {}
const commandFlags: Record<string, string[]> = {
  init: ['run-id', 'source', 'source-ref', 'evaluation-source', 'independent-evaluation', 'mcp-fixture', 'required-mcp-tool', 'case',
    'case-pattern', 'resolve-cases', 'kind', 'baseline-ref', 'model', 'model-policy', 'expected-inputs-sha256', 'instance-name',
    'instance-runtime', 'case-concurrency', 'parallel-case', 'executor', 'compare-to', 'selection-mode', 'review-mode', 'source-diagnosis'],
  record: ['run'], gap: ['run', 'classification', 'title', 'observed', 'next-step', 'evidence'], finalize: ['run', 'status'],
  index: ['agent'], overview: [], show: ['run', 'case'], summary: ['run', 'case-cursor'], compare: ['left', 'right', 'case'],
}
const multiple = new Set(['case', 'case-pattern', 'parallel-case', 'required-mcp-tool'])
const flags = [...new Set(['repo', 'help', ...Object.values(commandFlags).flat()])]
const cliOptions = Object.fromEntries(flags.map(flag => [flag, ['resolve-cases', 'help'].includes(flag)
  ? { type: 'boolean' as const, ...(flag === 'help' ? { short: 'h' } : {}) } : { type: 'string' as const, multiple: multiple.has(flag) }]))

export async function runRecordCli(argv = process.argv.slice(2)) {
  let parsed: ReturnType<typeof parseArgs>
  try { parsed = parseArgs({ args: argv, options: cliOptions, allowPositionals: true, allowNegative: false }) }
  catch (error) { throw new UsageError((error as Error).message) }
  const { positionals: [command, ...extra], values } = parsed
  if (values.help) {
    process.stdout.write('用法：run-record.mts [--repo DIR] {init,record,gap,finalize,index,overview,show,summary,compare} [options]\n')
    return
  }
  if (!command || !Object.hasOwn(commandFlags, command)) throw new UsageError('必须指定有效的 Run 子命令')
  if (extra.length !== (command === 'record' ? 1 : 0)) throw new UsageError(command === 'record' ? 'record 需要一份 Trial JSON' : '存在多余的位置参数')
  for (const option of Object.keys(values)) if (option !== 'repo' && !commandFlags[command].includes(option)) throw new UsageError(`不支持的参数 --${option}`)
  const field = (name: string) => values[name] as string | undefined
  const array = (name: string) => (values[name] ?? []) as string[]
  const required = (name: string) => {
    const value = field(name)
    if (value === undefined) throw new UsageError(`缺少 --${name}`)
    return value
  }
  const choose = <T extends string>(name: string, choices: readonly T[], fallback?: T): T | undefined => {
    const value = field(name)
    if (value === undefined) return fallback
    if (!isOn(choices, value)) throw new UsageError(`--${name} 必须是 ${choices.join('/')} 中的一项`)
    return value
  }
  const integer = (name: string, fallback: number) => {
    const value = field(name)
    if (value === undefined) return fallback
    if (!/^[+-]?\d+$/.test(value) || !Number.isSafeInteger(Number(value))) throw new UsageError(`--${name} 须为整数`)
    return Number(value)
  }
  const repo = realpathSync(resolve(field('repo') ?? assetRoot()))
  if (!pathInfo(repo)?.isDirectory()) throw new Error('仓库根目录不存在')
  if (command === 'init') {
    console.log(await initializeRun(repo, { runId: field('run-id'), source: required('source'), sourceRef: field('source-ref'),
      evaluationSource: choose('evaluation-source', ['source', 'current'] as const), independent: field('independent-evaluation'),
      mcpFixture: field('mcp-fixture'), requiredMcpTools: array('required-mcp-tool'), caseIds: array('case'), patterns: array('case-pattern'),
      resolveCases: values['resolve-cases'] === true, kind: choose('kind', ['research', 'technical'] as const, 'research')!, baseline: field('baseline-ref'),
      model: field('model'), modelPolicy: field('model-policy'), expectedInputs: field('expected-inputs-sha256'), instanceName: field('instance-name'),
      instanceRuntime: field('instance-runtime'), concurrency: integer('case-concurrency', 1), parallelCases: array('parallel-case'), executor: field('executor'),
      comparison: field('compare-to'), selectionMode: choose('selection-mode', selectionModes, 'explicit')!, reviewMode: choose('review-mode', ['ai', 'none'] as const),
      sourceDiagnosis: choose('source-diagnosis', SOURCE_DIAGNOSIS_MODES, 'always')! }))
  } else if (command === 'record') {
    console.log(await recordTrial(repo, required('run'), JSON.parse(readFileSync(extra[0] === '-' ? 0 : extra[0], 'utf8'))))
  } else if (command === 'gap') {
    required('classification')
    console.log(await recordGap(repo, required('run'), { classification: choose('classification', GAP_CLASSIFICATIONS)!, title: required('title'),
      observed: required('observed'), nextStep: required('next-step'), evidence: field('evidence') }))
  } else if (command === 'finalize') {
    required('status')
    console.log(await finalizeRun(repo, required('run'), choose('status', FINAL_STATUSES)!))
  } else if (command === 'show') {
    console.log(JSON.stringify(await withPlatformOwner(() => readRunView(repo, required('run'), field('case'))), null, 2))
  } else if (command === 'summary') {
    const cursor = integer('case-cursor', 0)
    if (cursor < 0) throw new Error('--case-cursor 必须是非负整数')
    console.log(JSON.stringify(await withPlatformOwner(() => readRunSummary(repo, required('run'), cursor))))
  } else if (command === 'compare') {
    console.log(JSON.stringify(await withPlatformOwner(() => compareRunViews(repo, required('left'), required('right'), field('case'))), null, 2))
  } else {
    const agent = command === 'index' ? required('agent') : undefined
    if (agent !== undefined && !identity.test(agent)) throw new Error('agent 必须是小写 kebab-case')
    console.log(JSON.stringify(await withPlatformOwner(() => readRunIndex(repo, agent)), null, 2))
  }
}

if (import.meta.main) {
  try { await runRecordCli() }
  catch (error) {
    process.stderr.write(`run record failed: ${(error as Error).message}\n`)
    process.exitCode = error instanceof UsageError ? 2 : 1
  }
}
