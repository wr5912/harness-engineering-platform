import { execFile } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { Annotation, END, START, StateGraph } from '@langchain/langgraph'
import { compositionAssetInput, compositionBinding, compositionDefinition, compositionInputSchema, compositionOutputSchema, compositionReadonly, compositionRuntime, compositionStageInput, compositionWorkflow } from '../contracts/composition-definition.ts'
import { compositionVersionId, findCompositionVersion, readCompositions, versionConfig, type Catalog } from '../contracts/composition-catalog.ts'
import { compositionConfig, type CompositionConfig, type CompositionProviderReference } from '../contracts/composition-config.ts'
import type { ThreatRuntime, CompositionExtension, CompositionExecutionContext, GraphExecution } from '../contracts/composition-runtime.ts'
import type { ModelAttempt } from '@harness-engineering-platform/hep-evaluation/model-attempt'
import { executeNested, nestedStructure, nestedWorkflowGraph, validateNested } from './nested.ts'
import { programRoot, workspaceConfigPath, workspaceIdentity } from '@harness-engineering-platform/hep-context/workspace'
import { ensurePublicationParent, writeMigrationFile } from '@harness-engineering-platform/hep-context/migration-file'
import { mcpLocalPath } from '../contracts/local-state-path.ts'
import { callOpenApiOperation, loadOpenApi, type OpenApiConnection } from './openapi-connection.ts'
import type { BusinessOperation, OperationRule } from '@harness-engineering-platform/hep-business-control/contract'
import type { ManagedDispatch } from '@harness-engineering-platform/hep-business-control/mcp-operation'
import { currentBusinessContext } from '@harness-engineering-platform/hep-business-control/runtime-control'
import { fromJSONSchema } from 'zod'
import { workflowRuns } from '@harness-engineering-platform/hep-mcp/workflow-runs'
import { background } from '@harness-engineering-platform/hep-context/background'
import { mcpImplementationFiles } from '../contracts/implementation-files.ts'
import { lfxDependencies } from './lfx-assets.ts'
import type { LfxWorkflowContext } from './lfx-runtime.ts'
import { compositionGroup } from '../contracts/composition-context.ts'
import { compositionExecutionDigest, createCompositionExecutionStore } from '@harness-engineering-platform/hep-mcp/execution-receipts'
import { businessRpcDigest } from '@harness-engineering-platform/hep-business-control/runtime-transport'
import type { McpContractStore } from '@harness-engineering-platform/hep-persistence-postgres/mcp-contracts'
import { contractDigest, type ContractCatalog, type ContractStatus } from '../contracts/contract-catalog.ts'
import { resolveComposition } from './composition-version.ts'
import { validateCompositionValue, type CompositionReadLeaf, type CompositionReadProof } from '../contracts/composition-contract.ts'
import { currentSdkSignedRead } from '@harness-engineering-platform/hep-mcp/signed-read'
import { assertProvenReadLeaf, authorizeSdkReadLeaf, leafContractDigest } from './composition-leaf-proof.ts'

export type ConnectionStatus = {
  registered: boolean
  specLoaded: boolean | 'unknown'
  toolCallSucceeded: boolean | 'unknown'
  lastError?: string
}

export type McpRegistry = {
  openapi: Map<string, OpenApiConnection>
  mcp: Map<string, any>
  status: Map<string, ConnectionStatus>
  stateFile?: string
  assetRoot?: string
  runRoot?: string
  threat?: ThreatRuntime
  extension?: CompositionExtension
  control?: ManagedDispatch
  contracts?: Pick<McpContractStore, 'status'> & Partial<Pick<McpContractStore, 'catalogs'>>
  access?: { context(): unknown; assertRunRead(context: unknown, runId: string): void; bindRun(context: unknown, runId: string): void }
  native?: {
    load(connection: OpenApiConnection, signal?: AbortSignal, readonlyPublication?: boolean): Promise<any>
    call(source: any, operationId: string, args: Record<string, any>, signal?: AbortSignal,
      authorizeLeaf?: (operation: BusinessOperation & { kind: 'read' }) => Promise<void>): Promise<any>
  }
}

type PersistedState = { openapi?: OpenApiConnection[]; mcp?: any[] }

function defaultStateFile(assetRoot: string): string {
  return mcpLocalPath(assetRoot, 'state', 'mcp-connections.json')
}

export function createRegistry(assetRoot?: string, stateFile = assetRoot ? defaultStateFile(assetRoot) : undefined): McpRegistry {
  const registry: McpRegistry = { openapi: new Map(), mcp: new Map(), status: new Map(), stateFile, assetRoot }
  if (!stateFile || !existsSync(stateFile)) return registry
  const state = JSON.parse(readFileSync(stateFile, 'utf8')) as PersistedState
  for (const connection of state.openapi ?? []) {
    registry.openapi.set(connection.id, connection)
    registry.status.set(connection.id, { registered: true, specLoaded: 'unknown', toolCallSucceeded: 'unknown' })
  }
  for (const connection of state.mcp ?? []) {
    registry.mcp.set(connection.id, connection)
    registry.status.set(connection.id, { registered: true, specLoaded: 'unknown', toolCallSucceeded: 'unknown' })
  }
  return registry
}

export function saveRegistry(registry: McpRegistry) {
  if (!registry.stateFile) return
  if (!registry.assetRoot) throw new Error('MCP 登记写入缺少数据仓根目录')
  ensurePublicationParent(registry.stateFile, registry.assetRoot)
  writeMigrationFile(registry.assetRoot, registry.stateFile,
    JSON.stringify({ openapi: [...registry.openapi.values()], mcp: [...registry.mcp.values()] }, null, 2), { deferCollection: true })
}

const execFileAsync = promisify(execFile)

async function gitCommitOf(assetRoot: string): Promise<string> {
  try {
    const { stdout } = await execFileAsync('git', ['-C', assetRoot, 'rev-parse', 'HEAD'], { encoding: 'utf8' })
    return stdout.trim()
  } catch {
    return 'unknown'
  }
}

async function gitDirtyOf(assetRoot: string): Promise<boolean | 'unknown'> {
  try {
    const { stdout } = await execFileAsync('git', ['-C', assetRoot, 'status', '--porcelain'], { encoding: 'utf8' })
    return stdout.trim().length > 0
  } catch {
    return 'unknown'
  }
}

