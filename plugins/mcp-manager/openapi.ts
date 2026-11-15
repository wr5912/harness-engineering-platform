import { createHash } from 'node:crypto'
import { assertConnectionReady } from './connection.ts'
import { DiscoveryBudget, MAX_CATALOG_ITEMS, limitedText } from './limits.ts'
import { discover } from './discovery.ts'
import { schemaAnnotations } from '../../platform/plugin/src/mcp/openapi.ts'

const MAX_DOCUMENT = 2 * 1024 * 1024
const MAX_RESULT = 1024 * 1024
const methods = new Set(['get', 'post', 'put', 'patch', 'delete'])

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

function resolveObject(spec: any, value: any): any {
  if (!value?.$ref) return value
  const path = String(value.$ref).split('/')
  if (path[0] !== '#' || path[1] !== 'components') throw new Error(`不支持的 OpenAPI 引用：${value.$ref}`)
  const target = path.slice(1).reduce((item, part) => item?.[part.replace(/~1/g, '/').replace(/~0/g, '~')], spec)
  if (!target) throw new Error(`OpenAPI 引用不存在：${value.$ref}`)
  return target
}

const structuredSchemas = new WeakSet<object>()

function schemaOf(spec: any, value: any, budget: DiscoveryBudget, location: string, seen = new Set<string>(), depth = 0): any {
  budget.node(depth, location)
  // shortcut: 仅保留 DSH 支持的约束；需要严格校验完整 OpenAPI Schema 时扩展 Runtime 子集。
  if (!value || typeof value !== 'object') return {}
  if (value.$ref) {
    const prefix = '#/components/schemas/'
    if (!String(value.$ref).startsWith(prefix)) throw new Error(`不支持的 Schema 引用：${value.$ref}`)
    const name = String(value.$ref).slice(prefix.length)
    const original = spec.components?.schemas?.[name]
    if (!original) throw new Error(`Schema 不存在：${name}`)
    // shortcut: 递归引用退化为任意 JSON；需要保留递归约束时再扩展 DSH Schema 支持。
    if (seen.has(name)) return {}
    const result = schemaOf(spec, original, budget, `${location} -> ${name}`, new Set([...seen, name]), depth + 1)
    const annotations = schemaAnnotations(value)
    for (const [key, item] of Object.entries(annotations)) budget.value(item, `${location}.${key}`, depth)
    return Object.assign(result, annotations)
  }
  const type = value.type ?? (value.properties ? 'object' : value.items ? 'array' : undefined)
  const result: any = schemaAnnotations(value)
  for (const [key, item] of Object.entries(result)) budget.value(item, `${location}.${key}`, depth)
  if (['object', 'array', 'string', 'number', 'integer', 'boolean', 'null'].includes(type)) result.type = type
  // 结构类型用于判断 URI 能否承载参数；不改变原有公开 Schema 子集。
  if ((Array.isArray(type) ? type : [type]).some(item => ['object', 'array'].includes(item))) structuredSchemas.add(result)
  for (const key of ['oneOf', 'anyOf', 'allOf']) if (Array.isArray(value[key])) {
    for (const [index, item] of value[key].entries()) {
      if (structuredSchemas.has(schemaOf(spec, item, budget, `${location}.${key}[${index}]`, seen, depth + 1))) structuredSchemas.add(result)
    }
  }
  if (result.type === 'object') {
    result.properties = Object.fromEntries(Object.entries(value.properties ?? {}).map(([key, item]) => {
      budget.value(key, location, depth)
      return [key, schemaOf(spec, item, budget, location, seen, depth + 1)]
    }))
    if (Array.isArray(value.required)) { budget.value(value.required, location, depth); result.required = value.required }
    if (typeof value.additionalProperties === 'boolean') result.additionalProperties = value.additionalProperties
  } else if (result.type === 'array' && value.items) result.items = schemaOf(spec, value.items, budget, location, seen, depth + 1)
  else if (['string', 'number', 'integer', 'boolean', 'null'].includes(result.type)) {
    const matches = (item: any) => result.type === 'null' ? item === null :
      result.type === 'integer' ? Number.isInteger(item) : typeof item === result.type
    if (Array.isArray(value.enum) && value.enum.length && value.enum.every(matches)) { budget.value(value.enum, location, depth); result.enum = value.enum }
    if (value.const !== undefined && matches(value.const) && (!result.enum || result.enum.includes(value.const))) { budget.value(value.const, location, depth); result.const = value.const }
  }
  return result
}

