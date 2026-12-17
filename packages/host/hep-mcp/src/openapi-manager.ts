import { createHash } from 'node:crypto'
import type { SdkPublishedRead } from '@harness-engineering-platform/hep-business-control/contract'
import { assertConnectionReady } from '../contracts/connection-readiness.ts'
import { DiscoveryBudget, limitedText } from '../contracts/limits.ts'
import { discover } from '@harness-engineering-platform/hep-mcp/discovery'
import type { OpenApiResourceOptions } from '../contracts/resource-address.ts'
import { readApiDescription, buildApiRequest, structuredSchema } from '@harness-engineering-platform/hep-mcp/openapi-client'
import { openApiError, openApiRequestSignal, parseOpenApiSpecUrl, requireOpenApiSuccess, serviceFetch, validateAuthHeader,
  type OpenApiStage } from '@harness-engineering-platform/hep-mcp/openapi-http'

const MAX_DOCUMENT = 2 * 1024 * 1024
const MAX_RESULT = 1024 * 1024
const MAX_VALIDATED_DOCUMENTS = 16
const validatedDocuments = new Map<string, { text: string; etag: string | null; modified: string | null; authenticated: boolean }>()
type AuthorizeOpenApiRead = (operation: SdkPublishedRead['operation']) => Promise<void>
export const OPENAPI_RESPONSE_META_KEY = 'io.deepseek.dsh/openapi-response'

function requestSignal(server: any): AbortSignal {
  return openApiRequestSignal(server.platformSignal, server.platformTimeoutMs ?? 20_000)
}

export function validateSpecUrl(value: string): string {
  return parseOpenApiSpecUrl(value).href
}

function authHeaders(spec: any, operation: any, apiKey?: string): Record<string, string> {
  if (!apiKey) return {}
  const bearer = /^Bearer\s/i.test(apiKey) ? apiKey : `Bearer ${apiKey}`
  const names = Object.keys((operation.security ?? spec.security ?? [])[0] ?? {})
  if (!names.length) return { Authorization: bearer }
  const scheme = (spec.components?.securitySchemes ?? spec.securityDefinitions)?.[names[0]]
  if (scheme?.type === 'apiKey' && scheme.in === 'header') return { [scheme.name]: apiKey }
  if (scheme?.type === 'http' && scheme.scheme?.toLowerCase() === 'bearer') return { Authorization: bearer }
  throw new Error('当前仅支持 Header API Key 或 Bearer 认证')
}

export { validateAuthHeader }

const loginCache = new Map<string, { config: string; token?: string }>()

function loginState(server: any) {
  const id = String(server.id || server.specUrl)
  const config = JSON.stringify([server.specUrl, server.loginUrl, server.loginUsername, server.loginPassword, server.loginTokenPath, server.insecureSkipVerify])
  let state = loginCache.get(id)
  if (!state || state.config !== config) {
    state = { config }
    loginCache.set(id, state)
  }
  return state
}

async function loginToken(server: any): Promise<string> {
  const state = loginState(server)
  if (state.token) return state.token
  try {
    const response = await serviceFetch(server, validateSpecUrl(server.loginUrl), {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ username: server.loginUsername, password: server.loginPassword }),
      signal: requestSignal(server),
    }, 'authentication')
    await requireOpenApiSuccess(response, { stage: 'authentication', url: server.loginUrl, method: 'POST' })
    let result: any
    try { result = JSON.parse(await limitedText(response, MAX_RESULT)) }
    catch (error) { throw new Error('登录响应不是有效 JSON', { cause: error }) }
    const token = String(server.loginTokenPath || 'token').split('.').reduce((value: any, part: string) => value?.[part], result)
    if (typeof token !== 'string' || !token) throw new Error(`登录响应缺少非空字符串凭据字段：${server.loginTokenPath || 'token'}`)
    state.token = token
    return token
  } catch (error) {
    throw openApiError(error, { stage: 'authentication', url: server.loginUrl, method: 'POST' }, [server.loginPassword].filter(Boolean))
  }
}

function applyOperationCredential(server: any, headers: Headers, credential: string, spec?: any, operation?: any) {
  if (server.authType === 'credential') {
    if (credential) headers.set(validateAuthHeader(server.authHeader ?? 'Authorization'), credential)
    return
  }
  const values: Record<string, string> = spec ? authHeaders(spec, operation, credential)
    : server.authType === 'login' ? { Authorization: credential } : credential ? { Authorization: `Bearer ${credential}` } : {}
  for (const [name, value] of Object.entries(values)) headers.set(name, value)
}

