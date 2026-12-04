import { createHash } from 'node:crypto'
import { assertConnectionReady } from './connection.ts'
import { DiscoveryBudget, limitedText } from './limits.ts'
import { discover } from './discovery.ts'
import type { OpenApiResourceOptions } from './resource-address.ts'
import { readApiDescription, buildApiRequest, structuredSchema } from '../../platform/plugin/src/mcp/openapi-client.ts'
import { serviceFetch, openApiError, type OpenApiStage } from '../../platform/plugin/src/mcp/openapi-http.ts'

const MAX_DOCUMENT = 2 * 1024 * 1024
const MAX_RESULT = 1024 * 1024
const MAX_VALIDATED_DOCUMENTS = 16
const validatedDocuments = new Map<string, { text: string; etag: string | null; modified: string | null; authenticated: boolean }>()
export const OPENAPI_RESPONSE_META_KEY = 'io.deepseek.dsh/openapi-response'

function requestSignal(server: any): AbortSignal {
  const timeout = AbortSignal.timeout(server.platformTimeoutMs ?? 20_000)
  return server.platformSignal ? AbortSignal.any([server.platformSignal, timeout]) : timeout
}

export function validateSpecUrl(value: string): string {
  const url = new URL(value)
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.hash) {
    throw new Error('OpenAPI 规范地址须为不含凭据和片段的 HTTP(S) URL')
  }
  return url.href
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

export function validateAuthHeader(value: string): string {
  if (!/^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/.test(value)) throw new Error('凭据 Header 字段名无效')
  return value
}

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
  // 不共享登录中的请求信号；目录发现本身已按调用者合并。
  try {
    const response = await serviceFetch(server, validateSpecUrl(server.loginUrl), {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ username: server.loginUsername, password: server.loginPassword }),
      signal: requestSignal(server),
    }, 'authentication')
    if (!response.ok) {
      await response.body?.cancel()
      throw openApiError(new Error(`HTTP ${response.status} ${response.statusText}`), { stage: 'authentication', url: server.loginUrl, method: 'POST', httpStatus: response.status })
    }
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

async function authorizedFetch(server: any, url: URL, init: RequestInit, spec?: any, operation?: any, controlled?: any, stage: OpenApiStage = 'operation') {
  const request = async () => {
    const headers = new Headers(init.headers)
    let credential = server.apiKey || ''
    if (server.authType === 'login') {
      credential = await loginToken(server)
      for (const [name, value] of Object.entries(spec ? authHeaders(spec, operation, credential) :
        { Authorization: credential })) headers.set(name, value)
    } else if (server.authType === 'credential') {
      if (credential) headers.set(validateAuthHeader(server.authHeader ?? 'Authorization'), credential)
    } else {
      for (const [name, value] of Object.entries(spec ? authHeaders(spec, operation, credential) :
        credential ? { Authorization: `Bearer ${credential}` } : {})) headers.set(name, value)
    }
    const dispatch = (signal?: AbortSignal) => {
      for (const [name, value] of Object.entries(server.platformRequestHeaders?.(url.href) ?? {})) headers.set(name, String(value))
      return serviceFetch(server, url, { ...init, signal: signal ?? init.signal, headers, redirect: controlled ? 'error' : init.redirect }, stage)
    }
    const response = controlled && server.platformExecute
      ? await server.platformExecute(controlled, dispatch, init.signal)
      : await dispatch()
    return { response, credential }
  }
  let result = await request()
  // 已派发的业务写请求不因 401 自动重放；规格发现仍可刷新凭据重试。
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
  if (!response.ok) {
    await response.body?.cancel()
    throw openApiError(new Error(`HTTP ${response.status} ${response.statusText}`), { stage, url, httpStatus: response.status })
  }
  const body = await limitedText(response, MAX_DOCUMENT)
  if (key) rememberSpecification(key, response, body, authenticated)
  return body
}

function isResourceOperation(item: any): boolean {
  return item.method === 'get' && !item.body && item.parameters.every((parameter: { name: string; in: string }) =>
    ['path', 'query'].includes(parameter.in) && !structuredSchema(item.inputSchema.properties[parameter.name])
    && (parameter.in !== 'query' || /^[A-Za-z0-9_.-]+$/.test(parameter.name)))
}

