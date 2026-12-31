import { compositionContractImpact, reviewTools } from './composition-contracts.ts'
import { randomUUID } from 'node:crypto'
import { currentBusinessContext, type getBusinessControl } from '@harness-engineering-platform/hep-business-control/runtime-control'
import { background } from '@harness-engineering-platform/hep-context/background'
import { lfxDependencies, loadDraftLfxBundle } from './lfx-assets.ts'
import { compositionExecutionDigest, type createCompositionExecutionStore } from '@harness-engineering-platform/hep-mcp/execution-receipts'
import { workflowRuns } from '@harness-engineering-platform/hep-mcp/workflow-runs'
import { compositionReferences, compositionVersionId, publishCompositionVersion, readCompositions, selectedComposition, writeCompositions, type Catalog, type CompositionEntry, type createCompositionReader } from '../contracts/composition-catalog.ts'
import { compositionConfig, type CompositionConfig } from '../contracts/composition-config.ts'
import { isReservedCompositionToolName } from '../contracts/connections.ts'
import { bindCurrentFrozenSource } from '../contracts/lfx-frozen-assets.ts'
import type { CompositionExecutionContext } from '../contracts/composition-runtime.ts'
import { compositionInput, dryRunComposition, executeComposition, type McpRegistry } from './executor.ts'
import { candidateDigest, checkedReadProof, digestPattern, executionContext, failure, resolvedVersion, resolveInRegistry, success, type ReadProof } from './composition-resolution.ts'
import { prepareCompositionCandidate } from './composition-version.ts'

const commands = ['saveCompositionDraft', 'publishComposition', 'withdrawComposition', 'deleteComposition',
  'executeComposition', 'dryRunComposition', 'callPublishedComposition'] as const
const publishedCalls = new Map<string, number>()

type Command = typeof commands[number]
type IndexedCatalog = ReturnType<ReturnType<typeof createCompositionReader>>

type CommandState = {
  assetRoot: string
  registry: McpRegistry
  compositionsFile: string
  readCatalog: () => IndexedCatalog
  executions: ReturnType<typeof createCompositionExecutionStore>
  control: ReturnType<typeof getBusinessControl>
  readProof: ReadProof
  listState: () => Promise<Record<string, unknown>>
}

type CatalogRequest = { catalog: Catalog; revision: string; request: any }
type ResolvedCommand = {
  resolved: Awaited<ReturnType<typeof resolveInRegistry>>
  actual: Awaited<ReturnType<typeof resolvedVersion>>
  publicationConfig?: Awaited<ReturnType<typeof resolveInRegistry>>['config']
}

export function isCompositionCommand(endpoint: string): endpoint is Command {
  return commands.some(command => command === endpoint)
}

async function savedComposition({ listState }: CommandState, request: any, compositionId: string, saved: ReturnType<typeof writeCompositions>, entry?: CompositionEntry, dry?: Awaited<ReturnType<typeof dryRunComposition>>) {
  const { revision, cleanupError } = saved
  if (cleanupError) return failure('composition_cleanup_failed', cleanupError, { compositionId, revision, committed: true, registered: Boolean(entry) })
  if (request.receipt !== 'compact') return success({ ...await listState(), ...(dry ? { dry } : {}) })
  return success({ compositionId, revision, registered: Boolean(entry), hasDraft: Boolean(entry?.draft),
    published: Boolean(entry?.published), publishedVersionId: entry?.publishedVersionId,
    ...(dry ? { dry: { ok: dry.ok, upstreamRequests: dry.upstreamRequests, checks: dry.checks, unverified: dry.unverified } } : {}),
  })
}

async function publicationState(listState: CommandState['listState']) {
  try { return await listState() }
  catch (error) { return { catalogRefreshError: error instanceof Error ? error.message : String(error) } }
}

function publicationKey(state: CommandState, id: string) {
  return `${state.compositionsFile}\0${id}`
}

async function useCurrentPublication<T>(state: CommandState, entry: CompositionEntry, execute: () => Promise<T>) {
  const current = state.readCatalog().byId.get(entry.id)
  if (!current?.published || current.publishedVersionId !== entry.publishedVersionId) return failure('conflict', '固定组合已更新，请重新读取当前发布')
  const key = publicationKey(state, entry.id)
  publishedCalls.set(key, (publishedCalls.get(key) ?? 0) + 1)
  // 工作流完成输入准备后才登记已受理 Run，准备期间也要保留当前发布。
  try { return await execute() }
  finally {
    const count = publishedCalls.get(key)!
    if (count === 1) publishedCalls.delete(key)
    else publishedCalls.set(key, count - 1)
  }
}

