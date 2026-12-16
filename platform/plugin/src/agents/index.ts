import { isEvaluationAction } from '../protocol.ts'
import { validateCaseIds, type CaseCatalog } from '../evaluation/case-ids.ts'
import { documentOperation } from './document-operations.ts'
import { retiredResearchAction } from './action-status.ts'
import { execFile, spawnSync } from 'node:child_process'
import { promisify } from 'node:util'
import { load as loadYaml } from 'js-yaml'
import { nativeHarnessBundle } from './version-source.ts'
import { createHash } from 'node:crypto'
import {
  existsSync,
  lstatSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { tmpdir } from 'node:os'
import type { ConnectionRpcHandler, ConnectionRpcResult } from '@deepseek-ai/dsh-client-connection'
import { RunFileError, evaluationRunOwner, readRunReport, listRunFiles, previewRunFile } from './run-files.ts'
import { evaluationEnabled, evaluationStaging } from '../../../store/evaluation-registration.mts'
import { readRunTrace } from '../evaluation/trace.ts'
import { createDecisionDatasetHandler } from '../evaluation/datasets.ts'
import { createEvaluationJobs, EvaluationJobError, redactKnownValues } from '../evaluation/jobs.ts'
import { isPrivateEvaluationWorkspace, privateEvaluationMessage } from '../evaluation/evaluation-asset.ts'
import { archivedEvaluationArtifacts } from '../evaluation/run-owner.ts'
import { caseBlockRange, caseMetadata, createCaseManagementHandler, type RunCaseSource } from '../evaluation/cases.ts'
import { createFeedbackStore } from '../../../store/feedback.mts'
import { caseObservation } from '../evaluation/case-observation.ts'
import { readFixedAsset } from './fixed-asset.ts'
import { AssetOperationError } from '../tasks/asset-error.ts'
import { createSdkHandler } from '../sdk/operations.ts'
import { VERSION_ID } from '../version-id.ts'
import { createTrainingServersHandler } from './training-servers.ts'
import { createAssetBuildHandler } from './asset-build.ts'
import { createAssetDependenciesHandler } from './asset-dependencies.ts'
import { businessAgentPath, programRoot, workspaceLocalPath } from '../workspace.ts'
import { createWorkspaceOperation } from '../../../workspace-scratch.mts'
import { discoverTaskCapabilities, type CapabilityOptions } from '../tasks/capabilities.ts'
import { candidateFiles, dataPath } from '../tasks/files.ts'
import { previewTaskAssembly, applyTaskAssembly, type TaskAssemblyInput } from '../tasks/assembly.ts'
import { validateMcpFixture } from '../../../../runtime/adapters/dsh-container/mcp-fixture.mts'
import { businessListAsync, businessSource, businessDetailAsync, businessRead, businessAsset, businessEdit, businessIdentity, runtimeSource, businessAgentIdentities } from './business-source.ts'
import { businessVariantList, registerBusinessVariant, renameBusinessVariant, type BusinessVariant } from './business-variants.ts'
import { businessVariantPath, verifyVariantAssets } from './variant-generation.ts'
import { businessIdentityPath } from '../business-identity.ts'
import { inspectLegacy, readResearchReference } from './research.ts'
import { withoutPlatformInjectedModelCredential } from '../../../env/model-credential.mts'
import type { EvaluationExecutor } from '../models/projection.ts'

type JsonMap = Record<string, unknown>
type RpcValue = JsonMap | JsonMap[] | string | number | boolean | null
type EvalModelPolicyProvider = (agentId: string, selection?: { provider: string; model: string; reasoningEffort?: string },
  candidatePath?: string, instance?: string, evaluationExecutor?: EvaluationExecutor) => Promise<{ policy: unknown; environment: Record<string, string> }>

const EXP_ID = VERSION_ID
const RUN_ID = /^run-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
const AGENT_ID = /^[a-z0-9][a-z0-9-]*$/
const DSH_EVAL = 'runtime/adapters/dsh-container/dsh-eval'
const RUN_RECORD = 'runtime/adapters/dsh-container/run_record.py'
const EVALUATION_CONTRACT = 'runtime/research/evaluation_contract.py'
class RpcError extends Error {
  constructor(readonly code: string, message: string, readonly details: JsonMap = {}) {
    super(message)
  }
}

function ok<T extends RpcValue>(value: T): ConnectionRpcResult<T> {
  return { ok: true, value }
}

function failure(error: unknown): ConnectionRpcResult<never> {
  if (error instanceof EvaluationJobError) return { ok: false, error: { code: error.code, message: error.message, details: {} } }
  if (error instanceof RpcError || error instanceof RunFileError || error instanceof AssetOperationError) return { ok: false, error: { code: error.code, message: error.message, details: error.details } }
  const code = (error as NodeJS.ErrnoException).code ?? 'unknown'
  return { ok: false, error: { code: 'asset_operation_failed', message: '智能体资产操作失败', details: { filesystem_code: code } } }
}

function requireObject(payload: unknown): JsonMap {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) throw new RpcError('invalid_request', '请求参数必须是对象')
  return payload as JsonMap
}

function stringField(payload: JsonMap, name: string): string {
  const value = payload[name]
  if (typeof value !== 'string' || !value.trim()) throw new RpcError('invalid_request', `缺少 ${name}`)
  return value.trim()
}

function agentIdField(payload: JsonMap, name = 'agent_id'): string {
  const value = stringField(payload, name)
  if (!AGENT_ID.test(value)) throw new RpcError('invalid_request', `${name} 格式无效`, { [name]: value })
  return value
}

function experimentIdValue(value: string, name = 'experiment_id'): string {
  if (!EXP_ID.test(value)) throw new RpcError('invalid_request', `${name} 格式无效`, { [name]: value })
  return value
}

function optionalString(payload: JsonMap, name: string): string | undefined {
  const value = payload[name]
  if (value === undefined || value === null || value === '') return undefined
  if (typeof value !== 'string') throw new RpcError('invalid_request', `${name} 必须是字符串`)
  return value
}

function rootOf(assetRoot: string): string {
  return realpathSync(resolve(assetRoot))
}

function repoRelative(root: string, file: string): string {
  const rel = relative(root, file)
  if (rel.startsWith('..') || rel === '' || rel.split(sep).includes('..')) throw new RpcError('path_rejected', '拒绝仓库外路径')
  return rel.split(sep).join('/')
}