declare const __PLATFORM_MCP_IMPLEMENTATION_DIGEST__: string
let developmentSourceDigest: string | undefined
function sourceDigestOf(): string {
  if (typeof __PLATFORM_MCP_IMPLEMENTATION_DIGEST__ !== 'undefined') return __PLATFORM_MCP_IMPLEMENTATION_DIGEST__
  if (developmentSourceDigest !== undefined) return developmentSourceDigest
  try {
    const root = programRoot()
    const hash = createHash('sha256')
    for (const file of mcpImplementationFiles(root)) hash.update(file).update('\0').update(readFileSync(join(root, file)))
    return developmentSourceDigest = hash.digest('hex')
  } catch {
    return developmentSourceDigest = 'unknown'
  }
}

function canonical(value: any): string {
  return JSON.stringify(Array.isArray(value) ? value.map(item => JSON.parse(canonical(item))) : value && typeof value === 'object'
    ? Object.fromEntries(Object.keys(value).sort().filter(key => value[key] !== undefined).map(key => [key, JSON.parse(canonical(value[key]))])) : value)
}
function dependencyDefinitions(config: CompositionConfig | undefined, catalog?: Catalog, path = new Set<string>()): any {
  if (!config) return null
  const normalized = compositionConfig(config)
  if (normalized.kind !== 'composite') return normalized
  return { ...normalized, dependencies: normalized.steps!.map(step => {
    const key = `${step.compositionId}:${step.versionId}`
    if (path.has(key)) throw new Error('组合版本存在循环引用')
    if (!catalog) throw new Error('固定组合依赖需要完整版本目录')
    return { compositionId: step.compositionId, versionId: step.versionId,
      definition: dependencyDefinitions(versionConfig(catalog, step.compositionId, step.versionId), catalog, new Set([...path, key])) }
  }) }
}

function dependencyIdentity(definition: any): any {
  if (!definition) return definition
  const { implementation: _implementation, dependencies, ...config } = definition
  return { ...config, ...(dependencies ? { dependencies: dependencies.map((child: any) => ({ ...child, definition: dependencyIdentity(child.definition) })) } : {}) }
}
function connectionIdentities(definition: any, registry?: McpRegistry): any[] {
  if (!definition || !registry) return []
  const ids = new Set<string>()
  function visit(config: any) {
    if (!config) return
    if (config.workflow) for (const id of compositionWorkflow(config, registry?.extension)?.connections(config) ?? []) ids.add(id)
    if (config.kind === 'composite') for (const child of config.dependencies) visit(child.definition)
    else if (config.kind === 'workflow') return
    else if (config.kind === 'threat-stage') { ids.add(config.bindings.socConnectionId); ids.add(config.bindings.reportConnectionId) }
    else { ids.add(config.connectionId); if (config.alertsConnectionId) ids.add(config.alertsConnectionId) }
  }
  visit(definition)
  return [...ids].sort().map(id => {
    const connection = registry.openapi.get(id) ?? registry.mcp.get(id)
    if (!connection) return { id, target: 'unavailable' }
    const url = new URL(connection.specUrl ?? connection.endpointUrl)
    url.username = ''; url.password = ''
    for (const name of [...url.searchParams.keys()]) if (/token|secret|password|credential|authorization|api[-_]?key/i.test(name)) url.searchParams.delete(name)
    url.searchParams.sort()
    return { id, kind: connection.specUrl ? 'openapi' : 'mcp', targetDigest: createHash('sha256').update(url.href).digest('hex') }
  })
}

function contractReferences(registry: McpRegistry, definition: any) {
  const references = new Map<string, Set<string> | undefined>()
  function referenceOperation(connectionId: string | undefined, operationId: string) {
    if (!connectionId) return
    if (!references.has(connectionId)) references.set(connectionId, new Set())
    references.get(connectionId)?.add(operationId)
  }
  function visit(entry: any) {
    if (!entry) return
    if (entry.workflow) for (const id of compositionWorkflow(entry, registry.extension)?.connections(entry) ?? []) references.set(id, undefined)
    if (entry.kind === 'composite') {
      for (const child of entry.dependencies) visit(child.definition)
      return
    }
    if (entry.kind === 'workflow') return
    if (entry.kind === 'threat-stage') {
      for (const id of [entry.bindings.socConnectionId, entry.bindings.reportConnectionId]) references.set(id, undefined)
      return
    }
    for (const step of compositionSteps(entry, registry.extension)) referenceOperation(step.connectionId, step.operationId)
  }
  visit(definition)
  return references
}

export async function compositionContractDrift(registry: McpRegistry, config: CompositionConfig, catalog: Catalog, known?: Map<string, ContractStatus>) {
  if (!registry.contracts && !known) return []
  const references = contractReferences(registry, dependencyDefinitions(config, catalog))
  if (!references.size) return []
  const statuses = known ?? await registry.contracts?.status([...references.keys()])
  return [...references].flatMap(([service, names]) => (statuses?.get(service)?.drift ?? [])
    .filter(name => !names || names.has(name)).map(tool => ({ service, tool })))
}
type ContractCatalogs = ReadonlyMap<string, ContractCatalog>
type ProviderSource = { path: string[]; reference: CompositionProviderReference }

function implementationDefinition(config?: CompositionConfig, extension?: CompositionExtension) {
  const normalized = config ? compositionConfig(config) : undefined
  if (normalized) delete normalized.implementation
  return { ...compositionDefinition, ...normalized, readonly: compositionReadonly(config), inputSchema: compositionInputSchema(config, extension), outputSchema: compositionOutputSchema(config, extension),
    upstream: config?.kind ? { kind: config.kind, ...(config.kind === 'composite' ? { steps: config.steps } : { stage: config.stage, bindings: config.bindings }) } : { kind: 'openapi', steps: config?.flow ? [] : compositionSteps(config) } }
}

function workflowImplementationSources(dependencies: any, providers: ProviderSource[], extension?: CompositionExtension, catalog?: Catalog) {
  const workflowSources = (value: any, path: string[] = []): any => {
    if (!value) return value
    const workflow = compositionWorkflow(value, extension)
    const childProvider = compositionBinding(value, extension)?.provider
    if (childProvider) providers.push({ path, reference: childProvider })
    const bundle = workflow?.native?.bundle
    const children = bundle && catalog ? lfxDependencies('', value, bundle).map(step => workflowSources(
      versionConfig(catalog, step.compositionId, step.versionId), [...path, `${step.compositionId}:${step.versionId}`]))
      : value.dependencies?.map((child: any) => workflowSources(child.definition, [...path, `${child.compositionId}:${child.versionId}`]))
    return { workflow: value.workflow, sourceDigest: value.engine === 'lfx' ? workflow?.native?.digest(value) : workflow?.sourceDigest,
      ...(childProvider ? { provider: childProvider } : {}), children }
  }
  return workflowSources(dependencies)
}

