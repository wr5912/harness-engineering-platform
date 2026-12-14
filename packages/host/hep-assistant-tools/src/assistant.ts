import { createHash, randomUUID } from 'node:crypto'
import { assistantWorkspaceScope, programRoot, workspaceIdentity, workspaceOwnsCwd } from '@harness-engineering-platform/hep-context/workspace'
import { currentRepositorySource, listRepositories, resolveRepository } from './repositories.ts'
import type { ConnectionRpcHandler } from '@deepseek-ai/dsh-client-connection'
import type { AttachmentStore } from '@deepseek-ai/dsh-attachment'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import type { Session } from '@deepseek-ai/dsh-session'
import { pluginRecordOf } from '@deepseek-ai/dsh-session-store'
import type { SessionProjectionRegistry } from '@deepseek-ai/dsh-session-projection'
import { COMPOSITION_SERVICE_ID } from '@harness-engineering-platform/hep-mcp/connections'
import { compositionConfig } from '@harness-engineering-platform/hep-mcp/composition-config'
import { mcpCredentialEdit } from './mcp.ts'
import { assistantConfiguration, normalizeManagementContext, type NativeSkills } from './business-assets.ts'
import { assistantActions, assistantActionContract, compactMcpActions, feedbackEvidenceActions, feedbackReadActions, type AssistantDomain } from './tool-contracts.ts'
import { decisionExtractionModelContract, normalizeDecisionModelSubmission } from '@harness-engineering-platform/hep-evaluation/decision-contract'
import type { DocumentReader } from './documents.ts'
import { collectDecisionReviewInput } from './decision-review-input.ts'
import { assistantModelCatalog } from './model-catalog.ts'
import type { BrowserInspector } from './browser.ts'
import { createComputeVariants, variantGenerationInput, type ComputeVariants } from '@harness-engineering-platform/hep-compute-variants'
import { assistantProjection, projectionKey, recordType, type AssistantState } from './assistant-projection.ts'
import { redactAssistant, wireValue, modelToolValue } from './assistant-output.ts'

const managementPeer = { principal: { kind: 'owner' } } as unknown as Parameters<ConnectionRpcHandler>[3]

type MapValue = Record<string, any>
type Domain = AssistantDomain
const actions = assistantActions
export interface AssistantServices {
  computeVariants?: (peer: Parameters<ConnectionRpcHandler>[3], signal: AbortSignal) => ComputeVariants | undefined
  controller: {
    create(request: any): Promise<any>
    prompt(request: any, signal: AbortSignal): Promise<any>
    resolveAgent(id: any): Promise<any>
    cancel(request: any): any
  }
  record(session: any, type: string, value: any): void | Promise<void>
  projections: SessionProjectionRegistry
  skills: NativeSkills
  running?: (id: string) => boolean
  notify(domains: string[], ids?: string[]): void
  mcp?: (action: string, input: MapValue, signal: AbortSignal) => Promise<any>
  browser?: BrowserInspector
  attachments?: Pick<AttachmentStore, 'saveImage'>
  readDocument?: DocumentReader
  sessionEvents?(sessionId: string, signal: AbortSignal): Promise<readonly MapValue[]>
  observeSession?(id: string, signal?: AbortSignal): Promise<{ header: any; inheritedEventCount: any; events: readonly any[]; [Symbol.dispose](): void }>
}


const readActions = new Set(['research/read-reference', 'research/validate', 'legacy/inspect', 'decision/preview', 'tasks/capabilities', 'tasks/assembly-preview', 'list', 'detail', 'edit/read', 'edit/preview', 'cases/list', 'cases/read', 'eval/preview', 'eval/status', 'runs/index', 'runs/show', 'runs/evidence', 'runs/report', 'runs/files', 'runs/read-file', 'runs/compare', 'runs/trace', 'assets/read-fixed', 'compute-variants/context', 'compute-variants/source', 'compute-variants/identity-preview', 'compute-variants/preview', 'compute-variants/plan-preview', 'compute-variants/build-preview', 'compute-variants/freeze-preview', 'compute-variants/compare', 'cases/create-context', 'cases/from-run', 'cases/create-preview', 'datasets/source', 'datasets/preview', 'datasets/list', 'datasets/read', 'datasets/export', 'features/read-source', 'features/preview', 'features/proposal', 'fusion/preview', 'fusion/proposal', 'url', 'logs', 'preview', 'batch-preview', 'configuration', 'test', 'resources', 'resourceTemplates', 'readResource', 'sources/list', 'sources/components', 'sources/logs', 'sources/preview', 'dryRunComposition', 'compositionRun', 'compositionArtifact', 'compositionSource'])
for (const action of ['runtime-images/list', 'runtime-images/inspect', 'runtime-images/validate', 'runtime-images/usage', 'runtime-images/prune']) readActions.add(action)
for (const action of ['control/status', 'compositionDetails', 'compositionGraph', 'compositionGet', 'compositionRevision', 'compositionDefinition', 'connectionGet']) readActions.add(action)
for (const action of ['documents/read', 'documents/inspect', 'documents/status']) readActions.add(action)
for (const action of feedbackReadActions) readActions.add(action)
for (const action of ['compute-variants/list', 'compute-variants/resolve', 'compute-variants/status']) readActions.add(action)
readActions.add('cases/renumber-preview')
readActions.add('cases/reorder-preview')
readActions.add('versions/migration-plan')
for (const action of ['engineering/read-migration','engineering/status','migrations/inspect', 'migrations/read', 'migrations/preview', 'migrations/status', 'assets/build-preview']) readActions.add(action)
function receiptFailed(receipt: any) {
  return receipt.ok === false || receipt.value?.ok === false || receipt.value?.isError === true
    || (receipt.value?.results ?? receipt.value?.receipts ?? []).some((item: any) => item.ok === false || item.isError === true)
}

function toolOperationReceipt(domain: Domain, action: string, receipt: any) {
  return wireValue({ kind: 'platform-operation', domain, action, state: receiptFailed(receipt) ? 'failed' : 'completed', result: receipt })
}

function object(value: unknown): MapValue {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('请求必须是对象')
  return value as MapValue
}
function result(ok: boolean, value: any) { return ok ? { ok: true, value: redactAssistant(value) } : { ok: false, error: { code: value?.code === 'compute_variants_unavailable' ? value.code : 'assistant_operation_failed', message: redactAssistant(value instanceof Error ? value.message : String(value)), details: {} } } }

