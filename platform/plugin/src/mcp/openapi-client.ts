import { createHash as createSpecHash } from 'node:crypto'
import { deserialize as deserializeResolvedSpec, serialize as serializeResolvedSpec } from 'node:v8'
import Swagger from 'swagger-client'
import converter from 'swagger-converter'
import RefParser from '@apidevtools/json-schema-ref-parser'
import yaml from 'js-yaml'
import { Headers as HttpHeaders, Response as HttpResponse } from 'undici'
import { DiscoveryBudget, MAX_CATALOG_BYTES, MAX_CATALOG_ITEMS } from '../../../../plugins/mcp-manager/limits.ts'
import { openApiError, safeUrl, type OpenApiStage } from './openapi-http.ts'

type Reader = (url: string, stage: OpenApiStage) => Promise<string>
export type SkippedOpenApiOperation = {
  method: string; path: string; operationId: string; pointer: string
  code: 'unsupported-form-data' | 'unsupported-upload-body'; reason: string
  parameters?: { name: string; in: string; type: string }[]; mediaTypes?: string[]
}
export type OpenApiDiscovery = { totalOperations: number; availableOperations: number; skippedOperations: SkippedOpenApiOperation[] }
export type ApiDescription = { spec: any; base: URL; specUrl: string; version: string; operations: Map<string, any>; documents: Record<string, string>; discovery: OpenApiDiscovery }
const methods = new Set(['get', 'head', 'post', 'put', 'patch', 'delete', 'options', 'trace', 'query'])
const versions = new Set(['1.0', '1.1', '1.2', '2.0', '3.0.0', '3.0.1', '3.0.2', '3.0.3', '3.0.4', '3.1.0', '3.1.1', '3.1.2', '3.2.0'])
const MAX_CACHED_SPECS = 16
const MAX_CACHED_SPEC_BYTES = 2 * 1024 * 1024
const resolvedSpecs = new Map<string, { digest: string; bytes: Buffer }>()

function parse(text: string, url: string) {
  let document: any
  try { document = yaml.load(text, { schema: (yaml as any).JSON_SCHEMA }) as any }
  catch (error: any) { throw openApiError(new Error(`JSON/YAML 语法错误：${error.reason ?? '无法解析'}${error.mark ? `，行 ${error.mark.line + 1} 列 ${error.mark.column + 1}` : ''}`), { stage: 'specification', url }) }
  // 在第三方解析器展开前核算实际使用的引用；未使用模型不影响工具目录。
  const budget = new DiscoveryBudget(`OpenAPI 文档 ${safeUrl(url)}`), branch = new Set<any>()
  budget.value(document, '$')
  const visit = (value: any, depth: number, path: string) => {
    budget.node(depth, path)
    if (!value || typeof value !== 'object' || branch.has(value)) return
    branch.add(value)
    if (typeof value.$ref === 'string' && value.$ref.startsWith('#/')) {
      const target = value.$ref.slice(2).split('/').reduce((item: any, part: string) => item?.[part.replace(/~1/g, '/').replace(/~0/g, '~')], document)
      visit(target, depth + 1, '$ref')
    }
    for (const [key, child] of Object.entries(value)) {
      const next = `${path}/${key}`
      if (next !== '#/definitions' && next !== '#/components/schemas') visit(child, depth + 1, next)
    }
    branch.delete(value)
  }
  visit(document, 0, '#')
  return document
}

