import { createHash, randomUUID } from 'node:crypto'
import { assistantWorkspaceScope, programRoot, requireWritableManagementCwd, workspaceIdentity, workspaceOwnsCwd } from '@harness-engineering-platform/hep-context/workspace'
import { isManagerTaskId } from '@harness-engineering-platform/hep-context/manager-task-files'
import { currentRepositorySource, listRepositories, resolveRepository } from './repositories.ts'
import type { ConnectionRpcHandler } from '@deepseek-ai/dsh-client-connection'
import type { AttachmentStore } from '@deepseek-ai/dsh-attachment'
import type { Session, SessionEvent } from '@deepseek-ai/dsh-session'
import { pluginRecordOf } from '@deepseek-ai/dsh-session-store'
import type { ProjectionHandle, SessionProjectionRegistry } from '@deepseek-ai/dsh-session-projection'
import { compositionConfig } from '@harness-engineering-platform/hep-mcp/composition-config'
import { applyDevelopment, compositionDevelopmentActions, compositionDevelopmentRecord, compositionDevelopmentState,
  developComposition, type CompositionDevelopmentUpdate } from './assistant-composition-development.ts'
import { assistantConfiguration, normalizeManagementContext, type NativeSkills } from './business-assets.ts'
import { assistantActions, compactMcpActions, feedbackEvidenceActions, feedbackReadActions, type AssistantDomain } from './tool-contracts.ts'
import type { DocumentReader } from './documents.ts'
import { collectDecisionReviewInput } from './decision-review-input.ts'
import { assistantModelCatalog } from './model-catalog.ts'
import { freezeInstancePreview } from './instance-preview.ts'
import type { BrowserInspector } from './browser.ts'
import { inspectBrowserTool } from './browser-tool.ts'
import { createComputeVariants, variantGenerationInput, type ComputeVariants } from '@harness-engineering-platform/hep-compute-variants'
import { assistantProjection, projectionKey, recordType, type AssistantState } from './assistant-projection.ts'
import { receiptFailed, redactAssistant, wireValue, modelToolValue } from './assistant-output.ts'

import { createAssistantAuthority, nativePromptWasAccepted, type Peer } from './assistant-authority.ts'
import type { PlatformAuditEvent } from '@harness-engineering-platform/hep-context/platform-web'
import type { NativeSessionRequest } from './native-session.ts'
import { createSessionReadAccess } from './session-read-access.ts'
import { projectHistory } from './history-cache.ts'

import { AssistantAutomaticSave, automaticWorkflow } from './assistant-automatic-save.ts'
import { RepositorySynchronization } from './repository-sync.ts'
import { exportTaskResearchEvidence } from './assistant-evidence.ts'
import { agentPreviewActions, assertCompositionWriteScope, assertNoCredentials, bindAgentPreview, confirmedOperationInput, describeToolAction, extractionReceipt,
  instanceStartActions, operationFailure, publishedCompositionAction, scopedAgentToolInput, validateConfirmedOperation } from './assistant-operation.ts'

type MapValue = Record<string, any>
type Domain = AssistantDomain
const actions = assistantActions
export const assistantToolNames = Object.keys(actions).map(domain => `platform_${domain}`)
export interface AssistantServices {
  authenticatedUser?: (peer: Peer) => string | undefined
  canReadExistingManagementHistory?: (peer: Peer) => boolean
  recordAudit?: (event: PlatformAuditEvent) => Promise<void>
  computeVariants?: (peer: Parameters<ConnectionRpcHandler>[3], signal: AbortSignal,
    authorizeRecovery: (session: string, writable: boolean) => Promise<void>) => ComputeVariants | undefined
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
  mcp?: (action: string, input: MapValue, signal: AbortSignal, peer: Peer) => Promise<any>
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
readActions.add('business/quality')
for (const action of ['compute-variants/list', 'compute-variants/resolve', 'compute-variants/status']) readActions.add(action)
readActions.add('cases/renumber-preview')
readActions.add('cases/reorder-preview')
readActions.add('versions/migration-plan')
for (const action of ['engineering/read-migration','engineering/status','migrations/inspect', 'migrations/read', 'migrations/preview', 'migrations/status', 'assets/build-preview']) readActions.add(action)

function toolOperationReceipt(domain: Domain, action: string, receipt: any) {
  return wireValue({ kind: 'platform-operation', domain, action, state: receiptFailed(receipt) ? 'failed' : 'completed', result: receipt })
}

function object(value: unknown): MapValue {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('请求必须是对象')
  return value as MapValue
}
function result(ok: boolean, value: any) { return ok ? { ok: true, value: redactAssistant(value) } : { ok: false, error: { code: ['compute_variants_unavailable', 'forbidden'].includes(value?.code) ? value.code : 'assistant_operation_failed', message: redactAssistant(value instanceof Error ? value.message : String(value)), details: {} } } }

function submittedRequest(state: AssistantState, requestId: string) {
  const submissions = state.submissions
  if (submissions && Object.hasOwn(submissions, requestId)) return submissions[requestId]
}

const previewCommitActions = new Map([['datasets/preview', 'datasets/apply'], ['features/preview', 'features/apply'], ['fusion/preview', 'fusion/confirm']])

export function createAssistant(root: string, platform: ConnectionRpcHandler, services: AssistantServices) {
  const assistant = new Assistant(root, platform, services)
  return {
    handler: assistant.handler,
    ready: assistant.projectionRegistration,
    registerTools: assistant.registerTools.bind(assistant),
    nativeSessionScope: assistant.nativeSessionScope.bind(assistant),
    nativeSessionOwner: assistant.nativeSessionOwner.bind(assistant),
    nativeSessionWrite: assistant.nativeSessionWrite.bind(assistant),
    executionTaskId: assistant.executionTaskId.bind(assistant),
    withToolAuthorization: assistant.withToolAuthorization.bind(assistant),
    finishTurn: assistant.authority.finishTurn,
    setMcp: (mcp: AssistantServices['mcp']) => { services.mcp = mcp },
    async dispose() { assistant.authority.dispose(); await (await assistant.projectionRegistration).dispose() },
  }
}

class Assistant {
  readonly authority: ReturnType<typeof createAssistantAuthority>
  readonly projectionRegistration: Promise<ProjectionHandle<AssistantState>>
  private readonly repositorySync: RepositorySynchronization
  private readonly sessionReader: ReturnType<typeof createSessionReadAccess>
  private readonly busy = new Set<string>()
  private readonly operationLocks = new Map<string, Promise<unknown>>()
  private readonly automaticSaves = new AssistantAutomaticSave({
    inspect: (id, signal) => this.inspect(id, signal),
    record: (id, value) => this.record(id, value),
    dispatch: (domain, action, input, signal) => this.dispatch(domain, action, input, signal),
    locked: (id, action) => this.locked(id, action),
    notify: (domains, ids) => this.services.notify(domains, ids),
  })