function operationUrl(base: URL, path: string): URL {
  return new URL(`${base.pathname.replace(/\/$/, '')}${path}`, base.origin)
}

function operationSchema(spec: any, parameters: any[], body: any, budget: DiscoveryBudget, location: string): any {
  const properties: Record<string, any> = {}
  const required: string[] = []
  for (const parameter of parameters) {
    budget.value(parameter.name, location)
    properties[parameter.name] = schemaOf(spec, parameter.schema ?? { type: 'string' }, budget, location)
    if (parameter.example !== undefined) {
      budget.value(parameter.example, `${location}.${parameter.name}.example`)
      properties[parameter.name].example = parameter.example
    }
    if (parameter.examples) {
      const examples = Object.values(parameter.examples).filter((item: any) => item && Object.hasOwn(item, 'value')).map((item: any) => item.value)
      budget.value(examples, `${location}.${parameter.name}.examples`)
      properties[parameter.name].examples = examples
    }
    // SOC发现路径ID以十进制字符串返回；int64不能经过JS Number截断。
    if (parameter.in === 'path' && parameter.name === 'taskId' && parameter.schema?.type === 'integer' && parameter.schema?.format === 'int64') {
      properties[parameter.name] = { oneOf: [
        { type: 'string', pattern: '^[1-9][0-9]{0,18}$' },
        { type: 'integer', minimum: 1, maximum: Number.MAX_SAFE_INTEGER },
      ] }
    }
    if (parameter.description) { budget.value(parameter.description, location); properties[parameter.name].description = parameter.description }
    if (parameter.required || parameter.in === 'path') required.push(parameter.name)
  }
  if (body) {
    const content = body.content?.['application/json']
    if (!content) throw new Error('当前仅支持 application/json 请求体')
    properties.body = schemaOf(spec, content.schema ?? { type: 'object' }, budget, location)
    if (body.required) required.push('body')
  }
  return { type: 'object', properties, ...(required.length ? { required: [...new Set(required)] } : {}) }
}

function authHeaders(spec: any, operation: any, apiKey?: string): Record<string, string> {
  if (!apiKey) return {}
  const names = Object.keys((operation.security ?? spec.security ?? [])[0] ?? {})
  if (!names.length) return { Authorization: `Bearer ${apiKey}` }
  const scheme = spec.components?.securitySchemes?.[names[0]]
  if (scheme?.type === 'apiKey' && scheme.in === 'header') return { [scheme.name]: apiKey }
  if (scheme?.type === 'http' && scheme.scheme?.toLowerCase() === 'bearer') return { Authorization: `Bearer ${apiKey}` }
  throw new Error('当前仅支持 Header API Key 或 Bearer 认证')
}

export function validateAuthHeader(value: string): string {
  if (!/^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/.test(value)) throw new Error('凭据 Header 字段名无效')
  return value
}

const loginCache = new Map<string, { config: string; token?: string }>()

