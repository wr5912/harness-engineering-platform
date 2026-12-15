import type { IncomingMessage, ServerResponse } from 'node:http'
import type { Context } from '@deepseek-ai/cordis'
import type { ConnectionRpcHandler, ConnectionRpcResult } from '@deepseek-ai/dsh-client-connection'
import { readFile } from 'node:fs/promises'
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { compositionCodeSource } from './source.ts'
import { compositionInputSchema, compositionReadonly, compositionQueries } from './definition.ts'
import { compositionReferences, compositionConfig, compositionVersionId, createCompositionReader, publishCompositionVersion, publishedCompositionService, readCompositions, selectedComposition, versionConfig, writeCompositions, type Catalog, type CompositionConfig, type CompositionEntry } from './compositions.ts'
import { createCatalogPager, entrySummary } from './catalog-page.ts'
import { instanceStateRoot, programRoot, workspaceConfigPath, workspaceIdentity, workspaceOwnsInstance } from '../workspace.ts'
import { readInstanceRegistration } from '../../../store/registration.mts'
import { compositionExecutionDigest, createCompositionExecutionStore } from './execution-receipts.ts'
import type { CompositionExecutionContext } from './extension.ts'
import { createRegistry, compositionInput, executeComposition, dryRunComposition, compositionStructure, compositionVersion, compositionImplementationDigest, compositionContractCatalogs, compositionContractDrift, saveRegistry, type McpRegistry } from './executor.ts'
import { callOpenApiOperation, limitedText, loadOpenApi, normalizeConnection, publicConnection, validateSpecUrl, type CredentialRef } from './openapi.ts'
import { managedDispatch, managementDispatch, type ManagedDispatch } from './control.ts'
import { currentBusinessContext, getBusinessControl, hasSignedRuntimeSession } from '../business-control/core.ts'
import { createBusinessControlHandler } from '../business-control/management.ts'
import { pageWorkflowArtifact, workflowRuns } from './workflow-runs.ts'
import { lfxDependencies } from './lfx-assets.ts'
import { boundDrafts, inspectDraftBinding, saveDraftBinding } from './draft-bindings.ts'
import { serverFetch } from './http.ts'
import { persistCompositionCandidate, resolveComposition } from './composition-version.ts'

const SERVER_INFO = { name: 'harness-platform-mcp-composition', version: '0.1.0' }
const PROTOCOL_VERSION = '2025-06-18'
const CONTRACT_META_KEY = 'io.harness-platform/composition-contract'
const COMPOSITION_REPLY_SCHEMA = { type: 'object', properties: {
  ok: { type: 'boolean' }, version: { type: 'object' }, result: {}, error: { type: 'object' },
}, required: ['ok'] }
const digestPattern = /^[0-9a-f]{64}$/

function failure(code: string, message: string, details = {}): ConnectionRpcResult<never> {
  return { ok: false, error: { code, message, details } }
}

function success<T>(value: T): ConnectionRpcResult<T> {
  return { ok: true, value }
}

async function resolveInRegistry(registry: McpRegistry, root: string, config: CompositionConfig, catalog: Catalog,
  options?: Parameters<typeof resolveComposition>[4]) {
  const snapshot = { ...registry, openapi: new Map(registry.openapi), mcp: new Map(registry.mcp) }
  const extension = registry.extension ?? (registry.threat ? { threat: registry.threat } : undefined)
  const resolved = await resolveComposition(root, config, catalog, extension, options)
  return { ...resolved, registry: { ...snapshot, extension: resolved.extension } }
}

type ResolvedView = Awaited<ReturnType<typeof resolveInRegistry>>

async function resolvedVersion(root: string, resolved: ResolvedView, catalog: Catalog) {
  return { ...await compositionVersion(root, resolved.config, resolved.extension, catalog, resolved.registry), contractDigest: resolved.contractDigest }
}

function candidateDigest(resolved: ResolvedView) {
  const { config, sourceDigest, contractDigest } = resolved
  return config.flowDigest ?? compositionExecutionDigest({ config, sourceDigest, contractDigest })
}

function versionDefinition(resolved: ResolvedView, catalog: Catalog, compositionId: string,
  contractCatalogs: Awaited<ReturnType<typeof compositionContractCatalogs>>, versionId = compositionVersionId(resolved.config)) {
  const { contract, contractDigest, config, registry } = resolved
  return { inputSchema: contract.inputSchema, outputSchema: contract.outputSchema, responseMode: contract.responseMode,
    binding: { compositionId, versionId, contractDigest,
      expectedImplementationDigest: compositionImplementationDigest(config, registry.extension, catalog, registry, contractCatalogs) } }
}

type VersionResolution = { resolved?: ResolvedView; definition: Partial<ReturnType<typeof versionDefinition>> & { bindingError?: string } }

async function loadedDrafts(registry: McpRegistry, root: string, catalog: Catalog,
  contractCatalogs: Awaited<ReturnType<typeof compositionContractCatalogs>>) {
  const drafts = inspectDraftBinding(root)
  const results = await Promise.all(drafts.compositions.map(async item => {
    try {
      if (!catalog.compositions.find(entry => entry.id === item.id)?.draft) return
      const resolved = await resolveInRegistry(registry, root, item.config, catalog)
      const definition = versionDefinition(resolved, catalog, item.id, contractCatalogs)
      if (definition.binding.expectedImplementationDigest === item.implementationDigest) return { ...item, definition }
    } catch { /* 不可用的联调包与公开工具隔离。 */ }
  }))
  const compositions = results.filter(item => item !== undefined)
  return { compositions, error: compositions.length === drafts.compositions.length ? drafts.error : '有固定联调草稿未装载，请重新绑定' }
}