  constructor(private readonly root: string, private readonly platform: ConnectionRpcHandler, private readonly services: AssistantServices) {
    this.authority = createAssistantAuthority(services.authenticatedUser ?? (() => undefined))
    this.projectionRegistration = services.projections.register(assistantProjection)
    this.repositorySync = new RepositorySynchronization(root)
    this.sessionReader = createSessionReadAccess(root, {
      identify: peer => this.authority.identify(peer), inspect: (id, signal) => this.inspect(id, signal, true),
      canReadExistingManagementHistory: services.canReadExistingManagementHistory, recordAudit: services.recordAudit,
    })
  }

  private compute(peer: Parameters<ConnectionRpcHandler>[3], signal: AbortSignal) {
    const authorizeRecovery = async (id: string, writable: boolean) => {
      const { session, state } = await this.inspect(id, signal, true)
      this.requireSessionOwner(state, session.header.cwd)
      if (writable) requireWritableManagementCwd(this.root, session.header.cwd, state.repository)
    }
    const current = this.services.computeVariants ? this.services.computeVariants(peer, signal, authorizeRecovery) : createComputeVariants(this.root, {
      signal, authorizeRecovery, readRun: async id => {
        const result = await this.platform('agents/runs/show', { run_id: id }, signal, peer)
        if (!result.ok) throw Object.assign(new Error(result.error.message), { code: result.error.code })
        return result.value
      },
    })
    if (!current) throw Object.assign(new Error('算力变体服务当前不可用，请核对 hep-compute-variants 的装载状态。'), { code: 'compute_variants_unavailable' })
    return current
  }

  private freezeTaskContext(value: MapValue, repository?: MapValue, inherited?: MapValue): MapValue {
    const normalized = normalizeManagementContext(object(value ?? inherited ?? {}))
    return {
      ...normalized,
      context_id: `ctx-${randomUUID()}`,
      workspace_id: workspaceIdentity(this.root).id,
      ...(repository?.id ? { repository_id: repository.id } : inherited?.repository_id ? { repository_id: inherited.repository_id } : {}),
      ...(currentRepositorySource(this.root, repository?.id === 'data' ? 'data' : 'business-agents') ? { source_policy: currentRepositorySource(this.root, repository?.id === 'data' ? 'data' : 'business-agents') } : {}),
    }
  }

  private sourceNotice(repositoryId: string | undefined) {
    const policy = currentRepositorySource(this.root, repositoryId === 'data' ? 'data' : 'business-agents')
    if (!policy) return ''
    const fallback = policy.transport_candidates.slice(1).join('、') || '无'
    return `当前来源事实（优先于历史 Session、registry source_repository 和 remote 名称）：有效传输地址为 ${policy.effective_transport_url}；备用地址为 ${fallback}。当前有效地址才是推送和评测目标。`
  }

  private async inspect(id: string, signal?: AbortSignal, readOnly = false) {
    if (!id) throw new Error('缺少 Session ID')
    signal?.throwIfAborted()
    if (readOnly && this.services.observeSession) {
      const observation = await this.services.observeSession(id, signal)
      try {
        const state = projectHistory(observation, signal)
        return { state, session: { header: observation.header } as Session, observedEvents: observation.events, agent: undefined }
      } finally { observation[Symbol.dispose]() }
    }
    const found = await this.services.controller.resolveAgent(id)
    if (found.error) throw found.error
    const session: Session = found.agent.session
    const state = (await this.projectionRegistration).stateOf(session)
    signal?.throwIfAborted()
    return { session, state, agent: found.agent }
  }

  private async record(id: string, value: MapValue) {
    const { session } = await this.inspect(id)
    const normalized = value.kind === 'task' || value.kind === 'context'
      ? { ...value, context: normalizeManagementContext(object(value.context ?? {})) } : value
    await this.services.record(session, recordType, wireValue({ ...normalized, workspace_id: workspaceIdentity(this.root).id }))
    if (value.kind === 'task' && typeof normalized.context?.context_id === 'string') {
      this.authority.retainTask(id, normalized.context.context_id)
    }
    this.services.notify(['assistant'], [id])
  }

  private async delegatePrompt<T>(session: Session, contextId: string, requestId: string | undefined, send: (id: string) => T) {
    const id = this.authority.reserveTurn(session.header.id, contextId, session.snapshotEvents(), requestId)
    try { return await send(id) }
    catch (error) {
      this.authority.discardUnaccepted(session.header.id, id, session.snapshotEvents())
      throw error
    }
  }

  private async locked<T>(id: string, action: () => Promise<T>): Promise<T> {
    const previous = this.operationLocks.get(id) ?? Promise.resolve()
    const next = previous.catch(() => {}).then(action)
    this.operationLocks.set(id, next)
    try { return await next } finally { if (this.operationLocks.get(id) === next) this.operationLocks.delete(id) }
  }

  private settledToolResult(proposal: MapValue, settlement: MapValue) {
    return wireValue({ kind: 'platform-operation', domain: proposal.domain, action: proposal.action, proposal_id: proposal.id,
      ...(proposal.domain === 'agents' && proposal.action === 'compute-variants/freeze' ? { preview_sha256: proposal.preview?.value?.preview_sha256 } : {}),
      state: settlement.state, ...(settlement.result !== undefined ? { result: settlement.result } : {}), ...(settlement.error ? { error: settlement.error } : {}) })
  }