async function loadOpenApiDocument(server: any): Promise<any> {
  assertConnectionReady(server)
  const specUrl = validateSpecUrl(server.specUrl)
  const description = await readApiDescription(specUrl, (url, stage) => readSpecification(server, specUrl, url, stage))
  const { spec, base, operations } = description
  const catalogBudget = new DiscoveryBudget(`OpenAPI 服务 ${server.id || new URL(specUrl).host}`)
  const tools: any[] = []
  const resources: any[] = []
  const resourceTemplates: any[] = []
  const readable: any[] = []
  for (const item of operations.values()) {
    const { name, raw, uri, description, inputSchema, httpOperation } = item
    const parameters: { name: string; in: string }[] = item.parameters
    if (isResourceOperation(item)) {
      readable.push(item)
      const info = { name, title: raw.summary, description, httpOperation, mimeType: 'application/json',
        inputSchema: { ...inputSchema, additionalProperties: false } }
      if (parameters.length) {
        const queryNames = parameters.filter(parameter => parameter.in === 'query').map(parameter => parameter.name)
        resourceTemplates.push({ ...info, uriTemplate: httpOperation.urlTemplate
          + (queryNames.length ? `{?${queryNames.join(',')}}` : '') })
      }
      else resources.push({ ...info, uri })
      if (parameters.some(parameter => parameter.in === 'query')) tools.push({ name, title: raw.summary, description, httpOperation, inputSchema })
    } else {
      tools.push({ name, title: raw.summary, description, httpOperation, inputSchema })
    }
  }
  const businessTools = [...tools, ...readable.filter(item => !tools.some(tool => tool.name === item.name)).map(item => ({ name: item.name, title: item.raw.summary,
    description: item.description, httpOperation: item.httpOperation,
    inputSchema: item.inputSchema }))]
  for (const list of [tools, resources, resourceTemplates, businessTools]) for (const item of list) catalogBudget.value(item, item.name)
  return { ...description, tools, businessTools, resources, resourceTemplates, readable, server }
}

export async function execute(source: any, item: any, args: any, omittedQueryNames?: string[]): Promise<{ response: Response; text: string; uri: string }> {
  const { url, init } = buildApiRequest(source, item, args, omittedQueryNames)
  const controlled = { serverId: source.server.id, operationId: item.name, kind: 'write',
    target: url.href, method: item.method.toUpperCase(), args,
    schemaDigest: createHash('sha256').update(JSON.stringify(item.raw)).digest('hex') }
  const { response, credential } = await authorizedFetch(source.server, url, { ...init,
    signal: requestSignal(source.server) }, source.spec, item.raw, controlled)
  const raw = await limitedText(response, MAX_RESULT)
  let text = raw
  for (const secret of [credential, source.server.apiKey, source.server.loginPassword]) {
    if (secret) text = text.replaceAll(secret, '[redacted]')
  }
  return { response, text, uri: url.href }
}

export async function callOpenApiTool(source: any, name: string, args: any): Promise<any> {
  const item = source.operations.get(name)
  if (!item || source.readable.includes(item) && !source.server.platformToolResources
    && !source.tools.some((tool: any) => tool.name === name)) throw new Error('工具不属于当前 OpenAPI 范围')
  const { response, text, uri } = await execute(source, item, args)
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
  // Resource URI 的路径变量是文本。仅将可以精确表示的纯数值契约转回数字。
  return Number.isSafeInteger(value) && String(value) === taskId ? { ...args, taskId: value } : args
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
    const template = new URL(item.uri)
    if (request.origin !== template.origin) continue
    const expected = template.pathname.split('/').map(decodeURIComponent)
    const actual = request.pathname.split('/')
    if (expected.length !== actual.length) continue
    const args: Record<string, string> = Object.create(null)
    if (!expected.every((part, index) => {
      const variable = /^\{([^{}]+)\}$/.exec(part)
      if (variable) { args[variable[1]] = decodeURIComponent(actual[index]); return true }
      return part === decodeURIComponent(actual[index])
    })) continue
    const queryNames = item.parameters.filter((parameter: any) => parameter.in === 'query').map((parameter: any) => parameter.name)
    if ([...request.searchParams.keys()].some(name => !queryNames.includes(name) || request.searchParams.getAll(name).length !== 1)) continue
    for (const name of queryNames) {
      const value = request.searchParams.get(name)
      if (value !== null) args[name] = value
    }
    return readResourceOperation(source, item, decodeResourcePathArguments(item, args), uri)
  }
  throw new Error('Resource URI 不属于当前 OpenAPI 范围')
}