function implementationExtension(workflowSourceTree: any, config?: CompositionConfig, runtime?: CompositionExtension, provider?: CompositionProviderReference) {
  if (!runtime?.id) return undefined
  return {
    id: runtime.id, sourceDigest: config?.workflow ? workflowSourceTree : runtime.sourceDigest ?? 'unknown',
    ...(config?.workflow && runtime.sourceDigest ? { adapterDigest: runtime.sourceDigest } : {}),
    ...(provider ? { provider } : {}),
  }
}

function implementationContracts(dependencies: any, registry?: McpRegistry, contractCatalogs?: ContractCatalogs) {
  if (!registry || !contractCatalogs?.size) return []
  return [...contractReferences(registry, dependencies)].sort(([left], [right]) => left.localeCompare(right)).flatMap(([id, names]) => {
    const upstream = contractCatalogs.get(id)
    if (!upstream) return []
    const tools = upstream.tools.filter(tool => !names || names.has(tool.name))
      .map(({ name, fixed, fields }) => ({ name, fixed, fields }))
    return [{ id, tools }]
  })
}

function compositionImplementation(config?: CompositionConfig, extension?: CompositionExtension, catalog?: Catalog, registry?: McpRegistry,
  contractCatalogs?: ContractCatalogs) {
  const sourceDigest = sourceDigestOf()
  const provider = compositionBinding(config, extension)?.provider
  const runtime = compositionRuntime(config, extension)
  const definition = implementationDefinition(config, extension)
  const dependencies = dependencyDefinitions(config, catalog)
  const providers: ProviderSource[] = []
  const workflowSourceTree = workflowImplementationSources(dependencies, providers, extension, catalog)
  const businessExtension = implementationExtension(workflowSourceTree, config, runtime, provider)
  const contracts = implementationContracts(dependencies, registry, contractCatalogs)
  const implementationDigest = createHash('sha256').update(canonical({ sourceDigest, businessExtension, definition, dependencies: dependencyIdentity(dependencies), ...(providers.length ? { providers } : {}),
    connections: connectionIdentities(dependencies, registry), ...(contracts.length ? { contracts } : {}) })).digest('hex')
  const contractDigest = compositionBinding(config, extension)?.contractDigest
  return { sourceDigest, businessExtension, digest: implementationDigest, implementationDigest, definition,
    ...(provider ? { provider } : {}),
    ...(providers.length ? { providers } : {}),
    ...(contractDigest ? { contractDigest } : {}),
    ...(config?.flowDigest ? { flowDigest: config.flowDigest } : {}),
    ...(config ? { versionId: compositionVersionId(config) } : {}) }
}

export function compositionImplementationDigest(config?: CompositionConfig, extension?: CompositionExtension, catalog?: Catalog, registry?: McpRegistry,
  contractCatalogs?: ContractCatalogs): string {
  return compositionImplementation(config, extension, catalog, registry, contractCatalogs).implementationDigest
}

export async function compositionContractCatalogs(registry: McpRegistry) {
  return registry.contracts?.catalogs?.([...registry.openapi.keys(), ...registry.mcp.keys()])
}

export async function compositionVersion(assetRoot: string, config?: CompositionConfig, extension?: CompositionExtension, catalog?: Catalog, registry?: McpRegistry) {
  const gitCommit = await gitCommitOf(assetRoot)
  const programCommit = await gitCommitOf(programRoot())
  const programDirty = await gitDirtyOf(programRoot())
  const gitDirty = await gitDirtyOf(assetRoot)
  return { gitCommit, gitDirty, programCommit, programDirty, ...await implementationIdentity(config, extension, catalog, registry) }
}

export async function implementationIdentity(config?: CompositionConfig, extension?: CompositionExtension, catalog?: Catalog, registry?: McpRegistry) {
  const contracts = config && registry?.contracts?.catalogs
    ? await registry.contracts.catalogs([...contractReferences(registry, dependencyDefinitions(config, catalog)).keys()])
    : undefined
  return compositionImplementation(config, extension, catalog, registry, contracts)
}

function statusFor(registry: McpRegistry, id: string): ConnectionStatus {
  const current = registry.status.get(id) ?? { registered: registry.openapi.has(id) || registry.mcp.has(id), specLoaded: false, toolCallSucceeded: false }
  registry.status.set(id, current)
  return current
}

function bounded(value: any): any {
  if (Array.isArray(value)) return value.slice(0, 20)
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).slice(0, 50))
  return value
}

function inputString(value: unknown, name: string): string {
  if (typeof value !== 'string' || !value.trim()) throw new Error(`${name} 不能为空`)
  return value.trim()
}

function inputLimit(value: unknown): number {
  if (value === undefined) return 5
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1 || value > 20) throw new Error('limit 必须是 1 到 20 的整数')
  return value
}

export function compositionInput(input: Record<string, any>, config?: CompositionConfig, extension?: CompositionExtension): Record<string, any> {
  const resolved = compositionBinding(config, extension)
  if (resolved && (config?.workflow || config?.kind)) return validateCompositionValue(resolved.contract, 'input', input)
  if (config?.workflow) {
    const parsed = fromJSONSchema(compositionInputSchema(config, extension)).safeParse(input)
    if (!parsed.success) throw new Error(`组合输入无效：${parsed.error.issues.map(issue => `${issue.path.join('.')}: ${issue.message}`).join('；')}`)
    return parsed.data as Record<string, any>
  }
  if (config?.kind) {
    const { key, pattern } = compositionStageInput(config, extension)
    if (!input || typeof input !== 'object' || Array.isArray(input) || Object.keys(input).some(name => name !== key) || typeof input[key] !== 'string' || !new RegExp(pattern).test(input[key])) throw new Error(`${key} 格式无效，且不能传入其他字段`)
    return { [key]: input[key] }
  }
  if (!input || typeof input !== 'object' || Array.isArray(input) || Object.keys(input).some(key => !['asset', 'limit'].includes(key))) throw new Error('组合输入仅接受 asset 和 limit')
  const asset = inputString(input.asset, 'asset')
  if (config?.flow) compositionAssetInput(compositionRuntime(config, extension)).validateAsset(asset)
  const normalized = { asset, limit: inputLimit(input.limit) }
  return resolved ? validateCompositionValue(resolved.contract, 'input', normalized) : normalized
}

