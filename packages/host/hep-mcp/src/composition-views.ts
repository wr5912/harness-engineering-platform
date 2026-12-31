import { compositionContractImpact, reviewTools } from './composition-contracts.ts'
import type { ContractStatus, ContractUpdate } from '../contracts/contract-catalog.ts'
import { artifactPage } from '../contracts/composition-results.ts'
import { compositionExecutionDigest } from '@harness-engineering-platform/hep-mcp/execution-receipts'
import { currentBusinessContext, getBusinessControl } from '@harness-engineering-platform/hep-business-control/runtime-control'
import { background } from '@harness-engineering-platform/hep-context/background'
import { loadLfxBundle } from './lfx-assets.ts'
import { workspaceIdentity } from '@harness-engineering-platform/hep-context/workspace'
import { currentSignedReadSelection } from '@harness-engineering-platform/hep-mcp/signed-read'
import { inspectDraftBinding } from '@harness-engineering-platform/hep-mcp/draft-bindings'
import type { createCompositionExecutionStore } from '@harness-engineering-platform/hep-mcp/execution-receipts'
import { workflowRuns } from '@harness-engineering-platform/hep-mcp/workflow-runs'
import type { CompositionConfig } from '../contracts/composition-config.ts'
import { compositionReadonly } from '../contracts/composition-definition.ts'
import { compositionQueries } from '../contracts/composition-queries.ts'
import { readCompositions, matchesPublishedReadBinding, publishedCompositionReadBinding, publishedCompositionService, selectedComposition, type Catalog, type createCompositionReader } from '../contracts/composition-catalog.ts'
import { isReservedCompositionToolName } from '../contracts/connections.ts'
import { createCatalogPager, entrySummary } from './catalog-page.ts'
import { compositionCodeSource } from './composition-source.ts'
import { compositionContractCatalogs, compositionStructure, compositionVersion, implementationIdentity, type McpRegistry } from './executor.ts'
import { checkedReadProof, failure, resolveInRegistry, success, versionDefinition, type ReadProof, type ResolvedView } from './composition-resolution.ts'
import { publicConnection } from './openapi-connection.ts'

const CONTRACT_META_KEY = 'io.harness-platform/composition-contract'
const COMPOSITION_REPLY_SCHEMA = { type: 'object', properties: {
  ok: { type: 'boolean' }, version: { type: 'object' }, result: {}, error: { type: 'object' },
}, required: ['ok'] }
type VersionResolution = { resolved?: ResolvedView; definition: Partial<ReturnType<typeof versionDefinition>> & { bindingError?: string } }

async function loadedDrafts(registry: McpRegistry, root: string, catalog: Catalog,
  contractCatalogs: Awaited<ReturnType<typeof compositionContractCatalogs>>) {
  const drafts = inspectDraftBinding(root, catalog)
  const results = await Promise.all(drafts.compositions.map(async item => {
    try {
      const resolved = await resolveInRegistry(registry, root, item.config, catalog, { candidate: true })
      const definition = versionDefinition(resolved, catalog, item.id, contractCatalogs)
      if (definition.binding.versionId === item.versionId && definition.binding.expectedImplementationDigest === item.implementationDigest) {
        return { ...item, config: resolved.config, definition }
      }
    } catch {   }
  }))
  const compositions = results.filter(item => item !== undefined)
  return { compositions, error: compositions.length === drafts.compositions.length ? drafts.error : '有固定联调草稿未装载，请重新绑定' }
}

async function compositionViews(registry: McpRegistry, assetRoot: string, catalog: Catalog,
  contracts: Map<string, ContractStatus> | undefined, contractCatalogs: Awaited<ReturnType<typeof compositionContractCatalogs>>, compact = false) {
  const resolveVersion = async (config: CompositionConfig, compositionId: string, versionId?: string, draft = false): Promise<VersionResolution> => {
    try {
      const resolved = await resolveInRegistry(registry, assetRoot, config, catalog, { candidate: draft, published: !draft })
      return { resolved, definition: versionDefinition(resolved, catalog, compositionId, contractCatalogs, versionId) }
    } catch (error) {
      return { definition: { bindingError: error instanceof Error ? error.message : String(error) } }
    }
  }
  return Promise.all(catalog.compositions.map(async entry => {
    const published = entry.published && await resolveVersion(entry.published, entry.id, entry.publishedVersionId)
    const draft = entry.draft && await resolveVersion(entry.draft, entry.id, undefined, true)
    const impact = async (view?: VersionResolution) => view?.resolved
      ? compositionContractImpact(view.resolved.registry, view.resolved.config, catalog, contracts, contractCatalogs) : []
    const contractImpacts = { draft: await impact(draft), published: await impact(published) }
    const graph = async (view: typeof published) => view && (view.resolved
      ? compositionStructure(view.resolved.config, catalog, view.resolved.extension, true)
      : { nodes: [], edges: [], unavailable: view.definition.bindingError })
    return { id: entry.id, draft: entry.draft, published: entry.published, publishedVersionId: entry.publishedVersionId,
      ...published?.definition, draftInputSchema: draft?.definition.inputSchema, draftRevision: draft?.definition.binding?.versionId,
      ...(draft?.definition.bindingError ? { draftBindingError: draft.definition.bindingError } : {}),
      contractImpacts, reviewTools: reviewTools(contractImpacts.draft),
      graphs: compact ? undefined : { draft: await graph(draft), published: await graph(published) },
    }
  }))
}