async function authorizedFetch(server: any, url: URL, init: RequestInit, spec?: any, operation?: any, controlled?: any,
  stage: OpenApiStage = 'operation', authorize?: () => Promise<void>) {
  const request = async () => {
    const headers = new Headers(init.headers)
    const credential = server.authType === 'login' ? await loginToken(server) : server.apiKey || ''
    applyOperationCredential(server, headers, credential, spec, operation)
    const dispatch = async (signal = init.signal) => {
      for (const [name, value] of Object.entries(server.platformRequestHeaders?.(url.href) ?? {})) headers.set(name, String(value))
      if (authorize) {
        await authorize()
        server.platformAssertCurrent?.()
        signal?.throwIfAborted()
      }
      return serviceFetch(server, url, { ...init, signal, headers, redirect: controlled ? 'error' : init.redirect }, stage)
    }
    const response = controlled && server.platformExecute
      ? await server.platformExecute(controlled, dispatch, init.signal)
      : await dispatch()
    return { response, credential }
  }
  let result = await request()
  if (result.response.status === 401 && server.authType === 'login' && !controlled) {
    await result.response.body?.cancel()
    const state = loginState(server)
    if (state.token === result.credential) state.token = undefined
    result = await request()
  }
  return result
}

export function loadOpenApi(server: any): Promise<any> {
  return discover(server, server.platformContractProbe ? 'openapi:contract' : 'openapi', loadOpenApiDocument)
    .then(source => ({ ...source, server }))
}

function rememberSpecification(key: string, response: Response, body: string, authenticated: boolean) {
  const previous = response.status === 304 ? validatedDocuments.get(key) : undefined
  const etag = response.headers.get('etag') ?? previous?.etag ?? null
  const modified = response.headers.get('last-modified') ?? previous?.modified ?? null
  validatedDocuments.delete(key)
  if (!etag && !modified) return
  if (/\bno-store\b/i.test(response.headers.get('cache-control') ?? '') || response.headers.get('vary') === '*') return
  validatedDocuments.set(key, { text: body, etag, modified, authenticated })
  if (validatedDocuments.size > MAX_VALIDATED_DOCUMENTS) validatedDocuments.delete(validatedDocuments.keys().next().value!)
}

async function readSpecification(server: any, specUrl: string, url: string, stage: OpenApiStage) {
  const key = server.platformContractProbe ? createHash('sha256').update(JSON.stringify([server.id, specUrl, url,
    server.insecureSkipVerify, server.authType, server.authHeader, server.apiKey, server.loginUrl,
    server.loginUsername, server.loginPassword, server.loginTokenPath])).digest('hex') : undefined
  const previous = key ? validatedDocuments.get(key) : undefined
  const headers = new Headers()
  if (previous?.etag) headers.set('If-None-Match', previous.etag)
  if (previous?.modified) headers.set('If-Modified-Since', previous.modified)
  const request = { headers, signal: requestSignal(server) }
  let authenticated = previous?.authenticated ?? false
  const authorized = async () => (await authorizedFetch(server, new URL(url), request, undefined, undefined, undefined, stage)).response
  let response = authenticated ? await authorized() : await serviceFetch(server, url, request, stage)
  if (!authenticated && [401, 403].includes(response.status) && (server.authType === 'login' || server.apiKey)) {
    await response.body?.cancel()
    authenticated = true
    headers.delete('If-None-Match')
    headers.delete('If-Modified-Since')
    response = await authorized()
  }
  if (key && response.status === 304 && previous?.authenticated === authenticated) {
    rememberSpecification(key, response, previous.text, authenticated)
    return previous.text
  }
  await requireOpenApiSuccess(response, { stage, url })
  const body = await limitedText(response, MAX_DOCUMENT)
  if (key) rememberSpecification(key, response, body, authenticated)
  return body
}

function isResourceOperation(item: any): boolean {
  return item.method === 'get' && !item.body && item.parameters.every((parameter: { name: string; in: string }) =>
    ['path', 'query'].includes(parameter.in) && !structuredSchema(item.inputSchema.properties[parameter.name])
    && (parameter.in !== 'query' || /^[A-Za-z0-9_.-]+$/.test(parameter.name)))
}