async function resolveModernSpec(spec: any, specUrl: string, read: Reader) {
  // externalValue 是示例附件，不在发现工具时下载。
  const examples: { path: string[]; url: string }[] = []
  const detachExamples = (value: any, path: string[] = []) => {
    if (!value || typeof value !== 'object') return
    for (const [key, child] of Object.entries(value)) {
      if (key === 'examples' && child && !Array.isArray(child)) {
        for (const [name, example] of Object.entries(child)) if (example && typeof example === 'object' && typeof (example as any).externalValue === 'string') {
          examples.push({ path: [...path, key, name], url: (example as any).externalValue })
          delete (example as any).externalValue
        }
      }
      detachExamples(child, [...path, key])
    }
  }
  detachExamples(spec)
  const resolved = await Swagger.resolve({ spec, url: specUrl, requestInterceptor: (request: any) => ({ ...request,
    userFetch: async (url: string) => {
      // ApiDOM 在内部删除 content-type，必须提供可修改的响应头。
      const response = new HttpResponse(await read(url, 'reference'), { status: 200, headers: new HttpHeaders() })
      response.headers.delete('content-type')
      return response
    } }) })
  if (resolved.errors?.length) throw new AggregateError(resolved.errors, 'OpenAPI 引用解析失败')
  const seen = new Set<any>()
  const localize = (value: any) => {
    if (!value || typeof value !== 'object' || seen.has(value)) return
    seen.add(value)
    if (typeof value.$ref === 'string' && value.$ref.startsWith(`${specUrl}#/`)) value.$ref = value.$ref.slice(specUrl.length)
    for (const child of Object.values(value)) localize(child)
  }
  localize(resolved.spec)
  for (const example of examples) {
    const target = example.path.reduce((value: any, key) => value?.[key], resolved.spec)
    if (target) target.externalValue = example.url
  }
  return resolved.spec
}