async function listState(registry: McpRegistry, assetRoot: string, compositionsFile: string) {
  const { catalog, revision } = readCompositions(compositionsFile)
  const [contracts, contractCatalogs] = await Promise.all([
    registry.contracts?.status([...registry.openapi.keys(), ...registry.mcp.keys()]).catch(() => undefined),
    compositionContractCatalogs(registry).catch(() => undefined),
  ])
  const drafts = await loadedDrafts(registry, assetRoot, catalog, contractCatalogs)
  const resolveVersion = async (config: CompositionConfig, compositionId: string, versionId?: string, draft = false): Promise<VersionResolution> => {
    try {
      const resolved = await resolveInRegistry(registry, assetRoot, config, catalog, { candidate: draft, published: !draft })
      return { resolved, definition: versionDefinition(resolved, catalog, compositionId, contractCatalogs, versionId) }
    } catch (error) {
      return { definition: { bindingError: error instanceof Error ? error.message : String(error) } }
    }
  }
  const compositions = await Promise.all(catalog.compositions.map(async entry => {
    const versions = new Map((entry.versions ?? []).map(version => [version.versionId, resolveVersion(version.config, entry.id, version.versionId)]))
    const published = entry.published && await (versions.get(entry.publishedVersionId!) ?? resolveVersion(entry.published, entry.id, entry.publishedVersionId))
    const draft = entry.draft && await resolveVersion(entry.draft, entry.id, undefined, true)
    const graph = async (view: typeof published) => view && (view.resolved
      ? compositionStructure(view.resolved.config, catalog, view.resolved.extension, true)
      : { nodes: [], edges: [], unavailable: view.definition.bindingError })
    return { ...entry, ...published?.definition, draftInputSchema: draft?.definition.inputSchema,
      ...(draft?.definition.bindingError ? { draftBindingError: draft.definition.bindingError } : {}),
      ...(draft?.resolved && contracts ? { reviewTools: await compositionContractDrift(draft.resolved.registry, draft.resolved.config, catalog, contracts).catch(() => []) } : {}),
      versions: entry.versions && await Promise.all(entry.versions.map(async version => ({ ...version, ...(await versions.get(version.versionId))?.definition }))),
      graphs: { draft: await graph(draft), published: await graph(published) },
    }
  }))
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
    publishedService: publishedCompositionService(catalog, { ...catalog, compositions: compositions.filter(entry => entry.published && entry.binding) }),
    extension: registry.extension?.id ? { id: registry.extension.id, flow: Boolean(registry.extension.flow), stages: Boolean(registry.extension.threat), workflows: Object.entries(registry.extension.workflows ?? {}).map(([id, workflow]) => ({ id, inputSchema: workflow.inputSchema })) } : null,
    revision,
    implementation: await compositionVersion(assetRoot, undefined, registry.extension),
  }
}

async function publicationState(registry: McpRegistry, root: string, file: string) {
  try { return await listState(registry, root, file) }
  catch (error) { return { catalogRefreshError: error instanceof Error ? error.message : String(error) } }
}

function executionContext(value: any): CompositionExecutionContext | undefined {
  if (value === undefined) return undefined
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('图执行关联信息无效')
  const allowed = ['execution_id', 'parent_run_id', 'case_id', 'session_id', 'tool_call_id']
  if (Object.keys(value).some(key => !allowed.includes(key)) || Object.values(value).some(item => typeof item !== 'string' || !/^[A-Za-z0-9_.:-]{1,160}$/.test(item))) throw new Error('图执行关联信息无效')
  return { ...value, execution_id: value.execution_id ?? `graph-${randomUUID()}`, role: 'target' }
}

function totalSignal(signal?: AbortSignal) {
  const timeout = AbortSignal.timeout(20_000)
  return signal ? AbortSignal.any([signal, timeout]) : timeout
}

function statusOf(registry: McpRegistry, id: string) {
  const status = registry.status.get(id) ?? { registered: true, specLoaded: 'unknown' as const, toolCallSucceeded: 'unknown' as const }
  registry.status.set(id, status)
  return status
}

function normalizeMcpConnection(value: unknown) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('MCP 连接配置无效')
  const input = value as Record<string, any>
  const id = String(input.id ?? '')
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(id)) throw new Error('连接 ID 无效')
  let credentialRef: CredentialRef | undefined
  if (input.credentialRef !== undefined) {
    if (!input.credentialRef || input.credentialRef.kind !== 'file' || typeof input.credentialRef.path !== 'string') throw new Error('凭据只能使用专用文件引用')
    credentialRef = { kind: 'file', path: input.credentialRef.path }
  }
  return {
    id,
    name: typeof input.name === 'string' && input.name ? input.name.slice(0, 80) : undefined,
    endpointUrl: validateSpecUrl(String(input.endpointUrl ?? input.url ?? '')),
    credentialRef,
    authHeader: typeof input.authHeader === 'string' ? input.authHeader : undefined,
  }
}

async function mcpAuthHeaders(connection: any) {
  const headers = new Headers({ 'content-type': 'application/json', accept: 'application/json,text/event-stream' })
  if (connection.credentialRef) {
    const value = (await readFile(connection.credentialRef.path, 'utf8')).trim()
    if (value) {
      const header = connection.authHeader ?? 'Authorization'
      headers.set(header, header.toLowerCase() === 'authorization' && !value.startsWith('Bearer ') ? `Bearer ${value}` : value)
    }
  }
  return headers
}

async function mcpSecret(connection: any) {
  return connection.credentialRef ? (await readFile(connection.credentialRef.path, 'utf8')).trim() : undefined
}

function redactLiteral(text: string, secret?: string) {
  return secret ? text.replaceAll(secret, '[redacted]') : text
}

function redactValue(value: any, secret?: string): any {
  if (typeof value === 'string') return redactLiteral(value, secret)
  if (Array.isArray(value)) return value.map(item => redactValue(item, secret))
  if (!value || typeof value !== 'object') return value
  return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, redactValue(item, secret)]))
}

function parseSseJsonRpc(text: string, id: unknown, secret?: string) {
  let sawData = false
  for (const event of text.split(/\r?\n\r?\n/)) {
    const data = event.split(/\r?\n/).filter(line => line.startsWith('data:')).map(line => line.slice(5).trim()).join('\n')
    if (!data || data === '[DONE]') continue
    sawData = true
    let body: any
    try { body = JSON.parse(redactLiteral(data, secret)) } catch { throw new Error('MCP SSE 响应无法解析，当前仅支持有限 JSON-RPC data 事件') }
    if (body?.id === id) return body
  }
  throw new Error(sawData ? 'MCP SSE 未返回匹配请求 id 的 JSON-RPC 结果' : 'MCP SSE 响应为空')
}