function compositionSteps(config?: CompositionConfig, extension?: CompositionExtension) {
  if (config?.flow) {
    const flow = compositionRuntime(config, extension)?.flow
    if (!flow) throw new Error('业务组合扩展尚未装载')
    return flow.steps(config)
  }
  return [
    { step: 'asset', title: '查询资产', connectionId: config?.connectionId, operationId: 'get_asset', input: { asset: '$input.asset' }, output: 'asset' },
    { step: 'alerts', title: '查询相关告警', connectionId: config?.connectionId, operationId: 'list_alerts', input: { assetId: '$state.assetId', limit: '$input.limit' }, output: 'alerts' },
  ]
}

const builtinReadComposition = (config: CompositionConfig) => !config.kind && !config.flow && !config.workflow && !config.provider

export async function builtinCompositionReadProof(registry: McpRegistry, config: CompositionConfig, operations: readonly OperationRule[]): Promise<CompositionReadProof | undefined> {
  if (!builtinReadComposition(config) || !registry.openapi.has(config.connectionId) || !config.implementation
    || !registry.contracts?.catalogs) return
  const [statuses, catalogs] = await Promise.all([registry.contracts.status([config.connectionId]), registry.contracts.catalogs([config.connectionId])])
  const status = statuses.get(config.connectionId), catalog = catalogs.get(config.connectionId)
  if (status?.state !== 'ready' || !catalog || status.lkgDigest !== contractDigest(catalog)) return
  const leaves = compositionSteps(config).map(({ connectionId, operationId }): CompositionReadLeaf | undefined => {
    const rules = operations.filter(rule => rule.serverId === connectionId && rule.operationId === operationId)
    const rule = rules.length === 1 ? rules[0] : undefined
    const tool = catalog.tools.find(tool => tool.name === operationId)
    const observed = tool?.publication?.tool?.httpOperation
    if (!connectionId || rule?.kind !== 'read' || rule.confirmation || rule.method.toUpperCase() !== 'GET'
      || !tool || status.drift.includes(operationId) || observed?.method !== 'GET' || !tool.route?.startsWith('GET ')
      || observed.path !== tool.route.slice(4) || observed.urlTemplate !== rule.target) return
    return { serverId: connectionId, operationId, method: 'GET', target: rule.target,
      queryParameters: [...new Set(rule.queryParameters ?? [])].sort(), contractDigest: leafContractDigest(tool) }
  })
  if (leaves.every((leaf): leaf is CompositionReadLeaf => leaf !== undefined)) {
    return { schemaVersion: 1, versionId: compositionVersionId(config), implementationDigest: config.implementation, leaves }
  }
}

const CompositionState = Annotation.Root({
  input: Annotation<{ asset: string; limit: number }>(),
  asset: Annotation<any>(),
  assetId: Annotation<string | number>(),
  alerts: Annotation<any[]>(),
  alertSummary: Annotation<any>(),
  receipts: Annotation<any[]>(),
  trace: Annotation<any[]>(),
  error: Annotation<{ code: string; message: string } | undefined>(),
})

function compositionGraph(config: CompositionConfig | undefined, call: (step: ReturnType<typeof compositionSteps>[number], args: Record<string, any>) => Promise<any>, extension?: CompositionExtension) {
  const [assetStep, alertsStep] = compositionSteps(config, extension)
  const flow = config?.flow ? extension!.flow! : undefined
  return new StateGraph(CompositionState)
    .addNode('getAsset', async state => {
      const started = Date.now()
      const args = flow ? flow.assetArguments(state.input) : { asset: state.input.asset }
      const first = await call(assetStep, args)
      const decoded = flow?.assetResult(first, state.input)
      const asset = decoded ? decoded.asset : first.json
      const assetId = decoded ? decoded.assetId : asset?.id ?? asset?.asset?.id
      const error = !first.ok ? { code: 'step_failed', message: `查询资产失败：HTTP ${first.status}` }
        : decoded ? decoded.error : typeof assetId !== 'string' || !assetId ? { code: 'mapping_failed', message: '第一步结果缺少资产 ID' } : undefined
      const trace: any[] = [{ ...assetStep, status: error ? 'failed' : 'succeeded', httpStatus: first.status, durationMs: Date.now() - started, mappedArguments: args }]
      if (error) trace.push({ ...alertsStep, status: 'skipped', reason: error.message })
      return { asset: bounded(asset), assetId, receipts: [first.receipt], trace, error }
    }, { metadata: assetStep })
    .addNode('listAlerts', async state => {
      const started = Date.now()
      const args = flow ? flow.alertsArguments(state.input, state.assetId) : { assetId: state.assetId, limit: state.input.limit }
      const second = await call(alertsStep, args)
      const decoded = flow?.alertsResult(second)
      const items = decoded ? decoded.items : second.json?.alerts ?? second.json
      const error = !second.ok ? { code: 'step_failed', message: `查询告警失败：HTTP ${second.status}` }
        : decoded?.error ?? (!Array.isArray(items) ? { code: 'mapping_failed', message: '第二步结果缺少告警列表' } : undefined)
      const alerts = error ? [] : (items as any[]).slice(0, state.input.limit)
      const alertSummary = !error ? decoded?.summary : undefined
      return {
        alerts, alertSummary, receipts: [...state.receipts, second.receipt],
        trace: [...state.trace, { ...alertsStep, status: error ? 'failed' : 'succeeded', httpStatus: second.status, durationMs: Date.now() - started, mappedArguments: args }], error,
      }
    }, { metadata: alertsStep })
    .addEdge(START, 'getAsset')
    .addConditionalEdges('getAsset', state => state.error ? END : 'listAlerts', [END, 'listAlerts'])
    .addEdge('listAlerts', END)
    .compile({ checkpointer: false })
}

async function configuredWorkflowStructure(config: CompositionConfig, workflow: NonNullable<ReturnType<typeof compositionWorkflow>>, allowUnavailable: boolean) {
  try { return await workflow.structure!(config) }
  catch (error) {
    if (!allowUnavailable || !config.flowDigest) throw error
    return { nodes: [], edges: [], unavailable: error instanceof Error ? error.message : '固定 LFX 工作流无效' }
  }
}

function unavailableWorkflow(config: CompositionConfig, allowUnavailable: boolean) {
  const unavailable = `固定 LFX 工作流未装载：${config.workflow} ${config.flowDigest}`
  if (!allowUnavailable) throw new Error(unavailable)
  return { nodes: [], edges: [], unavailable }
}