/** 两个 MCP 入口共用开源版本策略与请求构造，仅补齐已实测的上游缺口。 */
export async function readApiDescription(specUrl: string, reader: Reader): Promise<ApiDescription> {
  const documents: Record<string, string> = Object.create(null)
  let bytes = 0
  let readFailure: unknown
  const read = async (url: string, stage: OpenApiStage) => {
    if (documents[url] !== undefined) return documents[url]
    if (Object.keys(documents).length >= MAX_CATALOG_ITEMS) throw openApiError(new Error('引用文件数超过 2000'), { stage, url })
    let text: string
    try { text = await reader(url, stage) }
    catch (error) { readFailure = openApiError(error, { stage, url }); throw readFailure }
    bytes += Buffer.byteLength(text)
    if (bytes > MAX_CATALOG_BYTES) throw openApiError(new Error(`规范与引用累计超过 ${MAX_CATALOG_BYTES} 字节`), { stage, url })
    documents[url] = text
    return text
  }
  let spec = parse(await read(specUrl, 'specification'), specUrl)
  const version = String(spec?.swaggerVersion ?? spec?.swagger ?? spec?.openapi ?? '')
  if (!versions.has(version)) throw openApiError(new Error(`不支持的规范版本：${version || '未声明 swaggerVersion / swagger / openapi'}`), { stage: 'specification', url: specUrl, version })
  try {
    if (version.startsWith('1.')) spec = await convertLegacy(spec, specUrl, read)
    if (!spec.paths || typeof spec.paths !== 'object') throw new Error('接口规范缺少 paths')
    if (spec.swagger === '2.0' || String(spec.openapi).startsWith('3.0.')) {
      // Swagger Client 的旧策略共享全局引用缓存；独立实例避免同 URL 的凭据串用。
      spec = await new RefParser().dereference(specUrl, spec, {
        resolve: { file: false, http: { order: 1, canRead: /^https?:/i, read: (file: any) => read(file.url, 'reference') } },
        dereference: { circular: 'ignore', excludedPathMatcher: path => path === '#/definitions' || path === '#/components/schemas' },
      })
    } else {
      // 每次重新下载原文。外部引用的结果取决于调用者凭据，只有独立文档可以复用解析结果。
      const digest = createSpecHash('sha256').update(documents[specUrl]).digest('hex')
      const cached = resolvedSpecs.get(specUrl)
      if (cached?.digest === digest) {
        spec = deserializeResolvedSpec(cached.bytes)
      } else {
        spec = await resolveModernSpec(spec, specUrl, read)
        if (!readFailure && Object.keys(documents).length === 1) {
          const resolvedBytes = serializeResolvedSpec(spec)
          if (resolvedBytes.length <= MAX_CACHED_SPEC_BYTES) {
            resolvedSpecs.delete(specUrl)
            resolvedSpecs.set(specUrl, { digest, bytes: resolvedBytes })
            if (resolvedSpecs.size > MAX_CACHED_SPECS) resolvedSpecs.delete(resolvedSpecs.keys().next().value!)
          }
        }
      }
    }
  } catch (error) { throw openApiError(readFailure ?? error, { stage: version.startsWith('1.') ? 'conversion' : 'reference', url: specUrl, version }) }
  const operations = new Map<string, any>()
  const discovery: OpenApiDiscovery = { totalOperations: 0, availableOperations: 0, skippedOperations: [] }
  const budget = new DiscoveryBudget(`OpenAPI 服务 ${safeUrl(specUrl)}`)
  for (const [path, pathItem] of Object.entries(spec.paths) as [string, any][]) {
    const entries = [...Object.entries(pathItem).filter(([method]) => methods.has(method)), ...Object.entries(pathItem.additionalOperations ?? {})]
    for (const [method, raw] of entries as [string, any][]) {
      if (!raw || typeof raw !== 'object') continue
      const name = String(raw.operationId || `${method}_${path}`).replace(/[^A-Za-z0-9_.-]/g, '_')
      if (++discovery.totalOperations > MAX_CATALOG_ITEMS) budget.fail('操作数', MAX_CATALOG_ITEMS, name)
      const combined = new Map<string, any>()
      for (const parameter of [...(pathItem.parameters ?? []), ...(raw.parameters ?? [])]) combined.set(`${parameter.in}:${parameter.name}`, parameter)
      const parameters = [...combined.values()].filter(parameter => parameter.in !== 'body')
      const bodyParameter = [...combined.values()].find(parameter => parameter.in === 'body')
      const body = raw.requestBody ?? (bodyParameter ? { required: bodyParameter.required,
        content: Object.fromEntries((raw.consumes ?? spec.consumes ?? ['application/json']).map((type: string) => [type, { schema: bodyParameter.schema }])) } : undefined)
      // 按完整接口隔离能力限制，不删除参数后发布一个无法正确调用的工具。
      const unsupported = unsupportedInput(parameters, body)
      if (unsupported) {
        discovery.skippedOperations.push({ method: method.toUpperCase(), path, operationId: String(raw.operationId || name),
          pointer: `/paths/${path.replace(/~/g, '~0').replace(/\//g, '~1')}/${method}`, ...unsupported })
        continue
      }
      if (operations.has(name)) throw new Error(`OpenAPI 操作名重复：${name}`)
      try {
        const inputSchema = operationSchema(spec, parameters, body, budget, name)
        const base = new URL(raw['x-hep-base-url'] ?? Swagger.getBaseUrl({ spec, contextUrl: specUrl, pathName: path, method, operation: raw }), specUrl)
        if (!['http:', 'https:'].includes(base.protocol) || base.username || base.password || base.search || base.hash) throw new Error('接口 servers / host / basePath 地址无效')
        const uri = new URL(`${base.pathname.replace(/\/$/, '')}${path}`, base.origin).href
        const httpOperation = { method: method.toUpperCase(), path, urlTemplate: uri.replace(/%7B/gi, '{').replace(/%7D/gi, '}') }
        operations.set(name, { name, method, path, raw, parameters, body, bodyParameter, base, uri, httpOperation,
          inputSchema, description: raw.summary || raw.description || `${method.toUpperCase()} ${path}` })
      } catch (error) { throw openApiError(error, { stage: 'schema', url: specUrl, version, pointer: `/paths/${path}/${method}` }) }
    }
  }
  const base = operations.values().next().value?.base ?? new URL('/', specUrl)
  discovery.availableOperations = operations.size
  return { spec, base, specUrl, version, operations, documents, discovery }
}