  private async dispatch(domain: Domain, action: string, input: MapValue, signal: AbortSignal) {
    const actor = this.authority.current()
    const { peer } = actor
    signal = AbortSignal.any([signal, actor.signal])
    signal.throwIfAborted()
    try {
      if (domain === 'mcp' && this.services.mcp && (['configuration', 'saveConfiguration', 'test', 'resources', 'resourceTemplates', 'readResource', 'callTool'].includes(action) || action.startsWith('sources/') || action.startsWith('control/'))) {
        return await this.services.mcp(action, input, signal, peer)
      }
      if (domain === 'mcp' && action === 'list') action = 'catalogPage'
      if (domain === 'mcp' && compactMcpActions.has(action)) input = { ...input, receipt: 'compact' }
      if (domain === 'instances' && action === 'logs' && input.tail === undefined) input = { ...input, tail: 40 }
      if (domain === 'agents' && action === 'runs/show' && [undefined, null, ''].includes(input.case_id)) action = 'runs/summary'
      return await this.platform(`${domain}/${action}`, input, signal, peer)
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      const safe = redactAssistant(message)
      if (safe !== message) throw new Error(safe)
      throw error
    }
  }


  private async executeOperation(id: string, domain: Domain, action: string, input: MapValue, signal: AbortSignal, preview?: any) {
    const normalized = structuredClone(input)
    assertNoCredentials(domain, action, normalized)
    if (domain === 'mcp' && action === 'saveCompositionDraft') normalized.draft = compositionConfig(normalized.draft)
    const operation = await this.prepareOperation(domain, action, normalized, signal, preview)
    if ('failure' in operation) return wireValue(operation.failure)
    signal.throwIfAborted()
    const { state } = await this.inspect(id, signal)
    const proposal = { kind: 'proposal', id: randomUUID(), operation_id: randomUUID(), owner_session_id: id,
      context_id: state.task_context.context_id, domain, ...operation, state: 'running' }
    return this.settledToolResult(proposal, await this.runOperation(id, proposal, signal))
  }

  private async prepareOperation(domain: Domain, action: string, input: MapValue, signal: AbortSignal, preview?: any) {
    if (domain === 'mcp' && publishedCompositionAction(action, input)) return this.preparePublishedComposition(action, input, signal)
    if (domain === 'agents') return this.prepareAgentOperation(action, input, signal, preview)
    if (domain === 'instances' && ['run', 'batch'].includes(action)) {
      const receipt = await this.dispatch(domain, action === 'run' ? 'preview' : 'batch-preview', input, signal)
      return receipt.ok ? { action, input: freezeInstancePreview(action, input, receipt), preview: receipt } : { failure: receipt }
    }
    return { action, input, preview: preview ?? { action, input: redactAssistant(input) } }
  }

  private async preparePublishedComposition(action: string, input: MapValue, signal: AbortSignal) {
    const selected = await this.dispatch('mcp', 'compositionGet', { toolName: input.toolName, publishedOnly: true }, signal)
    if (!selected.ok) return { failure: selected }
    const entry = selected.value.composition
    if (!entry?.publishedVersionId) throw new Error('已发布工具不存在，请重新读取工具目录')
    if (entry.bindingError) throw new Error(entry.bindingError)
    const fixed = { toolName: entry.published.toolName, compositionId: entry.id, versionId: entry.publishedVersionId,
      input: (action === 'callTool' ? input.arguments : input.input) ?? {},
      ...(entry.binding?.contractDigest && { contractDigest: entry.binding.contractDigest }),
      ...(entry.binding?.expectedImplementationDigest && { expectedImplementationDigest: entry.binding.expectedImplementationDigest }) }
    const target = 'callPublishedComposition'
    return { action: target, input: fixed, preview: { action: target, title: entry.published.title, description: entry.published.description, ...fixed } }
  }

  private async prepareAgentOperation(action: string, input: MapValue, signal: AbortSignal, prior?: any) {
    const endpoint = agentPreviewActions.get(action)
    if (!endpoint || action === 'assets/build' && input.expected_preview_sha256 !== undefined) {
      return { action, input, preview: prior ?? { action, input: redactAssistant(input) } }
    }
    const preview = await this.dispatch('agents', endpoint, input, signal)
    if (!preview.ok) return { failure: preview }
    return { action, input: bindAgentPreview(action, input, preview.value), preview }
  }

  private async confirm(id: string, proposalId: string, signal: AbortSignal) {
    const { state } = await this.inspect(id, signal)
    const proposal = state.proposals.find(item => item.id === proposalId)
    if (!proposal) throw new Error('提案不存在，请重新生成预览')
    if (proposal.owner_session_id !== id) throw new Error('提案只能由发起它的原会话确认')
    if (proposal.state !== 'awaiting_confirmation') return this.readRecordedOperation(id, proposalId, state.inherited_event_count, signal)
    validateConfirmedOperation(proposal)
    if (proposal.domain === 'mcp') assertCompositionWriteScope(state, proposal.action, proposal.input)
    const settlement = { ...await this.runOperation(id, proposal, signal), continuation: 'requires_user_message' }
    await this.record(id, settlement)
    return settlement
  }

  private async readRecordedOperation(id: string, proposalId: string, inherited: number, signal: AbortSignal) {
    if (!this.services.sessionEvents) throw new Error('当前服务无法读取原生会话历史，不能返回完整操作回执；未重复执行操作。')
    const events = await this.services.sessionEvents(id, signal)
    let receipt: MapValue | undefined
    for (const event of events) {
      const entry = pluginRecordOf(event as Parameters<typeof pluginRecordOf>[0])
      if (entry?.type !== recordType) continue
      const data = entry.data as MapValue
      if (data.id !== proposalId) continue
      if (data.kind === 'proposal' && (data.owner_session_id ? data.owner_session_id === id : entry.seq >= inherited)) receipt = { ...data, owner_session_id: id }
      if (data.kind === 'settlement' && receipt) receipt = { ...receipt, ...data }
    }
    if (!receipt) throw new Error('原生会话历史中未找到此操作的完整记录，请核对会话；未重复执行操作。')
    return receipt
  }

  private async runOperation(id: string, proposal: MapValue, operationSignal: AbortSignal) {
    const proposalId = proposal.id
    if (this.busy.has(proposalId)) throw new Error('该操作正在执行，请等待回执')
    this.busy.add(proposalId)
    let started = false
    try {
      await this.record(id, { ...proposal, kind: proposal.state === 'running' ? 'proposal' : 'settlement', state: 'running' })
      operationSignal.throwIfAborted()
      started = true
      const receipt = await this.dispatch(proposal.domain, proposal.action, confirmedOperationInput(proposal), operationSignal)
      const checked = await this.withInstanceEntry(proposal, receipt, operationSignal)
      const settlement = { ...proposal, kind: 'settlement', state: receiptFailed(checked) ? 'failed' : 'completed', result: redactAssistant(checked) }
      await this.record(id, settlement)
      return settlement
    } catch (error) {
      const settlement = { ...proposal, kind: 'settlement', ...operationFailure(error, started, operationSignal.aborted) }
      await this.record(id, settlement)
      return settlement
    } finally {
      this.busy.delete(proposalId)
      this.services.notify([proposal.domain, 'catalog', 'assistant'], [id])
    }
  }