export async function compositionStructure(config?: CompositionConfig, catalog?: Catalog, extension?: CompositionExtension, allowUnavailable = false) {
  if (config?.workflow) {
    if (config.kind === 'composite') {
      const graph = await nestedWorkflowGraph(config, catalog ?? { schema_version: '1.0', compositions: [] }, async () => { throw new Error('结构查询不可执行节点') }, async () => ({})).getGraphAsync()
      return { nodes: Object.values(graph.nodes).map((node: any) => ({ id: node.id, ...node.metadata })), edges: graph.edges }
    }
    const workflow = compositionWorkflow(config, extension)
    if (workflow?.structure) return configuredWorkflowStructure(config, workflow, allowUnavailable)
    if (config.flowDigest && !workflow) return unavailableWorkflow(config, allowUnavailable)
  }
  if (config?.kind === 'workflow') return { nodes: [{ id: '__start__' }, { id: config.workflow, title: config.title, workflow: config.workflow, connections: config.connections }, { id: '__end__' }], edges: [{ source: '__start__', target: config.workflow }, { source: config.workflow, target: '__end__' }] }
  if (config?.flow && !extension?.flow && allowUnavailable) return { nodes: [], edges: [], unavailable: '业务组合扩展尚未装载' }
  if (config?.kind === 'composite') return nestedStructure(config, catalog ?? { schema_version: '1.0', compositions: [] })
  if (config?.kind === 'threat-stage') {
    const graph = await threatStageGraph(config, async () => { throw new Error('结构查询不可执行节点') }, extension).getGraphAsync()
    return { nodes: Object.values(graph.nodes).map(node => ({ id: node.id, ...node.metadata })), edges: graph.edges }
  }
  const graph = await compositionGraph(config, async () => { throw new Error('结构查询不可执行节点') }, extension).getGraphAsync()
  return { nodes: Object.values(graph.nodes).map(node => ({ id: node.id, ...node.metadata })), edges: graph.edges }
}

const ThreatStageState = Annotation.Root({ input: Annotation<Record<string, any>>(), result: Annotation<any>() })
function threatStageGraph(config: CompositionConfig, call: (input: Record<string, any>) => Promise<any>, extension?: CompositionExtension) {
  const stage = config.stage!
  const { key } = compositionStageInput(config, extension)
  return new StateGraph(ThreatStageState).addNode(stage, async state => ({ result: await call(state.input) }), {
    metadata: { step: stage, title: config.title, operationId: stage, input: { [key]: `$input.${key}` }, output: 'run' },
  }).addEdge(START, stage).addEdge(stage, END).compile({ checkpointer: false })
}

function assertRegisteredDependencies(registry: McpRegistry, connectionIds: readonly string[]) {
  for (const id of connectionIds) if (!registry.openapi.has(id) && !registry.mcp.has(id)) throw new Error(`未注册组合依赖连接：${id}`)
}

function checkWorkflowDependencies(registry: McpRegistry, child: CompositionConfig, catalog: Catalog, check: (child: CompositionConfig) => void) {
  if (!child.workflow) return
  const workflow = compositionWorkflow(child, registry.extension)
  if (!workflow) throw new Error(`工作流尚未装载：${child.workflow}`)
  assertRegisteredDependencies(registry, workflow.connections(child))
  if (!workflow.native?.bundle) return
  for (const step of lfxDependencies('', child, workflow.native.bundle)) check(versionConfig(catalog, step.compositionId, step.versionId))
}

function checkDryRunDependencies(registry: McpRegistry, config: CompositionConfig, catalog: Catalog) {
  const checked = new Set<string>()
  function check(child: CompositionConfig) {
    const key = compositionVersionId(child)
    if (checked.has(key)) return
    checked.add(key)
    checkWorkflowDependencies(registry, child, catalog, check)
    if (child.kind === 'composite') {
      if (child.workflow && child.steps?.some(step => step.when && step.when !== 'always')) throw new Error('工作流子组合仅支持明确的输入依赖；不支持威胁分析的阶段条件')
      for (const step of child.steps ?? []) check(catalog.compositions.find(entry => entry.id === step.compositionId)!.versions!.find(version => version.versionId === step.versionId)!.config)
      return
    }
    if (child.kind === 'workflow') return
    if (child.kind === 'threat-stage') {
      if (!(compositionRuntime(child, registry.extension)?.threat ?? registry.threat)) throw new Error('业务组合扩展尚未装载')
      assertRegisteredDependencies(registry, [child.bindings!.socConnectionId, child.bindings!.reportConnectionId])
      return
    }
    for (const step of compositionSteps(child, registry.extension)) if (!registry.openapi.has(step.connectionId!)) throw new Error(`未注册组合依赖连接：${step.connectionId}`)
  }
  check(config)
}

export async function dryRunComposition(registry: McpRegistry, config: CompositionConfig, input: Record<string, any>, catalog?: Catalog) {
  const validated = compositionInput(input, config, registry.extension)
  if (config.kind) {
    const resolved = catalog ?? { schema_version: '1.0' as const, compositions: [] }
    validateNested(config, resolved, registry.extension)
    checkDryRunDependencies(registry, config, resolved)
    return { ok: true, mode: 'dry', input: validated, graph: await compositionStructure(config, resolved, registry.extension), upstreamRequests: 0,
      checks: ['输入有效', '子组合版本与参数映射有效', '依赖连接已登记', '执行结构有效'], unverified: config.workflow ? ['真实范围与上游数据', '实际检查及报告产物'] : ['SOC 认领与业务接口', '模型实际调用', '回写与报告保存'] }
  }
  for (const step of compositionSteps(config, registry.extension)) {
    if (!step.connectionId || !registry.openapi.has(step.connectionId)) throw new Error(`未注册组合依赖连接：${step.connectionId ?? '未选择'}`)
  }
  return { ok: true, mode: 'dry', input: validated, graph: await compositionStructure(config, undefined, registry.extension), upstreamRequests: 0,
    checks: ['输入有效', 'LangGraph 图已编译', '依赖连接已登记'],
    unverified: ['上游规格及工具可用性', '实际参数映射与工具执行结果'] }
}

function totalSignal(signal?: AbortSignal) {
  const timeout = AbortSignal.timeout(20_000)
  return signal ? AbortSignal.any([signal, timeout]) : timeout
}

function assertReadonlyOperation(source: Awaited<ReturnType<typeof loadOpenApi>>, operationId: string) {
  const operation = source.operations.get(operationId)
  if (!operation) throw new Error(`组合依赖操作不存在：${operationId}`)
  if (operation.method !== 'get') throw new Error(`只读组合拒绝非 GET 操作：${operationId}`)
}

function outputError(result: Record<string, any>, config: CompositionConfig, extension?: CompositionExtension) {
  const binding = compositionBinding(config, extension)
  if (!binding) return
  try { validateCompositionValue(binding.contract, 'output', result) }
  catch (error) {
    return { code: 'composition_output_invalid', message: error instanceof Error ? error.message : '组合输出无效' }
  }
}