function legacyBounds(source: any, target: any) {
  if (!source || !target) return
  const values = source.allowableValues
  if (values?.valueType === 'LIST') target.enum = values.values
  if (values?.valueType === 'RANGE') {
    if (values.min !== undefined) target.minimum = Number(values.min)
    if (values.max !== undefined) target.maximum = Number(values.max)
  }
}

async function convertLegacy(listing: any, url: string, read: Reader) {
  const declarations: any[] = listing.apis?.some((api: any) => Array.isArray(api.operations)) ? [listing] : []
  if (!declarations.length) {
    const urls = converter.listApiDeclarations(url, listing)
    // 顺序读取遵循完整发现期限，避免一个目录无限放大并发。
    for (const declarationUrl of Object.values(urls) as string[]) declarations.push(parse(await read(declarationUrl, 'reference'), declarationUrl))
  }
  const result: any = { swagger: '2.0', info: { title: listing.info?.title ?? 'Swagger', version: listing.apiVersion ?? '1' }, paths: {}, definitions: {}, securityDefinitions: {} }
  for (const [index, declaration] of declarations.entries()) {
    if (!['1.0', '1.1', '1.2'].includes(declaration.swaggerVersion)) throw new Error(`旧版声明版本无效：${declaration.swaggerVersion}`)
    // 每个声明单独转换：保留不同 basePath，并隔离同名模型。
    const converted = converter.convert({ ...declaration, authorizations: listing.authorizations ?? declaration.authorizations }, {})
    const securityNames = new Map(Object.keys(converted.securityDefinitions ?? {}).map(name => [name, `resource${index}_${name}`]))
    for (const [name, security] of Object.entries(converted.securityDefinitions ?? {})) result.securityDefinitions[securityNames.get(name)!] = security
    const names = new Map<string, string>(Object.keys(converted.definitions ?? {}).map(name => [name, `resource${index}_${name}`]))
    const rewrite = (value: any): any => {
      if (Array.isArray(value)) return value.map(rewrite)
      if (!value || typeof value !== 'object') return value
      return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, key === '$ref' && typeof item === 'string' && item.startsWith('#/definitions/')
        ? `#/definitions/${names.get(item.slice('#/definitions/'.length)) ?? item.slice('#/definitions/'.length)}` : rewrite(item)]))
    }
    for (const [modelName, model] of Object.entries(declaration.models ?? {}) as [string, any][]) {
      const target = converted.definitions?.[modelName]
      for (const [field, property] of Object.entries(model.properties ?? {})) legacyBounds(property, target?.properties?.[field])
    }
    for (const api of declaration.apis ?? []) for (const operation of api.operations ?? []) {
      const method = String(operation.method ?? operation.httpMethod).toLowerCase()
      const target = converted.paths?.[api.path]?.[method]
      if (target) {
        target['x-hep-base-url'] = declaration.basePath
        if (target.security) target.security = target.security.map((requirement: any) => Object.fromEntries(Object.entries(requirement).map(([name, scopes]) => [securityNames.get(name) ?? name, scopes])))
        for (const parameter of operation.parameters ?? []) legacyBounds(parameter, target.parameters?.find((item: any) => item.name === parameter.name))
      }
    }
    for (const [name, model] of Object.entries(converted.definitions ?? {})) result.definitions[names.get(name)!] = rewrite(model)
    for (const [path, item] of Object.entries(converted.paths) as [string, any][]) {
      result.paths[path] ??= {}
      for (const [method, operation] of Object.entries(item)) {
        if (result.paths[path][method]) throw new Error(`旧版声明存在冲突的操作：${method} ${path}`)
        result.paths[path][method] = rewrite(operation)
      }
    }
  }
  return result
}