function sha256(value: string | Buffer): string {
  return createHash('sha256').update(value).digest('hex')
}

function readText(file: string, fallback = ''): string {
  try {
    return readFileSync(file, 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return fallback
    throw error
  }
}

function programArgs(args: string[]) {
  return args[0]?.startsWith('runtime/') || args[0]?.startsWith('.agents/') ? [join(programRoot(), args[0]), ...args.slice(1)] : args
}
function programEnvironment(root: string) {
  return { ...withoutPlatformInjectedModelCredential(), HARNESS_ASSET_ROOT: root, HARNESS_PROGRAM_ROOT: programRoot() }
}

async function parseJsonCommandAsync(root: string, args: string[], message = '命令执行失败', signal?: AbortSignal, input?: string,
  extraEnvironment: NodeJS.ProcessEnv = {}) {
  let stdout: string
  const secrets = Object.entries(extraEnvironment)
    .filter(([key]) => !['HEP_ROOT', 'HARNESS_PROGRAM_ROOT', 'HARNESS_PLATFORM_SERVICE_ROOT'].includes(key))
    .map(([, value]) => value).filter((value): value is string => typeof value === 'string' && !!value)
  const redactEnvironment = (value: string) => redact(redactKnownValues(value, secrets))
  try {
    const pending = promisify(execFile)(process.env.HEP_PYTHON || process.env.HARNESS_PYTHON || '/usr/bin/python3.10', programArgs(args), {
      cwd: root, env: { ...programEnvironment(root), ...extraEnvironment }, encoding: 'utf8', maxBuffer: 20 * 1024 * 1024, timeout: 20_000, signal,
    })
    if (input !== undefined) pending.child.stdin?.end(input)
    stdout = (await pending).stdout
  } catch (error) {
    const failed = error as Error & { stderr?: string }
    throw new RpcError('command_failed', message, { reason: redactEnvironment(failed.stderr || failed.message) })
  }
  try { return JSON.parse(stdout) as JsonMap }
  catch { throw new RpcError('command_failed', '命令没有返回合法 JSON', { stdout: redactEnvironment(stdout) }) }
}

function readYamlMap(root: string, file: string, content?: string): JsonMap {
  if (content === undefined) {
    try { content = readFileSync(file, 'utf8') }
    catch (error) {
      const filesystemCode = (error as NodeJS.ErrnoException).code ?? 'unknown'
      throw new RpcError('asset_read_failed', filesystemCode === 'ENOENT' ? 'YAML 文件不存在' : 'YAML 文件读取失败',
        { path: repoRelative(root, file), filesystem_code: filesystemCode })
    }
  }
  try {
    const value = loadYaml(content) ?? {}
    if (typeof value !== 'object' || Array.isArray(value)) throw new Error('YAML 顶层必须是 object')
    return value as JsonMap
  } catch {
    throw new RpcError('asset_read_failed', 'YAML 解析失败', { path: repoRelative(root, file) })
  }
}

function redact(text: string, limit = 4000): string {
  return text
    .replace(/Bearer\s+[^\s"'&]+/gi, 'Bearer [REDACTED]')
    .replace(/("(?:api[_-]?key|token|password|secret)"\s*:\s*")[^"]*("|$)/gi, '$1[REDACTED]$2')
    .replace(/((?:api[_-]?key|token|password|secret)=)[^\s"'&]+/gi, '$1[REDACTED]')
    .slice(0, limit)
}

function listDirs(file: string): string[] {
  try {
    return readdirSync(file, { withFileTypes: true }).filter(entry => entry.isDirectory()).map(entry => entry.name).sort()
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []
    throw error
  }
}

/** 只投影已启用版本的资产描述；发现 Skill 不表示运行实例已装载或可执行。 */
async function agentDescription(root: string, payload: JsonMap, signal?: AbortSignal) {
  const agentId = agentIdField(payload)
  const selector = optionalString(payload, 'source_id') ?? `business:${agentId}`
  const detail = await businessDetailAsync(root, selector, signal)
  if (detail.id !== agentId) throw new RpcError('invalid_source', '来源不属于该智能体')
  const experimentId = detail.source_id, base = detail.path
  const source = { candidate: base }
  const harness = detail.harness
  const asset = harness.agent && typeof harness.agent === 'object' && !Array.isArray(harness.agent) ? harness.agent as JsonMap : {}
  const loadable = harness.loadable_assets && typeof harness.loadable_assets === 'object' && !Array.isArray(harness.loadable_assets) ? harness.loadable_assets as JsonMap : {}
  const native = harness.schema_version === '2.0'
  const presetRoot = native ? `${nativeHarnessBundle(loadable.profile)}/presets`
    : typeof loadable.preset_root === 'string' ? loadable.preset_root : 'dsh/presets'
  const presetId = typeof loadable.preset_id === 'string' ? loadable.preset_id : agentId
  const presetFile = dataPath(base, `${presetRoot}/${presetId}/${native ? 'agent.cordis.yml' : 'preset.yml'}`)
  const preset = existsSync(presetFile) ? readYamlMap(detail.repository, presetFile) : {}
  const workspace = typeof loadable.workspace === 'string' ? loadable.workspace : 'dsh/workspace'
  const prefix = native ? 'dsh/skills/' : `${workspace}/.agents/skills/`
  const skills = candidateFiles(source.candidate).filter(path => path.startsWith(prefix) && path.endsWith('/SKILL.md')).map(path => {
    const skillId = path.slice(prefix.length, -'/SKILL.md'.length)
    const content = readFileSync(dataPath(base, path), 'utf8')
    const frontmatter = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(content)
    let fields: JsonMap = {}
    if (frontmatter) {
      try { const value = loadYaml(frontmatter[1]); if (value && typeof value === 'object' && !Array.isArray(value)) fields = value as JsonMap }
      catch { /* 无效元数据不冒充完整技能描述。 */ }
    }
    return { skillId, skillName: typeof fields.name === 'string' ? fields.name : null,
      skillDescription: typeof fields.description === 'string' ? fields.description : null, verification: 'discovered' as const }
  })
  return ok({ agentId, source: { experimentId, basis: 'business-agents' },
    name: typeof asset.name === 'string' ? asset.name : null,
    notes: typeof asset.notes === 'string' ? asset.notes : null,
    description: typeof preset.description === 'string' ? preset.description : null, skills })
}

function casesFromEvaluation(parsed: unknown) {
  const raw = parsed as { catalog?: JsonMap[]; cases?: Record<string, JsonMap>; case_ids?: string[] }
  const caseMap = raw.cases ?? {}
  return (raw.catalog ?? []).map(item => {
    const id = typeof item.case_id === 'string' ? item.case_id : ''
    const value = caseMap[id] ?? {}
    const inputs = Array.isArray(value.inputs) ? value.inputs.filter(input => typeof input === 'string') as string[] : []
    return {
      id,
      title: typeof value.title === 'string' ? value.title : '',
      scene: typeof item.scene === 'string' ? item.scene : '未分组',
      tier: item.fast === true ? 'fast' : 'full',
      has_input: inputs.length > 0,
      input_preview: inputs.join('\n').slice(0, 180),
    }
  })
}

async function loadEvaluation(root: string, agentId: string, signal?: AbortSignal, selector = `business:${agentId}`) {
  const source = businessSource(root, selector)
  const path = dataPath(source.repository_root, `${source.asset_root ?? `agents/${agentId}`}/evaluation.md`)
  assertNoSymlinkPath(source.repository_root, path)
  const content = readText(path)
  // 原文、摘要及解析共享同一个快照，避免读取期间保存造成口径错配。
  const parsed = await parseJsonCommandAsync(root, ['-c', evaluationPreviewCode(root)], 'evaluation.md 合同解析失败', signal, content)
  return { path: `${source.source_path ?? `agents/${agentId}`}/evaluation.md`, content, sha256: sha256(content), parsed, cases: casesFromEvaluation(parsed) }
}

async function list(root: string, signal?: AbortSignal) {
  const source = await businessListAsync(root, signal)
  const variants = businessVariantList(root, signal).variants
  const agents = source.agents.map(agent => ({ ...agent, source_id: agent.source_id, active_experiment: agent.source_id,
    version_count: agent.versions.length, manifest: { name: agent.name, description: agent.notes, active_experiment: agent.source_id } }))
  const experiments = source.agents.flatMap(agent => {
    const declared = variants.filter(variant => variant.agent_id === agent.id)
    return [
      { id: agent.source_id, agent_id: agent.id, source_id: agent.source_id, label: '当前工作树', is_current: true, change: {} },
      ...agent.versions.filter(version => !declared.some(variant => variant.source_id === version.source_id))
        .map(version => ({ id: version.source_id, agent_id: agent.id, ...version, label: version.tag, is_current: true, change: {} })),
      ...declared.map(variantVersion),
    ]
  })
  return ok({
    schema_version: '1.0',
    root,
    observed_at: new Date().toISOString(),
    agents,
    experiments,
    historical_experiments: [],
    releases: listDirs(join(root, 'releases')).map(id => ({ id, path: `releases/${id}` })),
    source_catalog: { path: `${source.repository}/agents/*/harness.yaml`, schema_version: '2.0', count: agents.length, errors: source.errors },
  })
}

function variantVersion(variant: BusinessVariant) {
  return { id: variant.source_id, agent_id: variant.agent_id, source_id: variant.source_id, commit: variant.source_commit,
    label: variant.variant_name, variant_name: variant.variant_name, is_variant: true, is_current: true, change: {} }
}

async function businessManagementDetail(root: string, payload: JsonMap, signal?: AbortSignal) {
  const id = agentIdField(payload), selector = optionalString(payload, 'source_id') ?? optionalString(payload, 'experiment_id') ?? `business:${id}`
  if (!selector.startsWith('business:') || businessIdentity(selector).id !== id) throw new RpcError('invalid_request', '请选择该业务智能体的当前工作树或 Git tag')
  const value = await businessDetailAsync(root, selector, signal)
  const variants = businessVariantList(root, signal).variants.filter(variant => variant.agent_id === id)
  const variant = variants.find(item => value.source_id === item.source_id)
  const evaluation = await loadEvaluation(root, id, signal, selector).catch(error => ({ path: `agents/${id}/evaluation.md`, cases: [], error: redact((error as Error).message) }))
  return ok({ ...value, source_id: value.source_id, agent: { id, name: value.name, manifest: { description: value.notes } },
    experiment: variant ? variantVersion(variant) : { id: value.source_id, agent_id: id, change: {} }, evaluation,
    editable_files: value.files.map(path => `${businessIdentityPath(businessIdentity(value.source_id))}/${path}`), candidate_sha256: value.digest.slice(7),
    versions: [...value.versions.filter(version => !variants.some(item => item.source_id === version.source_id))
      .map(version => ({ id: version.source_id, agent_id: id, ...version })), ...variants.map(variantVersion)],
    baseline: { ref: value.commit ? `git:${value.commit}` : null }, verification: { runs: [] } })
}

function assertNoSymlinkPath(root: string, target: string) {
  const rel = relative(root, target)
  let cursor = root
  for (const part of rel.split(sep)) {
    cursor = join(cursor, part)
    if (!existsSync(cursor)) break
    if (lstatSync(cursor).isSymbolicLink()) throw new RpcError('path_rejected', '拒绝访问符号链接路径', { path: repoRelative(root, cursor) })
  }
}

function evaluationPreviewCode(root: string) {
  return [
    'import json, sys, tempfile',
    'from pathlib import Path',
    `sys.path.insert(0, ${JSON.stringify(join(programRoot(), dirname(EVALUATION_CONTRACT)))})`,
    'from evaluation_contract import load_evaluation',
    'with tempfile.NamedTemporaryFile("w", encoding="utf-8", suffix=".md", delete=False) as handle:',
    '    handle.write(sys.stdin.read())',
    '    name = handle.name',
    'try:',
    '    print(json.dumps(load_evaluation(Path(name), include_ranges=True), ensure_ascii=False))',
    'finally:',
    '    Path(name).unlink(missing_ok=True)',
  ].join('\n')
}

function loadEvaluationPreview(root: string, content: string) {
  const run = spawnSync(process.env.HEP_PYTHON || process.env.HARNESS_PYTHON || '/usr/bin/python3.10', ['-c', evaluationPreviewCode(root)], { cwd: root, env: programEnvironment(root), input: content, encoding: 'utf8', maxBuffer: 10 * 1024 * 1024 })
  if (run.status !== 0) throw new RpcError('invalid_request', 'evaluation.md 合同无效', { stderr: redact(run.stderr) })
  return JSON.parse(run.stdout) as JsonMap
}

function validateEvaluationEdit(root: string, before: string | null, after: string) {
  const parsed = loadEvaluationPreview(root, after)
  try { validateCaseIds(before ? loadEvaluationPreview(root, before).catalog as CaseCatalog : [], parsed.catalog as CaseCatalog) }
  catch (error) { throw new RpcError('invalid_request', (error as Error).message) }
}

async function cases(root: string, payload: JsonMap, signal?: AbortSignal) {
  const agentId = agentIdField(payload)
  const selector = optionalString(payload, 'experiment_id')
  if (selector && businessIdentity(selector).id !== agentId) throw new RpcError('invalid_source', '用例来源不属于当前智能体')
  const evaluation = await loadEvaluation(root, agentId, signal, selector)
  return ok({ path: evaluation.path, sha256: evaluation.sha256, cases: evaluation.cases })
}

function caseFromEvaluation(evaluation: Awaited<ReturnType<typeof loadEvaluation>>, caseId: string) {
  const summary = evaluation.cases.find(item => item.id === caseId)
  const values = (evaluation.parsed.cases as Record<string, JsonMap> | undefined)?.[caseId]
  if (!summary || !values) throw new RpcError('not_found', '未找到测试用例', { case_id: caseId })
  return { id: summary.id, title: String(values.title), inputs: values.inputs as string[],
    expected_behavior: String(values.expected_behavior), scene: summary.scene, tier: summary.tier }
}

async function readCase(root: string, payload: JsonMap, signal?: AbortSignal) {
  const selector = optionalString(payload, 'experiment_id') ?? `business:${agentIdField(payload)}`
  const agentId = businessIdentity(selector).id
  const evaluation = await loadEvaluation(root, agentId, signal, selector)
  return ok({ case: caseFromEvaluation(evaluation, stringField(payload, 'case_id')), sha256: evaluation.sha256, path: evaluation.path })
}

async function updateCase(root: string, payload: JsonMap, signal?: AbortSignal, feedback?: { id: string; expectedPreview?: string }) {
  const experimentId = stringField(payload, 'experiment_id')
  const source = runtimeSource(root, experimentId)
  const exp = { agent_id: source.agent_id as string }
  if (source.tag) throw new RpcError('read_only', 'Git tag 为只读快照')
  const caseId = stringField(payload, 'case_id')
  const evaluation = await loadEvaluation(root, exp.agent_id, signal, experimentId)
  const previous = caseFromEvaluation(evaluation, caseId)
  const expected = stringField(payload, 'expected_sha256')
  if (expected !== evaluation.sha256) throw new RpcError('conflict', '评测用例已被修改，请重新读取后保存', { expected_sha256: expected, actual_sha256: evaluation.sha256 })
  const title = stringField(payload, 'title')
  if (/[\r\n]/.test(title)) throw new RpcError('invalid_request', '用例名称必须为单行')
  if (!Array.isArray(payload.inputs) || !payload.inputs.length || payload.inputs.some(value => typeof value !== 'string' || !value.trim())) {
    throw new RpcError('invalid_request', '至少需要一条非空用户输入')
  }
  const inputs = (payload.inputs as string[]).map(value => value.replace(/\r\n?/g, '\n').trim())
  const expectedBehavior = stringField(payload, 'expected_behavior').replace(/\r\n?/g, '\n')
  if (typeof payload.fast !== 'boolean') throw new RpcError('invalid_request', 'fast 必须是布尔值')
  const { start, end } = caseBlockRange(evaluation.content, caseId, evaluation.parsed as { ranges: Record<string, { start_line: number; end_line: number }> })
  const oldBlock = evaluation.content.slice(start, end)
  const newline = oldBlock.includes('\r\n') ? '\r\n' : '\n'
  const tail = oldBlock.match(/(?:\r?\n)*$/)?.[0] || newline
  const body = [`#### ${caseId} ${title}`, '', ...(payload.fast ? ['**评估档位：** `fast`', ''] : []),
    ...caseMetadata(oldBlock).flatMap(reference => [reference, '']),
    ...(feedback ? [`<!-- source_feedback_id: ${feedback.id} -->`, ''] : []),
    ...inputs.flatMap((input, turn) => [`**用户输入${inputs.length > 1 ? ` ${turn + 1}` : ''}**`, '',
      ...input.split('\n').map(line => `> ${line}`), '']), '**预期**', '', ...expectedBehavior.split('\n')].join(newline)
  const content = evaluation.content.slice(0, start) + body + tail + evaluation.content.slice(end)
  const parsed = loadEvaluationPreview(root, content)
  const selected = (parsed.cases as Record<string, JsonMap>)[caseId]
  const row = (parsed.catalog as JsonMap[]).find(item => item.case_id === caseId)
  if (!selected || selected.title !== title || JSON.stringify(selected.inputs) !== JSON.stringify(inputs) || selected.expected_behavior !== expectedBehavior ||
    row?.scene !== previous.scene || row?.fast !== payload.fast || JSON.stringify(parsed.case_ids) !== JSON.stringify(evaluation.parsed.case_ids)) {
    throw new RpcError('invalid_request', '用例内容无法按评测合同完整保存，请检查输入和预期中的 Markdown 标题')
  }
  const after = sha256(content)
  if (feedback && feedback.expectedPreview === undefined) {
    const diff = [`--- ${evaluation.path}`, `+++ ${evaluation.path}`, `@@ ${caseId} @@`,
      ...oldBlock.trimEnd().split(/\r?\n/).map(line => '-' + line),
      ...body.trimEnd().split(/\r?\n/).map(line => '+' + line)].join('\n')
    return ok({ case: { ...previous, title, inputs, expected_behavior: expectedBehavior, fast: payload.fast, tier: payload.fast ? 'fast' : 'full' },
      sha256: after, path: evaluation.path, diff, written: false })
  }
  if (feedback && feedback.expectedPreview !== after) throw new RpcError('conflict', '用例变更已变化，请重新预览')
  await businessEdit(root, experimentId, [{ path: evaluation.path, content, expected_sha256: expected }], false, signal)
  const saved = await loadEvaluation(root, exp.agent_id, signal, experimentId)
  if (saved.sha256 !== after) throw new RpcError('conflict', '保存后评测文件再次变化，请重新读取')
  return ok({ case: caseFromEvaluation(saved, caseId), sha256: saved.sha256, path: saved.path })
}

export async function updateCaseFromFeedback(assetRoot: string, payload: JsonMap,
  feedback: { id: string; expectedPreview?: string }, signal: AbortSignal) {
  try { return await updateCase(rootOf(assetRoot), payload, signal, feedback) }
  catch (error) { return failure(error) }
}

function evalArgs(payload: JsonMap, dryRun: boolean, modelPolicyPath?: string, mcpFixturePath?: string) {
  const source = stringField(payload, 'source')
  if (source.startsWith('experiment:')) experimentIdValue(source.slice('experiment:'.length), 'source')
  const executor = optionalString(payload, 'executor') ?? 'api'
  const review = optionalString(payload, 'review') ?? 'none'
  const args = [DSH_EVAL, '--source', source, '--mode', optionalString(payload, 'mode') ?? 'fast', '--executor', executor, '--review', review]
  const sourceDiagnosis = payload.source_diagnosis
  if (sourceDiagnosis !== undefined) {
    if (sourceDiagnosis !== 'always' && sourceDiagnosis !== 'on-failure') throw new RpcError('invalid_request', 'source_diagnosis 必须是 always 或 on-failure')
    if (sourceDiagnosis === 'on-failure' && (executor !== 'api' || review !== 'ai')) {
      throw new RpcError('invalid_request', '按需源码诊断仅用于 API 执行和 AI 复核的开发对照')
    }
    args.push('--source-diagnosis', sourceDiagnosis)
  }
  const requiredTools = payload.required_mcp_tools
  if (requiredTools !== undefined) {
    if (executor !== 'api' || !Array.isArray(requiredTools) || !requiredTools.length
      || new Set(requiredTools).size !== requiredTools.length
      || requiredTools.some(name => typeof name !== 'string' || !/^mcp__[A-Za-z0-9_-]{1,59}$/.test(name))) {
      throw new RpcError('invalid_request', 'required_mcp_tools 须为 API 评测中唯一的原生 MCP 工具名')
    }
    for (const name of [...requiredTools].sort()) args.push('--required-mcp-tool', name)
  }
  const cases = payload.cases
  if (Array.isArray(cases)) for (const item of cases) if (typeof item === 'string' && item) args.push('--case', item)
  if (payload.concurrency !== undefined) {
    if (typeof payload.concurrency !== 'number' || !Number.isInteger(payload.concurrency) || payload.concurrency < 1 || payload.concurrency > 8) throw new RpcError('invalid_request', 'Case 并发数必须为 1–8')
    args.push('--concurrency', String(payload.concurrency))
  }
  if (payload.parallel_cases !== undefined) {
    if (!Array.isArray(payload.parallel_cases) || new Set(payload.parallel_cases).size !== payload.parallel_cases.length
      || payload.parallel_cases.some((id: unknown) => typeof id !== 'string' || !/^U-[A-Z0-9-]+$/.test(id))) throw new RpcError('invalid_request', 'parallel_cases 须为互不影响的独立 Case ID，不能重复')
    for (const id of payload.parallel_cases) args.push('--parallel-case', id)
  }
  const model = optionalString(payload, 'model')
  const instanceName = optionalString(payload, 'instance_name')
  if (instanceName) {
    if (!/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/.test(instanceName)) throw new RpcError('invalid_request', 'instance_name 格式无效')
    args.push('--instance-name', instanceName)
  }
  const compareTo = optionalString(payload, 'compare_to')
  if (model) args.push('--model', model)
  if (modelPolicyPath) args.push('--model-policy', modelPolicyPath)
  if (payload.source_ref !== undefined) {
    if (typeof payload.source_ref !== 'string' || !/^git:[a-f0-9]{40}$/.test(payload.source_ref)) throw new RpcError('invalid_request', 'source_ref 必须是 git:<40位提交>')
    args.push('--source-ref', payload.source_ref)
  }
  if (payload.evaluation_source !== undefined) {
    if (typeof payload.evaluation_source !== 'string' || !['source', 'current'].includes(payload.evaluation_source)) throw new RpcError('invalid_request', 'evaluation_source 必须是 source 或 current')
    args.push('--evaluation-source', payload.evaluation_source)
  }
  if (mcpFixturePath) args.push('--mcp-fixture', mcpFixturePath)
  if (!dryRun && payload.run_id !== undefined) {
    if (typeof payload.run_id !== 'string' || !RUN_ID.test(payload.run_id)) throw new RpcError('invalid_request', 'run_id 必须是预览返回的 run-<UUIDv4>')
    args.push('--run-id', payload.run_id)
  }
  if (compareTo) args.push('--compare-to', compareTo)
  if (payload.artifact_export !== undefined) {
    const artifact = requireObject(payload.artifact_export)
    if (artifact.format !== 'markdown' || typeof artifact.filename !== 'string'
      || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,120}\.md$/.test(artifact.filename)) {
      throw new RpcError('invalid_request', '回答导出需要 markdown 格式和不含目录的 .md 文件名')
    }
    args.push('--export-response-markdown', artifact.filename)
  }
  if (dryRun) args.push('--dry-run')
  return args
}

function cleanupEvalPolicies(root: string, runId: string) {
  for (const [directory, prefix] of [[join(root, '.tmp/work'), `operation-evaluation-policy-${runId}-`],
    [workspaceLocalPath(root, 'evaluation-jobs', 'model-policies'), `${runId}-`]]) {
    if (!lstatSync(directory, { throwIfNoEntry: false })?.isDirectory() || realpathSync(directory) !== directory) continue
    for (const name of readdirSync(directory)) if (name.startsWith(prefix)) rmSync(join(directory, name), { recursive: true, force: true })
  }
}

async function evalCommand(root: string, payload: JsonMap, dryRun: boolean, modelPolicy?: EvalModelPolicyProvider,
  runId = 'preview', inputsSha256?: string): Promise<{ executable: string; args: string[]; environment?: NodeJS.ProcessEnv; dispose?: () => void }> {
  if (Object.hasOwn(payload, 'evaluation_asset') || Object.hasOwn(payload, 'independent_evaluation')) {
    throw new RpcError('forbidden', '独立评测资产仅用于专用私有工作区的本地评测入口')
  }
  const platformRoot = programRoot()
  const executionRoot = optionalString(payload, 'program_root') ?? platformRoot
  if (!isAbsolute(executionRoot) || !existsSync(join(executionRoot, DSH_EVAL))) throw new RpcError('invalid_request', 'program_root 必须是包含 dsh-eval 的程序根绝对路径')
  const args = (policy?: string, fixture?: string) => [join(executionRoot, DSH_EVAL), ...evalArgs(payload, dryRun, policy, fixture).slice(1),
    ...(inputsSha256 ? ['--expected-inputs-sha256', inputsSha256] : [])]
  // 子进程按统一环境合同优先读取 HEP_ROOT，须让入口、依赖和封存版本指向同一程序。
  const environment = { HEP_ROOT: executionRoot, HARNESS_PROGRAM_ROOT: executionRoot,
    ...(executionRoot !== platformRoot ? { HARNESS_PLATFORM_SERVICE_ROOT: platformRoot } : {}) }
  const selector = stringField(payload, 'source')
  const selected = runtimeSource(root, selector, optionalString(payload, 'source_ref'))
  if (selected.variant_id && !selected.source_commit) throw new RpcError('invalid_source', '评测前请固定变体版本')
  const source = { agent_id: selected.agent_id as string, candidate: join(selected.repository_root, selected.asset_root) }
  if (selected.profile === 'sdk') throw new RpcError('sdk_evaluation_unavailable', 'SDK 型智能体请使用 SDK 调试入口；当前评测执行器使用 Web 会话协议')
  const fixture = payload.mcp_fixture === undefined ? undefined : validateMcpFixture(payload.mcp_fixture)
  if (!modelPolicy && payload.model_selection !== undefined) throw new RpcError('model_policy_unavailable', '当前执行入口没有原生模型投影，无法应用 model_selection')
  let projected: Awaited<ReturnType<EvalModelPolicyProvider>> | undefined
  try {
    let selection: Parameters<EvalModelPolicyProvider>[1]
    if (payload.model_selection !== undefined) {
      const value = requireObject(payload.model_selection)
      if (typeof value.provider !== 'string' || !value.provider || typeof value.model !== 'string' || !value.model || value.reasoningEffort !== undefined && typeof value.reasoningEffort !== 'string') throw new Error('model_selection 需要原生 provider/model/reasoningEffort')
      selection = { provider: value.provider, model: value.model, ...(value.reasoningEffort === undefined ? {} : { reasoningEffort: value.reasoningEffort as string }) }
    }
    const executor = payload.executor === 'browser' ? 'browser' : 'api'
    const evaluationExecutor = optionalString(payload, 'instance_name') ? undefined : executor
    projected = await modelPolicy?.(source.agent_id, selection, source.candidate, undefined, evaluationExecutor)
  }
  catch (error) { throw new RpcError('model_policy_unavailable', redact((error as Error).message)) }
  if (!projected && !fixture) return { executable: process.env.HEP_PYTHON || process.env.HARNESS_PYTHON || '/usr/bin/python3.10', args: args(), environment }
  const temporary = createWorkspaceOperation(root, `evaluation-policy-${runId}`)
  try {
    const file = join(temporary, 'policy.json')
    if (projected) writeFileSync(file, JSON.stringify(projected.policy), { mode: 0o600, flag: 'wx' })
    const fixtureFile = fixture ? join(temporary, 'mcp-fixture.json') : undefined
    if (fixtureFile) writeFileSync(fixtureFile, JSON.stringify(fixture, null, 2) + '\n', { mode: 0o600, flag: 'wx' })
    return { executable: process.env.HEP_PYTHON || process.env.HARNESS_PYTHON || '/usr/bin/python3.10', args: args(projected ? file : undefined, fixtureFile),
      environment: { ...projected?.environment, ...environment }, dispose: () => rmSync(temporary, { recursive: true, force: true }) }
  } catch (error) { rmSync(temporary, { recursive: true, force: true }); throw error }
}

async function evalPreview(root: string, payload: JsonMap, signal?: AbortSignal, modelPolicy?: EvalModelPolicyProvider) {
  const prepared = await evalCommand(root, payload, true, modelPolicy)
  try {
    const command = modelPolicy
      ? [prepared.executable, prepared.args[0], ...evalArgs(payload, true, '<平台模型投影>', payload.mcp_fixture ? '<本次Mock连接映射>' : undefined).slice(1)]
      : [prepared.executable, ...prepared.args]
    return ok({ command, result: await parseJsonCommandAsync(root, prepared.args, '评测预览失败', signal, undefined, prepared.environment) })
  } finally { prepared.dispose?.() }
}

async function runRecord(root: string, op: 'index' | 'overview' | 'show' | 'summary' | 'compare', payload: JsonMap, signal?: AbortSignal) {
  const args = [RUN_RECORD, '--repo', root, op]
  if (op === 'index') args.push('--agent', agentIdField(payload))
  if (op === 'summary') {
    const runId = stringField(payload, 'run_id')
    if (!RUN_ID.test(runId)) throw new RpcError('invalid_request', 'run_id 必须是 run-<UUIDv4>')
    const cursor = payload.case_cursor ?? 0
    if (typeof cursor !== 'number' || !Number.isSafeInteger(cursor) || cursor < 0) {
      throw new RpcError('invalid_request', 'case_cursor 必须是非负整数')
    }
    const directory = join(root, 'evolution/runs', runId)
    for (const file of ['run.yaml', 'inputs.lock.json', 'summary.json', 'results.jsonl', 'analysis.json']) {
      assertNoSymlinkPath(root, join(directory, file))
    }
    args.push('--run', runId, '--case-cursor', String(cursor))
  }
  if (op === 'show') {
    if (!await evaluationRunOwner()) assertRunFiles(root, stringField(payload, 'run_id'))
    args.push('--run', stringField(payload, 'run_id'))
    const caseId = optionalString(payload, 'case_id')
    if (caseId) args.push('--case', caseId)
  }
  if (op === 'compare') {
    if (!await evaluationRunOwner()) {
      assertRunFiles(root, stringField(payload, 'left'))
      assertRunFiles(root, stringField(payload, 'right'))
    }
    args.push('--left', stringField(payload, 'left'), '--right', stringField(payload, 'right'))
    const caseId = optionalString(payload, 'case_id')
    if (caseId) args.push('--case', caseId)
  }
  let stdout: string
  try {
    ({ stdout } = await promisify(execFile)(process.env.HEP_PYTHON || process.env.HARNESS_PYTHON || '/usr/bin/python3.10', programArgs(args), {
      cwd: root, env: programEnvironment(root), encoding: 'utf8', maxBuffer: 20 * 1024 * 1024, timeout: 20_000, signal,
    }))
  } catch (error) {
    const failed = error as Error & { stderr?: string; stdout?: string }
    throw new RpcError('run_read_failed', 'Run 查询失败', {
      reason: redact(failed.stderr || failed.stdout || failed.message),
    })
  }
  return ok(JSON.parse(redact(stdout, Infinity)) as JsonMap)
}

function assertRunFiles(root: string, runId: string) {
  if (!RUN_ID.test(runId)) throw new RpcError('invalid_request', 'run_id 必须是 run-<UUIDv4>')
  const path = join(root, 'evolution/runs', runId)
  function visit(path: string) {
    if (lstatSync(path).isSymbolicLink()) throw new RpcError('path_rejected', 'Run 不得通过符号链接读取外部文件')
    if (lstatSync(path).isDirectory()) for (const entry of readdirSync(path)) visit(join(path, entry))
  }
  try { lstatSync(path) }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return; throw error }
  assertNoSymlinkPath(root, path)
  visit(path)
}

async function readRunEvidence(root: string, payload: JsonMap, signal?: AbortSignal) {
  const filename = stringField(payload, 'filename')
  const caseId = stringField(payload, 'case_id')
  const view = await runRecord(root, 'show', payload, signal)
  if (!view.ok) return view
  const cases = view.value.cases as JsonMap[]
  const selected = cases.find(item => item.case_id === caseId)
  const entry = (selected?.raw_evidence as Record<string, { path: string; present: boolean }> | undefined)?.[filename]
  if (!entry?.present) throw new RpcError('not_found', '该 Run/Case 没有此轨迹或证据文件')
  return ok(await previewRunFile(root, stringField(payload, 'run_id'), entry.path, signal))
}

type AgentsHandler = (...args: [...Parameters<ConnectionRpcHandler>, internalSource?: 'feedback-review']) => ReturnType<ConnectionRpcHandler>

export function createAgentsHandler(assetRoot: string, onChange?: () => void, capabilityOptions: CapabilityOptions = {},
  modelPolicy?: EvalModelPolicyProvider, deployment?: ConnectionRpcHandler, scope: 'all' | 'business' | 'evaluation' = 'all'): AgentsHandler {
  const root = rootOf(assetRoot)
  const sdk = createSdkHandler(root, { modelPolicy, onChange })
  const staging = scope !== 'business' && evaluationEnabled() ? evaluationStaging(root) : undefined
  const jobs = scope !== 'business' ? createEvaluationJobs(root, {
    command: (payload, runId, inputsSha256) => evalCommand(root, { ...payload, run_id: runId }, false, modelPolicy, runId, inputsSha256),
    environment: () => programEnvironment(root), redact: text => redact(text, 16 * 1024), onChange,
    cleanup: runId => cleanupEvalPolicies(root, runId),
    staging, archived: staging ? runId => archivedEvaluationArtifacts(root, runId) : undefined,
  }) : undefined
  const datasets = createDecisionDatasetHandler(root)
  const assetBuild = createAssetBuildHandler(root)
  const assetDependencies = createAssetDependenciesHandler(root)
  const trainingServers = createTrainingServersHandler(root)
  const caseManagement = createCaseManagementHandler(root, {
    checkFeedbackSource: async (id, agentId, sourceDigest) => {
      const record = await createFeedbackStore(root)?.get(id)
      return !!record?.turn_evidence?.length && record.agent_id === agentId && record.source_digest === sourceDigest && record.state === 'pending-review'
    },
    applyEvaluation: async (id, content, hash) => {
      return ok(await businessEdit(root, id, [{ path: 'evaluation.md', content, expected_sha256: hash }]))
    },
    readRun: async (runId, signal) => {
      const result = await runRecord(root, 'show', { run_id: runId }, signal)
      if (!result.ok) throw new RpcError(result.error.code, result.error.message)
      return result.value as unknown as RunCaseSource
    },
  })
  return async (endpoint, payload, signal, peer, internalSource) => {
    if (signal.aborted) return failure(new RpcError('aborted', '智能体操作已取消'))
    if (scope !== 'all' && isEvaluationAction(endpoint) !== (scope === 'evaluation')) {
      return failure(new RpcError('not_found', '未知的智能体操作', { endpoint }))
    }
    if (endpoint.startsWith('deployment/') && deployment) return deployment(endpoint.slice('deployment/'.length), payload, signal, peer)
    try {
      if (isEvaluationAction(endpoint) && isPrivateEvaluationWorkspace(root)) {
        throw new RpcError('forbidden', privateEvaluationMessage)
      }
      const body = payload === undefined ? {} : requireObject(payload)
      if (retiredResearchAction(endpoint)) {
        throw new RpcError('retired', '研究版本已停用；请在 business-agents 维护 Harness，通过 Git tag 管理版本')
      }
      if (endpoint.startsWith('edit/')) {
        const selector = optionalString(body, 'source_id') ?? optionalString(body, 'experiment_id') ?? ''
        if (!selector.startsWith('business:')) throw new RpcError('retired', '请选择 business-agents 中的 Harness 资产')
        if (endpoint === 'edit/read') return ok(businessAsset(root, selector, stringField(body, 'path')))
        if (endpoint === 'edit/preview' || endpoint === 'edit/apply') {
          if (Array.isArray(body.edits)) for (const edit of body.edits as JsonMap[]) {
            if (typeof edit.path === 'string' && /(?:^|\/)evaluation\.md$/.test(edit.path) && typeof edit.content === 'string') {
              const source = businessSource(root, selector)
              validateEvaluationEdit(root, readText(dataPath(source.repository_root, `${source.asset_root}/evaluation.md`)), edit.content)
            }
          }
          const result = await businessEdit(root, selector, body.edits as JsonMap[], endpoint === 'edit/preview', signal)
          if (endpoint === 'edit/apply') onChange?.()
          return ok(result)
        }
      }
      if (endpoint === 'assets/build') runtimeSource(root, stringField(body, 'experiment_id'))
      if (endpoint.startsWith('documents/') && endpoint !== 'documents/read') return ok(documentOperation(root, endpoint.slice('documents/'.length), body))
      if (endpoint === 'assets/build-preview' || endpoint === 'assets/build') {
        const result = await assetBuild(endpoint === 'assets/build-preview' ? 'preview' : 'build', body, signal)
        return result.ok ? ok(result.value) : failure(new RpcError(result.error.code, result.error.message))
      }
      if (endpoint === 'assets/dependencies/prepare') {
        const result = await assetDependencies(body, signal)
        return result.ok ? ok(result.value) : failure(new RpcError(result.error.code, result.error.message))
      }
      if (endpoint.startsWith('sdk/')) return await sdk(endpoint.slice(4), body, signal, peer)
      if (endpoint.startsWith('datasets/')) return ok(await datasets(endpoint, body, signal))
      if (endpoint.startsWith('training-servers/')) return trainingServers(endpoint.slice('training-servers/'.length), body, signal, peer)
      switch (endpoint) {
        case 'business/list': return ok(await businessListAsync(root, signal))
        case 'business/detail': return ok(await businessDetailAsync(root, optionalString(body, 'source') ?? agentIdField(body), signal))
        case 'business/read': return ok(businessRead(root, optionalString(body, 'source') ?? agentIdField(body), stringField(body, 'path')))
        case 'compute-variants/list': return ok(businessVariantList(root, signal))
        case 'compute-variants/resolve': return ok(businessVariantPath(root, body))
        case 'compute-variants/register': {
          const value = await registerBusinessVariant(root, body, source => verifyVariantAssets(root, source, signal))
          onChange?.()
          return ok(value)
        }
        case 'compute-variants/rename': {
          const value = renameBusinessVariant(root, body)
          onChange?.()
          return ok(value)
        }
        case 'research/read-reference': return ok(readResearchReference(root, body.topic))
        case 'legacy/inspect': return ok(await inspectLegacy(root, body.path, signal))
        case 'tasks/capabilities': return ok(await discoverTaskCapabilities(root, { ...capabilityOptions, signal, agent_id: optionalString(body, 'agent_id'), source: optionalString(body, 'source'), server_id: optionalString(body, 'server_id') }))
        case 'tasks/assembly-preview': return ok(await previewTaskAssembly(root, body as unknown as TaskAssemblyInput))
        case 'tasks/assembly-apply': {
          if (body.confirmed !== true) throw new RpcError('confirmation_required', '请先确认资产装配方案')
          return ok(await applyTaskAssembly(root, body as unknown as TaskAssemblyInput))
        }
        case 'list': return await list(root, signal)
        case 'identity': {
          if (Object.keys(body).length) throw new RpcError('invalid_request', '智能体身份目录不接受查询参数')
          return ok(businessAgentIdentities(root, signal))
        }
        case 'description': return await agentDescription(root, body, signal)
        case 'detail': return await businessManagementDetail(root, body, signal)
        case 'assets/read-fixed': return await readFixedAsset(root, body, signal)
        case 'cases/list': return await cases(root, body, signal)
        case 'cases/read': return await readCase(root, body, signal)
        case 'cases/update': return await updateCase(root, body, signal)
        case 'cases/delete':
        case 'cases/renumber-preview':
        case 'cases/renumber':
        case 'cases/reorder-preview':
        case 'cases/reorder':
        case 'cases/create-context':
        case 'cases/from-run': return await caseManagement(endpoint, body, signal, peer)
        case 'cases/create-preview':
        case 'cases/create':
          if (internalSource !== 'feedback-review' && (Object.hasOwn(body, 'source_feedback_id') || Object.hasOwn(body, 'source_feedback_digest'))) {
            throw new RpcError('confirmation_required', '请在评测反馈中预览并确认关联用例')
          }
          return await caseManagement(endpoint, body, signal, peer)
        case 'eval/preview': {
          const preview = await evalPreview(root, body, signal, modelPolicy)
          if (!preview.ok) return preview
          const inputsSha256 = (preview.value.result as JsonMap).inputs_sha256
          return ok({ ...preview.value, ...jobs!.reserve(body, typeof inputsSha256 === 'string' ? inputsSha256 : undefined) })
        }
        case 'eval/start': return ok(await jobs!.start(body))
        case 'eval/batch-start': return ok(await jobs!.startBatch(body.requests, undefined, signal))
        case 'eval/list': return ok(jobs!.list())
        case 'eval/status': return ok(await jobs!.observeStatus(stringField(body, body.run_id !== undefined ? 'run_id' : 'job_id'), signal))
        case 'eval/cancel': return ok(jobs!.cancel(stringField(body, body.run_id !== undefined ? 'run_id' : 'job_id')))
        case 'runs/delete': return ok(jobs!.remove(body.run_ids))
        case 'runs/index': return await runRecord(root, 'index', body, signal)
        case 'runs/overview': return await runRecord(root, 'overview', body, signal)
        case 'runs/show': return await runRecord(root, 'show', body, signal)
        case 'runs/summary': return await runRecord(root, 'summary', body, signal)
        case 'runs/evidence': return await readRunEvidence(root, body, signal)
        case 'runs/report': return ok(await readRunReport(root, stringField(body, 'run_id'), signal))
        case 'runs/files': return ok(await listRunFiles(root, stringField(body, 'run_id'), signal))
        case 'runs/read-file': return ok(await previewRunFile(root, stringField(body, 'run_id'), stringField(body, 'path'), signal))
        case 'runs/compare': return await runRecord(root, 'compare', body, signal)
        case 'runs/trace': return ok(await readRunTrace(root, body as any, signal))
        default: return failure(new RpcError('not_found', '未知的智能体操作', { endpoint }))
      }
    } catch (error) {
      return failure(error)
    }
  }
}