function toolDescriptor(item: any) {
  return { name: item.name, title: item.raw.summary, description: item.description,
    httpOperation: item.httpOperation, inputSchema: item.inputSchema }
}

function projectResource(item: any, tools: any[], resources: any[], resourceTemplates: any[]) {
  const tool = toolDescriptor(item)
  const info = { name: tool.name, title: tool.title, description: tool.description, httpOperation: tool.httpOperation,
    mimeType: 'application/json', inputSchema: { ...tool.inputSchema, additionalProperties: false } }
  const parameters: { name: string; in: string }[] = item.parameters
  if (!parameters.length) {
    resources.push({ ...info, uri: item.uri })
    return
  }
  const queryNames = parameters.filter(parameter => parameter.in === 'query').map(parameter => parameter.name)
  resourceTemplates.push({ ...info, uriTemplate: tool.httpOperation.urlTemplate + (queryNames.length ? `{?${queryNames.join(',')}}` : '') })
  if (queryNames.length) tools.push(tool)
}

function projectOpenApiCatalog(operations: Iterable<any>) {
  const tools: any[] = []
  const resources: any[] = []
  const resourceTemplates: any[] = []
  const readable: any[] = []
  for (const item of operations) {
    if (isResourceOperation(item)) {
      readable.push(item)
      projectResource(item, tools, resources, resourceTemplates)
    } else tools.push(toolDescriptor(item))
  }
  const businessTools = [...tools, ...readable.filter(item => !tools.some(tool => tool.name === item.name)).map(toolDescriptor)]
  return { tools, businessTools, resources, resourceTemplates, readable }
}

async function loadOpenApiDocument(server: any): Promise<any> {
  assertConnectionReady(server)
  const specUrl = validateSpecUrl(server.specUrl)
  const description = await readApiDescription(specUrl, (url, stage) => readSpecification(server, specUrl, url, stage))
  const catalogBudget = new DiscoveryBudget(`OpenAPI 服务 ${server.id || new URL(specUrl).host}`)
  const { tools, businessTools, resources, resourceTemplates, readable } = projectOpenApiCatalog(description.operations.values())
  for (const list of [tools, resources, resourceTemplates, businessTools]) for (const item of list) catalogBudget.value(item, item.name)
  return { ...description, tools, businessTools, resources, resourceTemplates, readable, server }
}

function openApiSchemaDigest(item: { raw: unknown }) {
  return createHash('sha256').update(JSON.stringify(item.raw)).digest('hex')
}

function openApiOperationRequest(source: any, item: any, args: Record<string, unknown>, omittedQueryNames?: string[]) {
  const { url, init } = buildApiRequest(source, item, args, omittedQueryNames)
  const operation = { serverId: source.server.id, operationId: item.name,
    target: url.href, method: item.method.toUpperCase(), args,
    schemaDigest: openApiSchemaDigest(item) }
  return { url, init, operation }
}

export async function execute(source: any, item: any, args: any, omittedQueryNames?: string[],
  authorizeRead?: AuthorizeOpenApiRead): Promise<{ response: Response; text: string; uri: string }> {
  const { url, init, operation } = openApiOperationRequest(source, item, args, omittedQueryNames)
  if (authorizeRead && (init.method !== 'GET' || init.body != null)) throw new Error('SDK 业务 MCP 仅允许已核对的 OpenAPI GET')
  const read = { ...operation, kind: 'read' as const }
  const controlled = authorizeRead ? read : { ...operation, kind: 'write' }
  const authorize = authorizeRead && (() => authorizeRead(read))
  const { response, credential } = await authorizedFetch(source.server, url, { ...init,
    signal: requestSignal(source.server) }, source.spec, item.raw, controlled, 'operation', authorize)
  const raw = await limitedText(response, MAX_RESULT)
  let text = raw
  for (const secret of [credential, source.server.apiKey, source.server.loginPassword]) {
    if (secret) text = text.replaceAll(secret, '[redacted]')
  }
  return { response, text, uri: url.href }
}

function selectedOpenApiTool(source: any, name: string) {
  const item = source.operations.get(name)
  if (!item || source.readable.includes(item) && !source.server.platformToolResources
    && !source.tools.some((tool: any) => tool.name === name)) throw new Error('工具不属于当前 OpenAPI 范围')
  return item
}