/** 保留约束；递归引用明确报错，不能静默退化为任意 JSON。 */
function schemaOf(spec: any, value: any, budget: DiscoveryBudget, location: string, seen = new Set<any>(), depth = 0): any {
  budget.node(depth, location)
  if (typeof value === 'boolean') return value
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error(`Schema 结构无效：${location}`)
  if (seen.has(value)) throw new Error(`当前工具参数不支持递归 Schema：${location}`)
  if (value.$dynamicRef || value.$recursiveRef) throw new Error(`当前工具参数不支持动态或递归引用：${location}`)
  const next = new Set([...seen, value])
  if (value.$ref) {
    if (!String(value.$ref).startsWith('#/')) throw new Error(`未解析的 Schema 引用：${value.$ref}`)
    const target = String(value.$ref).slice(2).split('/').reduce((item: any, part: string) => item?.[part.replace(/~1/g, '/').replace(/~0/g, '~')], spec)
    if (target === undefined) throw new Error(`Schema 引用不存在：${value.$ref}`)
    const { $ref, ...siblings } = value
    const resolved = schemaOf(spec, target, budget, `${location} -> ${$ref}`, next, depth + 1)
    if (!Object.keys(siblings).length) return resolved
    const siblingSchema = schemaOf(spec, siblings, budget, location, next, depth + 1)
    return typeof resolved === 'boolean' ? { allOf: [resolved, siblingSchema] } : { ...resolved, ...siblingSchema }
  }
  const result: any = {}
  for (const [key, item] of Object.entries(value)) {
    if (key === 'nullable') continue
    if (['properties', 'patternProperties', '$defs', 'definitions', 'dependentSchemas'].includes(key)) {
      result[key] = Object.fromEntries(Object.entries(item as any).map(([name, child]) => [name, schemaOf(spec, child, budget, `${location}.${key}.${name}`, next, depth + 1)]))
    } else if (['allOf', 'oneOf', 'anyOf', 'prefixItems'].includes(key)) {
      result[key] = (item as any[]).map((child, i) => schemaOf(spec, child, budget, `${location}.${key}[${i}]`, next, depth + 1))
    } else if (['items', 'contains', 'not', 'if', 'then', 'else', 'additionalProperties', 'unevaluatedProperties', 'unevaluatedItems', 'propertyNames'].includes(key)) {
      result[key] = schemaOf(spec, item, budget, `${location}.${key}`, next, depth + 1)
    } else { budget.value(item, `${location}.${key}`, depth); result[key] = item }
  }
  for (const [exclusive, inclusive] of [['exclusiveMinimum', 'minimum'], ['exclusiveMaximum', 'maximum']]) {
    if (typeof result[exclusive] !== 'boolean') continue
    if (result[exclusive] && typeof result[inclusive] === 'number') { result[exclusive] = result[inclusive]; delete result[inclusive] }
    else delete result[exclusive]
  }
  if (value.nullable === true) {
    if (result.type) result.type = [...new Set([...(Array.isArray(result.type) ? result.type : [result.type]), 'null'])]
    else return { anyOf: [result, { type: 'null' }] }
  }
  return result
}

function jsonContent(content: any) {
  return Object.entries(content ?? {}).find(([type]) => /^application\/(?:[\w.+-]+\+)?json(?:;|$)/i.test(type)) as [string, any] | undefined
}

function unsupportedInput(parameters: any[], body: any): Pick<SkippedOpenApiOperation, 'code' | 'reason' | 'parameters' | 'mediaTypes'> | undefined {
  const form = parameters.filter(parameter => parameter.in === 'formData')
  if (form.length) return { code: 'unsupported-form-data', reason: '当前不支持表单或文件上传参数，已跳过整个接口',
    parameters: form.map(parameter => ({ name: parameter.name, in: parameter.in, type: parameter.type ?? parameter.schema?.type ?? '未声明' })) }
  if (body && !jsonContent(body.content)) {
    const content = Object.entries(body.content ?? {}) as [string, any][]
    if (content.some(([type, value]) => /^(?:multipart\/|application\/(?:x-www-form-urlencoded|octet-stream)(?:;|$))/i.test(type)
      || value?.schema?.type === 'file' || ['binary', 'base64'].includes(value?.schema?.format))) {
      return { code: 'unsupported-upload-body', reason: '当前不支持表单或文件上传请求体，已跳过整个接口', mediaTypes: content.map(([type]) => type) }
    }
  }
}