function compositionInUse(state: CommandState, id: string) {
  if (publishedCalls.has(publicationKey(state, id))) return true
  const { assetRoot, executions } = state
  const workflows = workflowRuns(assetRoot, background)
  return workflows.active().some(runId => {
    const run = workflows.read(runId)
    return run.composition_id === id || run.plan?.compositions.some((item: any) => item.id === id)
  }) || executions.active().some(receipt => receipt.binding.composition_id === id)
}

function bundlePublicationFiles(state: CommandState, catalog: Catalog, entry: CompositionEntry, candidate?: ResolvedCommand) {
  const { workflow, flowDigest } = entry.published ?? {}
  const ref = workflow && flowDigest ? { id: workflow, flowDigest } : undefined
  if (!ref && !candidate?.resolved.bundle) return
  const previous = structuredClone(catalog)
  const next = candidate?.publicationConfig
  const unchanged = ref && next?.workflow === ref.id && next.flowDigest === ref.flowDigest
  const retiring = ref && !unchanged ? ref : undefined
  const prepare = () => {
    if (retiring && compositionInUse(state, entry.id)) throw new Error('当前发布仍有在途调用，须等待结束')
    const discard = candidate && prepareCompositionCandidate(state.assetRoot, candidate.resolved, previous)
    try {
      const restore = ref && bindCurrentFrozenSource(state.assetRoot, ref, previous, catalog)
      return () => { try { restore?.() } finally { discard?.() } }
    } catch (error) { discard?.(); throw error }
  }
  return { prepare, retire: retiring }
}

async function deleteComposition(state: CommandState, { catalog, revision, request }: CatalogRequest, entry: CompositionEntry | undefined) {
  const { assetRoot, compositionsFile } = state
  const id = request.compositionId
  if (entry?.published) return failure('composition_published', '请先下架组合，再删除')
  const references = compositionReferences(catalog, id, false, config => lfxDependencies(assetRoot, config))
  if (references.length) return failure('composition_referenced', '仍有组合引用，请先调整依赖', { references })
  if (compositionInUse(state, id)) {
    return failure('composition_running', '仍有已接受运行使用该组合，完成后可删除')
  }
  catalog.compositions = catalog.compositions.filter(item => item.id !== id)
  return savedComposition(state, request, id, writeCompositions(compositionsFile, catalog, revision, id))
}

async function changeRetention(state: CommandState, endpoint: 'withdrawComposition' | 'deleteComposition', selection: CatalogRequest) {
  const { catalog, revision, request } = selection
  if (typeof request.compositionId !== 'string' || !/^[a-z0-9-]{1,80}$/.test(request.compositionId)) throw new Error('编排 ID 无效')
  const entry = catalog.compositions.find(item => item.id === request.compositionId)
  if (endpoint === 'deleteComposition') return deleteComposition(state, selection, entry)
  if (!entry) throw new Error('所选编排不存在')
  if (!entry.published) return failure('composition_not_published', '当前编排已经是草稿')
  const references = compositionReferences(catalog, entry.id, true, config => lfxDependencies(state.assetRoot, config))
  if (references.length) return failure('composition_referenced', '仍有已发布组合引用，请先调整依赖或下架父组合', { references })
  const files = bundlePublicationFiles(state, catalog, entry)
  if (compositionInUse(state, entry.id)) return failure('composition_running', '当前发布仍有在途调用，完成后可下架')
  const draft = entry.draft ?? compositionConfig(entry.published)
  if (draft.engine === 'lfx') {
    delete draft.flowDigest
    loadDraftLfxBundle(state.assetRoot, draft.workflow!, draft, catalog)
  }
  entry.draft = draft
  delete entry.published
  delete entry.publishedVersionId
  delete entry.versions
  return savedComposition(state, request, entry.id, writeCompositions(state.compositionsFile, catalog, revision, undefined, files), entry)
}