async function mcpJsonRpc(connection: any, message: any, session?: { id?: string; protocolVersion?: string }, signal?: AbortSignal, control?: ManagedDispatch) {
  const headers = await mcpAuthHeaders(connection)
  for (const [name, value] of Object.entries(control?.requestHeaders?.(connection.endpointUrl) ?? {})) headers.set(name, value)
  if (session?.id) headers.set('Mcp-Session-Id', session.id)
  if (session?.protocolVersion) headers.set('MCP-Protocol-Version', session.protocolVersion)
  const dispatch = (controlledSignal?: AbortSignal) => serverFetch(connection.endpointUrl, { method: 'POST', headers, body: JSON.stringify(message), signal: controlledSignal ?? signal, redirect: 'error' })
  const response = control && message.method === 'tools/call'
    ? await control({ serverId: connection.id, operationId: message.params.name, kind: 'write',
      target: connection.endpointUrl, method: message.method, args: message.params.arguments }, dispatch, signal)
    : await dispatch()
  const secret = await mcpSecret(connection)
  if (!response.ok) throw new Error(`MCP 请求失败：HTTP ${response.status}`)
  const text = await limitedText(response, 512 * 1024)
  const contentType = response.headers.get('content-type') ?? ''
  let body: any
  if (contentType.includes('text/event-stream')) body = parseSseJsonRpc(text, message.id, secret)
  else {
    try { body = JSON.parse(redactLiteral(text, secret)) } catch { throw new Error('MCP 响应不是 JSON') }
  }
  if (body.error) throw new Error(String(redactValue(body.error.message ?? 'MCP 返回错误', secret)))
  if (message.method === 'initialize') {
    session ??= {}
    session.id = response.headers.get('Mcp-Session-Id') ?? session.id
    session.protocolVersion = typeof body.result?.protocolVersion === 'string' ? body.result.protocolVersion : PROTOCOL_VERSION
  }
  return redactValue(body.result, secret)
}

async function listMcpTools(connection: any, signal?: AbortSignal) {
  const session = {}
  const runSignal = totalSignal(signal)
  await mcpJsonRpc(connection, { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: PROTOCOL_VERSION, capabilities: {}, clientInfo: { name: 'harness-platform', version: '0.1.0' } } }, session, runSignal)
  const headers = await mcpAuthHeaders(connection)
  if ((session as any).id) headers.set('Mcp-Session-Id', (session as any).id)
  if ((session as any).protocolVersion) headers.set('MCP-Protocol-Version', (session as any).protocolVersion)
  const notified = await serverFetch(connection.endpointUrl, { method: 'POST', headers, body: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized', params: {} }), signal: runSignal })
  if (!notified.ok) throw new Error(`MCP initialized 通知失败：HTTP ${notified.status}`)
  await notified.body?.cancel()
  return await mcpJsonRpc(connection, { jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} }, session, runSignal)
}

async function callMcpTool(connection: any, name: string, args: any, signal?: AbortSignal, control?: ManagedDispatch) {
  const session = {}
  const runSignal = totalSignal(signal)
  await mcpJsonRpc(connection, { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: PROTOCOL_VERSION, capabilities: {}, clientInfo: { name: 'harness-platform', version: '0.1.0' } } }, session, runSignal)
  const headers = await mcpAuthHeaders(connection)
  if ((session as any).id) headers.set('Mcp-Session-Id', (session as any).id)
  if ((session as any).protocolVersion) headers.set('MCP-Protocol-Version', (session as any).protocolVersion)
  const notified = await serverFetch(connection.endpointUrl, { method: 'POST', headers, body: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized', params: {} }), signal: runSignal })
  if (!notified.ok) throw new Error(`MCP initialized 通知失败：HTTP ${notified.status}`)
  await notified.body?.cancel()
  await mcpJsonRpc(connection, { jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} }, session, runSignal)
  return await mcpJsonRpc(connection, { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name, arguments: args ?? {} } }, session, runSignal, control)
}