const maxInt64 = '9223372036854775807'
const positiveInt64TaskPath = (parameter: any) => parameter.in === 'path' && parameter.name === 'taskId'
  && parameter.schema?.type === 'integer' && parameter.schema?.format === 'int64'

function acceptsTaskPathValue(parameter: any, schema: any, value: unknown) {
  if (positiveInt64TaskPath(parameter) && typeof value === 'string') {
    return /^[1-9][0-9]{0,18}$/.test(value) && (value.length < maxInt64.length || value <= maxInt64)
  }
  if (schema.type === 'string') {
    if (typeof value !== 'string') return false
    const length = schema.minLength !== undefined || schema.maxLength !== undefined ? [...value].length : value.length
    return !(length < schema.minLength || length > schema.maxLength)
      && (schema.pattern === undefined || new RegExp(schema.pattern, 'u').test(value))
  }
  return !(positiveInt64TaskPath(parameter) || ['number', 'integer'].includes(schema.type))
    || Number.isSafeInteger(value) && Number(value) > 0
}

function operationSchema(spec: any, parameters: any[], body: any, budget: DiscoveryBudget, location: string) {
  const properties: Record<string, any> = Object.create(null), required: string[] = []
  for (const parameter of parameters) {
    if (!['path', 'query', 'header', 'cookie', 'querystring'].includes(parameter.in)) throw new Error(`不支持的参数位置：${parameter.in}`)
    if (Object.hasOwn(properties, parameter.name) || body && parameter.name === 'body') throw new Error(`参数名冲突：${parameter.name}；当前 MCP 使用平面参数与 body`)
    const fromContent = parameter.content ? Object.values(parameter.content)[0] as any : undefined
    const value = parameter.schema ?? fromContent?.schema ?? Object.fromEntries(Object.entries(parameter).filter(([key]) => !['name', 'in', 'required', 'collectionFormat'].includes(key)))
    properties[parameter.name] = schemaOf(spec, value, budget, location)
    if (parameter.description) properties[parameter.name].description = parameter.description
    if (parameter.example !== undefined) properties[parameter.name].example = parameter.example
    if (parameter.examples) properties[parameter.name].examples = Object.values(parameter.examples).filter((item: any) => item && Object.hasOwn(item, 'value')).map((item: any) => item.value)
    if (positiveInt64TaskPath(parameter)) {
      properties[parameter.name] = { oneOf: [{ type: 'string', pattern: '^[1-9][0-9]{0,18}$' }, { type: 'integer', minimum: 1, maximum: Number.MAX_SAFE_INTEGER }] }
    }
    if (parameter.required || parameter.in === 'path') required.push(parameter.name)
  }
  if (parameters.filter(parameter => parameter.in === 'querystring').length > 1 || parameters.some(parameter => parameter.in === 'querystring') && parameters.some(parameter => parameter.in === 'query')) throw new Error('querystring 不得与 query 参数或另一个 querystring 同时使用')
  if (body) {
    const content = jsonContent(body.content)
    if (!content) throw new Error('当前仅支持 JSON 请求体，不支持表单、文件上传或流式请求')
    properties.body = schemaOf(spec, content[1].schema ?? {}, budget, `${location}.body`)
    if (body.required) required.push('body')
  }
  return { type: 'object', properties, ...(required.length ? { required: [...new Set(required)] } : {}) }
}

export function structuredSchema(schema: any): boolean {
  return !!schema && (schema.properties !== undefined || schema.additionalProperties !== undefined || schema.items !== undefined
    || (Array.isArray(schema.type) ? schema.type : [schema.type]).some((type: string) => ['object', 'array'].includes(type))
    || ['oneOf', 'anyOf', 'allOf'].some(key => schema[key]?.some(structuredSchema)))
}