async function updateDraft(state: CommandState, { catalog, revision, request }: CatalogRequest) {
  const { compositionsFile } = state
  const draft = compositionConfig(request.draft)
  if (draft.engine === 'lfx') delete draft.flowDigest
  const entry = request.compositionId ? catalog.compositions.find(item => item.id === request.compositionId) : undefined
  if (request.compositionId && !entry) throw new Error('所选编排不存在')
  if (entry?.published) return failure('composition_published', '请先下架当前发布，再保存该编排的草稿')
  let target = entry
  if (target) target.draft = draft
  else {
    const id = request.newId ?? `composition-${randomUUID()}`
    if (typeof id !== 'string' || !/^[a-z0-9-]{1,80}$/.test(id) || catalog.compositions.some(item => item.id === id)) throw new Error('新组合 ID 无效或已存在')
    target = { id, draft }
    catalog.compositions.push(target)
  }
  return await savedComposition(state, request, target.id, writeCompositions(compositionsFile, catalog, revision), target)
}

async function callPublished(state: CommandState, indexed: IndexedCatalog, request: any, signal: AbortSignal) {
  const { assetRoot, registry, control, readProof } = state
  const { catalog } = indexed
  if (isReservedCompositionToolName(request.toolName)) return failure('not_found', '已发布工具不存在')
  const execution = executionContext(request.execution)
  const pinned = [request.compositionId, request.versionId, request.contractDigest, request.expectedImplementationDigest, request.readProofDigest].some(value => value !== undefined)
  if (pinned && (typeof request.compositionId !== 'string' || typeof request.versionId !== 'string' || !digestPattern.test(request.versionId)
    || [request.contractDigest, request.expectedImplementationDigest].some(value => value !== undefined && (typeof value !== 'string' || !digestPattern.test(value))))) {
    return failure('invalid_request', '执行固定组合需要完整的组合 ID 和版本 ID，有效摘要可用于核对')
  }
  const entry = pinned ? indexed.byId.get(request.compositionId)
    : indexed.byName.get(request.toolName)
  if (!entry?.published) return failure('not_found', '已发布工具不存在或组合已下架')
  if (pinned && entry.publishedVersionId !== request.versionId) return failure('conflict', '固定组合已更新，请重新读取当前发布')
  const config = entry.published
  if (config.toolName !== request.toolName) return failure('conflict', '固定组合版本与工具名称不一致，请重新生成预览')
  const resolved = await resolveInRegistry(registry, assetRoot, config, catalog, { published: true })
  const actual = await resolvedVersion(assetRoot, resolved, catalog)
  if (request.contractDigest !== undefined && request.contractDigest !== resolved.contractDigest) return failure('conflict', '固定组合合同摘要不一致，请重新发现工具')
  const unknownSource = actual.sourceDigest === 'unknown' || actual.businessExtension?.sourceDigest === 'unknown'
  if (request.expectedImplementationDigest !== undefined && (unknownSource || actual.implementationDigest !== request.expectedImplementationDigest)) {
    return failure(unknownSource ? 'conflict' : 'composition_implementation_changed', '固定组合实现已变化或来源不明，请恢复对应实现或重新预览')
  }
  const proof = await checkedReadProof(control, readProof, request, entry, resolved, actual.implementationDigest, signal)
  if (!proof.ok) return proof
  return useCurrentPublication(state, entry, async () => success(await executeComposition(resolved.registry, assetRoot,
    resolved.config, request.input ?? {}, signal, catalog, false, execution, actual, proof.value)))
}

async function resolveCommand(state: CommandState, endpoint: Command, { catalog, request }: CatalogRequest) {
  const { assetRoot, registry } = state
  if (endpoint === 'publishComposition' && request.version !== 'draft') throw new Error('只能发布已保存的草稿')
  const candidate = request.version === 'draft'
  const config = selectedComposition(catalog, request)
  if (endpoint !== 'dryRunComposition' && isReservedCompositionToolName(config.toolName)) {
    return failure('invalid_request', '编排工具名为平台保留名称，请修改后发布或执行')
  }
  const resolved = await resolveInRegistry(registry, assetRoot, config, catalog,
    { candidate, published: !candidate, publishing: endpoint === 'publishComposition' })
  const actual = await resolvedVersion(assetRoot, resolved, catalog)
  const publicationConfig = candidate ? { ...resolved.config, implementation: actual.implementationDigest } : undefined
  return success({ resolved, actual, publicationConfig })
}