export function createMcpHandler(assetRoot: string, options: { stateFile?: string; compositionsFile?: string; servers?: () => any[]; native?: McpRegistry['native']; threat?: McpRegistry['threat']; extension?: McpRegistry['extension']; contracts?: McpRegistry['contracts'] } = {}): ConnectionRpcHandler {
  const registry = options.servers ? createRegistry() : createRegistry(assetRoot, options.stateFile)
  const compositionsFile = options.compositionsFile ?? workspaceConfigPath(assetRoot, 'mcp-compositions.json')
  const readCatalog = createCompositionReader(compositionsFile)
  const catalogPage = createCatalogPager()
  function connections() {
    if (options.servers) return options.servers().filter(server => server.enabled !== false).map(server => ({
      id: server.id, name: server.serverName || server.id, kind: server.specUrl ? 'openapi' : 'mcp-http',
    }))
    return [
      ...[...registry.openapi.values()].map(item => ({ id: item.id, kind: 'openapi', name: item.name })),
      ...[...registry.mcp.values()].map(item => ({ id: item.id, kind: 'mcp-http', name: item.name ?? item.id })),
    ]
  }
  function readConnection(id: string) {
    if (options.servers) {
      const server = options.servers().find(item => item.id === id && item.enabled !== false)
      if (!server) return undefined
      return {
        id, name: server.serverName || id, kind: server.specUrl ? 'openapi' : 'mcp-http',
        credential_configured: Boolean(server.apiKey || server.loginUsername && server.loginPassword || server.headers?.some((header: any) => header.value)),
        status: registry.status.get(id) ?? { registered: true, specLoaded: 'unknown', toolCallSucceeded: 'unknown' },
      }
    }
    const openapi = registry.openapi.get(id), mcp = registry.mcp.get(id)
    const connection = openapi ?? mcp
    if (!connection) return undefined
    return {
      id, name: connection.name ?? id, kind: openapi ? 'openapi' : 'mcp-http',
      credential_configured: Boolean(connection.credentialRef),
      status: registry.status.get(id) ?? { registered: true, specLoaded: openapi ? false : 'unknown', toolCallSucceeded: openapi ? false : 'unknown' },
    }
  }
  async function savedComposition(request: any, compositionId: string, saved: ReturnType<typeof writeCompositions>, entry?: CompositionEntry, dry?: Awaited<ReturnType<typeof dryRunComposition>>) {
    const { revision, cleanupError } = saved
    if (cleanupError) return failure('composition_cleanup_failed', cleanupError, { compositionId, revision, committed: true, registered: false })
    if (request.receipt !== 'compact') return success({ ...await listState(registry, assetRoot, compositionsFile), ...(dry ? { dry } : {}) })
    return success({ compositionId, revision, registered: Boolean(entry), hasDraft: Boolean(entry?.draft),
      published: Boolean(entry?.published), publishedVersionId: entry?.publishedVersionId,
      ...(dry ? { dry: { ok: dry.ok, upstreamRequests: dry.upstreamRequests, checks: dry.checks, unverified: dry.unverified } } : {}),
    })
  }
  registry.native = options.native
  registry.threat = options.threat
  registry.control = managedDispatch(assetRoot)
  registry.contracts = options.contracts
  registry.access = {
    context: currentBusinessContext,
    assertRunRead(context, runId) { const control = getBusinessControl(assetRoot); if (control.enabled()) control.assert(context as any, 'read', [{ kind: 'run', id: runId }]) },
    bindRun(context, runId) { const control = getBusinessControl(assetRoot); if (!control.isManagement(context as any)) control.bindResource(context as any, { kind: 'run', id: runId }) },
  }
  registry.extension = options.extension
  const controlHandler = createBusinessControlHandler(assetRoot)
  const executions = createCompositionExecutionStore(assetRoot)
  const handler: ConnectionRpcHandler = async (endpoint, payload, signal, peer) => {
    try {
      if (endpoint === 'exchangeWorkflow') {
        const context = currentBusinessContext()
        if (!hasSignedRuntimeSession() || !context?.scope.sessionId || !registry.extension?.exchangeWorkflow) {
          return failure('workflow_exchange_unavailable', '工作流需要已验证的业务会话')
        }
        return success(await registry.extension.exchangeWorkflow(payload, context, signal, async (selection, matches) => {
          const entry = readCompositions(compositionsFile).catalog.compositions.find(item => item.id === selection.compositionId)
          if (!entry?.publishedVersionId || !entry.published || !matches(entry.published)) {
            throw new Error('尚未发布所需的业务工作流版本')
          }
          const run = await handler('callPublishedComposition', { ...selection, versionId: entry.publishedVersionId }, signal, peer)
          if (!run.ok) throw new Error(run.error.message)
          return run.value
        }, runId => {
          registry.access!.assertRunRead(context, runId)
          const run = workflowRuns(assetRoot).inspect(runId)
          return run && { status: run.status, result: run.status === 'completed' ? run.result : undefined }
        }))
      }
      if (endpoint.startsWith('control/')) return controlHandler(endpoint.slice('control/'.length), payload, signal, peer)
      if (registry.extension) registry.threat = registry.extension.threat
      if (endpoint === 'connectionGet') {
        const connection = readConnection((payload as any)?.serverId)
        return connection ? success({ connection }) : failure('not_found', '连接未登记或未启用，请核对服务 ID')
      }
      if (endpoint === 'compositionRevision') return success({ revision: readCatalog().revision })
      if (endpoint === 'compositionGet') {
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
      if (endpoint === 'compositionDefinition') {
        const request = payload as any
        const { catalog, revision } = readCatalog()
        const config = request.versionId ? versionConfig(catalog, request.compositionId, request.versionId) : selectedComposition(catalog, request)
        return success({ compositionId: request.compositionId, revision, config })
      }
      if (endpoint === 'catalogPage') {
        return success(catalogPage((payload as any) ?? {}, ({ section, idPrefix, compositionId }) => {
          const matches = (id: string) => !idPrefix || id.startsWith(idPrefix)
          if (section === 'connections') return connections().filter(item => matches(item.id)).map(item => ({ ...item, name: [...item.name].slice(0, 120).join('') }))
          const { catalog, byId } = readCatalog()
          if (section === 'compositions') return catalog.compositions.filter(item => matches(item.id)).map(entrySummary)
          const entry = byId.get(compositionId!)
          if (!entry) throw new Error('未找到所选编排')
          return (entry.versions ?? []).filter(version => matches(version.versionId)).map(version => ({
            id: version.versionId, publishedAt: version.publishedAt, published: version.versionId === entry.publishedVersionId,
          }))
        }))
      }
      if (options.servers) {
        registry.openapi.clear()
        registry.mcp.clear()
        for (const server of options.servers().filter(item => item.enabled !== false)) {
          if (server.specUrl) registry.openapi.set(server.id, { id: server.id, name: server.serverName || server.id, specUrl: server.specUrl, insecureSkipVerify: server.insecureSkipVerify !== false })
          else registry.mcp.set(server.id, { id: server.id, endpointUrl: server.url })
        }
        if (['registerOpenApi', 'registerMcp', 'deleteConnection', 'refreshSpec', 'callTool'].includes(endpoint)) {
          return failure('use_mcp_manager', '请通过 MCP 配置管理页面操作服务器、工具与资源')
        }
      }
      if (endpoint === 'list') return success(await listState(registry, assetRoot, compositionsFile))
      if (endpoint === 'compositionTools') {
        const { catalog } = readCompositions(compositionsFile)
        const contractCatalogs = await compositionContractCatalogs(registry).catch(() => undefined)
        const drafts = await loadedDrafts(registry, assetRoot, catalog, contractCatalogs)
        const declared = catalog.compositions.filter(entry => entry.published && !drafts.compositions.some(item => item.config.toolName === entry.published!.toolName))
        const results = await Promise.allSettled(declared.map(async entry => {
          const config = entry.published!
          const resolved = await resolveInRegistry(registry, assetRoot, config, catalog, { published: true })
          return { config, definition: versionDefinition(resolved, catalog, entry.id, contractCatalogs, entry.publishedVersionId), draft: false }
        }))
        const unavailable = results.flatMap((item, index) => item.status === 'rejected' ? [{
          name: declared[index].published!.toolName, versionId: declared[index].publishedVersionId,
          reason: item.reason instanceof Error ? item.reason.message : String(item.reason),
        }] : [])
        const tools = [
          ...results.flatMap(item => item.status === 'fulfilled' ? [item.value] : []),
          ...drafts.compositions.map(item => ({ ...item, draft: true })),
        ].map(({ config, definition, draft }) => ({ name: config.toolName, description: config.description || config.title,
          inputSchema: definition.inputSchema, outputSchema: COMPOSITION_REPLY_SCHEMA,
          annotations: { readOnlyHint: compositionReadonly(config) },
          _meta: { harness: draft ? { ...definition.binding, draft: true } : definition.binding,
            [CONTRACT_META_KEY]: { digest: definition.binding.contractDigest, outputSchema: definition.outputSchema, responseMode: definition.responseMode } },
        }))
        return success({ tools: [...tools, ...compositionQueries.map(config => ({ name: config.toolName, description: config.description,
          inputSchema: config.inputSchema, annotations: { readOnlyHint: true },
        }))], ...(drafts.error || unavailable.length ? { _meta: { draftBindingError: drafts.error, unavailable } } : {}) })
      }
      if (endpoint === 'bindCompositionDrafts') {
        const context = currentBusinessContext()
        if (context && !getBusinessControl(assetRoot).isManagement(context)) return failure('forbidden', '草稿联调绑定由平台管理助手维护')
        const request = payload as any, { catalog, revision } = readCompositions(compositionsFile)
        if (request.revision !== revision) throw new Error('编排目录已变化，请重新读取')
        if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(request.instanceName)) throw new Error('请选择实际联调实例')
        const manifest = await readInstanceRegistration(programRoot(), assetRoot, request.instanceName)
        if (!manifest || !workspaceOwnsInstance(assetRoot, manifest) || !manifest.business_control?.source_digest) throw new Error('实例缺少已核对的工作区及来源')
        if (!Array.isArray(request.compositionIds) || new Set(request.compositionIds).size !== request.compositionIds.length) throw new Error('请选择不重复的草稿 ID；空数组解除绑定')
        const candidates: { resolved: ResolvedView; item: { id: string; config: CompositionConfig; implementationDigest: string } }[] = await Promise.all(request.compositionIds.map(async (id: string) => {
          const draft = catalog.compositions.find(item => item.id === id)?.draft
          if (!draft || draft.engine !== 'lfx') throw new Error(`未装载 LFX 草稿：${id}`)
          const resolved = await resolveInRegistry(registry, assetRoot, draft, catalog, { candidate: true })
          const actual = await resolvedVersion(assetRoot, resolved, catalog)
          return { resolved, item: { id, config: resolved.config, implementationDigest: actual.implementationDigest } }
        }))
        const compositions = candidates.map(candidate => candidate.item)
        if (new Set(compositions.map(item => item.config.toolName)).size !== compositions.length) throw new Error('联调草稿工具名称重复')
        if (catalog.compositions.some(item => item.published && compositions.some(draft => draft.config.toolName === item.published?.toolName))) throw new Error('联调草稿工具名称与已发布工具冲突')
        if (readCompositions(compositionsFile).revision !== revision) return failure('conflict', '编排目录已变化，请重新读取并绑定')
        for (const candidate of candidates) persistCompositionCandidate(assetRoot, candidate.resolved, catalog)
        const binding = { instanceId: request.instanceName, sourceDigest: manifest.business_control.source_digest, compositions }
        saveDraftBinding(assetRoot, binding)
        return success(request.receipt === 'compact'
          ? { instanceId: binding.instanceId, sourceDigest: binding.sourceDigest, boundCount: compositions.length }
          : binding)
      }
      if (endpoint === 'callBoundDraftComposition') {
        const request = payload as any, selected = boundDrafts(assetRoot).find(item => item.config.toolName === request.toolName)
        if (!selected) return failure('not_found', '该实例没有绑定此联调草稿')
        const { catalog } = readCompositions(compositionsFile)
        if (!catalog.compositions.find(item => item.id === selected.id)?.draft) return failure('not_found', '联调草稿已删除')
        const resolved = await resolveInRegistry(registry, assetRoot, selected.config, catalog)
        if (request.draft && (request.compositionId !== selected.id || request.versionId !== compositionVersionId(selected.config)
          || request.contractDigest !== resolved.contractDigest || request.expectedImplementationDigest !== selected.implementationDigest)) {
          return failure('conflict', '联调绑定已变化，请重新发现工具')
        }
        const actual = await resolvedVersion(assetRoot, resolved, catalog)
        if (actual.implementationDigest !== selected.implementationDigest) throw new Error('联调实现或连接已变化，请重新绑定草稿')
        return success(await executeComposition(resolved.registry, assetRoot, resolved.config, request.input ?? {}, signal, catalog, false, executionContext(request.execution), actual))
      }
      if (endpoint === 'compositionExecution') {
        const context = currentBusinessContext()
        if (context && !getBusinessControl(assetRoot).isManagement(context)) return failure('forbidden', '组合执行回执仅供平台管理页面核对')
        const receipt = executions.read((payload as any)?.execution_id)
        if (!receipt) return failure('not_found', '未找到原执行回执；尚不能确认原请求是否执行，请核对远端结果。')
        return success(receipt)
      }
      if (endpoint === 'compositionSource') return success(compositionCodeSource(assetRoot, readCatalog().catalog, payload))
      if (endpoint === 'compositionGraph') {
        const { catalog } = readCatalog(), request = payload as any
        const config = request.versionId ? versionConfig(catalog, request.compositionId, request.versionId) : selectedComposition(catalog, request)
        try {
          const resolved = await resolveInRegistry(registry, assetRoot, config, catalog, { published: Boolean(request.versionId || request.version === 'published'), candidate: request.version === 'draft' })
          return success(await compositionStructure(resolved.config, catalog, resolved.extension, true))
        } catch (error) { return success({ nodes: [], edges: [], unavailable: error instanceof Error ? error.message : String(error) }) }
      }
      if (endpoint === 'compositionRun' || endpoint === 'compositionArtifact' || endpoint === 'compositionDetails') {
        const request = payload as any
        if (typeof request?.run_id !== 'string') throw new Error('请选择运行 ID')
        const context = currentBusinessContext(), control = getBusinessControl(assetRoot)
        if (control.enabled()) {
          if (!context) throw new Error('缺少受信业务上下文')
          control.assert(context, 'read', [{ kind: 'run', id: request.run_id }])
        }
        const workflows = workflowRuns(assetRoot), run = workflows.inspect(request.run_id)
        if (!run && !registry.threat) throw new Error('运行不存在或对应运行器尚未装载')
        if (endpoint === 'compositionRun') return success(run ? workflows.summary(request.run_id) : await registry.threat!.inspect(request.run_id))
        if (endpoint === 'compositionDetails') return success(workflows.details(request.run_id, request.node_id, request.offset, request.limit))
        if (typeof request.artifactId !== 'string') throw new Error('请选择运行产物')
        const artifact = run ? await workflows.artifact(request.run_id, request.artifactId) : await registry.threat!.artifact(request.run_id, request.artifactId)
        if (context) {
          await control.inspect(context, 'report', artifact.body, signal)
          control.assert(context, 'read', [{ kind: 'run', id: request.run_id }])
        }
        if (request.offset === undefined && request.limit === undefined) return success(artifact)
        return success(pageWorkflowArtifact(artifact, request.offset, request.limit))
      }
      if (['saveCompositionDraft', 'publishComposition', 'rollbackComposition', 'withdrawComposition', 'deleteComposition', 'executeComposition', 'dryRunComposition', 'callPublishedComposition'].includes(endpoint)) {
        const indexed = ['callPublishedComposition', 'executeComposition', 'dryRunComposition'].includes(endpoint) ? readCatalog() : undefined
        const { catalog, revision } = indexed ?? readCompositions(compositionsFile)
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
        if (endpoint !== 'callPublishedComposition' && request.revision !== revision) throw new Error('编排目录已变化，请刷新后重试；当前草稿未覆盖')
        if (endpoint === 'withdrawComposition' || endpoint === 'deleteComposition') {
          if (typeof request.compositionId !== 'string' || !/^[a-z0-9-]{1,80}$/.test(request.compositionId)) throw new Error('编排 ID 无效')
          const entry = catalog.compositions.find(item => item.id === request.compositionId)
          if (endpoint === 'deleteComposition') {
            if (entry?.published) return failure('composition_published', '请先下架组合，再删除')
            const references = compositionReferences(catalog, request.compositionId, false, config => lfxDependencies(assetRoot, config))
            if (references.length) return failure('composition_referenced', '仍有组合引用，请先调整依赖', { references })
            const active = workflowRuns(assetRoot).active().map(id => workflowRuns(assetRoot).read(id))
            if (active.some(run => run.plan?.compositions.some((item: any) => item.id === request.compositionId)) || executions.active().some(receipt => receipt.binding.composition_id === request.compositionId)) return failure('composition_running', '仍有已接受运行使用该组合，完成后可删除')
            catalog.compositions = catalog.compositions.filter(item => item.id !== request.compositionId)
          } else {
            if (!entry) throw new Error('所选编排不存在')
            const references = compositionReferences(catalog, entry.id, true, config => lfxDependencies(assetRoot, config))
            if (references.length) return failure('composition_referenced', '仍有已发布组合引用，请先调整依赖或下架父组合', { references })
            entry.draft ??= entry.published ? compositionConfig(entry.published) : undefined; delete entry.published; delete entry.publishedVersionId
          }
          const saved = writeCompositions(compositionsFile, catalog, revision, endpoint === 'deleteComposition' ? request.compositionId : undefined)
          return await savedComposition(request, request.compositionId, saved, endpoint === 'withdrawComposition' ? entry : undefined)
        }
        if (endpoint === 'saveCompositionDraft') {
          const draft = compositionConfig(request.draft)
          if (draft.engine === 'lfx') delete draft.flowDigest
          const entry = request.compositionId ? catalog.compositions.find(item => item.id === request.compositionId) : undefined
          if (request.compositionId && !entry) throw new Error('所选编排不存在')
          let target = entry
          if (target) target.draft = draft
          else {
            const id = request.newId ?? `composition-${randomUUID()}`
            if (typeof id !== 'string' || !/^[a-z0-9-]{1,80}$/.test(id) || catalog.compositions.some(item => item.id === id)) throw new Error('新组合 ID 无效或已存在')
            target = { id, draft }
            catalog.compositions.push(target)
          }
          return await savedComposition(request, target.id, writeCompositions(compositionsFile, catalog, revision), target)
        }
        if (endpoint === 'callPublishedComposition') {
          const execution = executionContext(request.execution)
          const pinned = [request.compositionId, request.versionId, request.contractDigest, request.expectedImplementationDigest].some(value => value !== undefined)
          if (pinned && (typeof request.compositionId !== 'string' || typeof request.versionId !== 'string' || !digestPattern.test(request.versionId)
            || [request.contractDigest, request.expectedImplementationDigest].some(value => value !== undefined && (typeof value !== 'string' || !digestPattern.test(value))))) {
            return failure('invalid_request', '执行固定组合需要完整的组合 ID 和版本 ID，有效摘要可用于核对')
          }
          const entry = pinned ? indexed!.byId.get(request.compositionId)
            : indexed!.byName.get(request.toolName)
          if (!entry?.published) return failure('not_found', '已发布工具不存在或组合已下架')
          const config = pinned ? versionConfig(catalog, entry.id, request.versionId) : entry.published
          if (config.toolName !== request.toolName) return failure('conflict', '固定组合版本与工具名称不一致，请重新生成预览')
          const resolved = await resolveInRegistry(registry, assetRoot, config, catalog, { published: true })
          const actual = await resolvedVersion(assetRoot, resolved, catalog)
          if (request.contractDigest !== undefined && request.contractDigest !== resolved.contractDigest) return failure('conflict', '固定组合合同摘要不一致，请重新发现工具')
          const unknownSource = actual.sourceDigest === 'unknown' || actual.businessExtension?.sourceDigest === 'unknown'
          if (request.expectedImplementationDigest !== undefined && (unknownSource || actual.implementationDigest !== request.expectedImplementationDigest)) {
            return failure(unknownSource ? 'conflict' : 'composition_implementation_changed', '固定组合实现已变化或来源不明，请恢复对应实现或重新预览')
          }
          return success(await executeComposition(resolved.registry, assetRoot, resolved.config, request.input ?? {}, signal, catalog, false, execution, actual))
        }
        const rollback = endpoint === 'rollbackComposition'
        if (endpoint === 'publishComposition' && request.version !== 'draft') throw new Error('只能发布已保存的草稿')
        const candidate = !rollback && request.version === 'draft'
        const config = rollback || request.version === 'published' && request.versionId
          ? versionConfig(catalog, request.compositionId, request.versionId) : selectedComposition(catalog, request)
        const resolved = await resolveInRegistry(registry, assetRoot, config, catalog, { candidate, published: !candidate })
        const actual = await resolvedVersion(assetRoot, resolved, catalog)
        const publicationConfig = candidate ? { ...resolved.config, implementation: actual.implementationDigest } : undefined
        if (endpoint === 'publishComposition' || rollback) {
          const digest = candidateDigest(resolved)
          if (request.expectedCandidateDigest !== undefined && request.expectedCandidateDigest !== digest) return failure('conflict', '组合候选已变化，请重新预览后发布')
          if (request.expectedImplementationDigest !== undefined && request.expectedImplementationDigest !== actual.implementationDigest) {
            return failure('conflict', '组合实现或工具合同已变化，请重新预览后发布')
          }
          if (publicationConfig && request.expectedVersionId !== undefined && request.expectedVersionId !== compositionVersionId(publicationConfig)) {
            return failure('conflict', '候选发布版本已变化，请重新预览后发布')
          }
          const dry = { ...await dryRunComposition(resolved.registry, resolved.config, request.input ?? {}, catalog), candidateDigest: digest }
          const drift = await compositionContractDrift(resolved.registry, resolved.config, catalog)
          if (drift.length) return failure('spec_drift', '组合依赖的工具合同已变化，需复核后发布', { tools: drift })
          const entry = catalog.compositions.find(item => item.id === request.compositionId)!
          if (rollback) {
            const version = entry.versions!.find(item => item.versionId === request.versionId)!
            entry.published = { ...version.config, publishedAt: version.publishedAt }
            entry.publishedVersionId = version.versionId
          } else {
            persistCompositionCandidate(assetRoot, resolved, catalog)
            const legacyContract = resolved.config.engine === 'lfx' ? undefined : {
              contract: resolved.contract, contractDigest: resolved.contractDigest, sourceDigest: resolved.sourceDigest,
            }
            publishCompositionVersion(entry, publicationConfig!, actual.implementationDigest, legacyContract)
          }
          const saved = writeCompositions(compositionsFile, catalog, revision)
          if (request.receipt === 'compact') return await savedComposition(request, entry.id, saved, entry, dry)
          const publication = { compositionId: entry.id, versionId: entry.publishedVersionId, flowDigest: entry.published?.flowDigest, contractDigest: resolved.contractDigest }
          return success({ ...await publicationState(registry, assetRoot, compositionsFile), publication, dry })
        }
        if (endpoint === 'dryRunComposition') {
          const dry = await dryRunComposition(resolved.registry, resolved.config, request.input ?? {}, catalog)
          const candidate = publicationConfig ? { candidateDigest: candidateDigest(resolved), candidateVersionId: compositionVersionId(publicationConfig) } : {}
          if (request.receipt !== 'compact') return success({ ...dry, version: actual, ...candidate })
          const { ok, mode, upstreamRequests, checks, unverified } = dry
          return success({ compositionId: request.compositionId, revision, ok, mode, upstreamRequests, checks, unverified,
            version: { implementationDigest: actual.implementationDigest }, ...candidate })
        }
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
        // 旧调用方不提供执行标识，继续接收原有错误；其在途执行仍纳入更新检查。
        if (request.execution === undefined && executionFailure) throw executionFailure
        return success({ ...(receipt.result ?? {}), execution_receipt: receipt })
      }
      if (endpoint === 'registerOpenApi') {
        const connection = normalizeConnection(payload)
        registry.openapi.set(connection.id, connection)
        registry.mcp.delete(connection.id)
        registry.status.set(connection.id, { registered: true, specLoaded: false, toolCallSucceeded: false })
        saveRegistry(registry)
        return success({ connection: publicConnection(connection), status: registry.status.get(connection.id) })
      }
      if (endpoint === 'registerMcp') {
        const connection = normalizeMcpConnection(payload)
        registry.mcp.set(connection.id, connection)
        registry.openapi.delete(connection.id)
        registry.status.set(connection.id, { registered: true, specLoaded: false, toolCallSucceeded: false })
        saveRegistry(registry)
        return success({ connection: { kind: 'mcp-http', id: connection.id, endpointUrl: connection.endpointUrl, credential_configured: Boolean(connection.credentialRef) }, status: registry.status.get(connection.id) })
      }
      if (endpoint === 'deleteConnection') {
        const id = String((payload as any)?.connectionId ?? '')
        const removed = registry.openapi.delete(id) || registry.mcp.delete(id)
        registry.status.delete(id)
        if (removed) saveRegistry(registry)
        return removed ? success({ deleted: true }) : failure('not_found', '连接不存在')
      }
      if (endpoint === 'refreshSpec') {
        const id = String((payload as any)?.connectionId ?? '')
        const connection = registry.openapi.get(id)
        const mcp = registry.mcp.get(id)
        if (!connection && !mcp) return failure('not_found', '连接不存在')
        const status = statusOf(registry, id)
        const runSignal = totalSignal(signal)
        const tools = connection ? (await loadOpenApi(connection, runSignal)).tools : (await listMcpTools(mcp, runSignal)).tools
        status.specLoaded = true
        registry.status.set(id, status)
        return success({ tools, status })
      }
      if (endpoint === 'callTool') {
        const id = String((payload as any)?.connectionId ?? '')
        const name = String((payload as any)?.toolName ?? '')
        const connection = registry.openapi.get(id)
        const mcp = registry.mcp.get(id)
        if (!connection && !mcp) return failure('not_found', '连接不存在')
        const runSignal = totalSignal(signal)
        const result = connection
          ? await callOpenApiOperation(await loadOpenApi(connection, runSignal), name, (payload as any)?.arguments ?? {}, runSignal, registry.control)
          : await callMcpTool(mcp, name, (payload as any)?.arguments ?? {}, runSignal, registry.control)
        const status = statusOf(registry, id)
        status.specLoaded = true
        status.toolCallSucceeded = connection ? result.ok : !result?.isError
        if (connection && !result.ok) status.lastError = `HTTP ${result.status}`
        registry.status.set(id, status)
        return success({ ...result, status })
      }
      return failure('not_found', '未知的 MCP 管理操作')
    } catch (error) {
      return failure('mcp_failed', error instanceof Error ? error.message : String(error))
    }
  }
  return handler
}