type CompositionVersion = Awaited<ReturnType<typeof compositionVersion>>
type Workflow = NonNullable<ReturnType<typeof compositionWorkflow>>
type WorkflowRunContext = NonNullable<CompositionExecutionContext['workflowContext']>

type Invocation = {
  registry: McpRegistry
  assetRoot: string
  config: CompositionConfig
  catalog: Catalog
  validated: Record<string, any>
  version: CompositionVersion
  authorization: unknown
  evidence: ReturnType<typeof graphEvidence>
}

function executionId() {
  const context = currentBusinessContext()
  return context?.scope.sessionId && context.invocationId
    ? `call-${compositionExecutionDigest([context.scope.sessionId, context.invocationId])}`
    : `graph-${randomUUID()}`
}

function graphEvidence(execution: CompositionExecutionContext | undefined, version: CompositionVersion) {
  const attempts: ModelAttempt[] = []
  const inheritedRecorder = execution?.recordAttempt
  const runContext: CompositionExecutionContext = {
    execution_id: execution?.execution_id ?? executionId(),
    role: execution?.role ?? 'target',
    ...(execution ?? {}),
    recordAttempt: async attempt => {
      attempts.push(structuredClone(attempt))
      await inheritedRecorder?.(attempt)
    },
  }
  function graphExecution(complete = true): GraphExecution {
    const { recordAttempt: _record, onRun: _onRun, role: _role, model_invocation: _invocation, workflowContext: _workflow, ...identity } = runContext
    return { ...identity, source_digest: version.sourceDigest, build_digest: version.implementationDigest,
      model_attempts: attempts, complete, ...(!complete ? { unknown_reasons: ['graph-model-attempts-unobserved'] } : {}) }
  }
  return { attempts, runContext, graphExecution }
}

function freezeWorkflow(invocation: Invocation) {
  const { assetRoot, config, registry, catalog } = invocation
  const required = new Set<string>(), visited = new Set<string>()
  const visit = (value: CompositionConfig) => {
    for (const step of lfxDependencies(assetRoot, value, compositionWorkflow(value, registry.extension)?.native?.bundle)) {
      const key = `${step.compositionId}:${step.versionId}`
      if (visited.has(key)) continue
      visited.add(key)
      required.add(step.compositionId)
      visit(versionConfig(catalog, step.compositionId, step.versionId))
    }
  }
  visit(config)
  const current = (entry: Catalog['compositions'][number]) => [entry.draft, entry.published, ...(entry.versions ?? []).map(item => item.config)]
    .some(item => item && compositionVersionId(item) === compositionVersionId(config))
  const frozenCatalog = structuredClone({ ...catalog, compositions: catalog.compositions.filter(entry => required.has(entry.id) || current(entry)) })
  const frozenConfig = structuredClone(config)
  const frozenRegistry = {
    ...registry,
    extension: { ...registry.extension, workflows: { ...registry.extension?.workflows },
      ...(registry.extension?.frozenWorkflows ? { frozenWorkflows: new Map(registry.extension.frozenWorkflows) } : {}) },
    openapi: new Map(registry.openapi),
    mcp: new Map(registry.mcp),
  }
  const compositionId = catalog.compositions.find(current)?.id ?? config.workflow!
  return { frozenCatalog, frozenConfig, frozenRegistry, compositionId }
}

function bindWorkflowAuthority(invocation: Invocation, workflowContext: LfxWorkflowContext, runs: ReturnType<typeof workflowRuns>,
  compositionId: string, authority: ReturnType<typeof currentBusinessContext>, owner: string | undefined) {
  const { registry, assetRoot, authorization, validated } = invocation
  if (!owner || !authorization) return
  workflowContext.sessionScoped = true
  workflowContext.callerModel = authority?.callerModel
  if (authority?.scope.runtimeGeneration) {
    workflowContext.callerBinding = compositionExecutionDigest([owner, authority.subject.identitySource,
      authority.scope.runtimeGeneration, authority.sourceDigest])
    const approval = authority.nativeApproval
    if (approval && approval.toolName === invocation.config.toolName
      && approval.inputDigest === businessRpcDigest({ method: 'tools/call', params: validated })) {
      workflowContext.nativeApprovalAt = approval.time
    }
  }
  if (typeof validated.run_id === 'string') {
    workflowContext.inputArtifact = (source, artifact, sourceRunId = validated.run_id) => {
      if (typeof sourceRunId !== 'string') throw new Error('缺少原运行标识')
      registry.access!.assertRunRead(authorization, sourceRunId)
      return runs.inputArtifact(sourceRunId, source, artifact, owner)
    }
  }
  workflowContext.once = async (key, call) => {
    const digest = compositionExecutionDigest([compositionId, key])
    const store = createCompositionExecutionStore({ workspaceId: workspaceIdentity(assetRoot).id,
      directory: mcpLocalPath(assetRoot, 'executions'), scratchRoot: assetRoot })
    const receipt = await store.execute(`effect-${digest}`, {
      composition_id: compositionId, version: 'once', revision: 'once', input_sha256: digest,
      config_sha256: digest, implementation_sha256: digest,
    }, async onRun => {
      await onRun(workflowContext.runId)
      return call()
    })
    const runId = receipt.run_ids[0]
    if (runId && runId !== workflowContext.runId && runs.read(runId)?.owner !== owner) return { state: receipt.state }
    return { state: receipt.state, runId, result: receipt.result }
  }
}