function verifyPublicationCandidate(request: CatalogRequest['request'], { resolved, actual, publicationConfig }: ResolvedCommand) {
  const digest = candidateDigest(resolved)
  if (request.expectedCandidateDigest !== undefined && request.expectedCandidateDigest !== digest) return failure('conflict', '组合候选已变化，请重新预览后发布')
  if (request.expectedImplementationDigest !== undefined && request.expectedImplementationDigest !== actual.implementationDigest) {
    return failure('conflict', '组合实现或工具合同已变化，请重新预览后发布')
  }
  if (!publicationConfig) return failure('invalid_request', '缺少待发布草稿')
  const publishedVersionId = compositionVersionId(publicationConfig)
  if (request.expectedVersionId !== undefined && request.expectedVersionId !== publishedVersionId) {
    return failure('conflict', '候选发布版本已变化，请重新预览后发布')
  }
  return success({ digest, publishedVersionId, publicationConfig })
}

async function verifyContracts(assetRoot: string, catalog: CatalogRequest['catalog'], { resolved, actual }: ResolvedCommand) {
  const impacts = await compositionContractImpact(resolved.registry, resolved.config, catalog)
  if (impacts.some(item => item.state === 'unverified')) return failure('contract_unverified', '无法核实所依赖的上游合同，请检查连接后重新探测', { impacts })
  const tools = reviewTools(impacts)
  if (tools.length) return failure('spec_drift', '组合依赖的工具合同已变化，需复核后发布', { tools, impacts })
  if (resolved.registry.contracts?.catalogs && (await resolvedVersion(assetRoot, resolved, catalog)).implementationDigest !== actual.implementationDigest) {
    return failure('conflict', '验证期间依赖已变化，请重新预览后发布')
  }
  return success(impacts)
}

async function publishVersion(state: CommandState, { catalog, revision, request }: CatalogRequest, candidate: ResolvedCommand) {
  const { assetRoot, compositionsFile, readProof } = state
  const verification = verifyPublicationCandidate(request, candidate)
  if (!verification.ok) return verification
  const { digest, publishedVersionId, publicationConfig } = verification.value
  const { resolved, actual } = candidate
  const dry = { ...await dryRunComposition(resolved.registry, resolved.config, request.input ?? {}, catalog), candidateDigest: digest }
  const entry = catalog.compositions.find(item => item.id === request.compositionId)!
  const files = bundlePublicationFiles(state, catalog, entry, candidate)
  const replacesCurrent = entry.publishedVersionId !== undefined && entry.publishedVersionId !== publishedVersionId
  if (replacesCurrent) {
    const references = compositionReferences(catalog, entry.id, true, config => lfxDependencies(assetRoot, config))
    if (references.length) return failure('composition_referenced', '已发布的父编排仍固定到当前版本，请将父子编排按同一批次发布', { references })
  }
  const proof = await readProof(publicationConfig, resolved.registry)
  const legacyContract = resolved.config.engine === 'lfx' ? undefined : {
    contract: resolved.contract, contractDigest: resolved.contractDigest, sourceDigest: resolved.sourceDigest,
  }
  const verified = await verifyContracts(assetRoot, catalog, candidate)
  if (!verified.ok) return verified
  const impacts = verified.value
  if ((replacesCurrent || files?.retire) && compositionInUse(state, entry.id)) return failure('composition_running', '当前发布仍有在途调用，完成后可更新')
  publishCompositionVersion(entry, publicationConfig, actual.implementationDigest, legacyContract, proof)
  const saved = writeCompositions(compositionsFile, catalog, revision, undefined, files)
  if (saved.cleanupError) return await savedComposition(state, request, entry.id, saved, entry, dry)
  const current = state.readCatalog().byId.get(entry.id)
  if (current?.publishedVersionId !== publishedVersionId || current.published?.implementation !== actual.implementationDigest
    || current.published?.flowDigest !== publicationConfig.flowDigest) {
    return failure('publication_unverified', '发布写入后回读不一致，请先核对当前发布，勿重复提交', { compositionId: entry.id, publishedVersionId, committed: true })
  }
  const publication = { compositionId: entry.id, versionId: publishedVersionId, flowDigest: current.published.flowDigest,
    contractDigest: resolved.contractDigest, implementationDigest: actual.implementationDigest, candidateDigest: digest, verified: true, impacts }
  if (request.receipt === 'compact') {
    const compact = await savedComposition(state, request, entry.id, saved, entry, dry)
    return compact.ok ? success({ ...compact.value, publication }) : compact
  }
  return success({ ...await publicationState(state.listState), publication, dry })
}