  private async withInstanceEntry(proposal: MapValue, receipt: any, signal: AbortSignal) {
    if (proposal.domain !== 'instances' || !instanceStartActions.has(proposal.input.operation)
      || !receipt.ok || proposal.input.business_control !== true) return receipt
    const entry = await this.dispatch('instances', 'url', { name: proposal.input.name }, signal)
    if (entry.ok && typeof entry.value?.url === 'string') return { ...receipt, value: { ...receipt.value, entry_url: entry.value.url } }
    return { ...receipt, value: { ...receipt.value, entry_url_error: entry.ok === false ? entry.error.message : '统一网关入口未返回' } }
  }

  private requireSessionOwner(state: AssistantState, cwd: string | undefined) {
    const { user } = this.authority.current()
    if (state.actor_id !== user || !this.sessionReader.belongsToWorkspace(cwd, state)) {
      throw Object.assign(new Error('该管理会话未授权给当前用户'), { code: 'forbidden' })
    }
  }

  private async bindNewSessionOwner(id: string, user: string) {
    await this.locked(id, async () => {
      const { session, state } = await this.inspect(id)
      requireWritableManagementCwd(this.root, session.header.cwd, state.repository)
      if (state.actor_id && state.actor_id !== user || !this.sessionReader.belongsToWorkspace(session.header.cwd, state)) {
        throw Object.assign(new Error('该管理会话未授权给当前用户'), { code: 'forbidden' })
      }
      if (!state.actor_id) await this.record(id, { kind: 'actor-binding', owner_session_id: id, actor_id: user })
    })
  }

  private async prepareSession(repositoryId: unknown) {
    const { user } = this.authority.current()
    if (repositoryId !== undefined && typeof repositoryId !== 'string') throw new Error('repository_id 必须是已登记仓库 ID')
    const repository = resolveRepository(this.root, repositoryId)
    const workspaceRoot = resolveRepository(this.root).workspace
    const id = (await this.services.controller.create({ cwd: workspaceRoot, agentPreset: 'standard' })).sessionId
    const { session } = await this.inspect(id)
    if (session.header.cwd !== workspaceRoot) throw new Error('原生会话工作目录与平台绑定工作区不一致')
    await this.record(id, { kind: 'workspace' })
    await this.record(id, { kind: 'repository', repository })
    await this.bindNewSessionOwner(id, user)
    return { session_id: id, repository }
  }

  readonly handler: ConnectionRpcHandler = async (endpoint, payload, signal, peer) => {
    try { return await this.authority.runRequest(peer, () => this.handleAuthenticatedRequest(endpoint, payload, signal, peer)) as any }
    catch (error) { return result(false, error) as any }
  }

  private async ownedTaskRepository(id: string, cwd: string | undefined, selected: unknown, existing?: MapValue) {
    if (existing) {
      if (selected !== undefined && existing.id !== selected) throw new Error('已有会话不能切换目标仓库，请新建任务')
      return existing
    }
    if (selected !== undefined && typeof selected !== 'string') throw new Error('repository_id 必须是已登记仓库 ID')
    if (!cwd) throw new Error('已有会话缺少已登记的工作目录')
    const manager = resolveRepository(this.root)
    const inData = workspaceOwnsCwd(this.root, cwd)
    const repository = selected === undefined ? (inData ? resolveRepository(this.root, 'data') : manager) : resolveRepository(this.root, selected)
    if (cwd !== manager.workspace && cwd !== repository.workspace && !(repository.id === 'data' && inData)) {
      throw new Error('已有会话工作目录与平台工作区不一致')
    }
    await this.record(id, { kind: 'repository', repository })
    return repository
  }

  private async planTaskContext(requested: MapValue, requestId: string, id: string, peer: Peer, signal: AbortSignal) {
    if (requested.workflow !== 'compute-variants' || requested.generation_intent !== 'implement') return requested
    const generation = variantGenerationInput(requested, requestId)
    const prepared = await this.compute(peer, signal).prepareGeneration(generation, id)
    return { ...requested, request_id: requestId, variant_request_id: prepared.request_id, variant_id: prepared.variant_id,
      variant_source_id: prepared.working_source_id, variant_source_path: prepared.source_path, parent_source_id: prepared.parent_source_id }
  }

  private async sendTaskInput(id: string, body: MapValue, submission: MapValue, priorNativeId: string | undefined, repositoryId: string, signal: AbortSignal) {
    const { session, state } = await this.inspect(id, signal)
    if (state.task_context.context_id !== submission.context_id) {
      if (priorNativeId && nativePromptWasAccepted(session.snapshotEvents(), priorNativeId)) return
      throw new Error('该任务已被后续任务替代，未重新递交')
    }
    const context = submission.frozen_context
    const notice = this.sourceNotice(repositoryId)
    const promptContext = context.variant_request_id ? context : normalizeManagementContext(object(body.context ?? {}))
    const content = [
      { type: 'text', text: String(body.task) },
      ...(notice ? [{ type: 'text', text: notice }] : []),
      ...(body.context ? [{ type: 'text', text: `平台任务上下文：${JSON.stringify(redactAssistant(promptContext))}` }] : []),
    ]
    await this.delegatePrompt(session, submission.context_id, priorNativeId, async nativeRequestId => {
      await this.record(id, { ...submission, native_request_id: nativeRequestId, state: 'pending' })
      signal.throwIfAborted()
      await this.services.controller.prompt({ sessionId: id, requestId: nativeRequestId, mode: 'queue', content }, signal)
    })
  }