function loginState(server: any) {
  const id = String(server.id || server.specUrl)
  const config = JSON.stringify([server.specUrl, server.loginUrl, server.loginUsername, server.loginPassword, server.loginTokenPath])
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
    const response = await fetch(validateSpecUrl(server.loginUrl), {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ username: server.loginUsername, password: server.loginPassword }),
      signal: requestSignal(server),
    })
    if (!response.ok) throw new Error(`登录授权失败：HTTP ${response.status}`)
    const result = JSON.parse(await limitedText(response, MAX_RESULT))
    const token = String(server.loginTokenPath || 'token').split('.').reduce((value: any, part: string) => value?.[part], result)
    if (typeof token !== 'string' || !token) throw new Error('登录响应缺少凭据字段')
    state.token = token
    return token
}

async function authorizedFetch(server: any, url: URL, init: RequestInit, spec?: any, operation?: any, controlled?: any) {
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
      return fetch(url, { ...init, signal: signal ?? init.signal, headers, redirect: controlled ? 'error' : init.redirect })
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
  return discover(server, 'openapi', loadOpenApiDocument).then(source => ({ ...source, server }))
}

async function loadOpenApiDocument(server: any): Promise<any> {
  assertConnectionReady(server)
  const specUrl = validateSpecUrl(server.specUrl)
  let response = await fetch(specUrl, { signal: requestSignal(server) })
  let retriedWithAuth = false
  if ([401, 403].includes(response.status) && (server.authType === 'login' || server.apiKey)) {
    await response.body?.cancel()
    response = (await authorizedFetch(server, new URL(specUrl), { signal: requestSignal(server) })).response
    retriedWithAuth = true
  }
  if (!response.ok) throw new Error(`读取 OpenAPI 规范失败：HTTP ${response.status}（${retriedWithAuth ? '凭据重试' : '匿名访问'}）`)
  const spec = JSON.parse(await limitedText(response, MAX_DOCUMENT))
  const source = `OpenAPI 服务 ${server.id || new URL(specUrl).host}`
  const schemaBudget = new DiscoveryBudget(source), catalogBudget = new DiscoveryBudget(source)
  if (!spec.openapi || !spec.paths || typeof spec.paths !== 'object') throw new Error('OpenAPI 规范缺少 openapi 或 paths')
  const base = new URL(spec.servers?.[0]?.url ?? '/', specUrl)
  if (!['http:', 'https:'].includes(base.protocol) || base.username || base.password || base.search || base.hash) {
    throw new Error('OpenAPI servers[0].url 无效')
  }
  const tools: any[] = []
  const resources: any[] = []
  const resourceTemplates: any[] = []
  const operations = new Map<string, any>()
  const readable: any[] = []
  for (const [path, pathItem] of Object.entries(spec.paths) as [string, any][]) {
    for (const [method, raw] of Object.entries(pathItem) as [string, any][]) {
      if (!methods.has(method)) continue
      const name = String(raw.operationId || `${method}_${path}`).replace(/[^A-Za-z0-9_.-]/g, '_')
      if (operations.size >= MAX_CATALOG_ITEMS) catalogBudget.fail('操作数', MAX_CATALOG_ITEMS, name)
      if (operations.has(name)) throw new Error(`OpenAPI 操作名重复：${name}`)
      const parameters = [...(pathItem.parameters ?? []), ...(raw.parameters ?? [])].map(item => resolveObject(spec, item))
      const body = raw.requestBody ? resolveObject(spec, raw.requestBody) : undefined
      const uri = operationUrl(base, path).href
      const description = raw.summary || raw.description || `${method.toUpperCase()} ${path}`
      const inputSchema = operationSchema(spec, parameters, body, schemaBudget, name)
      const httpOperation = { method: method.toUpperCase(), path, urlTemplate: uri.replace(/%7B/gi, '{').replace(/%7D/gi, '}') }
      const item = { name, method, path, parameters, body, raw, uri, description, httpOperation, inputSchema }
      operations.set(name, item)
      const queryReadable = method === 'get' && parameters.some(parameter => parameter.in === 'query')
      if (method === 'get' && !body && parameters.every(parameter => ['path', 'query'].includes(parameter.in)
        && !structuredSchemas.has(inputSchema.properties[parameter.name])
        && (parameter.in !== 'query' || /^[A-Za-z0-9_.-]+$/.test(parameter.name)))) {
        readable.push(item)
        const info = { name, title: raw.summary, description, httpOperation, mimeType: 'application/json',
          inputSchema: { ...inputSchema, additionalProperties: false } }
        if (parameters.length) {
          const queryNames = parameters.filter(parameter => parameter.in === 'query').map(parameter => parameter.name)
          resourceTemplates.push({ ...info, uriTemplate: httpOperation.urlTemplate
            + (queryNames.length ? `{?${queryNames.join(',')}}` : '') })
        }
        else resources.push({ ...info, uri })
        if (queryReadable) tools.push({ name, title: raw.summary, description, httpOperation, inputSchema })
      } else {
        tools.push({ name, title: raw.summary, description, httpOperation, inputSchema })
      }
    }
  }
  const businessTools = [...tools, ...readable.filter(item => !tools.some(tool => tool.name === item.name)).map(item => ({ name: item.name, title: item.raw.summary,
    description: item.description, httpOperation: item.httpOperation,
    inputSchema: item.inputSchema }))]
  for (const list of [tools, resources, resourceTemplates, businessTools]) for (const item of list) catalogBudget.value(item, item.name)
  return { spec, base, tools, businessTools, resources, resourceTemplates, operations, readable, server }
}