async function admitWorkflow(invocation: Invocation, workflow: Workflow, signal: AbortSignal | undefined,
  execution: CompositionExecutionContext | undefined) {
  const { registry, assetRoot, config, catalog, validated, version, authorization, evidence } = invocation
  const { runContext, graphExecution } = evidence
  const { frozenCatalog, frozenConfig, frozenRegistry, compositionId } = freezeWorkflow(invocation)
  const runs = workflowRuns(registry.runRoot ?? assetRoot, background)
  const authority = currentBusinessContext()
  const owner = authority?.scope.sessionId && authority.scope.instanceId && compositionExecutionDigest([
    authority.scope.workspaceId, authority.scope.agentId, authority.scope.instanceId, authority.scope.sessionId, authority.subject.id,
  ])
  const preparationAuthority = owner && authorization ? { sessionScoped: true as const, callerModel: authority?.callerModel } : {}
  const accepted = await runs.start({ config: frozenConfig, input: validated, catalog: frozenCatalog, version, executionId: runContext.execution_id, compositionId, owner, groupId: compositionGroup.getStore() }, workflow,
    workflowContext => {
      bindWorkflowAuthority(invocation, workflowContext, runs, compositionId, authority, owner)
      return executeComposition(frozenRegistry, assetRoot, frozenConfig, validated, undefined, frozenCatalog, true, { ...runContext, workflowContext }, version)
    },
    async preparation => {
      await dryRunComposition(registry, config, validated, catalog)
      return workflow.prepare?.(validated, config, signal ? AbortSignal.any([signal, AbortSignal.timeout(120_000)]) : AbortSignal.timeout(120_000),
        { ...preparation, ...preparationAuthority })
    })
  if (authorization) registry.access!.bindRun(authorization, accepted.run_id)
  await execution?.onRun?.(accepted.run_id)
  if (workflow.responseMode === 'complete') return {
    ok: accepted.status === 'completed', version: accepted.version,
    result: accepted.result ?? accepted, receipts: [], graph_execution: graphExecution(),
    ...(accepted.error ? { error: { code: accepted.error.code ?? 'workflow_failed', message: typeof accepted.error === 'string' ? accepted.error : accepted.error.message } } : {}),
  }
  return { ok: true, version: accepted.version, result: accepted, receipts: [], graph_execution: graphExecution() }
}

function bindFixedChildWorkflow(invocation: Invocation, workflowContext: WorkflowRunContext) {
  const { registry, assetRoot, config, catalog, evidence: { runContext } } = invocation
  workflowContext.composition = async (selection, childInput, signal = workflowContext.signal) => {
    const childSignal = AbortSignal.any([workflowContext.signal, signal])
    childSignal.throwIfAborted()
    if (!(config.options?.fixedDependencies ?? []).some((item: any) => item.compositionId === selection.compositionId && item.versionId === selection.versionId)) throw new Error('未声明的固定子组合依赖')
    const child = versionConfig(catalog, selection.compositionId, selection.versionId)
    const childWorkflow = compositionWorkflow(child, registry.extension)
    if (!childWorkflow) throw new Error('固定子组合实现未装载')
    const validatedChild = compositionInput(childInput, child, registry.extension)
    const shared = await childWorkflow.prepare?.(validatedChild, child, childSignal, workflowContext)
    const childContext = { ...workflowContext, nodeId: workflowContext.nodeId + '/availability', shared, signal: childSignal }
    const response = await executeComposition(registry, assetRoot, child, validatedChild, childSignal, catalog, true, { ...runContext, workflowContext: childContext })
    return response.result
  }
}

async function executeWorkflowNodes(invocation: Invocation, workflow: Workflow, workflowContext: WorkflowRunContext) {
  const { registry, assetRoot, config, catalog, validated, version, evidence: { runContext } } = invocation
  if (config.kind === 'workflow') {
    if (!workflow.execute) throw new Error('工作流没有执行实现')
    return workflow.execute(validated, config, workflowContext)
  }
  validateNested(config, catalog, registry.extension)
  if (!workflow.aggregate) throw new Error('父工作流没有汇总实现')
  const state = await nestedWorkflowGraph(config, catalog, async (child, args, step) => {
    const nodeId = `${workflowContext.nodeId}/${step.id}`
    const value = await executeComposition(registry, assetRoot, child, args, workflowContext.signal, catalog, true,
      { ...runContext, workflowContext: { ...workflowContext, nodeId } }, { ...version, ...compositionImplementation(child, registry.extension, catalog, registry) })
    return value.result
  }, (values, input) => workflow.aggregate!(values, input, workflowContext), workflowContext).invoke({ input: validated, values: {} }, { signal: workflowContext.signal })
  return state.result
}

async function executeWorkflow(invocation: Invocation, workflow: Workflow, workflowContext: WorkflowRunContext) {
  const { registry, config, validated, version, evidence: { graphExecution } } = invocation
  bindFixedChildWorkflow(invocation, workflowContext)
  workflowContext.signal.throwIfAborted()
  workflowContext.progress({ status: 'running', title: config.title, version_id: version.versionId, input_digest: compositionExecutionDigest(validated), implementation_digest: version.implementationDigest })
  try {
    const result = await executeWorkflowNodes(invocation, workflow, workflowContext)
    const invalid = outputError(result, config, registry.extension)
    if (invalid) {
      workflowContext.progress({ status: 'failed', error: invalid.message, result })
      return { ok: false, result: { ...result, run_id: workflowContext.runId }, version, receipts: [], graph_execution: graphExecution(), error: invalid }
    }
    workflowContext.progress({ status: 'completed', result })
    return { ok: true, result: { ...result, run_id: workflowContext.runId }, version, receipts: [], graph_execution: graphExecution() }
  } catch (error) {
    workflowContext.progress({ status: 'failed', error: error instanceof Error ? error.message : '工作流失败' })
    throw error
  }
}

function threatStageError(result: typeof ThreatStageState.State['result']) {
  return {
    code: result.status === 'claim_failed' ? 'claim_failed' : 'threat_stage_failed',
    message: result.status === 'claim_failed' ? 'SOC 事件认领失败' : result.phase_status === 'unknown' ? '威胁分析阶段状态尚未确认' : '威胁分析阶段执行失败',
  }
}

async function executeThreatStage(invocation: Invocation, threat: ThreatRuntime, runSignal: AbortSignal, nested: boolean) {
  const { registry, config, validated, version, authorization, evidence: { attempts, runContext, graphExecution } } = invocation
  const cleanup = nested && (config.stage === 'writeback' || config.stage === 'report')
  let state: typeof ThreatStageState.State
  try {
    state = await threatStageGraph(config, args => threat.execute(config.stage!, config.bindings!, args, cleanup ? AbortSignal.timeout(120_000) : runSignal, runContext), registry.extension).invoke({ input: validated })
  } catch (error) {
    if (nested || !attempts.length) throw error
    return { ok: false, version, receipts: [], graph_execution: graphExecution(),
      error: { code: runSignal.aborted ? 'aborted' : 'threat_stage_failed', message: '业务阶段执行失败，请核对原始模型与阶段记录' } }
  }
  const ok = ['completed', 'skipped'].includes(state.result.phase_status) && state.result.status !== 'claim_failed'
  if (authorization && typeof state.result.run_id === 'string') registry.access!.bindRun(authorization, state.result.run_id)
  const complete = state.result.replayed === true || config.stage !== 'infer' || state.result.llm_invoked === false || attempts.length > 0
  const error = ok ? outputError(state.result, config, registry.extension) : threatStageError(state.result)
  return { ok: !error, version, receipts: [], result: state.result, graph_execution: graphExecution(complete), ...(error ? { error } : {}) }
}