function freezeInstanceOperation(input: MapValue, preview: any): MapValue {
  const value = preview?.value
  if (!value || value.name !== input.name || value.operation !== input.operation) throw new Error('实例预览与请求对象不一致，请重新提交操作')
  const source = value.plan?.source_id ?? value.source_id
  if (typeof source !== 'string' || !source || !source.startsWith('business:') || input.source?.startsWith('experiment:')
    || input.operation === 'create' && !input.source || input.source && input.source !== source) {
    throw new Error('实例预览必须使用当前 business:<agent-id>[@<40位commit>] 来源；旧 experiment: 来源已停用')
  }
  const launch = value.plan?.launch_digest
  const launchConfirmation = typeof launch === 'string' && /^sha256:[a-f0-9]{64}$/.test(launch)
    ? { expected_launch_digest: launch } : {}
  if (Array.isArray(value.plan?.missing_env_names) && value.plan.missing_env_names.length && input.allow_missing_env !== true) {
    throw new Error('缺少实例必需环境变量，请补齐配置后重新预览')
  }
  if (['create', 'start', 'restart'].includes(input.operation)) {
    const port = value.plan?.port
    const selected = value.model_selection
    const hash = value.model_policy_hash
    if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('实例预览缺少有效端口，请重新提交操作')
    if (!selected || typeof selected.provider !== 'string' || !selected.provider || typeof selected.model !== 'string' || !selected.model
      || selected.reasoningEffort !== undefined && (typeof selected.reasoningEffort !== 'string' || !selected.reasoningEffort)
      || typeof hash !== 'string' || !/^[0-9a-f]{64}$/.test(hash)) throw new Error('实例预览缺少已核对的模型设置，请重新提交操作')
    if (input.model_selection && (input.model_selection.provider !== selected.provider || input.model_selection.model !== selected.model
      || input.model_selection.reasoningEffort !== selected.reasoningEffort)) throw new Error('实例预览模型与请求不一致，请重新提交操作')
    const business = input.operation === 'create' || input.business_control === true || Boolean(value.plan?.business_control)
    if (business) {
      const digest = value.plan?.business_control?.source_digest
      if (typeof digest !== 'string' || !digest) throw new Error('业务实例预览缺少来源摘要，请重新核对')
      if (input.workspace_mode !== undefined) {
        const capability = value.workspace_capability
        if (!capability || capability.workspace_mode !== input.workspace_mode || capability.permission_mode !== input.workspace_mode) {
          throw new Error('实例预览缺少匹配的工作区能力，请重新预览并创建符合权限声明的实例')
        }
      }
      const frozen: MapValue = { ...input, ...launchConfirmation, business_control: true, expected_source_id: source, port, model_selection: selected,
        expected_model_policy_hash: hash, expected_source_digest: digest }
      if (input.operation === 'create') {
        if (!['authenticated', 'anonymous'].includes(value.access_mode)) throw new Error('业务实例预览缺少访问方式，请重新核对')
        if (!['development', 'published'].includes(value.identity_mode)) throw new Error('业务实例预览缺少身份验证阶段，请重新核对')
        frozen.access_mode = value.access_mode
        frozen.identity_mode = value.identity_mode
        const providerDigest = value.provider_config_sha256
        if (Object.values(input.provider_bindings ?? {}).some(Boolean) && (typeof providerDigest !== 'string' || !/^sha256:[a-f0-9]{64}$/.test(providerDigest))) {
          throw new Error('业务实例预览缺少提供方配置摘要，请重新核对')
        }
        if (providerDigest) frozen.expected_provider_config_sha256 = providerDigest
        if (input.feedback_mode === true && value.plan?.business_control?.feedback_mode !== true) throw new Error('业务实例预览缺少评测反馈模式，请重新核对')
      }
      return frozen
    }
    return { ...input, ...launchConfirmation, business_control: false, expected_source_id: source, port, model_selection: selected, expected_model_policy_hash: hash }
  }
  if (input.operation === 'stop') {
    if (!['running', 'stopped', 'absent', 'failed'].includes(value.observed_state) || !value.observed_at) throw new Error('实例预览缺少当前状态，请重新提交操作')
    return { ...input, expected_source_id: source, expected_state: value.observed_state }
  }
  if (input.operation === 'reload') {
    const asset = value.plan?.current_asset_digest, generation = value.plan?.generation_digest, hash = value.model_policy_hash
    if (typeof asset !== 'string' || !/^sha256:[a-f0-9]{64}$/.test(asset)
      || typeof generation !== 'string' || !/^sha256:[a-f0-9]{64}$/.test(generation)
      || typeof hash !== 'string' || !/^[a-f0-9]{64}$/.test(hash)) throw new Error('重载预览缺少来源、运行代次或模型摘要，请重新核对')
    return { ...input, ...launchConfirmation, expected_source_id: source, expected_asset_digest: asset, expected_generation_digest: generation, expected_model_policy_hash: hash }
  }
  if (input.operation === 'delete') {
    const identity = value.instance_id
    if (typeof identity !== 'string' || !/^(?:[a-f0-9]{32}|legacy:[a-f0-9]{64})$/.test(identity)) {
      throw new Error('实例删除预览缺少实例标识，请重新预览')
    }
    return { ...input, expected_source_id: source, expected_instance_id: identity }
  }
  throw new Error('未知实例操作')
}

function freezeInstancePreview(action: string, input: MapValue, preview: any): MapValue {
  if (action === 'run') return freezeInstanceOperation(input, preview)
  const requested = input.items
  const results = preview?.value?.previews
  if (!Array.isArray(requested) || !requested.length || !Array.isArray(results) || results.length !== requested.length) {
    throw new Error('批量实例预览与请求不一致，请重新提交操作')
  }
  const items = requested.map((item: MapValue, index: number) => {
    const result = results[index]
    if (!result?.ok) throw new Error(`实例 ${item?.name ?? index + 1} 预览失败，请核对后重新提交批量操作`)
    return freezeInstanceOperation(item, result)
  })
  return { ...input, items }
}

function assertNoCredentials(domain: Domain, action: string, input: MapValue) {
  const secretPath = domain === 'mcp' && action === 'saveConfiguration' && (mcpCredentialEdit(input) || JSON.stringify(input) !== JSON.stringify(redactAssistant(input)))
  if (secretPath) throw new Error('凭据请通过 MCP 管理页面维护，助手操作仅使用已配置引用')
}