  private async submitTask(body: MapValue, signal: AbortSignal, peer: Peer) {
    const requestId = body.request_id === undefined ? randomUUID() : body.request_id
    if (typeof requestId !== 'string' || !/^[a-zA-Z0-9_-]{1,120}$/.test(requestId)) throw new Error('任务提交标识无效')
    const id = typeof body.session_id === 'string' && body.session_id || (await this.prepareSession(body.repository_id)).session_id
    return this.locked(`submission:${id}`, async () => {
      const { state, session } = await this.inspect(id, signal, true)
      this.requireSessionOwner(state, session.header.cwd)
      requireWritableManagementCwd(this.root, session.header.cwd, state.repository)
      const repository = await this.ownedTaskRepository(id, session.header.cwd, body.repository_id, state.repository)
      const previous = submittedRequest(state, requestId)
      const requested = object(body.context ?? state.task_context)
      const context = !previous && body.task ? await this.planTaskContext(requested, requestId, id, peer, signal) : requested
      const frozenContext = previous?.frozen_context ?? this.freezeTaskContext(context, repository, state.task_context)
      const fingerprint = createHash('sha256').update(JSON.stringify({ task: body.task ?? null, context: frozenContext })).digest('hex')
      const intent = createHash('sha256').update(JSON.stringify({ task: body.task ?? null, context: body.context, repository: repository.id })).digest('hex')
      if (previous && (previous.fingerprint !== fingerprint || previous.intent && previous.intent !== intent)) {
        throw new Error('同一任务提交标识的内容已改变，未重复投递')
      }
      const receipt = { session_id: id, request_id: requestId, operation_id: previous?.operation_id ?? requestId,
        context_id: previous?.context_id ?? frozenContext.context_id, accepted: true }
      if (previous?.state === 'accepted') return result(true, receipt) as any
      const submission = { kind: 'submission', owner_session_id: id, request_id: requestId, operation_id: receipt.operation_id,
        context_id: frozenContext.context_id, frozen_context: redactAssistant(frozenContext), fingerprint, intent }
      if (!previous) {
        if (body.context || Object.keys(state.task_context).length === 0) await this.record(id, { kind: 'context', context: submission.frozen_context })
        if (body.task) await this.record(id, { kind: 'task', task: String(body.task), context: submission.frozen_context })
        await this.record(id, { ...submission, state: 'pending' })
      }
      try {
        if (body.task) {
          const priorNativeId = previous?.native_request_id ?? (previous?.state === 'unknown' ? requestId : undefined)
          await this.sendTaskInput(id, body, submission, priorNativeId, repository.id, signal)
        }
        await this.record(id, { ...submission, state: 'accepted' })
      } catch (error) {
        await this.record(id, { ...submission, state: 'unknown' })
        throw error
      }
      return result(true, receipt) as any
    })
  }

  private sessionStatus(id: string, body: MapValue, session: Session, state: AssistantState, observedEvents?: readonly any[]) {
    const requestId = typeof body.request_id === 'string' ? body.request_id : undefined
    let submission = requestId ? submittedRequest(state, requestId) : undefined
    if (requestId && submission && submission.state !== 'accepted') {
      const nativeId = submission.native_request_id ?? requestId
      const accepted = nativePromptWasAccepted(observedEvents ?? session.snapshotEvents(), nativeId)
      if (accepted) submission = { ...submission, state: 'accepted' }
      else if (submission.state === 'pending') submission = { ...submission, state: 'unknown' }
    }
    if (requestId && !submission) submission = { request_id: requestId, state: 'not_received' }
    const development = state.composition_development?.task_id === state.task_context.context_id?.slice(4) ? state.composition_development : undefined
    return result(true, { ...state, composition_development: development, ...(submission ? { submission } : {}), current_repository_source: currentRepositorySource(this.root, state.repository?.id === 'data' ? 'data' : 'business-agents'), historical_repository: state.repository ?? null, workspace: { ...workspaceIdentity(this.root), session_cwd: session.header.cwd }, business_workspace: assistantWorkspaceScope(this.root),
      proposals: state.proposals.map(proposal => proposal.state === 'running' && !this.busy.has(proposal.id)
        ? { ...proposal, state: 'unknown', error: '原进程已中断，未收到完整回执，请核对实际状态。' } : proposal),
      running: this.services.running ? this.services.running(id) : state.running }) as any
  }

  private async freezeSessionContext(id: string, body: MapValue, state: AssistantState) {
    const frozen = this.freezeTaskContext(object(body.context), state.repository, state.task_context)
    await this.record(id, { kind: 'context', context: redactAssistant(frozen) })
    return result(true, {
      session_id: id, context_id: frozen.context_id, workspace_id: frozen.workspace_id,
      ...(frozen.repository_id ? { repository_id: frozen.repository_id } : {}),
    }) as any
  }

  private async cancelSession(id: string, state: AssistantState, events: readonly SessionEvent[]) {
    const receipt = await this.services.controller.cancel({ sessionId: id })
    this.authority.revokeTurn(id, events)
    const pending = state.proposals.filter(proposal => proposal.state === 'awaiting_confirmation' && !this.busy.has(proposal.id))
    await Promise.all(pending.map(proposal => this.record(id, {
      ...proposal, kind: 'settlement', state: 'cancelled', error: '会话已取消，未执行此操作。',
    })))
    return result(true, receipt) as any
  }

  private async rejectProposal(id: string, state: AssistantState, proposalId: unknown) {
    const proposal = state.proposals.find(item => item.id === proposalId)
    if (!proposal || proposal.owner_session_id !== id) throw new Error('提案不存在或不属于当前会话')
    if (proposal.state !== 'awaiting_confirmation' || this.busy.has(proposal.id)) throw new Error('操作已开始或已结算，不能作为未执行提案取消')
    this.busy.add(proposal.id)
    try {
      await this.record(id, { ...proposal, kind: 'settlement', state: 'cancelled', error: '用户选择暂不执行，未实施此操作。' })
    } finally { this.busy.delete(proposal.id) }
    return result(true, { state: 'cancelled', proposal_id: proposal.id }) as any
  }