export async function contractUpdates(registry: McpRegistry, assetRoot: string, compositionsFile: string) {
  const workspace_id = workspaceIdentity(assetRoot).id
  const contracts = await registry.contracts?.status([...registry.openapi.keys(), ...registry.mcp.keys()], true)
  const changes = [...(contracts ?? [])].filter(([, status]) => status.state !== 'ready' || status.change?.changedTools.length)
  if (!changes.length) return { workspace_id, updates: [] }
  const { catalog } = readCompositions(compositionsFile)
  const entries = await compositionViews(registry, assetRoot, catalog, contracts, await compositionContractCatalogs(registry), true)
  const versions = ['draft', 'published'] as const
  const updates: ContractUpdate[] = changes.map(([service, status]) => ({
    service, status, consumers: entries.flatMap(entry => versions.flatMap(version => {
      const impact = entry.contractImpacts[version].find(item => item.service === service)
      if (!impact) return []
      const config = entry[version]
      return [{ id: entry.id, version, name: config?.title || config?.toolName, impact,
        revision: version === 'draft' ? entry.draftRevision : entry.publishedVersionId }]
    })),
  }))
  return { workspace_id, updates }
}

export async function listState(registry: McpRegistry, assetRoot: string, compositionsFile: string) {
  const { catalog, revision } = readCompositions(compositionsFile)
  const [contracts, contractCatalogs] = await Promise.all([
    registry.contracts?.status([...registry.openapi.keys(), ...registry.mcp.keys()], true).catch(() => new Map()),
    compositionContractCatalogs(registry).catch(() => new Map()),
  ])
  const drafts = await loadedDrafts(registry, assetRoot, catalog, contractCatalogs)
  const compositions = await compositionViews(registry, assetRoot, catalog, contracts, contractCatalogs)
  const available = new Set(compositions.filter(entry => entry.published && entry.binding).map(entry => entry.id))
  return {
    workspace_id: workspaceIdentity(assetRoot).id,
    connections: [
      ...[...registry.openapi.values()].map(connection => ({
        ...publicConnection(connection),
        contract: contracts?.get(connection.id),
        status: registry.status.get(connection.id) ?? { registered: true, specLoaded: false, toolCallSucceeded: false },
      })),
      ...[...registry.mcp.values()].map(connection => ({
        kind: 'mcp-http',
        id: connection.id,
        name: connection.name ?? connection.id,
        endpointUrl: connection.endpointUrl,
        credential_configured: Boolean(connection.credentialRef),
        contract: contracts?.get(connection.id),
        status: registry.status.get(connection.id) ?? { registered: true, specLoaded: 'unknown', toolCallSucceeded: 'unknown' },
      })),
    ],
    compositions,
    draftTools: drafts.compositions.map(item => ({ ...item.config, ...item.definition })),
    draftBindingError: drafts.error,
    publishedService: publishedCompositionService(catalog, { ...catalog, compositions: catalog.compositions.filter(entry => available.has(entry.id)) }),
    extension: registry.extension?.id ? { id: registry.extension.id, flow: Boolean(registry.extension.flow), stages: Boolean(registry.extension.threat), workflows: Object.entries(registry.extension.workflows ?? {}).map(([id, workflow]) => ({ id, inputSchema: workflow.inputSchema })) } : null,
    providers: registry.extension?.providerSnapshot?.().list() ?? [],
    revision,
    implementation: await compositionVersion(assetRoot, undefined, registry.extension),
  }
}

type ViewState = {
  assetRoot: string
  registry: McpRegistry
  readCatalog: ReturnType<typeof createCompositionReader>
  compositionsFile: string
  control: ReturnType<typeof getBusinessControl>
  readProof: ReadProof
}