async function bodyOf(req: IncomingMessage): Promise<any> {
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of req) {
    size += chunk.length
    if (size > 64 * 1024) throw new Error('请求超过 64 KiB')
    chunks.push(chunk)
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8'))
}

function rpcResult(id: unknown, result: unknown) {
  return { jsonrpc: '2.0', id, result }
}

function rpcError(id: unknown, code: number, message: string) {
  return { jsonrpc: '2.0', id, error: { code, message } }
}

async function handleMcpMessage(handler: ConnectionRpcHandler, assetRoot: string, message: any, signal?: AbortSignal) {
  if (!message || typeof message.method !== 'string') return rpcError(message?.id ?? null, -32600, 'Invalid Request')
  if (message.id === undefined || message.id === null) return null
  if (message.method === 'initialize') {
    return rpcResult(message.id, { protocolVersion: PROTOCOL_VERSION, capabilities: { tools: { listChanged: false } }, serverInfo: SERVER_INFO })
  }
  if (message.method === 'tools/list') {
    const listed = await handler('compositionTools', {}, signal ?? new AbortController().signal, undefined as never)
    if (!listed.ok) return rpcError(message.id, -32603, listed.error.message)
    return rpcResult(message.id, listed.value)
  }
  if (message.method === 'tools/call') {
    const meta = message.params?._meta?.harness
    if (meta !== undefined && (!meta || typeof meta !== 'object' || Array.isArray(meta)
      || Object.keys(meta).some(key => !['compositionId', 'versionId', 'expectedImplementationDigest', 'contractDigest', 'draft', 'execution'].includes(key))
      || (meta.draft !== undefined && meta.draft !== true))) return rpcError(message.id, -32602, 'Invalid fixed composition metadata')
    const useDraft = meta?.draft === true || (meta?.compositionId === undefined && meta?.versionId === undefined
      && meta?.expectedImplementationDigest === undefined && meta?.contractDigest === undefined
      && inspectDraftBinding(assetRoot).compositions.some(item => item.config.toolName === message.params?.name))
    const query = compositionQueries.find(item => item.toolName === message.params?.name)
    const result = query ? await handler(query.toolName === 'get_composition_run' ? 'compositionRun' : query.toolName === 'get_composition_details' ? 'compositionDetails' : 'compositionArtifact', message.params?.arguments ?? {}, signal ?? new AbortController().signal, undefined as never)
      : await handler(useDraft ? 'callBoundDraftComposition' : 'callPublishedComposition', { ...meta, toolName: message.params?.name, input: message.params?.arguments ?? {} }, signal ?? new AbortController().signal, undefined as never)
    if (!result.ok && result.error.code === 'not_found') return rpcError(message.id, -32602, 'Unknown tool')
    if (!result.ok) return rpcResult(message.id, { content: [{ type: 'text', text: result.error.message }], isError: true,
      structuredContent: { ok: false, error: result.error } })
    const value = (query ? { ok: true, result: result.value } : result.value) as { ok: boolean } & Record<string, unknown>
    const text = JSON.stringify(value)
    return rpcResult(message.id, { content: [{ type: 'text', text }], isError: !value.ok, structuredContent: JSON.parse(text) })
  }
  return rpcError(message.id, -32601, `Method not found: ${message.method}`)
}