  private async handleSessionRequest(endpoint: string, body: MapValue, signal: AbortSignal) {
    const id = String(body.session_id ?? '')
    const { session, state, observedEvents } = await this.inspect(id, signal, true)
    if (endpoint === 'status') {
      const actor = this.authority.current()
      const access = this.sessionReader.authorize(session.header.cwd, state, actor)
      if (!access) throw Object.assign(new Error('该管理会话未授权给当前用户'), { code: 'forbidden' })
      if (access === 'review') await this.sessionReader.audit(actor.user, 'assistant/status', [id], signal)
      return this.sessionStatus(id, body, session, state, observedEvents)
    }
    this.requireSessionOwner(state, session.header.cwd)
    requireWritableManagementCwd(this.root, session.header.cwd, state.repository)
    switch (endpoint) {
      case 'context': return this.freezeSessionContext(id, body, state)
      case 'cancel': return this.cancelSession(id, state, observedEvents ?? session.snapshotEvents())
      case 'confirm': return result(true, await this.confirm(id, String(body.proposal_id ?? ''), signal)) as any
      case 'composition-development/apply': return result(true, await this.applyDevelopment(id, body, signal)) as any
      case 'reject': return this.rejectProposal(id, state, body.proposal_id)
      default: throw new Error('未知的助手操作')
    }
  }

  private async handleVariantRecovery(endpoint: string, body: MapValue, signal: AbortSignal, peer: Peer) {
    if (peer?.principal.kind !== 'owner' || body.session_id !== undefined) throw new Error('恢复变体生成请求需要平台管理身份和原请求编号')
    if (endpoint === 'variant-generation/status') return result(true, await this.compute(peer, signal).recoveryStatus(body)) as any
    const recovered = await this.compute(peer, signal).recoverRegistration(body, signal)
    this.services.notify(['agents', 'catalog'])
    return result(true, recovered) as any
  }

  private async handleAuthenticatedRequest(endpoint: string, payload: unknown, signal: AbortSignal, peer: Peer) {
    const operationSignal = AbortSignal.any([signal, peer.signal])
    const body = object(payload ?? {})
    if (body.cwd !== undefined || body.workspace_id !== undefined) throw new Error('请使用已登记 repository_id，不接受客户端 cwd 或 workspace_id')
    switch (endpoint) {
      case 'repositories': return result(true, listRepositories(this.root)) as any
      case 'repository-sync/preview':
      case 'repository-sync/apply': return result(true, await this.synchronizeRepository(endpoint, body, operationSignal)) as any
      case 'prepare-session': return result(true, await this.prepareSession(body.repository_id)) as any
      case 'configuration': return result(true, await assistantConfiguration(this.root, this.services.skills, object(body.context ?? {}), undefined, operationSignal)) as any
      case 'variant-generation/status':
      case 'variant-generation/recover': return this.handleVariantRecovery(endpoint, body, operationSignal, peer)
      case 'session': return this.submitTask(body, operationSignal, peer)
      default: return this.handleSessionRequest(endpoint, body, operationSignal)
    }
  }

  private async synchronizeRepository(endpoint: string, body: MapValue, signal: AbortSignal) {
    const { user } = this.authority.current()
    if (endpoint === 'repository-sync/preview') {
      if (typeof body.repository_id !== 'string') throw new Error('请选择已登记的同步仓库')
      const prior = body.reuse_preview === true && this.repositorySync.latest(user, body.repository_id)
      return prior || this.repositorySync.preview(user, body.repository_id, signal)
    }
    if (typeof body.confirmation !== 'string') throw new Error('请先核对同步预览')
    const applied = await this.repositorySync.apply(user, body.confirmation, signal)
    this.services.notify(['agents', 'catalog', 'assistant'])
    return applied
  }

  private async describeToolContext(id: string, domain: Domain, state: AssistantState, signal: AbortSignal) {
    const modelCatalog = domain === 'agents'
      ? await assistantModelCatalog(() => this.platform('models/list', {}, signal, this.authority.current().peer), signal) : undefined
    return wireValue({ ok: true, value: { workspace: workspaceIdentity(this.root), business_workspace: assistantWorkspaceScope(this.root), program_root: programRoot(), ...(state.repository ? { repository: state.repository } : {}), current_repository_source: currentRepositorySource(this.root, state.repository?.id === 'data' ? 'data' : 'business-agents'), historical_repository: state.repository ?? null, assistant: { session_id: id, model: state.model ?? null }, context: state.context, task_context: state.task_context,
      ...(modelCatalog ? { model_catalog: modelCatalog } : {}), available_actions: actions[domain], next: state.task_context.skill === 'decision-sample-extraction' ? 'datasets/source 读取固定 Run 的来源目录与 extraction_contract' : 'describe(input.action=操作名)可读取单个动作的参数合同' } })
  }

  private validateVariantAction(domain: Domain, action: string, input: MapValue) {
    if (domain !== 'agents') return
    if (action.startsWith('compute-variants/') && input.human_confirmed !== undefined) {
      throw new Error('人员复核只能在算力变体界面由用户完成，助手不得提供 human_confirmed')
    }
    const decisionFields = ['decision', 'variant_kind', 'end_confirmed', 'outcome', 'compute_variant_decision']
    if (action === 'compute-variants/rename' && decisionFields.some(key => input[key] !== undefined)) {
      throw new Error('变体改名只允许修改 variant_name，不能更改研究结论或 end 状态')
    }
  }

  private async updateVariantDraft(id: string, action: string, requestId: string, input: MapValue, signal: AbortSignal) {
    const target = this.compute(this.authority.current().peer, signal).generationStatus(requestId, id)
    const source = action === 'edit/apply' ? input.source_id ?? input.experiment_id : input.experiment_id
    if (target.status !== 'draft' || source !== target.working_source_id
      || [input.source_id, input.experiment_id].some(value => value !== undefined && value !== target.working_source_id)) {
      throw new Error('本任务只允许修改和构建已分配的变体草稿')
    }
    const receipt = await this.dispatch('agents', action, input, signal)
    return toolOperationReceipt('agents', action, receipt)
  }

  private async handleVariantTool(id: string, domain: Domain, action: string, state: AssistantState, input: MapValue, signal: AbortSignal) {
    this.validateVariantAction(domain, action, input)
    if (domain === 'agents' && action === 'compute-variants/status') {
      const value = this.compute(this.authority.current().peer, signal).generationStatus(input.request_id, id)
      return wireValue({ kind: 'platform-operation', domain, action, state: 'completed', result: { ok: true, value } })
    }
    const variantTask = state.task_context.workflow === 'compute-variants' ? state.task_context : undefined
    if (variantTask?.generation_intent === 'plan_only' && !readActions.has(action)) {
      throw new Error('当前任务仅策划。生成变体请从智能体详情发起。')
    }
    if (domain !== 'agents') return
    const requestId = variantTask?.variant_request_id
    if (action === 'compute-variants/finalize') {
      if (!requestId || input.request_id !== requestId) throw new Error('请使用当前已授权的生成请求')
      const value = await this.compute(this.authority.current().peer, signal).finalizeGeneration(input, id, signal)
      this.services.notify(['agents', 'catalog', 'assistant'], [id])
      return wireValue({ kind: 'platform-operation', domain, action, state: 'completed', result: { ok: true, value } })
    }
    if (requestId && ['edit/apply', 'assets/build', 'assets/dependencies/prepare'].includes(action)) {
      return this.updateVariantDraft(id, action, requestId, input, signal)
    }
  }