function compositionSummary(readCatalog: ViewState['readCatalog'], payload: unknown) {
  const { compositionId, toolName, publishedOnly } = (payload as any) ?? {}
  if ((typeof compositionId === 'string') === (typeof toolName === 'string')) throw new Error('请指定一个编排 ID 或工具名')
  const { revision, byId, byName } = readCatalog()
  const entry = typeof compositionId === 'string' ? byId.get(compositionId) : byName.get(toolName)
  if (!entry) return failure('not_found', '未找到所选编排')
  if (publishedOnly && (!entry.publishedVersionId || entry.published?.toolName !== toolName)) return failure('not_found', '已发布工具不存在')
  const composition = entrySummary(entry)
  if (publishedOnly && composition.published) return success({ revision, composition: {
    ...composition, published: { ...composition.published, description: entry.published!.description },
  } })
  return success({ revision, composition })
}

export function createCompositionLookup(readCatalog: ViewState['readCatalog'], connections: () => { id: string; name: string; kind: string }[], readConnection: (id: string) => unknown) {
  const catalogPage = createCatalogPager()
  return (endpoint: string, payload: unknown) => {
    if (endpoint === 'connectionGet') {
      const connection = readConnection((payload as any)?.serverId)
      return connection ? success({ connection }) : failure('not_found', '连接未登记或未启用，请核对服务 ID')
    }
    if (endpoint === 'compositionRevision') return success({ revision: readCatalog().revision })
    if (endpoint === 'compositionGet') return compositionSummary(readCatalog, payload)
    if (endpoint === 'compositionDefinition') {
      const request = payload as any
      const { catalog, revision } = readCatalog()
      const config = selectedComposition(catalog, request)
      return success({ compositionId: request.compositionId, revision, config })
    }
    if (endpoint === 'catalogPage') {
      return success(catalogPage((payload as any) ?? {}, ({ section, idPrefix }) => {
        const matches = (id: string) => !idPrefix || id.startsWith(idPrefix)
        if (section === 'connections') return connections().filter(item => matches(item.id)).map(item => ({ ...item, name: [...item.name].slice(0, 120).join('') }))
        return readCatalog().catalog.compositions.filter(item => matches(item.id)).map(entrySummary)
      }))
    }
  }
}

export async function compositionTools(state: ViewState, payload: unknown, signal: AbortSignal) {
  const { assetRoot, registry, compositionsFile, control, readProof } = state
  const selectedReads = currentSignedReadSelection()
  const publishedOnly = !!selectedReads || (payload as { publishedOnly?: unknown } | null)?.publishedOnly === true
  const { catalog } = readCompositions(compositionsFile)
  const contractCatalogs = await compositionContractCatalogs(registry).catch(() => new Map())
  const drafts = publishedOnly ? { compositions: [], error: undefined } : await loadedDrafts(registry, assetRoot, catalog, contractCatalogs)
  const declared = catalog.compositions.filter(entry => {
    if (!entry.published || isReservedCompositionToolName(entry.published.toolName)) return false
    if (!selectedReads) return !drafts.compositions.some(item => item.config.toolName === entry.published!.toolName)
    const binding = selectedReads.get(entry.published.toolName)
    return !!binding && matchesPublishedReadBinding(publishedCompositionReadBinding(entry), binding)
})
const results = await Promise.allSettled(declared.map(async entry => {
  const config = entry.published!
  const resolved = await resolveInRegistry(registry, assetRoot, config, catalog, { published: true })
  const definition = versionDefinition(resolved, catalog, entry.id, contractCatalogs, entry.publishedVersionId)
  if (selectedReads) {
    const binding = selectedReads.get(config.toolName)!
    const proof = await checkedReadProof(control, readProof, binding, entry, resolved, definition.binding.expectedImplementationDigest, signal)
    if (!proof.ok) throw new Error(proof.error.message)
  }
  return { config, definition, draft: false }
}))
const unavailable = results.flatMap((item, index) => item.status === 'rejected' ? [{
  name: declared[index].published!.toolName, versionId: declared[index].publishedVersionId,
  reason: item.reason instanceof Error ? item.reason.message : String(item.reason),
}] : [])
const tools = [
  ...results.flatMap(item => item.status === 'fulfilled' ? [item.value] : []),
  ...drafts.compositions.filter(item => !isReservedCompositionToolName(item.config.toolName)).map(item => ({ ...item, draft: true })),
].map(({ config, definition, draft }) => ({ name: config.toolName, description: config.description || config.title,
  inputSchema: definition.inputSchema, outputSchema: COMPOSITION_REPLY_SCHEMA,
  annotations: { readOnlyHint: compositionReadonly(config) },
  _meta: { harness: draft ? { ...definition.binding, draft: true } : definition.binding,
    [CONTRACT_META_KEY]: { digest: definition.binding.contractDigest, outputSchema: definition.outputSchema, responseMode: definition.responseMode } },
}))
const platformTools = publishedOnly ? [] : compositionQueries.map(config => ({ name: config.toolName,
  description: config.description, inputSchema: config.inputSchema, annotations: { readOnlyHint: true } }))
return success({ tools: [...tools, ...platformTools], ...(drafts.error || unavailable.length ? { _meta: { draftBindingError: drafts.error, unavailable } } : {}) })
}