export function createAssistant(root: string, platform: ConnectionRpcHandler, services: AssistantServices) {
  function compute(peer: Parameters<ConnectionRpcHandler>[3], signal: AbortSignal) {
    const current = services.computeVariants ? services.computeVariants(peer, signal) : createComputeVariants(root, {
      signal, async readRun(id) {
        const result = await platform('agents/runs/show', { run_id: id }, signal, peer)
        if (!result.ok) throw Object.assign(new Error(result.error.message), { code: result.error.code })
        return result.value
      },
    })
    if (!current) throw Object.assign(new Error('算力变体服务当前不可用，请核对 hep-compute-variants 的装载状态。'), { code: 'compute_variants_unavailable' })
    return current
  }
  const busy = new Set<string>()
  const operationLocks = new Map<string, Promise<unknown>>()
  const projectionRegistration = services.projections.register(assistantProjection)
  function freezeTaskContext(value: MapValue, repository?: MapValue, inherited?: MapValue): MapValue {
    const normalized = normalizeManagementContext(object(value ?? inherited ?? {}))
    const contextId = typeof normalized.context_id === 'string' && normalized.context_id
      ? normalized.context_id
      : typeof inherited?.context_id === 'string' && inherited.context_id ? inherited.context_id : `ctx-${randomUUID()}`
    return {
      ...normalized,
      context_id: contextId,
      workspace_id: workspaceIdentity(root).id,
      ...(repository?.id ? { repository_id: repository.id } : inherited?.repository_id ? { repository_id: inherited.repository_id } : {}),
      ...(currentRepositorySource(root, repository?.id === 'data' ? 'data' : 'business-agents') ? { source_policy: currentRepositorySource(root, repository?.id === 'data' ? 'data' : 'business-agents') } : {}),
    }
  }
  function sourceNotice(repositoryId: string | undefined) {
    const policy = currentRepositorySource(root, repositoryId === 'data' ? 'data' : 'business-agents')
    if (!policy) return ''
    const fallback = policy.transport_candidates.slice(1).join('、') || '无'
    return `当前来源事实（优先于历史 Session、registry source_repository 和 remote 名称）：有效传输地址为 ${policy.effective_transport_url}；备用地址为 ${fallback}。当前有效地址才是推送和评测目标。`
  }
  async function inspect(id: string, signal?: AbortSignal, readOnly = false) {
    if (!id) throw new Error('缺少 Session ID')
    signal?.throwIfAborted()
    if (readOnly && services.observeSession) {
      const observation = await services.observeSession(id, signal)
      try {
        let state = assistantProjection.init(observation.header, observation.inheritedEventCount) as AssistantState
        for (const event of observation.events) { signal?.throwIfAborted(); state = assistantProjection.apply(state, event) as AssistantState }
        return { state, session: { header: observation.header } as Session, observedEvents: observation.events, agent: undefined }
      } finally { observation[Symbol.dispose]() }
    }
    const found = await services.controller.resolveAgent(id)
    if (found.error) throw found.error
    const session: Session = found.agent.session
    const state: AssistantState = services.projections.stateOf(session, projectionKey) as AssistantState | undefined ?? assistantProjection.init(session.header, session.inheritedEventCount) as AssistantState
    return { session, state, agent: found.agent }
  }
  async function record(id: string, value: MapValue) {
    const { session } = await inspect(id)
    const normalized = value.kind === 'task' || value.kind === 'context'
      ? { ...value, context: normalizeManagementContext(object(value.context ?? {})) } : value
    await services.record(session, recordType, wireValue({ ...normalized, workspace_id: workspaceIdentity(root).id }))
    services.notify(['assistant'], [id])
  }
  async function locked<T>(id: string, action: () => Promise<T>): Promise<T> {
    const previous = operationLocks.get(id) ?? Promise.resolve()
    const next = previous.catch(() => {}).then(action)
    operationLocks.set(id, next)
    try { return await next } finally { if (operationLocks.get(id) === next) operationLocks.delete(id) }
  }
  function settledToolResult(proposal: MapValue, settlement: MapValue) {
    return wireValue({ kind: 'platform-operation', domain: proposal.domain, action: proposal.action, proposal_id: proposal.id,
      ...(proposal.domain === 'agents' && proposal.action === 'compute-variants/freeze' ? { preview_sha256: proposal.preview?.value?.preview_sha256 } : {}),
      state: settlement.state, ...(settlement.result !== undefined ? { result: settlement.result } : {}), ...(settlement.error ? { error: settlement.error } : {}) })
  }
  async function dispatch(domain: Domain, action: string, input: MapValue, signal: AbortSignal, peer?: any) {
    try {
      if (domain === 'mcp' && services.mcp && (['configuration', 'saveConfiguration', 'test', 'resources', 'resourceTemplates', 'readResource', 'callTool'].includes(action) || action.startsWith('sources/') || action.startsWith('control/'))) {
        return await services.mcp!(action, input, signal)
      }
      if (domain === 'mcp' && action === 'list') action = 'catalogPage'
      if (domain === 'mcp' && compactMcpActions.has(action)) input = { ...input, receipt: 'compact' }
      if (domain === 'instances' && action === 'logs' && input.tail === undefined) input = { ...input, tail: 40 }
      if (domain === 'agents' && action === 'runs/show' && [undefined, null, ''].includes(input.case_id)) action = 'runs/summary'
      return await platform(`${domain}/${action}`, input, signal, peer ?? managementPeer)
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      const safe = redactAssistant(message)
      if (safe !== message) throw new Error(safe)
      throw error
    }
  }
  async function executeOperation(id: string, domain: Domain, action: string, input: MapValue, signal: AbortSignal, prepared?: any) {
    input = structuredClone(input)
    assertNoCredentials(domain, action, input)
    if (domain === 'mcp' && action === 'saveCompositionDraft') input = { ...input, draft: compositionConfig(input.draft) }
    let preview: any = prepared ?? { action, input: redactAssistant(input) }
    if (domain === 'mcp' && (action === 'callPublishedComposition' || action === 'callTool' && input.serverId === COMPOSITION_SERVICE_ID)) {
      const selected = await dispatch('mcp', 'compositionGet', { toolName: input.toolName, publishedOnly: true }, signal)
      if (!selected.ok) return wireValue(selected)
      const entry = selected.value.composition
      if (!entry?.publishedVersionId) throw new Error('已发布工具不存在，请重新读取工具目录')
      if (entry.bindingError) throw new Error(entry.bindingError)
      const businessInput = action === 'callTool' ? input.arguments ?? {} : input.input ?? {}
      action = 'callPublishedComposition'
      input = { toolName: entry.published.toolName, compositionId: entry.id, versionId: entry.publishedVersionId, input: businessInput,
        ...(entry.binding?.contractDigest ? { contractDigest: entry.binding.contractDigest } : {}),
        ...(entry.binding?.expectedImplementationDigest ? { expectedImplementationDigest: entry.binding.expectedImplementationDigest } : {}) }
      preview = { action, title: entry.published.title, description: entry.published.description, ...input }
    }
    if (domain === 'agents' && ['edit/apply', 'decision/update'].includes(action)) {
      preview = await dispatch(domain, action === 'decision/update' ? 'decision/preview' : 'edit/preview', input, signal)
      if (!preview.ok) return wireValue(preview)
    }
    if (domain === 'agents' && action === 'compute-variants/create') {
      preview = await dispatch(domain, 'compute-variants/preview', input, signal)
      if (!preview.ok) return wireValue(preview)
      const hash = preview.value?.preview_sha256
      if (typeof hash !== 'string' || !/^[a-f0-9]{64}$/.test(hash)) throw new Error('算力变体预览缺少配置摘要，请重新读取')
      input = { ...input, expected_preview_sha256: hash }
    }
    if (domain === 'agents' && ['compute-variants/build', 'compute-variants/freeze'].includes(action)) {
      preview = await dispatch(domain, action === 'compute-variants/build' ? 'compute-variants/build-preview' : 'compute-variants/freeze-preview', input, signal)
      if (!preview.ok) return wireValue(preview)
      if (action === 'compute-variants/build') {
        const hash = preview.value?.preview_sha256
        if (typeof hash !== 'string' || !/^[a-f0-9]{64}$/.test(hash)) throw new Error('构建预览缺少真实源码与产物摘要')
        input = { ...input, expected_candidate_sha256: preview.value.candidate_sha256, expected_preview_sha256: hash }
      }
      if (action === 'compute-variants/freeze') {
        const hash = preview.value?.preview_sha256
        if (typeof hash !== 'string' || !/^[a-f0-9]{64}$/.test(hash)) throw new Error('冻结预览缺少实际差异摘要，请重新读取')
        input = { ...input, ...(preview.value?.freeze_input ?? {}), expected_preview_sha256: hash }
      }
    }
    if (domain === 'instances' && ['run', 'batch'].includes(action)) {
      preview = await dispatch(domain, action === 'run' ? 'preview' : 'batch-preview', input, signal)
      if (!preview.ok) return wireValue(preview)
      input = freezeInstancePreview(action, input, preview)
    }
    if (domain === 'agents' && action === 'assets/build' && input.expected_preview_sha256 === undefined) {
      preview = await dispatch(domain, 'assets/build-preview', input, signal)
      if (!preview.ok) return wireValue(preview)
      const hash = preview.value?.preview_sha256
      if (typeof hash !== 'string' || !/^[a-f0-9]{64}$/.test(hash)) throw new Error('构建预览缺少实际来源与产物摘要')
      input = { ...input, expected_candidate_sha256: preview.value.candidate_sha256, expected_preview_sha256: hash }
    }
    signal.throwIfAborted()
    const operationState = (await inspect(id, signal)).state
    const proposal = { kind: 'proposal', id: randomUUID(), operation_id: randomUUID(), owner_session_id: id, context_id: operationState.task_context.context_id, domain, action, input, preview, state: 'running' }
    const settlement = await runOperation(id, proposal, signal, operationState)
    return settledToolResult(proposal, settlement)
  }

  function automaticWorkflow(state: AssistantState, action: string, input: MapValue) {
    return action === 'datasets/preview' && state.task_context.skill === 'decision-sample-extraction' && state.task_context.run_id && input.run_id === state.task_context.run_id
      || action === 'features/preview' && state.task_context.skill === 'agent-maintenance' && state.task_context.workflow === 'features' && state.task_context.experiment_id && input.experiment_id === state.task_context.experiment_id && (!input.agent_id || input.agent_id === state.task_context.agent_id)
  }
  function automaticContentHash(action: string, values: any) {
    if (!Array.isArray(values)) return undefined
    const comparable = action === 'datasets/apply' ? values : values.map(item => Object.fromEntries(
      ['id', 'title', 'description', 'source_refs', 'evidence_refs', 'change'].filter(key => item[key] !== undefined).map(key => [key, item[key]])))
    return createHash('sha256').update(JSON.stringify(comparable)).digest('hex')
  }
  async function automaticSaveTarget(saved: MapValue, signal: AbortSignal) {
    const target = { ...saved.target }
    if (saved.action === 'features/apply' && !target.agent_id) {
      const context = (await inspect(saved.owner_session_id, signal)).state.task_context
      if (context.experiment_id !== target.experiment_id || typeof context.agent_id !== 'string' || !context.agent_id) throw new Error('原特性任务缺少固定 Agent 身份，尚不能核实保存结果')
      target.agent_id = context.agent_id
    }
    return target
  }
  function checkAutomaticRead(saved: MapValue, receipt: any) {
    const actual = saved.action === 'datasets/apply' ? receipt.value?.dataset?.records : receipt.value?.features
    return { receipt, matches: receipt.ok && automaticContentHash(saved.action, actual) === saved.expected_sha256 }
  }
  async function readAutomaticSave(saved: MapValue, signal: AbortSignal) {
    const target = await automaticSaveTarget(saved, signal)
    const receipt = await dispatch('agents', saved.action === 'datasets/apply' ? 'datasets/read' : 'detail', target, signal)
    return checkAutomaticRead(saved, receipt)
  }
  function automaticFailure(error: any, phase: 'apply' | 'readback') {
    return { phase, ...(typeof error?.code === 'string' ? { code: String(redactAssistant(error.code)).slice(0, 120) } : {}),
      message: String(redactAssistant(error?.message ?? String(error))).slice(0, 1000) }
  }
  async function resumeAutomaticSave(id: string, signal: AbortSignal, observed?: any) {
    signal.throwIfAborted()
    const saved = (await inspect(id)).state.automatic_save
    if (!saved || !['running', 'unknown'].includes(saved.state)) return undefined
    let checked, failure = saved.failure
    try {
      checked = observed ? checkAutomaticRead(saved, observed) : await readAutomaticSave(saved, signal)
      if (!checked.matches && !failure) failure = automaticFailure(checked.receipt.error ?? { code: 'readback_mismatch', message: '回读内容与预览摘要不一致' }, 'readback')
    } catch (error) { signal.throwIfAborted(); failure ??= automaticFailure(error, 'readback') }
    signal.throwIfAborted()
    const state = checked?.matches ? 'completed' : 'unknown'
    if (state !== saved.state || JSON.stringify(failure) !== JSON.stringify(saved.failure)) await record(id, { ...saved, state, ...(failure ? { failure } : {}) })
    if (checked?.matches) services.notify(['agents', 'evaluation', 'catalog', 'assistant'], [id])
    return wireValue({ kind: 'platform-operation', domain: 'agents', action: saved.action, state,
      result: checked?.matches ? checked.receipt : { ok: false, error: { code: 'save_unknown', message: '上一批保存结果尚未核实，请查看目标记录后继续；平台没有重复保存。' } } })
  }
  async function recoverBeforeAutomaticPreview(id: string, action: string, signal: AbortSignal) {
    const state = (await inspect(id, signal)).state, saved = state.automatic_save
    const recovered = await resumeAutomaticSave(id, signal)
    if (!recovered) return undefined
    if (recovered.state !== 'completed') return { ...recovered, result: { ok: false, error: {
      code: 'save_unknown', message: '上一批保存结果尚未核实，本次预览尚未执行；请先核对原目标，平台没有重复保存。', target: saved!.target,
    } } }
    const sameTarget = action === 'datasets/preview' && saved!.action === 'datasets/apply'
      ? recovered.result.value?.dataset?.run_id === state.task_context.run_id
      : action === 'features/preview' && saved!.action === 'features/apply'
        && saved!.target.experiment_id === state.task_context.experiment_id
        && (!saved!.target.agent_id || saved!.target.agent_id === state.task_context.agent_id)
    return sameTarget ? recovered : undefined
  }
  async function recoverAutomaticRead(id: string, action: string, input: MapValue, receipt: any, signal: AbortSignal) {
    if (!receipt.ok || !['detail', 'datasets/read', 'datasets/list'].includes(action)) return receipt
    return locked(id, async () => {
      const saved = (await inspect(id, signal)).state.automatic_save
      if (!saved || !['running', 'unknown'].includes(saved.state)) return receipt
      if (saved.action === 'features/apply' && (action !== 'detail' || input.experiment_id !== saved.target.experiment_id)) return receipt
      const target = await automaticSaveTarget(saved, signal)
      const direct = saved.action === 'features/apply' && action === 'detail'
        && input.experiment_id === target.experiment_id && input.agent_id === target.agent_id
        || saved.action === 'datasets/apply' && action === 'datasets/read' && input.dataset_id === target.dataset_id
      const listed = saved.action === 'datasets/apply' && action === 'datasets/list'
        && receipt.value?.datasets?.some((item: any) => item.id === target.dataset_id && (!input.run_id || item.run_id === input.run_id))
      if (!direct && !listed) return receipt
      const recovered = await resumeAutomaticSave(id, signal, direct ? receipt : undefined)
      return recovered ? { ...receipt, value: { ...receipt.value, automatic_save: { action: saved.action, state: recovered.state } } } : receipt
    })
  }
  async function saveAutomaticPreview(id: string, action: string, preview: MapValue, signal: AbortSignal) {
    return locked(id, async () => {
      const recovered = await recoverBeforeAutomaticPreview(id, action, signal)
      if (recovered) return recovered
      const state = (await inspect(id)).state
      const dataset = action === 'datasets/preview'
      const target = dataset ? { dataset_id: /^evolution\/datasets\/(decision-dataset-[a-f0-9-]+)\.json$/.exec(preview.file ?? '')?.[1] }
        : { agent_id: state.task_context.agent_id, experiment_id: state.task_context.experiment_id }
      if (dataset && (!target.dataset_id || preview.run_id !== state.task_context.run_id) || !dataset && (preview.experiment_id !== target.experiment_id || typeof target.agent_id !== 'string' || !target.agent_id)) throw new Error('保存预览缺少固定目标，未执行写入')
      const expected = dataset ? preview.records : preview.features
      if (!Array.isArray(expected)) throw new Error('保存预览缺少可核对的内容，未执行写入')
      const saved = { kind: 'automatic-save', owner_session_id: id, action: dataset ? 'datasets/apply' : 'features/apply',
        target, expected_sha256: automaticContentHash(dataset ? 'datasets/apply' : 'features/apply', expected), state: 'running' }
      signal.throwIfAborted()
      await record(id, saved)
      let applied: any
      let phase: 'apply' | 'readback' = 'apply'
      try {
        applied = await dispatch('agents', saved.action, { preview_id: preview.preview_id, confirmed: true, ...(dataset ? { assistant_session_id: id } : {}) }, signal)
        if (receiptFailed(applied)) {
          await record(id, { ...saved, state: 'failed', failure: automaticFailure(applied.error ?? { message: '保存接口返回失败' }, 'apply') })
          return wireValue({ kind: 'platform-operation', domain: 'agents', action: saved.action, state: 'failed', result: applied })
        }
        if (!receiptFailed(applied)) {
          phase = 'readback'
          const checked = await readAutomaticSave(saved, signal)
          if (checked.matches) {
            await record(id, { ...saved, state: 'completed' })
            services.notify(['agents', 'evaluation', 'catalog', 'assistant'], [id])
            return wireValue({ kind: 'platform-operation', domain: 'agents', action: saved.action, state: 'completed', result: checked.receipt, auto_saved: true })
          }
        }
      } catch (error) {
        await record(id, { ...saved, state: 'unknown', failure: automaticFailure(error, phase) })
      }
      const checkedSave = await resumeAutomaticSave(id, signal)
      if (checkedSave?.state === 'completed') return checkedSave
      return checkedSave
    })
  }
  async function confirm(id: string, proposalId: string, signal: AbortSignal) {
    const { state } = await inspect(id, signal)
    const proposal = state.proposals.find((item: any) => item.id === proposalId)
    if (!proposal) throw new Error('提案不存在，请重新生成预览')
    if (proposal.owner_session_id !== id) throw new Error('提案只能由发起它的原会话确认')
    if (proposal.state !== 'awaiting_confirmation') {
      if (!services.sessionEvents) throw new Error('当前服务无法读取原生会话历史，不能返回完整操作回执；未重复执行操作。')
      const events = await services.sessionEvents(id, signal)
      let receipt: MapValue | undefined
      for (const event of events) {
        const entry = pluginRecordOf(event as Parameters<typeof pluginRecordOf>[0])
        if (entry?.type !== recordType) continue
        const data = entry.data as MapValue
        if (data.id !== proposalId) continue
        if (data.kind === 'proposal' && (data.owner_session_id ? data.owner_session_id === id : entry.seq >= state.inherited_event_count)) receipt = { ...data, owner_session_id: id }
        if (data.kind === 'settlement' && receipt) receipt = { ...receipt, ...data }
      }
      if (!receipt) throw new Error('原生会话历史中未找到此操作的完整记录，请核对会话；未重复执行操作。')
      return receipt
    }
    if (!Object.hasOwn(actions, proposal.domain) || !actions[proposal.domain as Domain].includes(proposal.action)) throw new Error('该历史操作已停用，请通过当前平台工具继续办理')
    assertNoCredentials(proposal.domain, proposal.action, proposal.input)
    if (proposal.domain === 'mcp' && (proposal.action === 'callPublishedComposition' || proposal.action === 'callTool' && proposal.input.serverId === COMPOSITION_SERVICE_ID)
      && (!proposal.input.compositionId || !proposal.input.versionId)) throw new Error('旧提案缺少固定组合版本，请重新生成预览')
    if (proposal.domain === 'instances' && ['run', 'batch'].includes(proposal.action)) {
      const items = proposal.action === 'batch' ? proposal.input.items : [proposal.input]
      if (!Array.isArray(items) || items.some((item: any) => ['create', 'start', 'restart', 'reload'].includes(item?.operation) && !item.expected_model_policy_hash)) {
        throw new Error('旧实例提案缺少模型设置核对结果，请重新生成提案')
      }
    }
    const settlement = { ...await runOperation(id, proposal, signal, state), continuation: 'requires_user_message' }
    await record(id, settlement)
    return settlement
  }
  async function runOperation(id: string, proposal: MapValue, operationSignal: AbortSignal, state: AssistantState) {
    const proposalId = proposal.id
    if (busy.has(proposalId)) throw new Error('该操作正在执行，请等待回执')
    busy.add(proposalId)
    let started = false
    try {
      await record(id, { ...proposal, kind: proposal.state === 'running' ? 'proposal' : 'settlement', state: 'running' })
      operationSignal.throwIfAborted()
      started = true
      const operationInput = proposal.domain === 'agents' && proposal.action === 'compute-variants/identity-apply'
        || proposal.domain === 'mcp' && proposal.action === 'control/saveConfiguration'
        ? proposal.input : { ...proposal.input, confirmed: true }
      let receipt = await dispatch(proposal.domain, proposal.action, operationInput, operationSignal)
      if (proposal.domain === 'instances' && ['create', 'start', 'restart', 'reload'].includes(proposal.input.operation)
        && receipt.ok && proposal.input.business_control === true) {
        const entry = await dispatch('instances', 'url', { name: proposal.input.name }, operationSignal)
        receipt = entry.ok && typeof entry.value?.url === 'string'
          ? { ...receipt, value: { ...(receipt.value ?? {}), entry_url: entry.value.url } }
          : { ...receipt, value: { ...(receipt.value ?? {}), entry_url_error: entry.ok === false ? entry.error.message : '统一网关入口未返回' } }
      }
      const successful = !receiptFailed(receipt)
      const settlement = { ...proposal, kind: 'settlement', state: successful ? 'completed' : 'failed', result: redactAssistant(receipt) }
      await record(id, settlement)
      return settlement
    } catch (error) {
      const settlement = { ...proposal, kind: 'settlement', state: started ? 'unknown' : operationSignal.aborted ? 'cancelled' : 'failed', error: started ? '未收到完整操作回执，请核对实际状态后继续。' : operationSignal.aborted ? '操作已取消，尚未执行。' : String(redactAssistant(error instanceof Error ? error.message : error)) }
      await record(id, settlement)
      return settlement
    } finally { busy.delete(proposalId); services.notify([proposal.domain, 'catalog', 'assistant'], [id]) }
  }
  async function prepareSession(repositoryId: unknown) {
    if (repositoryId !== undefined && typeof repositoryId !== 'string') throw new Error('repository_id 必须是已登记仓库 ID')
    const repository = resolveRepository(root, repositoryId)
    const workspaceRoot = resolveRepository(root).workspace
    const id = (await services.controller.create({ cwd: workspaceRoot, agentPreset: 'standard' })).sessionId
    const { session } = await inspect(id)
    if (session.header.cwd !== workspaceRoot) throw new Error('原生会话工作目录与平台绑定工作区不一致')
    await record(id, { kind: 'workspace' })
    await record(id, { kind: 'repository', repository })
    return { session_id: id, repository }
  }
  const handler: ConnectionRpcHandler = async (endpoint, payload, signal, peer) => {
    try {
      const body = object(payload ?? {})
      if (body.cwd !== undefined || body.workspace_id !== undefined) throw new Error('请使用已登记 repository_id，不接受客户端 cwd 或 workspace_id')
      if (endpoint === 'repositories') return result(true, listRepositories(root)) as any
      if (endpoint === 'prepare-session') return result(true, await prepareSession(body.repository_id)) as any
      if (endpoint === 'configuration') return result(true, await assistantConfiguration(root, services.skills, object(body.context ?? {}), undefined, signal)) as any
      if (endpoint === 'variant-generation/status' || endpoint === 'variant-generation/recover') {
        if (peer?.principal.kind !== 'owner' || body.session_id !== undefined) throw new Error('恢复变体生成请求需要平台管理身份和原请求编号')
        if (endpoint === 'variant-generation/status') return result(true, compute(peer, signal).recoveryStatus(body)) as any
        const recovered = await compute(peer, signal).recoverRegistration(body, signal)
        services.notify(['agents', 'catalog'])
        return result(true, recovered) as any
      }
      if (endpoint === 'session') {
        let id = typeof body.session_id === 'string' ? body.session_id : ''
        let taskContext: MapValue = {}
        if (id) {
          const { state, session } = await inspect(id, signal)
          if (body.repository_id !== undefined) {
            if (state.repository && state.repository.id !== body.repository_id) throw new Error('已有会话不能切换目标仓库，请新建任务')
            if (!state.repository) {
              const repository = resolveRepository(root, body.repository_id)
              if (session.header.cwd !== resolveRepository(root).workspace && repository.workspace !== session.header.cwd
                && !(repository.id === 'data' && workspaceOwnsCwd(root, session.header.cwd))) throw new Error('已有会话工作目录与平台工作区不一致')
              await record(id, { kind: 'repository', repository })
            }
          }
          if (!state.repository && body.repository_id === undefined) {
            if (workspaceOwnsCwd(root, session.header.cwd)) await record(id, { kind: 'repository', repository: resolveRepository(root, 'data') })
            else if (session.header.cwd === resolveRepository(root).workspace) await record(id, { kind: 'repository', repository: resolveRepository(root) })
          }
          taskContext = state.task_context
        }
        else {
          id = (await prepareSession(body.repository_id)).session_id
        }
        const requestId = body.request_id === undefined ? randomUUID() : body.request_id
        if (typeof requestId !== 'string' || !/^[a-zA-Z0-9_-]{1,120}$/.test(requestId)) throw new Error('任务提交标识无效')
        return await locked(`submission:${id}`, async () => {
          const { state } = await inspect(id, signal)
          const previous = state.submissions?.[requestId]
          const repository = state.repository ?? resolveRepository(root)
          const requested = object(body.context ?? taskContext)
          let context = requested
          if (!previous && body.task && requested.workflow === 'compute-variants' && requested.generation_intent === 'implement') {
            const generation = variantGenerationInput(requested, requestId)
            const prepared = await compute(peer, signal).prepareGeneration(generation, id)
            context = { ...requested, request_id: requestId, variant_request_id: prepared.request_id, variant_id: prepared.variant_id,
              variant_source_id: prepared.working_source_id, variant_source_path: prepared.source_path, parent_source_id: prepared.parent_source_id }
          }
          const frozenContext = previous?.frozen_context ?? freezeTaskContext(context, repository, taskContext)
          const fingerprint = createHash('sha256').update(JSON.stringify({ task: body.task ?? null, context: frozenContext })).digest('hex')
          if (previous && previous.fingerprint !== fingerprint) throw new Error('同一任务提交标识的内容已改变，未重复投递')
          if (previous?.state === 'accepted') return result(true, { session_id: id, request_id: requestId, operation_id: previous.operation_id ?? requestId, context_id: previous.context_id ?? frozenContext.context_id, accepted: true }) as any
          if (!previous) {
            if (body.context || Object.keys(taskContext).length === 0) await record(id, { kind: 'context', context: redactAssistant(frozenContext) })
            if (body.task) await record(id, { kind: 'task', task: String(body.task), context: redactAssistant(frozenContext) })
            await record(id, { kind: 'submission', owner_session_id: id, request_id: requestId, operation_id: requestId, context_id: frozenContext.context_id, frozen_context: redactAssistant(frozenContext), fingerprint, state: 'pending' })
          }
          try {
            if (body.task) {
              await inspect(id, signal)
              const notice = sourceNotice(repository.id)
              const promptContext = frozenContext.variant_request_id ? frozenContext : normalizeManagementContext(object(body.context ?? {}))
              await services.controller.prompt({ sessionId: id, requestId, mode: 'queue', content: [{ type: 'text', text: String(body.task) }, ...(notice ? [{ type: 'text', text: notice }] : []), ...(body.context ? [{ type: 'text', text: `平台任务上下文：${JSON.stringify(redactAssistant(promptContext))}` }] : [])] }, signal)
            }
            await record(id, { kind: 'submission', owner_session_id: id, request_id: requestId, operation_id: previous?.operation_id ?? requestId, context_id: frozenContext.context_id, frozen_context: redactAssistant(frozenContext), fingerprint, state: 'accepted' })
          } catch (error) {
            await record(id, { kind: 'submission', owner_session_id: id, request_id: requestId, fingerprint, state: 'unknown' })
            throw error
          }
          return result(true, { session_id: id, request_id: requestId, operation_id: previous?.operation_id ?? requestId, context_id: frozenContext.context_id, accepted: true }) as any
        })
      }
      const id = String(body.session_id ?? '')
      const { session, state, agent, observedEvents } = await inspect(id, signal, endpoint === 'status')
      if (endpoint === 'context') {
        const frozen = freezeTaskContext(object(body.context), state.repository, state.task_context)
        await record(id, { kind: 'context', context: redactAssistant(frozen) })
        return result(true, { session_id: id, context_id: frozen.context_id, workspace_id: frozen.workspace_id, ...(frozen.repository_id ? { repository_id: frozen.repository_id } : {}) }) as any
      }
      if (endpoint === 'status') {
        let submission = typeof body.request_id === 'string' ? state.submissions?.[body.request_id] ?? { request_id: body.request_id, state: 'not_received' } : undefined
        if (submission && submission.state !== 'accepted') {
          const matches = (message: any) => message?.source?.kind === 'user' && message.source.rpcId === body.request_id
          const accepted = [...(agent?.inbox?.nextTurn ?? []), ...(agent?.inbox?.nextStep ?? [])].some(matches)
            || (observedEvents ?? session.snapshotEvents()).some(event => event.type === 'user/message' && matches(event.data))
          if (accepted) submission = { ...submission, state: 'accepted' }
          else if (submission.state === 'pending') submission = { ...submission, state: 'unknown' }
        }
        return result(true, { ...state, ...(submission ? { submission } : {}), current_repository_source: currentRepositorySource(root, state.repository?.id === 'data' ? 'data' : 'business-agents'), historical_repository: state.repository ?? null, workspace: { ...workspaceIdentity(root), session_cwd: session.header.cwd }, business_workspace: assistantWorkspaceScope(root),
          proposals: state.proposals.map(proposal => proposal.state === 'running' && !busy.has(proposal.id)
            ? { ...proposal, state: 'unknown', error: '原进程已中断，未收到完整回执，请核对实际状态。' } : proposal),
          running: services.running ? services.running(id) : state.running }) as any
      }
      if (endpoint === 'cancel') {
        const receipt = await services.controller.cancel({ sessionId: id })
        await Promise.all(state.proposals.filter(proposal => proposal.state === 'awaiting_confirmation' && !busy.has(proposal.id)).map(proposal => record(id, { ...proposal, kind: 'settlement', state: 'cancelled', error: '会话已取消，未执行此操作。' })))
        return result(true, receipt) as any
      }
      if (endpoint === 'confirm') return result(true, await confirm(id, String(body.proposal_id ?? ''), signal)) as any
      if (endpoint === 'reject') {
        const proposal = state.proposals.find(item => item.id === body.proposal_id)
        if (!proposal || proposal.owner_session_id !== id) throw new Error('提案不存在或不属于当前会话')
        if (proposal.state !== 'awaiting_confirmation' || busy.has(proposal.id)) throw new Error('操作已开始或已结算，不能作为未执行提案取消')
        busy.add(proposal.id)
        try {
          await record(id, { ...proposal, kind: 'settlement', state: 'cancelled', error: '用户选择暂不执行，未实施此操作。' })
        } finally { busy.delete(proposal.id) }
        return result(true, { state: 'cancelled', proposal_id: proposal.id }) as any
      }
      throw new Error('未知的助手操作')
    } catch (error) { return result(false, error) as any }
  }
  function registerTools(registry: { register(tool: any): any }) {
    for (const domain of Object.keys(actions) as Domain[]) registry.register({
      name: `platform_${domain}`,
      description: domain === 'browser'
        ? '验证实际页面加载、控件交互、布局或截图时使用 inspect。同一页面的相关步骤可合在一次 actions 中。实例状态、来源和地址用 platform_instances，MCP 配置和连接用 platform_mcp，评测和 Run 用 platform_agents。describe 可读取 inspect 的参数合同。'
        : `平台${domain}工具。context 读取固定任务与页面上下文${domain === 'agents' ? '，普通管理会话还返回 model_catalog 中业务可选的实际 provider/model 和推理档位' : ''}；describe(input.action=操作名)读取单个操作的参数合同。优先查已有对象和能力，再执行；工具权限遵循 DSH 原生设置，写入前核对预览与目标。`,
      parameters: { type: 'object', properties: { action: { type: 'string', enum: ['context', 'describe', ...actions[domain]] }, input: { type: 'object', additionalProperties: true } }, required: ['action', 'input'], additionalProperties: false },
      output: { schema: { type: 'object', additionalProperties: true }, render: (args: any, value: any) => [{ type: 'text', text: JSON.stringify(modelToolValue(domain, args.action, value)) }], presentationMeta: (args: any, value: any) => {
        const projected = modelToolValue(domain, args.action, value)
        const input = args.input ?? {}
        const identity = Object.fromEntries(['agent_id', 'experiment_id', 'source', 'target_source', 'job_id', 'run_id', 'path', 'cases', 'name', 'variant_name', 'operation', 'serverId', 'toolName', 'compositionId'].filter(key => input[key] !== undefined).map(key => [key, input[key]]))
        if (Array.isArray(input.edits)) identity.edits = input.edits.map((edit: any) => ({ path: edit.path }))
        return wireValue({ kind: 'platform-operation', domain, action: args.action,
          state: receiptFailed(value) || value?.state === 'verification_failed' ? 'failed' : 'completed', result: projected,
          ...projected?.kind === 'platform-operation' ? projected : {}, input: identity })
      } },
      async execute(args: any, exec: any) {
        const id = exec.agent?.session?.header?.id
        if (!id) throw new Error('平台操作需要原生 Session')
        const { state } = await inspect(id, exec.signal)
        if (args.action === 'describe') {
          const action = object(args.input).action
          if (typeof action !== 'string' || !actions[domain].includes(action)) throw new Error('未知的领域操作')
          return wireValue({ ok: true, value: assistantActionContract(domain, action) })
        }
        if (args.action === 'context') {
          const modelCatalog = domain === 'agents'
            ? await assistantModelCatalog(() => platform('models/list', {}, exec.signal, managementPeer), exec.signal) : undefined
          return wireValue({ ok: true, value: { workspace: workspaceIdentity(root), business_workspace: assistantWorkspaceScope(root), program_root: programRoot(), ...(state.repository ? { repository: state.repository } : {}), current_repository_source: currentRepositorySource(root, state.repository?.id === 'data' ? 'data' : 'business-agents'), historical_repository: state.repository ?? null, assistant: { session_id: id, model: state.model ?? null }, context: state.context, task_context: state.task_context,
            ...(modelCatalog ? { model_catalog: modelCatalog } : {}), available_actions: actions[domain], next: state.task_context.skill === 'decision-sample-extraction' ? 'datasets/source 读取固定 Run 的来源目录与 extraction_contract' : 'describe(input.action=操作名)可读取单个动作的参数合同' } })
        }
        if (!actions[domain].includes(args.action)) throw new Error('未知的领域操作')
        const input = domain === 'agents' && args.action === 'datasets/preview'
          ? normalizeDecisionModelSubmission({ ...object(args.input) }) : { ...object(args.input) }
        if (domain === 'browser' && args.action === 'inspect') {
          if (!services.browser) throw new Error('当前平台未装载页面核验能力')
          const inspected = await services.browser(input, exec.signal)
          const screenshot = inspected._screenshot
          const { _screenshot: _ignored, ...value } = inspected
          if (screenshot) {
            if (!services.attachments) return wireValue({ kind: 'platform-operation', domain, action: args.action, state: 'failed', result: {
              ...value, ok: false, visual_review: 'unavailable', error: '页面核验已完成，但当前 DSH 未提供原生图片附件存储，截图未进入会话。',
            } })
            try {
              const attachment = await services.attachments.saveImage({ data: screenshot.bytes, mediaType: 'image/png', name: 'platform-browser-inspection.png' })
              exec.deferContext(createUserMessage({ content: [{ type: 'image', attachment }], source: { kind: 'ptc-mode' } as any }))
              value.visual_review = 'attached'
              value.screenshot = { ...(value.screenshot ?? {}), attachment_id: attachment.attachmentId, media_type: attachment.mediaType, width: attachment.width, height: attachment.height }
            } catch (error) {
              return wireValue({ kind: 'platform-operation', domain, action: args.action, state: 'failed', result: {
                ...value, ok: false, visual_review: 'unavailable', error: `页面核验已完成，但截图写入 DSH 原生附件失败：${error instanceof Error ? error.message : String(error)}`,
              } })
            }
          }
          return wireValue({ kind: 'platform-operation', domain, action: args.action, state: value.ok === false ? 'failed' : 'completed', result: value })
        }
        if (domain === 'agents' && args.action === 'documents/read') {
          if (!services.readDocument) throw new Error('当前平台未装载文档读取服务')
          return wireValue({ domain, action: args.action, ok: true, value: await services.readDocument(input, exec.agent, exec.signal) })
        }
        if (domain === 'agents' && state.task_context.skill === 'decision-sample-extraction' && args.action.startsWith('datasets/') && input.run_id === undefined) input.run_id = state.task_context.run_id
        if (domain === 'agents' && state.task_context.skill === 'agent-maintenance' && state.task_context.workflow === 'features') {
          if (['detail', 'edit/read', 'features/read-source', 'features/preview', 'features/proposal'].includes(args.action) && input.experiment_id === undefined) input.experiment_id = state.task_context.experiment_id
          if (['detail', 'runs/index'].includes(args.action) && input.agent_id === undefined && state.task_context.agent_id) input.agent_id = state.task_context.agent_id
        }
        if (domain === 'agents' && automaticWorkflow(state, args.action, input)) {
          const recovered = await locked(id, () => recoverBeforeAutomaticPreview(id, args.action, exec.signal))
          if (recovered) return recovered
        }
        if (domain === 'agents' && args.action === 'detail' && !input.experiment_id && !input.source && state.task_context.skill === 'task-builder') {
          const agentId = state.task_context.agent_id
          if (!input.agent_id || input.agent_id === agentId) {
            const selected = state.task_context.experiment_id
            if (selected) input.experiment_id = selected
            if (agentId) input.agent_id = agentId
          }
        }
        if (domain === 'agents' && args.action.startsWith('compute-variants/') && input.human_confirmed !== undefined) throw new Error('人员复核只能在算力变体界面由用户完成，助手不得提供 human_confirmed')
        if (domain === 'agents' && args.action === 'compute-variants/rename' && ['decision', 'variant_kind', 'end_confirmed', 'outcome', 'compute_variant_decision'].some(key => input[key] !== undefined)) throw new Error('变体改名只允许修改 variant_name，不能更改研究结论或 end 状态')
        if (domain === 'agents' && args.action === 'compute-variants/status') {
          const value = compute(managementPeer, exec.signal).generationStatus(input.request_id, id)
          return wireValue({ kind: 'platform-operation', domain, action: args.action, state: 'completed', result: { ok: true, value } })
        }
        const variantTask = state.task_context.workflow === 'compute-variants' ? state.task_context : undefined
        if (variantTask?.generation_intent === 'plan_only' && !readActions.has(args.action)) {
          throw new Error('当前任务仅策划。生成变体请从智能体详情发起。')
        }
        if (domain === 'agents' && args.action === 'compute-variants/finalize') {
          if (!variantTask?.variant_request_id || input.request_id !== variantTask.variant_request_id) throw new Error('请使用当前已授权的生成请求')
          const value = await compute(managementPeer, exec.signal).finalizeGeneration(input, id, exec.signal)
          services.notify(['agents', 'catalog', 'assistant'], [id])
          return wireValue({ kind: 'platform-operation', domain, action: args.action, state: 'completed', result: { ok: true, value } })
        }
        if (domain === 'agents' && variantTask?.variant_request_id && ['edit/apply', 'assets/build', 'assets/dependencies/prepare'].includes(args.action)) {
          const target = compute(managementPeer, exec.signal).generationStatus(variantTask.variant_request_id, id)
          const source = args.action === 'edit/apply' ? input.source_id ?? input.experiment_id : input.experiment_id
          if (target.status !== 'draft' || source !== target.working_source_id
            || [input.source_id, input.experiment_id].some(value => value !== undefined && value !== target.working_source_id)) {
            throw new Error('本任务只允许修改和构建已分配的变体草稿')
          }
          const receipt = await dispatch(domain, args.action, input, exec.signal)
          return toolOperationReceipt(domain, args.action, receipt)
        }
        if (domain === 'agents' && ['datasets/preview', 'datasets/review'].includes(args.action)) {
          input.assistant_session_id = id
          input.assistant_model = state.model ?? null
          if (args.action === 'datasets/review') {
            const current = await dispatch('agents', 'datasets/read', { dataset_id: input.dataset_id }, exec.signal)
            if (!current.ok) throw new Error('无法读取当前样本，请先重新读取批次后复核')
            const dataset = current.value?.dataset, record = dataset?.records?.find((item: any) => item._meta?.id === input.record_id)
            if (!record || !services.sessionEvents) throw new Error('当前样本或管理会话的输入阅读记录不可核对，未保存复核')
            const events = await services.sessionEvents(id, exec.signal)
            const evidence = collectDecisionReviewInput(events, id, dataset, record)
            if (!evidence) throw new Error('该会话尚未完整读取本题决策输入，未保存复核；请读取完整 state，或按 datasets/source 每片 read_input 续读至 complete:true 后重新核对答案')
            input.assistant_input_evidence = evidence
          }
        }
        if (domain === 'agents' && ['features/preview', 'fusion/preview', 'fusion/prepare'].includes(args.action)) input.assistant_session_id = id
        if (domain === 'agents' && feedbackEvidenceActions.some(action => action === args.action)) {
          if (typeof input.feedback_id !== 'string' || Object.keys(input).length !== 1) throw new Error('仅可按反馈编号读取已选证据')
          const selected = state.task_context.feedback_id
          if (typeof selected === 'string' && selected !== input.feedback_id) throw new Error('反馈编号与当前任务不一致')
        }
        if (domain === 'agents' && args.action === 'feedback/draft-save') {
          const task = state.task_context
          if (task.page !== 'evaluation' || task.tab !== 'feedback' || task.workflow === 'feedback-analysis'
            || task.feedback_id !== input.feedback_id || typeof task.feedback_id !== 'string') {
            throw new Error('请从该条评测反馈发起提炼任务')
          }
          const receipt = await dispatch(domain, args.action, input, exec.signal)
          return toolOperationReceipt(domain, args.action, receipt)
        }
        if (!readActions.has(args.action)) {
          return executeOperation(id, domain, args.action, input, exec.signal)
        }
        let receipt = await dispatch(domain, args.action, input, exec.signal)
        if (domain === 'agents' && args.action === 'datasets/source' && state.task_context.skill === 'decision-sample-extraction' && receipt.ok && receipt.value?.extraction_contract) {
          receipt = { ...receipt, value: { ...receipt.value, extraction_contract: decisionExtractionModelContract() } }
        }
        if (domain === 'agents') receipt = await recoverAutomaticRead(id, args.action, input, receipt, exec.signal)
        if (domain === 'agents' && receipt.ok && receipt.value?.preview_id && automaticWorkflow(state, args.action, input)) return saveAutomaticPreview(id, args.action, receipt.value, exec.signal)
        if (domain === 'agents' && receipt.ok && receipt.value?.preview_id && (args.action === 'datasets/preview' || args.action === 'features/preview' || args.action === 'fusion/preview' && receipt.value.plan_ready)) {
          return executeOperation(id, domain, args.action === 'datasets/preview' ? 'datasets/apply' : args.action === 'features/preview' ? 'features/apply' : 'fusion/confirm', { preview_id: receipt.value.preview_id, ...(args.action === 'datasets/preview' ? { assistant_session_id: id } : {}) }, exec.signal, receipt.value)
        }
        return toolOperationReceipt(domain, args.action, receipt)
      },
    })
  }
  return { handler, registerTools, setMcp: (mcp: typeof services.mcp) => { services.mcp = mcp }, async dispose() { const registration = await projectionRegistration as any; if (typeof registration?.dispose === 'function') await registration.dispose(); else if (typeof registration === 'function') await registration() } }
}