  private async authorizeDatasetReview(id: string, input: MapValue, signal: AbortSignal) {
    const current = await this.dispatch('agents', 'datasets/read', { dataset_id: input.dataset_id }, signal)
    if (!current.ok) throw new Error('无法读取当前样本，请先重新读取批次后复核')
    const dataset = current.value?.dataset, record = dataset?.records?.find((item: any) => item._meta?.id === input.record_id)
    if (!record || !this.services.sessionEvents) throw new Error('当前样本或管理会话的输入阅读记录不可核对，未保存复核')
    const events = await this.services.sessionEvents(id, signal)
    const evidence = collectDecisionReviewInput(events, id, dataset, record)
    if (!evidence) throw new Error('该会话尚未完整读取本题决策输入，未保存复核；请读取完整 state，或按 datasets/source 每片 read_input 续读至 complete:true 后重新核对答案')
    input.assistant_input_evidence = evidence
  }

  private async authorizeFeedbackDraft(state: AssistantState, input: MapValue, signal: AbortSignal) {
    const task = state.task_context
    if (task.page !== 'evaluation' || task.tab !== 'feedback' || task.workflow === 'feedback-analysis'
      || task.feedback_id !== input.feedback_id || typeof task.feedback_id !== 'string') {
      throw new Error('请从该条评测反馈发起提炼任务')
    }
    return toolOperationReceipt('agents', 'feedback/draft-save', await this.dispatch('agents', 'feedback/draft-save', input, signal))
  }

  private async authorizeFeedbackEvidence(id: string, action: string, state: AssistantState, input: MapValue, signal: AbortSignal) {
    if (['datasets/preview', 'datasets/review'].includes(action)) {
      input.assistant_session_id = id
      input.assistant_model = state.model ?? null
      if (action === 'datasets/review') await this.authorizeDatasetReview(id, input, signal)
    }
    if (['features/preview', 'fusion/preview', 'fusion/prepare'].includes(action)) input.assistant_session_id = id
    if (feedbackEvidenceActions.some(allowed => allowed === action)) {
      if (typeof input.feedback_id !== 'string' || Object.keys(input).length !== 1) throw new Error('仅可按反馈编号读取已选证据')
      const selected = state.task_context.feedback_id
      if (typeof selected === 'string' && selected !== input.feedback_id) throw new Error('反馈编号与当前任务不一致')
    }
    if (action === 'feedback/draft-save') return this.authorizeFeedbackDraft(state, input, signal)
  }


  private async resolveToolOperation(id: string, domain: Domain, action: string, state: AssistantState, input: MapValue, signal: AbortSignal) {
    if (!readActions.has(action)) return this.executeOperation(id, domain, action, input, signal)
    const receipt = await this.dispatch(domain, action, input, signal)
    if (domain !== 'agents') return toolOperationReceipt(domain, action, receipt)
    const checked = await this.automaticSaves.recoverAutomaticRead(id, action, input, extractionReceipt(action, state, receipt), signal)
    if (checked.ok && checked.value?.preview_id) return this.applyPreview(id, action, state, input, checked, signal)
    return toolOperationReceipt(domain, action, checked)
  }

  private async applyPreview(id: string, action: string, state: AssistantState, input: MapValue, receipt: any, signal: AbortSignal) {
    if (automaticWorkflow(state, action, input)) return this.automaticSaves.saveAutomaticPreview(id, action, receipt.value, signal)
    const apply = previewCommitActions.get(action)
    if (!apply || action === 'fusion/preview' && !receipt.value.plan_ready) return toolOperationReceipt('agents', action, receipt)
    return this.executeOperation(id, 'agents', apply, { preview_id: receipt.value.preview_id,
      ...(action === 'datasets/preview' && { assistant_session_id: id }) }, signal, receipt.value)
  }

  private async executeAuthorizedTool(id: string, domain: Domain, args: any, exec: any, state: AssistantState, signal: AbortSignal) {
    const { action } = args
    if (action === 'describe') return describeToolAction(domain, object(args.input).action)
    if (action === 'context') return this.describeToolContext(id, domain, state, signal)
    if (!actions[domain].includes(action)) throw new Error('未知的领域操作')
    const input = { ...object(args.input) }
    if (domain === 'mcp') assertCompositionWriteScope(state, action, input)
    const specialized = await this.executeSpecializedTool(domain, action, input, exec, state, signal)
    if (specialized !== undefined) return specialized
    const scoped = domain === 'agents' ? scopedAgentToolInput(action, state, input) : input
    const recovered = await this.recoverToolPreview(id, domain, action, state, scoped, signal)
    if (recovered !== undefined) return recovered
    const variant = await this.handleVariantTool(id, domain, action, state, scoped, signal)
    if (variant !== undefined) return variant
    if (domain === 'agents') {
      const evidence = await this.authorizeFeedbackEvidence(id, action, state, scoped, signal)
      if (evidence !== undefined) return evidence
    }
    return this.resolveToolOperation(id, domain, action, state, scoped, signal)
  }

  private async executeSpecializedTool(domain: Domain, action: string, input: MapValue, exec: any, state: AssistantState, signal: AbortSignal) {
    if (domain === 'browser' && action === 'inspect') {
      return inspectBrowserTool(this.services.browser, this.services.attachments, input, signal, this.authority.current().peer,
        message => exec.deferContext(message))
    }
    if (domain === 'mcp' && compositionDevelopmentActions.has(action)) {
      const value = await this.updateCompositionDevelopment(state.session_id, signal,
        current => developComposition(this.root, current, action, signal, input.test_files))
      return wireValue({ ok: true, value })
    }
    if (domain !== 'agents') return undefined
    if (action === 'repositories/sync-preview') return this.previewTaskRepository(state, signal)
    if (action === 'evidence/export') return this.exportResearchEvidence(state, input, signal)
    if (action === 'documents/read') {
      if (!this.services.readDocument) throw new Error('当前平台未装载文档读取服务')
      return wireValue({ domain, action, ok: true, value: await this.services.readDocument(input, exec.agent, signal) })
    }
  }

