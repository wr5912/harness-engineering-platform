import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import type { BusinessOperation } from '@harness-engineering-platform/hep-business-control/contract'
import type { ManagedDispatch } from '@harness-engineering-platform/hep-business-control/mcp-operation'
import { readApiDescription, buildApiRequest, type OpenApiDiscovery } from '@harness-engineering-platform/hep-mcp/openapi-client'
import { openApiRequestSignal, parseOpenApiSpecUrl, requireOpenApiSuccess, serviceFetch, validateAuthHeader } from '@harness-engineering-platform/hep-mcp/openapi-http'
import { readBoundedUpstreamText } from '@harness-engineering-platform/hep-mcp/http'

const MAX_DOCUMENT = 2 * 1024 * 1024
const MAX_RESULT = 512 * 1024

export type CredentialRef = { kind: 'file'; path: string }
export type OpenApiConnection = {
  id: string
  name?: string
  specUrl: string
  credentialRef?: CredentialRef
  authHeader?: string
  insecureSkipVerify?: boolean
}

export type LoadedOpenApi = {
  connection: OpenApiConnection
  specUrl: string
  version: string
  spec: any
  specDigest: string
  base: URL
  operations: Map<string, any>
  discovery: OpenApiDiscovery
  tools: { name: string; description: string; inputSchema: any }[]
}

export function publicConnection(connection: OpenApiConnection) {
  return {
    kind: 'openapi',
    id: connection.id,
    name: connection.name ?? connection.id,
    specUrl: connection.specUrl,
    insecureSkipVerify: connection.insecureSkipVerify !== false,
    credential_configured: Boolean(connection.credentialRef),
  }
}

function validateId(value: string): string {
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(value)) throw new Error('连接 ID 无效')
  return value
}

export function normalizeConnection(value: unknown): OpenApiConnection {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('连接配置无效')
  const input = value as Record<string, any>
  const specUrl = validateSpecUrl(String(input.specUrl ?? ''))
  if (input.insecureSkipVerify !== undefined && typeof input.insecureSkipVerify !== 'boolean') throw new Error('insecureSkipVerify 必须为布尔值')
  let credentialRef: CredentialRef | undefined
  if (input.credentialRef !== undefined) {
    if (!input.credentialRef || input.credentialRef.kind !== 'file' || typeof input.credentialRef.path !== 'string') {
      throw new Error('凭据只能使用专用文件引用')
    }
    credentialRef = { kind: 'file', path: input.credentialRef.path }
  }
  return {
    id: validateId(String(input.id ?? '')),
    name: typeof input.name === 'string' && input.name ? input.name.slice(0, 80) : undefined,
    specUrl,
    credentialRef,
    insecureSkipVerify: input.insecureSkipVerify !== false,
    authHeader: input.authHeader === undefined ? undefined : validateAuthHeader(String(input.authHeader)),
  }
}

export function validateSpecUrl(value: string): string {
  const url = parseOpenApiSpecUrl(value)
  for (const [key, value] of url.searchParams) {
    if (/token|secret|password|credential|apikey|api_key|authorization/i.test(key) || /bearer\s+|token|secret/i.test(value)) {
      throw new Error('OpenAPI 规范地址 query 不得包含凭据')
    }
  }
  return url.href
}

export function digestOf(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex')
}

async function credentialOf(connection: OpenApiConnection): Promise<string | undefined> {
  if (!connection.credentialRef) return undefined
  return (await readFile(connection.credentialRef.path, 'utf8')).trim()
}

function authHeaders(connection: OpenApiConnection, token?: string): Record<string, string> {
  if (!token) return {}
  if (connection.authHeader && connection.authHeader.toLowerCase() !== 'authorization') return { [connection.authHeader]: token }
  return { Authorization: token.startsWith('Bearer ') ? token : `Bearer ${token}` }
}