function expandFormQueryArrays(url: URL, parameters: readonly any[], args: Record<string, unknown>): void {
  const fields = new Map<string, readonly unknown[]>()
  for (const parameter of parameters) {
    const value = args[parameter.name]
    if (parameter.in !== 'query' || (parameter.style ?? 'form') !== 'form' || parameter.explode === false
      || !value || typeof value !== 'object' || Array.isArray(value)) continue
    for (const [name, items] of Object.entries(value)) {
      if (Array.isArray(items) && items.every(item => item === null || ['string', 'number', 'boolean'].includes(typeof item))) fields.set(name, items)
    }
  }
  if (!fields.size) return
  // Swagger Client 将 form/explode 对象中的数组编码成 JSON，保持原有业务接口的重复字段约定。
  url.search = url.search.slice(1).split('&').flatMap(pair => {
    const [name, value] = new URLSearchParams(pair).entries().next().value ?? []
    const items = name === undefined ? undefined : fields.get(name)
    if (!items || value !== JSON.stringify(items)) return [pair]
    fields.delete(name!)
    const rawName = pair.slice(0, pair.indexOf('='))
    return items.map(item => `${rawName}=${encodeURIComponent(String(item))}`)
  }).join('&')
}

export function buildApiRequest(source: { spec: any; specUrl: string }, item: any, args: Record<string, any> = {}, omittedQueryNames: string[] = []) {
  const parameters = { ...args }
  for (const parameter of item.parameters) {
    if (args[parameter.name] === undefined || args[parameter.name] === null) {
      if (parameter.required || parameter.in === 'path') throw new Error(`缺少参数：${parameter.name}`)
      delete parameters[parameter.name]
    }
    if (parameter.in !== 'path' || parameter.name !== 'taskId') continue
    if (!acceptsTaskPathValue(parameter, item.inputSchema.properties.taskId, args.taskId)) {
      throw Object.assign(new Error('任务号超出当前 OpenAPI 路径参数可无损传输的范围'), { code: 'OPENAPI_TASK_ID_CONTRACT_MISMATCH', notSent: true })
    }
  }
  // Swagger Client 用 null 跳过参数，避免旧模板隐式发送新参数的 Swagger 2 默认值。
  for (const name of omittedQueryNames) parameters[name] = null
  if (item.body?.required && args.body === undefined) throw new Error('缺少参数：body')
  if (item.bodyParameter) parameters[item.bodyParameter.name] = args.body
  const contentType = jsonContent(item.body?.content)?.[0]
  const request = Swagger.buildRequest({ spec: source.spec, contextUrl: source.specUrl, operationId: `${item.method.toLowerCase()}-${item.path}`,
    baseURL: item.base.href.replace(/\/$/, ''), parameters, requestBody: args.body, requestContentType: contentType })
  // Swagger Client 对 3.2 querystring 尚未编码；这里仅补这个已确认缺口。
  for (const parameter of item.parameters.filter((entry: any) => entry.in === 'querystring')) {
    const value = args[parameter.name]
    if (value === undefined || value === null) continue
    const [media] = Object.keys(parameter.content ?? {})
    const query = media === 'application/json' ? encodeURIComponent(JSON.stringify(value))
      : media === 'application/x-www-form-urlencoded' ? new URLSearchParams(value).toString()
      : media === 'text/plain' ? encodeURIComponent(String(value)) : undefined
    if (query === undefined) throw new Error(`querystring 不支持的媒体类型：${media}`)
    request.url = request.url.split('?')[0] + (query ? `?${query}` : '')
  }
  if (item.body && args.body !== undefined) request.body = JSON.stringify(args.body)
  else delete request.body
  // Swagger Client 使用 Content-Type；先统一大小写，避免 fetch 合并成两个媒体类型。
  const headers = new Headers(request.headers)
  if (contentType) headers.set('content-type', contentType)
  const url = new URL(request.url)
  expandFormQueryArrays(url, item.parameters, args)
  return { url, init: { method: request.method.toUpperCase(), headers, body: request.body } as RequestInit }
}
