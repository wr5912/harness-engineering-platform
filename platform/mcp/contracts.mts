import { createHash } from 'node:crypto'

export type ContractError = 'unreachable' | 'auth_failed' | 'protocol_incompatible' | 'spec_drift' | 'tool_error'
export type ContractStage = 'transport' | 'initialize' | 'catalog' | 'specification' | 'tool'
export type ContractToolDefinition = { name: string; description?: string; inputSchema: unknown; outputSchema?: unknown }
export type RetainedToolCatalog = { tools: ContractToolDefinition[]; drift: string[]; unavailable: boolean }
export type PublishedCatalog = { tools: any[]; resources: any[]; resourceTemplates: any[]; issue?: string }
export type ContractTool = {
  name: string
  route?: string
  fixed: string
  fields?: Record<string, { digest: string; required: boolean }>
  definition?: ContractToolDefinition
  publication?: { tool?: any; resource?: any; template?: any }
}
export type ContractCatalog = { tools: ContractTool[]; protocolVersion?: string; removed?: string[];
  connection?: string; nativeResources?: Omit<PublishedCatalog, 'tools' | 'issue'> }
export type ContractService = { id: string; kind: 'openapi' | 'mcp'; url: string; authKind: string }
export type ContractObservation =
  { at: string; latencyMs: number } & ({ catalog: ContractCatalog } | { error: ContractError; stage: ContractStage })
export type ContractStatus = { at: string; state: 'ready' | ContractError; drift: string[]; stage?: ContractStage;
  lkgDigest?: string; pendingDigest?: string; protocolVersion?: string }

const annotations = new Set(['description', 'title', 'examples', 'example', '$comment', 'externalDocs'])
const unordered = new Set(['required', 'enum', 'type'])

function schema(value: unknown, field = '', propertyNames = false, literal = false): unknown {
  literal ||= ['const', 'default', 'enum'].includes(field)
  if (Array.isArray(value)) {
    const items = value.map(item => schema(item, '', false, literal))
    return unordered.has(field) ? items.sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b))) : items
  }
  if (!value || typeof value !== 'object') return value
  return Object.fromEntries(Object.keys(value).sort().filter(key => literal || propertyNames || !annotations.has(key))
    .map(key => [key, schema((value as Record<string, unknown>)[key], propertyNames ? '' : key,
      !propertyNames && ['properties', 'patternProperties', '$defs', 'definitions'].includes(key), literal)]))
}

export function contractDigest(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex')
}

type ContractSchema = Record<string, unknown> & { properties?: Record<string, unknown>; required?: string[] }
type OpenApiOperation = {
  name: string
  method: string
  path: string
  parameters: { name: string; in: string; [key: string]: unknown }[]
  inputSchema?: ContractSchema
  description?: string
  raw: { responses?: Record<string, unknown>; security?: unknown }
}

function toolDefinition(tool: ContractToolDefinition): ContractToolDefinition {
  return { name: tool.name, description: tool.description?.slice(0, 4096), inputSchema: schema(tool.inputSchema),
    ...(tool.outputSchema ? { outputSchema: schema(tool.outputSchema) } : {}) }
}

function openApiTool(operation: OpenApiOperation): ContractTool {
  const { properties = {}, required = [], ...input } = operation.inputSchema ?? {}
  const route = operation.method.toUpperCase() + ' ' + operation.path
  const fields = Object.fromEntries(Object.keys(properties).sort().map(name => [name, {
    digest: contractDigest(schema([properties[name], operation.parameters
      .filter(parameter => parameter.name === name)
      .map(({ required: _, ...parameter }) => parameter)])),
    required: required.includes(name),
  }]))
  return { name: operation.name, route, fixed: contractDigest(schema({
    route, input, responses: operation.raw.responses, security: operation.raw.security,
  })), fields, definition: toolDefinition({ ...operation, inputSchema: operation.inputSchema ?? { type: 'object' } }) }
}

export function openApiContract(operations: Iterable<OpenApiOperation>, version: string): ContractCatalog {
  return { tools: [...operations].map(openApiTool).sort((a, b) => a.name.localeCompare(b.name)), protocolVersion: version }
}

export function mcpContract(tools: ContractToolDefinition[], protocolVersion?: string): ContractCatalog {
  return { tools: tools.map(tool => ({ name: tool.name, fixed: contractDigest(schema(tool.inputSchema)), definition: toolDefinition(tool) }))
    .sort((a, b) => a.name.localeCompare(b.name)), protocolVersion }
}