  private async updateCompositionDevelopment(id: string, signal: AbortSignal,
    update: (state: AssistantState) => CompositionDevelopmentUpdate | Promise<CompositionDevelopmentUpdate>) {
    return this.locked(`composition-development:${id}`, async () => {
      const { state, session } = await this.inspect(id, signal, true)
      this.requireSessionOwner(state, session.header.cwd)
      const current = await compositionDevelopmentState(state, () => this.services.sessionEvents?.(id, signal) ?? session.snapshotEvents(), signal)
      const { value, record } = await update(current)
      if (record) await this.record(id, compositionDevelopmentRecord(record))
      return value
    })
  }

  private async applyDevelopment(id: string, body: MapValue, signal: AbortSignal) {
    const value = await this.updateCompositionDevelopment(id, signal,
      state => applyDevelopment(this.root, state, body.candidate_sha256, signal))
    this.services.notify(['mcp', 'assistant'], [id])
    return value
  }

  private async exportResearchEvidence(state: AssistantState, input: MapValue, signal: AbortSignal) {
    const value = await exportTaskResearchEvidence(this.root, state, this.authority.current().user, input,
      (action, payload, active) => this.dispatch('agents', action, payload, active), signal)
    return wireValue({ ok: true, value })
  }

  private async previewTaskRepository(state: AssistantState, signal: AbortSignal) {
    const repositoryId = state.repository?.id
    if (repositoryId !== 'data' && repositoryId !== 'business-agents') throw new Error('请在任务开始前选择要同步的业务仓库')
    const preview = await this.repositorySync.preview(this.authority.current().user, repositoryId, signal)
    const { confirmation, ...visible } = preview
    return toolOperationReceipt('agents', 'repositories/sync-preview', { ok: true, value: {
      ...visible, ...(confirmation && { next: '请在目标仓库旁打开同步预览，核对同一目标提交后选择确认快进。' }),
    } })
  }

  private recoverToolPreview(id: string, domain: Domain, action: string, state: AssistantState, input: MapValue, signal: AbortSignal) {
    if (domain !== 'agents' || !automaticWorkflow(state, action, input)) return undefined
    return this.locked(id, () => this.automaticSaves.recoverBeforeAutomaticPreview(id, action, signal))
  }

  registerTools(registry: { register(tool: any): any }) {
    const assistant = this
    for (const domain of Object.keys(actions) as Domain[]) registry.register({
      name: `platform_${domain}`,
      host: 'independent',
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
        return assistant.withToolAuthorization(id, exec.signal, (_peer, signal, state) => assistant.executeAuthorizedTool(id, domain, args, exec, state, signal))
      },
    })
  }

  async executionTaskId(session: Session) {
    const state = (await this.projectionRegistration).stateOf(session)
    const id = state.task_context.context_id?.slice(4)
    return isManagerTaskId(id) ? id : undefined
  }

  async withToolAuthorization<T>(id: string, signal: AbortSignal | undefined,
    run: (peer: Peer, signal: AbortSignal, state: AssistantState) => Promise<T>) {
    const { state, session } = await this.inspect(id, signal)
    requireWritableManagementCwd(this.root, session.header.cwd, state.repository)
    return this.authority.runTool(id, state.task_context.context_id, state.actor_id, session.snapshotEvents(), () => {
      const { peer, signal: authorized } = this.authority.current()
      const active = signal ? AbortSignal.any([signal, authorized]) : authorized
      active.throwIfAborted()
      return run(peer, active, state)
    })
  }

  nativeSessionScope(peer: Peer | undefined, signal?: AbortSignal, action?: string) {
    return this.sessionReader.scope(peer, signal, action)
  }

  nativeSessionOwner(cwd: string | undefined, state: AssistantState) {
    if (state.actor_id && this.sessionReader.belongsToWorkspace(cwd, state)) return state.actor_id
  }

  async nativeSessionWrite(method: string, request: NativeSessionRequest,
    signal: AbortSignal | undefined, peer: Peer | undefined, invoke: (active?: AbortSignal) => unknown) {
    return this.authority.runRequest(peer, async () => {
      const { peer, user } = this.authority.current()
      const operationSignal = signal ? AbortSignal.any([signal, peer.signal]) : peer.signal
      operationSignal.throwIfAborted()
      if (request.cwd !== undefined) requireWritableManagementCwd(this.root, request.cwd)
      if (request.sessionId) {
        const { state, session, observedEvents } = await this.inspect(request.sessionId, operationSignal, true)
        this.requireSessionOwner(state, session.header.cwd)
        requireWritableManagementCwd(this.root, session.header.cwd, state.repository)
        if (method === 'cancel') {
          const events = observedEvents ?? session.snapshotEvents()
          operationSignal.throwIfAborted()
          const received = await invoke(operationSignal)
          this.authority.revokeTurn(request.sessionId, events)
          return received
        }
      }
      if (method === 'prompt' && request.sessionId && request.requestId) {
        const { sessionId, requestId } = request
        return this.locked(`submission:${sessionId}`, async () => {
          const { session, state } = await this.inspect(sessionId, operationSignal)
          this.requireSessionOwner(state, session.header.cwd)
          requireWritableManagementCwd(this.root, session.header.cwd, state.repository)
          let context = state.task_context
          if (!context.context_id && request.content?.length) {
            context = this.freezeTaskContext(state.context, state.repository)
            await this.record(sessionId, { kind: 'task', context: redactAssistant(context) })
          }
          operationSignal.throwIfAborted()
          const send = () => invoke(operationSignal)
          return context.context_id ? this.delegatePrompt(session, context.context_id, requestId, send) : send()
        })
      }
      operationSignal.throwIfAborted()
      const received = await invoke(operationSignal)
      if ((method === 'create' || method === 'fork') && received && typeof received === 'object'
        && 'sessionId' in received && typeof received.sessionId === 'string') await this.bindNewSessionOwner(received.sessionId, user)
      return received
    })
  }
}
