import { execFile } from 'node:child_process'
import { existsSync, lstatSync, mkdtempSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { isAbsolute, join } from 'node:path'
import { promisify } from 'node:util'
import type { ConnectionRpcHandler, ConnectionRpcResult } from '@deepseek-ai/dsh-client-connection'
import { RpcError, agentIdField, failure as generalFailure, ok, optionalString, redact, requireObject, rootOf,
  stringField, type JsonMap } from '@harness-engineering-platform/hep-assets/asset-rpc'
import { EvaluationContractError, parseEvaluationDocument } from '@harness-engineering-platform/hep-assets/evaluation-document'
import { VERSION_ID } from '@harness-engineering-platform/hep-assets/version-id'
import { withoutPlatformInjectedModelCredential } from '@harness-engineering-platform/hep-context/model-credential'
import { workspaceLocalPath, workspaceScratchDirectory } from '@harness-engineering-platform/hep-context/paths'
import { isEvaluationAction } from '@harness-engineering-platform/hep-context/platform-rpc'
import { failure as rpcFailure } from '@harness-engineering-platform/hep-context/rpc-result'
import { programRoot } from '@harness-engineering-platform/hep-context/workspace'
import { evaluationEnabled, evaluationStaging } from '@harness-engineering-platform/hep-persistence-postgres/evaluation-registration'
import { createFeedbackStore } from '@harness-engineering-platform/hep-persistence-postgres/feedback-store'
import { validateMcpFixture } from '../contracts/mcp-fixture.ts'
import { readRunTrace } from './trace.ts'
import { createDecisionDatasetHandler } from './datasets.ts'
import { createEvaluationJobs, EvaluationJobError, redactKnownValues } from './jobs.ts'
import { isPrivateEvaluationWorkspace, privateEvaluationMessage } from './workspace.ts'
export type { DecisionSlice, TraceEvent, TraceSource } from './trace.ts'
import { archivedEvaluationArtifacts } from './run-owner.ts'
import { compareRunViews, listRunFiles, previewRunFile, readCaseEvidence, readRunIndex, readRunReport, readRunSummary,
  readRunView, redactRunText, RunFileError } from '@harness-engineering-platform/hep-evaluation/runs'
import { caseBlockRange, caseMetadata, createCaseManagementHandler, type RunCaseSource } from './cases.ts'
import { businessEdit, businessIdentity, runtimeSource } from '@harness-engineering-platform/hep-assets/source'
import { loadEvaluation, sha256 } from '@harness-engineering-platform/hep-evaluation/source'

type EvalModelPolicyProvider = (agentId: string, selection?: { provider: string; model: string; reasoningEffort?: string }, candidatePath?: string) => Promise<{ policy: unknown; environment: Record<string, string> }>

const EXP_ID = VERSION_ID
const RUN_ID = /^run-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
const DSH_EVAL = 'packages/runtime/hep-business-runtime/adapter/dsh-eval.mts'
const nodeExecutable = () => process.env.HEP_NODE || process.env.HARNESS_NODE || process.execPath

function failure(error: unknown): ConnectionRpcResult<never> {
  if (error instanceof EvaluationJobError || error instanceof EvaluationContractError) return rpcFailure(error.code, error.message)
  return generalFailure(error)
}

function experimentIdValue(value: string, name = 'experiment_id'): string {
  if (!EXP_ID.test(value)) throw new RpcError('invalid_request', `${name} 格式无效`, { [name]: value })
  return value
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
    const pending = promisify(execFile)(nodeExecutable(), programArgs(args), {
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
  const parsed = parseEvaluationDocument(content, signal)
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
    projected = await modelPolicy?.(source.agent_id, selection, source.candidate)
  }
  catch (error) { throw new RpcError('model_policy_unavailable', redact((error as Error).message)) }
  if (!projected && !fixture) return { executable: nodeExecutable(), args: args(), environment }
  const temporary = mkdtempSync(join(workspaceScratchDirectory(root, 'work'), `operation-evaluation-policy-${runId}-`))
  try {
    const file = join(temporary, 'policy.json')
    if (projected) writeFileSync(file, JSON.stringify(projected.policy), { mode: 0o600, flag: 'wx' })
    const fixtureFile = fixture ? join(temporary, 'mcp-fixture.json') : undefined
    if (fixtureFile) writeFileSync(fixtureFile, JSON.stringify(fixture, null, 2) + '\n', { mode: 0o600, flag: 'wx' })
    return { executable: nodeExecutable(), args: args(projected ? file : undefined, fixtureFile),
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

async function readRunProjection(root: string, op: 'index' | 'overview' | 'summary' | 'evidence' | 'show' | 'compare', body: JsonMap, signal?: AbortSignal) {
  try {
    if (op === 'evidence') return ok(await readCaseEvidence(root, stringField(body, 'run_id'), stringField(body, 'case_id'), stringField(body, 'filename'), signal))
    let value: JsonMap
    if (op === 'show') value = await readRunView(root, stringField(body, 'run_id'), optionalString(body, 'case_id'), signal)
    else if (op === 'compare') value = await compareRunViews(root, stringField(body, 'left'), stringField(body, 'right'), optionalString(body, 'case_id'), signal)
    else if (op === 'summary') {
      const cursor = body.case_cursor ?? 0
      if (typeof cursor !== 'number' || !Number.isSafeInteger(cursor) || cursor < 0) throw new RpcError('invalid_request', 'case_cursor 必须是非负整数')
      value = await readRunSummary(root, stringField(body, 'run_id'), cursor, signal)
    } else value = await readRunIndex(root, op === 'index' ? agentIdField(body) : undefined, signal)
    return ok(JSON.parse(redactRunText(JSON.stringify(value))) as JsonMap)
  } catch (error) {
    if (error instanceof RunFileError || error instanceof RpcError) throw error
    if (signal?.aborted) throw new RpcError('aborted', 'Run 查询已取消')
    throw new RpcError('run_read_failed', 'Run 查询失败', { reason: '评测存储暂不可读' })
  }
}

function evaluationCaseManagement(root: string) {
  return createCaseManagementHandler(root, {
    checkFeedbackSource: async (id, agentId, sourceDigest) => {
      const record = await createFeedbackStore(root)?.get(id)
      return !!record?.turn_evidence?.length && record.agent_id === agentId && record.source_digest === sourceDigest && record.state === 'pending-review'
    },
    checkFeedbackInclusion: async (id, agentId, caseId, beforeSha256, afterSha256) => {
      const intent = await createFeedbackStore(root)?.caseInclusion(id, agentId)
      return intent?.kind === 'created' && intent.caseId === caseId
        && intent.baseSha256 === beforeSha256 && intent.previewSha256 === afterSha256
    },
    applyEvaluation: async (id, content, hash, signal) => {
      return ok(await businessEdit(root, id, [{ path: 'evaluation.md', content, expected_sha256: hash }], false, signal))
    },
    readRun: async (runId, signal) => {
      const result = await readRunProjection(root, 'show', { run_id: runId }, signal)
      if (!result.ok) throw new RpcError(result.error.code, result.error.message)
      return result.value as unknown as RunCaseSource
    },
  })
}

type AgentsHandler = (...args: [...Parameters<ConnectionRpcHandler>, internalSource?: 'feedback-review']) => ReturnType<ConnectionRpcHandler>

export function createEvaluationAgentsHandler(assetRoot: string, { onChange, modelPolicy }: {
  onChange?: () => void
  modelPolicy?: EvalModelPolicyProvider
} = {}): AgentsHandler {
  const root = rootOf(assetRoot)
  const staging = evaluationEnabled() ? evaluationStaging(root) : undefined
  const jobs = createEvaluationJobs(root, {
    command: (payload, runId, inputsSha256) => evalCommand(root, { ...payload, run_id: runId }, false, modelPolicy, runId, inputsSha256),
    environment: () => programEnvironment(root), redact: text => redact(text, 16 * 1024), onChange,
    cleanup: runId => cleanupEvalPolicies(root, runId),
    staging, archived: staging ? runId => archivedEvaluationArtifacts(root, runId) : undefined,
  })
  const datasets = createDecisionDatasetHandler(root)
  const caseManagement = evaluationCaseManagement(root)
  return async (endpoint, payload, signal, peer, internalSource) => {
    if (signal.aborted) return failure(new RpcError('aborted', '智能体操作已取消'))
    if (!isEvaluationAction(endpoint)) return failure(new RpcError('not_found', '未知的智能体操作', { endpoint }))
    try {
      if (isPrivateEvaluationWorkspace(root)) throw new RpcError('forbidden', privateEvaluationMessage)
      const body = payload === undefined ? {} : requireObject(payload)
      if (endpoint.startsWith('datasets/')) return ok(await datasets(endpoint, body, signal))
      switch (endpoint) {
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
          return ok({ ...preview.value, ...jobs.reserve(body, typeof inputsSha256 === 'string' ? inputsSha256 : undefined) })
        }
        case 'eval/start': return ok(await jobs.start(body))
        case 'eval/batch-start': return ok(await jobs.startBatch(body.requests, undefined, signal))
        case 'eval/list': return ok(jobs.list())
        case 'eval/status': return ok(await jobs.observeStatus(stringField(body, body.run_id !== undefined ? 'run_id' : 'job_id'), signal))
        case 'eval/cancel': return ok(jobs.cancel(stringField(body, body.run_id !== undefined ? 'run_id' : 'job_id')))
        case 'runs/delete': return ok(jobs.remove(body.run_ids))
        case 'runs/index': return await readRunProjection(root, 'index', body, signal)
        case 'runs/overview': return await readRunProjection(root, 'overview', body, signal)
        case 'runs/show': return await readRunProjection(root, 'show', body, signal)
        case 'runs/summary': return await readRunProjection(root, 'summary', body, signal)
        case 'runs/evidence': return await readRunProjection(root, 'evidence', body, signal)
        case 'runs/report': return ok(await readRunReport(root, stringField(body, 'run_id'), signal))
        case 'runs/files': return ok(await listRunFiles(root, stringField(body, 'run_id'), signal))
        case 'runs/read-file': return ok(await previewRunFile(root, stringField(body, 'run_id'), stringField(body, 'path'), signal))
        case 'runs/compare': return await readRunProjection(root, 'compare', body, signal)
        case 'runs/trace': return ok(await readRunTrace(root, body as any, signal))
        default: return failure(new RpcError('not_found', '未知的智能体操作', { endpoint }))
      }
    } catch (error) {
      return failure(error)
    }
  }
}