export function createPublishedCompositionClient(assetRoot: string, handler: ConnectionRpcHandler) {
  const request = async (method: string, params?: unknown, signal?: AbortSignal) => {
    const reply = await handleMcpMessage(handler, assetRoot, { id: 1, method, params }, signal) as any
    if (reply.error) throw new Error(reply.error.message)
    return reply.result
  }
  return {
    listTools: (_params?: { cursor?: string }, options?: { signal?: AbortSignal }) => request('tools/list', undefined, options?.signal),
    callTool: (params: unknown, options?: { signal?: AbortSignal }) => request('tools/call', params, options?.signal),
    listResources: async () => ({ resources: [] }),
    listResourceTemplates: async () => ({ resourceTemplates: [] }),
    readResource: async () => { throw new Error('组合编排服务没有资源') },
  }
}

export function createMcpGatewayRequestHandler(assetRoot: string, handler = createMcpHandler(assetRoot)) {
  return async (req: IncomingMessage, res: ServerResponse) => {
    try {
      if (req.method !== 'POST') {
        res.writeHead(405, { allow: 'POST' }).end()
        return
      }
      const parsed = await bodyOf(req)
      if (Array.isArray(parsed)) throw new Error('JSON-RPC batch 不受支持')
      const replies = (await Promise.all([parsed].map(message => handleMcpMessage(handler, assetRoot, message)))).filter(Boolean)
      if (!replies.length) {
        res.writeHead(202).end()
        return
      }
      res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' })
      res.end(JSON.stringify(replies[0]))
    } catch (error) {
      res.writeHead(400, { 'content-type': 'application/json' })
      res.end(JSON.stringify(rpcError(null, -32603, error instanceof Error ? error.message : String(error))))
    }
  }
}

export function createMcpGatewayFetchHandler(assetRoot: string, handler = createMcpHandler(assetRoot)) {
  return async (request: Request) => {
    if (request.method !== 'POST') return new Response(null, { status: 405, headers: { allow: 'POST' } })
    try {
      const parsed = JSON.parse(await limitedText(new Response(request.body), 64 * 1024))
      if (Array.isArray(parsed)) throw new Error('JSON-RPC batch 不受支持')
      const replies = (await Promise.all([parsed].map(message => handleMcpMessage(handler, assetRoot, message, request.signal)))).filter(Boolean)
      if (!replies.length) return new Response(null, { status: 202 })
      return Response.json(replies[0], { headers: { 'cache-control': 'no-store' } })
    } catch (error) {
      return Response.json(rpcError(null, -32603, error instanceof Error ? error.message : String(error)), { status: 400 })
    }
  }
}

export function applyMcpGateway(ctx: Context, assetRoot: string, handler: ConnectionRpcHandler) {
  const fetch = createMcpGatewayFetchHandler(assetRoot, handler)
  ctx.connection.fetch.register({ path: '/api/harness-platform/mcp', methods: ['POST'], requestBody: 'buffered',
    fetch: request => managementDispatch(assetRoot, () => fetch(request)) })
}