async function executeNestedComposition(invocation: Invocation, runSignal: AbortSignal) {
  const { registry, assetRoot, config, catalog, validated, version, evidence: { runContext, graphExecution } } = invocation
  runSignal.throwIfAborted()
  const result = await executeNested(config, catalog, validated,
    (child, args) => executeComposition(registry, assetRoot, child, args, runSignal, catalog, true, runContext), registry.extension)
  const invalid = result.ok && outputError(result.result, config, registry.extension)
  return { ...result, ...(invalid ? { ok: false, error: invalid } : {}), version, graph_execution: graphExecution(result.graph_complete !== false) }
}

async function executeBuiltinRead(invocation: Invocation, signal?: AbortSignal, readProof?: CompositionReadProof) {
  const { registry, config, validated, version, evidence: { graphExecution } } = invocation
  const runSignal = totalSignal(signal)
  const sources = new Map<string, any>()
  const steps = compositionSteps(config, registry.extension)
  const machine = currentSdkSignedRead()?.dispatch
  if (readProof && readProof.leaves.length !== steps.length) throw new Error('逐叶只读证明没有覆盖全部步骤')
  for (const [index, step] of steps.entries()) {
    const connection = registry.openapi.get(step.connectionId ?? '')
    if (!connection) throw new Error(`未注册组合依赖连接：${step.connectionId ?? '未选择'}`)
    if (!sources.has(connection.id)) sources.set(connection.id, registry.native
      ? await registry.native.load(connection, runSignal, !!readProof) : await loadOpenApi(connection, runSignal))
    const source = sources.get(connection.id)
    assertReadonlyOperation(source, step.operationId)
    if (readProof) assertProvenReadLeaf(readProof.leaves[index], source, step.operationId)
    statusFor(registry, connection.id).specLoaded = true
  }

  const call: NonNullable<McpRegistry['native']>['call'] = registry.native?.call
    ?? ((source, operationId, args, signal) => callOpenApiOperation(source, operationId, args, signal, registry.control))
  const result = await compositionGraph(config, async (step, args) => {
    const source = sources.get(step.connectionId!)
    const leaf = readProof?.leaves.find(leaf => leaf.operationId === step.operationId && leaf.serverId === step.connectionId)
    if (readProof) assertProvenReadLeaf(leaf, source, step.operationId, args)
    const authorize = machine && readProof ? authorizeSdkReadLeaf(readProof, leaf, source, step.operationId, args, runSignal, machine) : undefined
    const value = await call(source, step.operationId, args, runSignal, authorize)
    statusFor(registry, step.connectionId!).toolCallSucceeded = config.flow ? registry.extension!.flow!.succeeded(value) : value.ok
    return value
  }, registry.extension)
    .invoke({ input: validated as { asset: string; limit: number }, alerts: [], receipts: [], trace: [] }, { signal: runSignal })
  const value = { asset: result.asset, alerts: result.alerts, trace: result.trace, ...(result.alertSummary ? { alertSummary: result.alertSummary } : {}) }
  const error = result.error ?? outputError(value, config, registry.extension)
  return {
    ok: !error,
    version,
    graph_execution: graphExecution(),
    receipts: result.receipts,
    result: value,
    ...(error ? { error } : {}),
  }
}

function authorizeCompositionInvocation(registry: McpRegistry, config: CompositionConfig, input: Record<string, any>,
  checkedVersion: CompositionVersion | undefined, readProof: CompositionReadProof | undefined) {
  if (readProof && (!builtinReadComposition(config) || readProof.versionId !== compositionVersionId(config)
    || readProof.implementationDigest !== checkedVersion?.implementationDigest)) throw new Error('逐叶只读证明与实际组合版本不符')
  const machine = currentSdkSignedRead()
  if (machine) {
    if (!machine.dispatch || !readProof || !registry.native) throw new Error('SDK 只读组合缺少逐叶证明或受控执行入口')
    return
  }
  const authorization = registry.access?.context()
  if (authorization && typeof input.run_id === 'string') registry.access!.assertRunRead(authorization, input.run_id)
  if (authorization && typeof input.resume_run_id === 'string') registry.access!.assertRunRead(authorization, input.resume_run_id)
  return authorization
}

export async function executeComposition(registry: McpRegistry, assetRoot: string, config: CompositionConfig, input: Record<string, any>, signal?: AbortSignal, catalog?: Catalog, nested = false, execution?: CompositionExecutionContext, checkedVersion?: CompositionVersion, readProof?: CompositionReadProof): Promise<any> {
  const authorization = authorizeCompositionInvocation(registry, config, input, checkedVersion, readProof)
  const resolvedCatalog = catalog ?? readCompositions(workspaceConfigPath(assetRoot, 'mcp-compositions.json')).catalog
  if (!compositionBinding(config, registry.extension)) {
    const published = !!config.flowDigest || !!findCompositionVersion(resolvedCatalog, config)
    const resolved = await resolveComposition(assetRoot, config, resolvedCatalog, registry.extension, { published })
    config = resolved.config
    registry = { ...registry, extension: resolved.extension }
  }
  const runtime = compositionRuntime(config, registry.extension)
  if (runtime) registry = { ...registry, extension: { ...runtime, resolveComposition: registry.extension?.resolveComposition } }
  const version = checkedVersion ?? await compositionVersion(assetRoot, config, registry.extension, resolvedCatalog, registry)
  const evidence = graphEvidence(execution, version)
  const validated = compositionInput(input, config, registry.extension)
  const invocation = { registry, assetRoot, config, catalog: resolvedCatalog, version, authorization, evidence, validated }
  if (config.workflow) {
    const workflow = compositionWorkflow(config, registry.extension)
    if (!workflow) throw new Error(`工作流尚未装载：${config.workflow}`)
    const context = evidence.runContext.workflowContext
    return context ? executeWorkflow(invocation, workflow, context) : admitWorkflow(invocation, workflow, signal, execution)
  }
  if (!config.kind) return executeBuiltinRead(invocation, signal, readProof)
  const runSignal = nested && signal ? signal : signal ? AbortSignal.any([signal, AbortSignal.timeout(36 * 60_000)]) : AbortSignal.timeout(36 * 60_000)
  if (config.kind !== 'threat-stage') return executeNestedComposition(invocation, runSignal)
  const threat = runtime?.threat ?? registry.threat
  if (!threat) throw new Error('威胁分析运行器尚未装载')
  return executeThreatStage(invocation, threat, runSignal, nested)
}