async function execute(source: any, item: any, args: any): Promise<{ response: Response; text: string; uri: string }> {
  const url = operationUrl(source.base, item.path)
  for (const parameter of item.parameters) {
    const value = args?.[parameter.name]
    if (value === undefined || value === null) {
      if (parameter.required || parameter.in === 'path') throw new Error(`缺少参数：${parameter.name}`)
      continue
    }
    if (parameter.in === 'path') url.pathname = url.pathname.replace(encodeURIComponent(`{${parameter.name}}`), encodeURIComponent(String(value)))
    if (parameter.in === 'query') for (const entry of Array.isArray(value) ? value : [value]) url.searchParams.append(parameter.name, String(entry))
  }
  const headers: Record<string, string> = {}
  for (const parameter of item.parameters.filter((entry: any) => entry.in === 'header')) {
    if (args?.[parameter.name] !== undefined) headers[parameter.name] = String(args[parameter.name])
  }
  if (item.body) headers['content-type'] = 'application/json'
  const controlled = { serverId: source.server.id, operationId: item.name, kind: 'write',
    target: url.href, method: item.method.toUpperCase(), args,
    schemaDigest: createHash('sha256').update(JSON.stringify(item.raw)).digest('hex') }
  const { response, credential } = await authorizedFetch(source.server, url, { method: item.method.toUpperCase(), headers,
    body: item.body && args?.body !== undefined ? JSON.stringify(args.body) : undefined,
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
  const { response, text } = await execute(source, item, args)
  return { content: [{ type: 'text', text: text || `HTTP ${response.status}` }], isError: !response.ok }
}

async function readResourceOperation(source: any, item: any, args: any, uri: string): Promise<any> {
  const { response, text } = await execute(source, item, args)
  if (!response.ok) throw new Error(`Resource 读取失败：HTTP ${response.status}`)
  return { contents: [{ uri, mimeType: response.headers.get('content-type')?.split(';')[0] || 'application/json', text }] }
}

export async function readOpenApiResource(source: any, uri: string, args?: Record<string, unknown>): Promise<any> {
  if (args !== undefined) {
    const resource = [...source.resources, ...source.resourceTemplates].find(item => (item.uri ?? item.uriTemplate) === uri)
    if (!resource) throw new Error('Resource URI 不属于当前 OpenAPI 范围')
    return readResourceOperation(source, source.operations.get(resource.name), args, uri)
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
    return readResourceOperation(source, item, args, uri)
  }
  throw new Error('Resource URI 不属于当前 OpenAPI 范围')
}
