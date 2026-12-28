import { createHash } from 'node:crypto'
import { Agent } from 'undici'
import { causes, McpHttpError, safeUrl, serverFetch } from './http.ts'
export { safeUrl } from './http.ts'

export type OpenApiStage = 'specification' | 'reference' | 'conversion' | 'authentication' | 'schema' | 'operation'
type Context = { stage: OpenApiStage; url: string; method?: string; version?: string; pointer?: string; httpStatus?: number }
const labels: Record<OpenApiStage, string> = { specification: '读取接口规范', reference: '解析外部引用', conversion: '转换旧版 Swagger',
  authentication: '登录授权', schema: '生成工具参数', operation: '调用上游接口' }

export class OpenApiError extends Error {
  readonly details: Context & { code?: string; causes: string[] }
  constructor(error: unknown, context: Context, secrets: string[] = []) {
    const chain = causes(error)
    const clean = (value: string) => {
      for (const secret of secrets) if (secret) value = value.replaceAll(secret, '[redacted]')
      return value.replace(/https?:\/\/[^\s<>"'，；：（）]+/g, match => safeUrl(match))
    }
    const messages = [...new Set(chain.map(item => clean(String(item.message ?? item.code ?? ''))).filter(Boolean))]
    if (!messages.length) messages.push(clean(String(error)))
    const code = chain.map(item => item.code).find(value => typeof value === 'string' && !value.startsWith('ERESOLVER'))
    const url = safeUrl(context.url)
    super(`${labels[context.stage]}失败：${code ? `[${code}] ` : ''}${messages.join('；')}（${context.method ?? 'GET'} ${url}${context.pointer ? ` ${context.pointer}` : ''}）`, { cause: error })
    this.name = 'OpenApiError'
    this.details = { ...context, url, code, causes: messages }
  }
}

export function openApiError(error: unknown, context: Context, secrets: string[] = []): OpenApiError {
  if (error instanceof OpenApiError) {
    error.details.version ??= context.version
    error.details.pointer ??= context.pointer
    return error
  }
  return new OpenApiError(error, context, secrets)
}

export function errorResponse(error: unknown) {
  const detail = causes(error).find(item => item instanceof OpenApiError || item instanceof McpHttpError) as OpenApiError | McpHttpError | undefined
  return { error: error instanceof Error ? error.message : String(error), ...(detail ? { details: detail.details } : {}) }
}

const transports = new Map<string, { fingerprint: string; agent: Agent }>()
const transportFingerprint = (service: any) => createHash('sha256').update(JSON.stringify([service.specUrl, service.insecureSkipVerify !== false,
  service.authType, service.authHeader, service.apiKey, service.credentialRef, service.loginUrl, service.loginUsername, service.loginPassword, service.loginTokenPath])).digest('hex')

/** 证书选项仅影响当前服务；与平台 MCP 共用不限制目标端口的传输。 */
export async function serviceFetch(service: any, input: string | URL, init: RequestInit = {}, stage: OpenApiStage = 'operation'): Promise<Response> {
  const id = String(service.id || service.specUrl)
  const fingerprint = transportFingerprint(service)
  let entry = transports.get(id)
  if (entry && entry.fingerprint !== fingerprint) {
    transports.delete(id)
    void entry.agent.destroy().catch(() => {})
    entry = undefined
  }
  if (service.insecureSkipVerify !== false && !entry) {
    entry = { fingerprint, agent: new Agent({ connect: { rejectUnauthorized: false } }) }
    transports.set(id, entry)
  }
  let url = new URL(input)
  let options = { ...init, headers: new Headers(init.headers) }
  try {
    for (let redirects = 0; ; redirects++) {
      if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) throw new Error('仅支持不含内嵌凭据的 HTTP(S) 地址')
      const response = await serverFetch(url, { ...options, redirect: 'manual' }, entry?.agent)
      if (![301, 302, 303, 307, 308].includes(response.status) || !response.headers.has('location') || init.redirect === 'manual') return response
      await response.body?.cancel()
      if (init.redirect === 'error') throw new Error(`受控调用不允许重定向：HTTP ${response.status}`)
      if (redirects >= 5) throw new Error('HTTP 重定向超过 5 次')
      const next = new URL(response.headers.get('location')!, url)
      if (url.origin !== next.origin) {
        // 任意自定义 Header 都可能承载凭据；跨源只保留内容协商字段。
        for (const name of [...options.headers.keys()]) if (!['accept', 'content-type'].includes(name.toLowerCase())) options.headers.delete(name)
      }
      if (response.status === 303 && options.method?.toUpperCase() !== 'HEAD' || [301, 302].includes(response.status) && options.method?.toUpperCase() === 'POST') {
        options = { ...options, method: 'GET', body: undefined }
        options.headers.delete('content-type')
      }
      url = next
    }
  } catch (error) {
    throw openApiError(error, { stage, url: url.href, method: options.method ?? 'GET' }, [service.apiKey, service.loginPassword].filter(Boolean))
  }
}

export async function closeOpenApiTransports() {
  const active = [...transports.values()]; transports.clear()
  await Promise.all(active.map(entry => entry.agent.destroy()))
}

export function retainOpenApiTransports(services: any[]) {
  const current = new Map(services.filter(service => service.enabled !== false).map(service => [String(service.id || service.specUrl), transportFingerprint(service)]))
  for (const [id, entry] of transports) if (current.get(id) !== entry.fingerprint) {
    transports.delete(id)
    void entry.agent.destroy().catch(() => {})
  }
}