async function previewCommand({ catalog, revision, request }: CatalogRequest, { resolved, actual, publicationConfig }: ResolvedCommand) {
  const dry = await dryRunComposition(resolved.registry, resolved.config, request.input ?? {}, catalog)
  const impacts = await compositionContractImpact(resolved.registry, resolved.config, catalog)
  const candidate = publicationConfig ? { impacts, candidateDigest: candidateDigest(resolved), candidateVersionId: compositionVersionId(publicationConfig) } : {}
  if (request.receipt !== 'compact') return success({ ...dry, version: actual, ...candidate })
  const { ok, mode, upstreamRequests, checks, unverified } = dry
  return success({ compositionId: request.compositionId, revision, ok, mode, upstreamRequests, checks, unverified,
    version: { implementationDigest: actual.implementationDigest }, ...candidate })
}

async function executeCommand(state: CommandState, { catalog, revision, request }: CatalogRequest,
  { resolved, actual }: ResolvedCommand, signal: AbortSignal, execution: CompositionExecutionContext | undefined) {
  const { assetRoot, executions } = state
  if (!execution) return success(await executeComposition(resolved.registry, assetRoot, resolved.config, request.input ?? {}, signal, catalog, false, undefined, actual))
  compositionInput(request.input ?? {}, resolved.config, resolved.extension)
  let executionFailure: unknown
  const receipt = await executions.execute(execution.execution_id, {
    composition_id: request.compositionId, version: request.version, ...(request.versionId ? { version_id: request.versionId } : {}), revision,
    input_sha256: compositionExecutionDigest(request.input ?? {}), config_sha256: compositionExecutionDigest(resolved.config), implementation_sha256: actual.implementationDigest,
  }, async onRun => {
    try { return await executeComposition(resolved.registry, assetRoot, resolved.config, request.input ?? {}, signal, catalog, false, { ...execution, onRun }, actual) }
    catch (error) { executionFailure = error; throw error }
  })
  if (request.execution === undefined && executionFailure) throw executionFailure
  return success({ ...(receipt.result ?? {}), execution_receipt: receipt })
}

export async function runCompositionCommand(state: CommandState, endpoint: Command, payload: unknown, signal: AbortSignal) {
  const { readCatalog, compositionsFile, executions } = state
  const request = (payload as any) ?? {}
  const execution = endpoint === 'executeComposition' && !currentBusinessContext() ? executionContext(request.execution ?? {}) : undefined
  if (execution) {
    const previous = executions.read(execution.execution_id)
    if (previous) {
      executions.assertRequest(previous, { composition_id: request.compositionId, version: request.version, version_id: request.versionId,
        revision: request.revision, input_sha256: compositionExecutionDigest(request.input ?? {}) })
      return success({ ...(previous.result ?? {}), execution_receipt: previous })
    }
  }
  const indexed = ['callPublishedComposition', 'executeComposition', 'dryRunComposition'].includes(endpoint) ? readCatalog() : undefined
  const { catalog, revision } = indexed ?? readCompositions(compositionsFile)
  if (endpoint !== 'callPublishedComposition' && request.revision !== revision) throw new Error('编排目录已变化，请刷新后重试；当前草稿未覆盖')
  const selection = { catalog, revision, request }
  if (endpoint === 'withdrawComposition' || endpoint === 'deleteComposition') return changeRetention(state, endpoint, selection)
  if (endpoint === 'saveCompositionDraft') return updateDraft(state, selection)
  if (endpoint === 'callPublishedComposition') return callPublished(state, indexed!, request, signal)
  const result = await resolveCommand(state, endpoint, selection)
  if (!result.ok) return result
  if (endpoint === 'publishComposition') return publishVersion(state, selection, result.value)
  if (endpoint === 'dryRunComposition') return previewCommand(selection, result.value)
  const execute = () => executeCommand(state, selection, result.value, signal, execution)
  if (request.version === 'draft') return execute()
  return useCurrentPublication(state, catalog.compositions.find(entry => entry.id === request.compositionId)!, execute)
}
