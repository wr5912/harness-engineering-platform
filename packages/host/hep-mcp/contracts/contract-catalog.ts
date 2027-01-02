import { createHash } from 'node:crypto'
import type { ContractCatalog, ContractError, ContractNativeResources, ContractStage, ContractStatus, ContractTool, ContractToolDefinition, McpCatalogPolicy } from '../../hep-persistence-postgres/contracts/mcp-contracts.ts'

export type { ContractCatalog, ContractError, ContractObservation, ContractService, ContractStage, ContractStatus, ContractTool, ContractToolDefinition } from '../../hep-persistence-postgres/contracts/mcp-contracts.ts'
export type ContractImpact = { service: string; tools: string[]; operations?: string[]; state: 'review' | 'unverified' | 'unaffected' | 'compatible' | 'accepted'; reason?: string }
export type ContractUpdate = { service: string; status: ContractStatus; consumers: {
  id: string; name?: string; version: 'draft' | 'published'; revision?: string; impact: ContractImpact
}[] }
export type RetainedToolCatalog = { tools: ContractToolDefinition[]; drift: string[]; unavailable: boolean }
export type PublishedCatalog = ContractNativeResources & { tools: any[]; issue?: string }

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

// 只有旧合同拒绝的字段可以新增类型约束。路由、响应、鉴权和其他约束均须保留。
function bodyCompatible(before: ContractTool, after: ContractTool) {
  const body = (tool: ContractTool) => (tool.definition?.inputSchema as ContractSchema)?.properties?.body as ContractSchema | undefined
  const old = body(before), next = body(after)
  if (!old || !next || old.type !== 'object' || next.type !== 'object'
    || [before, after].some(tool => tool.fields?.body?.digest !== contractDigest([body(tool), []]))) return false
  const { properties = {}, required = [], ...constraints } = old
  const { properties: fields = {}, required: needed = [], ...remaining } = next
  const admitsUnknown = constraints.additionalProperties !== false || Object.keys(constraints.patternProperties ?? {}).length > 0
  return Array.isArray(needed) && Array.isArray(required) && needed.every(key => required.includes(key))
    && contractDigest(constraints) === contractDigest(remaining)
    && (!admitsUnknown || Object.keys(fields).every(key => Object.hasOwn(properties, key)))
    && Object.entries(properties).every(([key, value]) => Object.hasOwn(fields, key) && contractDigest(value) === contractDigest(fields[key]))
}

function compatible(before: ContractTool, after: ContractTool): boolean {
  if (before.fixed !== after.fixed || JSON.stringify(before.definition?.outputSchema) !== JSON.stringify(after.definition?.outputSchema)) return false
  const previous = before.fields ?? {}
  const current = after.fields ?? {}
  return Object.entries(previous).every(([name, field]) => (current[name]?.digest === field.digest || (name === 'body' && bodyCompatible(before, after))) && (field.required || !current[name]?.required))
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

function changedField(a: ContractSchema, b: ContractSchema, key: string, prefix: string): string[] {
  const left = a.properties?.[key] as ContractSchema, right = b.properties?.[key] as ContractSchema
  const required = !!b.required?.includes(key)
  const path = prefix + key
  if (!right) return [path + ' 已移除']
  if (!left) return [path + (required ? ' 新增必填' : ' 新增可选')]
  if (!!a.required?.includes(key) !== required) return [path + (required ? ' 可选变必填' : ' 必填变可选')]
  if (contractDigest(left) === contractDigest(right)) return []
  if (!prefix && left.properties && right.properties) return fieldChanges(left, right, path + '.')
  return [path + ' 类型或约束变化']
}

function fieldChanges(a: ContractSchema = {}, b: ContractSchema = {}, prefix = '') {
  const fields: string[] = []
  for (const key of new Set([...Object.keys(a.properties ?? {}), ...Object.keys(b.properties ?? {})])) {
    fields.push(...changedField(a, b, key, prefix))
    if (fields.length >= 8) break
  }
  return fields.slice(0, 8)
}

function toolChange(old?: ContractTool, next?: ContractTool) {
  if (!old) return '新增操作'
  if (!next) return '移除操作'
  const fields = fieldChanges(old.definition?.inputSchema as ContractSchema, next.definition?.inputSchema as ContractSchema)
  if (old.route !== next.route) fields.push('请求路径或方法变化')
  if (JSON.stringify(old.definition?.outputSchema) !== JSON.stringify(next.definition?.outputSchema)) fields.push('输出约束变化')
  if (!fields.length || old.fixed !== next.fixed) fields.push('输入或鉴权约束变化')
  return fields.join('，')
}

function changes(previous: ContractCatalog, candidate: ContractCatalog) {
  const before = new Map(previous.tools.map(tool => [tool.name, tool]))
  const after = new Map(candidate.tools.map(tool => [tool.name, tool]))
  const changedTools: string[] = [], differences: string[] = []
  for (const name of new Set([...before.keys(), ...after.keys()])) {
    const old = before.get(name), next = after.get(name)
    if (old && next && compatible(old, next) && compatible(next, old)) continue
    changedTools.push(name)
    if (differences.length < 64) differences.push(name + ' · ' + toolChange(old, next))
  }
  return { changedTools, differences }
}

export const mcpCatalogPolicy = { compareCatalog, contractDigest, changes } satisfies McpCatalogPolicy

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