export function inspectOpenApiReadOperation(source: any, name: string, args: Record<string, unknown>) {
  const item = selectedOpenApiTool(source, name)
  if (item.method !== 'get') return
  const { init, operation } = openApiOperationRequest(source, item, args)
  if (init.method === 'GET' && init.body == null) return { ...operation, kind: 'read' as const }
}

export function inspectOpenApiReadContract(source: any, name: string) {
  const item = selectedOpenApiTool(source, name)
  if (item.method !== 'get' || item.body?.required) return
  return { schemaDigest: openApiSchemaDigest(item), urlTemplate: item.httpOperation.urlTemplate as string }
}

export async function callOpenApiTool(source: any, name: string, args: any, authorizeRead?: AuthorizeOpenApiRead): Promise<any> {
  const item = selectedOpenApiTool(source, name)
  const { response, text, uri } = await execute(source, item, args, undefined, authorizeRead)
  return { content: [{ type: 'text', text: text || `HTTP ${response.status}` },
    ...(!response.ok ? [{ type: 'text', text: openApiError(new Error(`HTTP ${response.status} ${response.statusText}`),
      { stage: 'operation', url: uri, method: item.method.toUpperCase(), httpStatus: response.status }).message }] : [])],
    isError: !response.ok, _meta: { [OPENAPI_RESPONSE_META_KEY]: { status: response.status } } }
}

async function readResourceOperation(source: any, item: any, args: any, uri: string, omittedQueryNames?: string[]): Promise<any> {
  const { response, text } = await execute(source, item, args, omittedQueryNames)
  if (!response.ok) throw openApiError(new Error(`HTTP ${response.status} ${response.statusText}`), { stage: 'operation', url: item.uri, method: item.method.toUpperCase(), httpStatus: response.status })
  return { contents: [{ uri, mimeType: response.headers.get('content-type')?.split(';')[0] || 'application/json', text }] }
}

function decodeResourcePathArguments(item: any, args: Record<string, unknown>): Record<string, unknown> {
  const taskId = args.taskId
  if (typeof taskId !== 'string' || !/^[1-9][0-9]{0,15}$/.test(taskId)
    || !['integer', 'number'].includes(item.inputSchema.properties.taskId?.type)
    || !item.parameters.some((parameter: any) => parameter.in === 'path' && parameter.name === 'taskId')) return args
  const value = Number(taskId)
  return Number.isSafeInteger(value) && String(value) === taskId ? { ...args, taskId: value } : args
}

function matchResourceArguments(item: any, request: URL) {
  const template = new URL(item.uri)
  if (request.origin !== template.origin) return
  const expected = template.pathname.split('/').map(decodeURIComponent)
  const actual = request.pathname.split('/')
  if (expected.length !== actual.length) return
  const args: Record<string, string> = Object.create(null)
  if (!expected.every((part, index) => {
    const variable = /^\{([^{}]+)\}$/.exec(part)
    if (variable) { args[variable[1]] = decodeURIComponent(actual[index]); return true }
    return part === decodeURIComponent(actual[index])
  })) return
  const queryNames = item.parameters.filter((parameter: any) => parameter.in === 'query').map((parameter: any) => parameter.name)
  if ([...request.searchParams.keys()].some(name => !queryNames.includes(name) || request.searchParams.getAll(name).length !== 1)) return
  for (const name of queryNames) {
    const value = request.searchParams.get(name)
    if (value !== null) args[name] = value
  }
  return args
}

export async function readOpenApiResource(source: any, uri: string, args?: Record<string, unknown>, options: OpenApiResourceOptions = {}): Promise<any> {
  if (args !== undefined) {
    const resource = [...source.resources, ...source.resourceTemplates].find(item => (item.uri ?? item.uriTemplate) === uri)
    if (!resource) throw new Error('Resource URI 不属于当前 OpenAPI 范围')
    const item = source.operations.get(resource.name)
    return readResourceOperation(source, item, options.uriArguments ? decodeResourcePathArguments(item, args) : args, uri, options.omittedQueryNames)
  }
  const request = new URL(uri)
  if (request.hash) throw new Error('Resource URI 不属于当前 OpenAPI 范围')
  for (const item of source.readable) {
    const matched = matchResourceArguments(item, request)
    if (matched) return readResourceOperation(source, item, decodeResourcePathArguments(item, matched), uri)
  }
  throw new Error('Resource URI 不属于当前 OpenAPI 范围')
}