export function blockedContractTool(status: ContractStatus | undefined, tool?: string) {
  if (!status) return
  if (status.state === 'unreachable') return 'MCP 上游不可达（unreachable）'
  if (status.state === 'auth_failed') return 'MCP 上游授权失效（auth_failed）'
  if (status.state === 'protocol_incompatible') return 'MCP 上游协议不兼容（protocol_incompatible）'
  if (tool && status.drift.includes(tool)) return 'MCP 工具合同已变化，需复核（spec_drift）'
}

function compatible(before: ContractTool, after: ContractTool): boolean {
  if (before.fixed !== after.fixed) return false
  const previous = before.fields ?? {}
  const current = after.fields ?? {}
  return Object.entries(previous).every(([name, field]) => current[name]?.digest === field.digest && (field.required || !current[name]?.required))
    && Object.entries(current).every(([name, field]) => Object.hasOwn(previous, name) || !field.required)
}

export function compareCatalog(previous: ContractCatalog | undefined, candidate: ContractCatalog) {
  if (!previous) return { lkg: candidate, drift: [] as string[] }
  const current = new Map(candidate.tools.map(tool => [tool.name, tool]))
  const renamedRoutes = new Map(previous.tools.filter(tool => tool.route && !current.has(tool.name)).map(tool => [tool.route, tool.name]))
  const drift = new Set<string>()
  const lkg = new Map(previous.tools.map(tool => [tool.name, tool]))
  for (const old of previous.tools) {
    const next = current.get(old.name)
    if (!next || !compatible(old, next)) drift.add(old.name)
  }
  for (const tool of candidate.tools) {
    if (tool.route && renamedRoutes.has(tool.route)) drift.add(tool.name)
    if (!drift.has(tool.name)) lkg.set(tool.name, tool)
  }
  if (drift.size && previous.connection && previous.connection !== candidate.connection) return { lkg: previous, drift: [...drift].sort() }
  const removed = previous.removed?.filter(name => !lkg.has(name))
  return { lkg: { ...candidate, tools: [...lkg.values()].sort((a, b) => a.name.localeCompare(b.name)),
    ...(removed?.length ? { removed } : {}) }, drift: [...drift].sort() }
}

type ErrorInfo = { cause?: unknown; code?: unknown; name?: string; status?: number;
  details?: { httpStatus?: number; code?: string; stage?: string } }

function transportError(failure: ErrorInfo, metadata: boolean): ContractError | undefined {
  const status = failure.details?.httpStatus ?? failure.status ?? failure.code
  if (status === 401 || status === 403 || failure.name === 'UnauthorizedError') return 'auth_failed'
  const code = String(failure.details?.code ?? failure.code ?? '')
  if (code === 'ERR_SSL_TLSV1_ALERT_PROTOCOL_VERSION' || code === 'ERR_SSL_WRONG_VERSION_NUMBER') return 'protocol_incompatible'
  if (/^(?:ECONN|ENET|EHOST|ENOTFOUND|ETIMEDOUT|EAI_|UND_ERR_(?:CONNECT|SOCKET))/.test(code) || failure.name === 'TimeoutError') return 'unreachable'
  if (failure.details?.stage === 'authentication') return 'auth_failed'
  if (metadata && (status === 404 || typeof status === 'number' && status >= 500 && status < 600)) return 'unreachable'
  if (code === 'ERR_TLS_CERT_ALTNAME_INVALID' || /^(?:CERT_|DEPTH_|UNABLE_TO_VERIFY|SELF_SIGNED|UNABLE_TO_GET_ISSUER)/.test(code)) return 'auth_failed'
}

export function classifyContractError(error: unknown, fallback: ContractError): { error: ContractError; stage: ContractStage } {
  const seen = new Set<object>()
  while (error && typeof error === 'object' && !seen.has(error)) {
    seen.add(error)
    const failure = error as ErrorInfo
    const transport = transportError(failure, fallback !== 'tool_error')
    if (transport) return { error: transport, stage: 'transport' }
    error = failure.cause
  }
  return { error: fallback, stage: fallback === 'protocol_incompatible' ? 'initialize' : fallback === 'tool_error' ? 'tool' : 'specification' }
}