export function compositionReceipt(state: ViewState, executions: ReturnType<typeof createCompositionExecutionStore>, payload: unknown) {
  const { control } = state
  const context = currentBusinessContext()
  if (context && !control.isManagement(context)) return failure('forbidden', '组合执行回执仅供平台管理页面核对')
  const receipt = executions.read((payload as any)?.execution_id)
  if (!receipt) return failure('not_found', '未找到原执行回执；尚不能确认原请求是否执行，请核对远端结果。')
  return success(receipt)
}

export async function compositionPreview({ assetRoot, registry, readCatalog }: ViewState, endpoint: 'compositionSource' | 'compositionGraph', payload: unknown) {
  if (endpoint === 'compositionSource') return success(compositionCodeSource(assetRoot, readCatalog().catalog, payload, loadLfxBundle))
  const { catalog } = readCatalog(), request = payload as any
  const config = selectedComposition(catalog, request)
  try {
    const resolved = await resolveInRegistry(registry, assetRoot, config, catalog, { published: Boolean(request.versionId || request.version === 'published'), candidate: request.version === 'draft' })
    return success(await compositionStructure(resolved.config, catalog, resolved.extension, true))
  } catch (error) { return success({ nodes: [], edges: [], unavailable: error instanceof Error ? error.message : String(error) }) }
}

function assertRunOwner(record: ReturnType<ReturnType<typeof workflowRuns>['read']>, groupId: string, context: ReturnType<typeof currentBusinessContext>) {
  if (!context?.scope.sessionId || !context.scope.instanceId || !record || record.groupId !== groupId
    || record.owner !== compositionExecutionDigest([context.scope.workspaceId, context.scope.agentId, context.scope.instanceId,
      context.scope.sessionId, context.subject.id])) throw new Error('组合结果不属于当前分组或业务会话')
}

// 发布版本绑定冻结配置，执行摘要还包含本机提供方、适配器及连接。两者分别与当前环境核对。
async function assertRunVersion({ readCatalog, registry, assetRoot }: ViewState, record: any) {
  const { catalog, byId } = readCatalog()
  const entry = byId.get(record.composition_id)
  if (!entry?.published || !entry.publishedVersionId || entry.publishedVersionId !== record.version?.versionId) {
    throw new Error('原运行对应的发布已变化')
  }
  const current = await resolveInRegistry(registry, assetRoot, entry.published, catalog, { published: true })
  const actual = await implementationIdentity(current.config, current.extension, catalog, current.registry)
  if (actual.sourceDigest === 'unknown' || actual.versionId !== entry.publishedVersionId
    || actual.implementationDigest !== record.version.implementationDigest) throw new Error('原运行的执行环境已变化')
}

export async function workflowView(state: ViewState, endpoint: 'compositionRun' | 'compositionArtifact' | 'compositionDetails', payload: unknown, signal: AbortSignal) {
  const request = payload as any
  const { assetRoot, registry } = state
  if (typeof request?.run_id !== 'string') throw new Error('请选择运行 ID')
  const context = currentBusinessContext(), control = getBusinessControl(assetRoot)
  if (control.enabled()) {
    if (!context) throw new Error('缺少受信业务上下文')
    control.assert(context, 'read', [{ kind: 'run', id: request.run_id }])
  }
  const workflows = workflowRuns(assetRoot, background), run = workflows.inspect(request.run_id)
  if (request.resultGroup !== undefined) {
    const record = workflows.read(request.run_id)
    assertRunOwner(record, request.resultGroup, context)
    await assertRunVersion(state, record)
    signal.throwIfAborted()
  }
  if (!run && !registry.threat) throw new Error('运行不存在或对应运行器尚未装载')
  if (endpoint === 'compositionRun') return success(run ? workflows.summary(request.run_id) : await registry.threat!.inspect(request.run_id))
  if (endpoint === 'compositionDetails') return success(workflows.details(request.run_id, request.node_id, request.offset, request.limit))
  if (typeof request.artifactId !== 'string') throw new Error('请选择运行产物')
  const artifact = run ? await workflows.artifact(request.run_id, request.artifactId) : await registry.threat!.artifact(request.run_id, request.artifactId)
  if (context) {
    await control.inspect(context, 'report', artifact.body, signal)
    control.assert(context, 'read', [{ kind: 'run', id: request.run_id }])
  }
  signal.throwIfAborted()
  return success(artifactPage(artifact, request))
}