async function fetchWithAuth(connection: OpenApiConnection, url: URL, init: RequestInit = {}, control?: ManagedDispatch, operation?: BusinessOperation) {
  const token = await credentialOf(connection)
  const headers = new Headers(init.headers)
  for (const [name, value] of Object.entries(authHeaders(connection, token))) headers.set(name, value)
  const dispatch = (signal?: AbortSignal) => {
    for (const [name, value] of Object.entries(control?.requestHeaders?.(url.href) ?? {})) headers.set(name, value)
    return serviceFetch(connection, url, { ...init, signal: signal ?? init.signal, headers, redirect: control ? 'error' : init.redirect })
  }
  return { response: await (control && operation ? control(operation, dispatch, init.signal ?? undefined) : dispatch()), token }
}

export function schemaAnnotations(value: any): Record<string, any> {
  const result = Object.fromEntries(['description', 'title', 'example', 'examples', 'default', 'enum', 'const',
    'minimum', 'maximum', 'exclusiveMinimum', 'exclusiveMaximum', 'multipleOf', 'minLength', 'maxLength', 'pattern',
    'minItems', 'maxItems', 'uniqueItems', 'minProperties', 'maxProperties']
    .filter(key => value?.[key] !== undefined).map(key => [key, value[key]]))
  for (const [exclusive, inclusive] of [['exclusiveMinimum', 'minimum'], ['exclusiveMaximum', 'maximum']]) {
    if (typeof result[exclusive] !== 'boolean') continue
    if (result[exclusive] && typeof result[inclusive] === 'number') {
      result[exclusive] = result[inclusive]
      delete result[inclusive]
    } else delete result[exclusive]
  }
  return result
}

export async function loadOpenApi(connection: OpenApiConnection, signal?: AbortSignal): Promise<LoadedOpenApi> {
  const specUrl = validateSpecUrl(connection.specUrl)
  const discoverySignal = openApiRequestSignal(signal)
  const description = await readApiDescription(specUrl, async (url, stage) => {
    let response = await serviceFetch(connection, url, { signal: discoverySignal }, stage)
    if ([401, 403].includes(response.status) && connection.credentialRef) {
      await response.body?.cancel()
      const token = await credentialOf(connection)
      response = await serviceFetch(connection, url, { signal: discoverySignal, headers: authHeaders(connection, token) }, stage)
    }
    await requireOpenApiSuccess(response, { stage, url })
    return readBoundedUpstreamText(response, MAX_DOCUMENT)
  })
  const tools = [...description.operations.values()].map(({ name, description, inputSchema }) => ({ name, description, inputSchema }))
  return { ...description, connection, specDigest: digestOf(description.documents), tools }
}

function sanitizeUrl(url: URL): string {
  const safe = new URL(url.href)
  for (const key of [...safe.searchParams.keys()]) {
    if (/token|secret|password|credential|apikey|api_key|authorization/i.test(key)) safe.searchParams.set(key, '[redacted]')
  }
  return safe.href
}

export function redacted(value: any): any {
  if (Array.isArray(value)) return value.map(redacted)
  if (!value || typeof value !== 'object') return value
  return Object.fromEntries(Object.entries(value).map(([key, item]) => [
    key,
    /token|secret|password|credential|authorization/i.test(key) ? '[redacted]' : redacted(item),
  ]))
}

export async function callOpenApiOperation(source: LoadedOpenApi, operationId: string, args: Record<string, any>, signal?: AbortSignal, control?: ManagedDispatch) {
  const operation = source.operations.get(operationId)
  if (!operation) throw new Error(`OpenAPI 操作不存在：${operationId}`)
  const { url, init } = buildApiRequest(source, operation, args)
  const { response, token } = await fetchWithAuth(source.connection, url, {
    ...init, signal: openApiRequestSignal(signal),
  }, control, { serverId: source.connection.id, operationId, kind: 'write', target: url.href,
    method: operation.method.toUpperCase(), args, schemaDigest: digestOf(operation.raw) })
  let text = await readBoundedUpstreamText(response, MAX_RESULT)
  for (const secret of [token]) if (secret) text = text.replaceAll(secret, '[redacted]')
  let json: any
  try { json = text ? JSON.parse(text) : null } catch { json = text }
  return {
    ok: response.ok,
    status: response.status,
    url: sanitizeUrl(url),
    json: redacted(json),
    receipt: {
      connectionId: source.connection.id,
      specDigest: source.specDigest,
      operationId,
      method: operation.method.toUpperCase(),
      path: operation.path,
      schemaDigest: digestOf(operation.raw),
    },
  }
}
