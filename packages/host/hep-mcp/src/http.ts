import { Readable } from 'node:stream'
import type { IncomingMessage } from 'node:http'
import { Agent, request, interceptors, type Dispatcher } from 'undici'

export async function readMcpGatewayBody(request: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of request) {
    size += chunk.length
    if (size > 64 * 1024) throw new Error('请求超过 64 KiB')
    chunks.push(chunk)
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8'))
}

export async function readBoundedUpstreamText(response: Response, limit: number): Promise<string> {
  if (Number(response.headers.get('content-length')) > limit) { await response.body?.cancel(); throw new Error('上游响应过大') }
  const reader = response.body?.getReader()
  if (!reader) return ''
  const chunks: Uint8Array[] = []
  let size = 0
  while (true) {
    const { done, value } = await reader.read()
    if (done) break
    size += value.byteLength
    if (size > limit) {
      await reader.cancel()
      throw new Error('上游响应过大')
    }
    chunks.push(value)
  }
  return new TextDecoder().decode(Buffer.concat(chunks))
}

export function safeUrl(value: string): string {
  try {
    const url = new URL(value)
    url.username = ''; url.password = ''
    for (const name of [...url.searchParams.keys()]) if (/token|secret|passw|credential|auth|signature|api[-_]?key/i.test(name)) url.searchParams.set(name, '[redacted]')
    return url.href
  } catch { return '[invalid URL]' }
}

export function causes(error: any, seen = new Set<any>()): any[] {
  if (!error || typeof error !== 'object' || seen.has(error)) return []
  seen.add(error)
  return [error, ...causes(error.cause, seen), ...causes(error.originalError, seen),
    ...(Array.isArray(error.errors) ? error.errors.flatMap((item: any) => causes(item, seen)) : [])]
}

export class McpHttpError extends Error {
  readonly code?: string
  readonly details: { stage: string; method: string; url: string; code?: string; causes: string[] }
  constructor(error: unknown, method: string, url: string, stage = 'request') {
    const chain = causes(error)
    const code = chain.find(item => typeof item.code === 'string')?.code
    const messages = [...new Set(chain.map(item => String(item.message ?? item.code ?? '')))].filter(Boolean)
      .map(message => message.replace(/https?:\/\/[^\s<>"'，；：（）]+/g, match => safeUrl(match)))
    if (!messages.length) messages.push(String(error))
    super(`MCP HTTP ${stage === 'body' ? '读取响应' : '请求'}失败：${code ? `[${code}] ` : ''}${messages.join('；')}（${method} ${safeUrl(url)}）`, { cause: error })
    this.name = 'McpHttpError'
    this.code = code
    this.details = { stage, method, url: safeUrl(url), code, causes: messages }
  }
}

let agent: Agent | undefined
const decompressors = new WeakMap<Dispatcher, Dispatcher>()
function transport(dispatcher?: Dispatcher): Dispatcher {
  dispatcher ??= agent ??= new Agent()
  let result = decompressors.get(dispatcher)
  if (!result) {
    result = dispatcher.compose(interceptors.decompress({ skipErrorResponses: false }))
    decompressors.set(dispatcher, result)
  }
  return result
}

function responseHeaders(reply: Dispatcher.ResponseData) {
  const headers = new Headers()
  for (const [name, value] of Object.entries(reply.headers)) {
    for (const item of Array.isArray(value) ? value : value === undefined ? [] : [value]) headers.append(name, item)
  }
  return headers
}

function redirectOptions(current: Request, next: URL, origin: string, status: number, initialBody: RequestInit['body']) {
  const headers = new Headers(current.headers)
  if (next.origin !== origin) {
    for (const name of [...headers.keys()]) if (!['accept', 'content-type'].includes(name.toLowerCase())) headers.delete(name)
  }
  const toGet = status === 303 && current.method !== 'HEAD' || [301, 302].includes(status) && current.method === 'POST'
  const body = toGet || !current.body ? undefined : initialBody
  if (!toGet && current.body && (body == null || body instanceof ReadableStream)) throw new Error('重定向无法重放流式请求体')
  if (toGet) {
    headers.delete('content-type')
    headers.delete('content-length')
  }
  return { method: toGet ? 'GET' : current.method, headers, body, signal: current.signal, redirect: current.redirect }
}

function responseFromReply(reply: Dispatcher.ResponseData, headers: Headers, url: string, method: string, redirected: boolean) {
  const iterator = reply.body[Symbol.asyncIterator]()
  const empty = method === 'HEAD' || [204, 205, 304].includes(reply.statusCode)
  if (empty) reply.body.resume()
  const body = empty ? null : new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const chunk = await iterator.next()
        if (chunk.done) controller.close()
        else controller.enqueue(chunk.value)
      } catch (error) { controller.error(new McpHttpError(error, method, url, 'body')) }
    },
    cancel() { reply.body.destroy() },
  })
  const response = new Response(body, { status: reply.statusCode, headers })
  Object.defineProperties(response, { url: { value: url }, redirected: { value: redirected } })
  return response
}

function requestTarget(url: string) {
  const target = new URL(url)
  if (!['http:', 'https:'].includes(target.protocol) || target.username || target.password) throw new Error('仅支持不含内嵌凭据的 HTTP(S) 地址')
  return target
}

export async function serverFetch(input: string | URL | Request, init: RequestInit = {}, dispatcher?: Dispatcher): Promise<Response> {
  let url = input instanceof Request ? input.url : String(input)
  let method = init.method ?? (input instanceof Request ? input.method : 'GET')
  try {
    let current = new Request(input, init)
    const redirect = current.redirect
    for (let redirects = 0; ; redirects++) {
      url = current.url; method = current.method
      const target = requestTarget(url)
      const reply = await request(target, {
        dispatcher: transport(dispatcher), method: method as Dispatcher.HttpMethod,
        headers: Object.fromEntries(current.headers),
        body: current.body ? Readable.fromWeb(current.body as any) : undefined,
        signal: current.signal, headersTimeout: 0, bodyTimeout: 0, idempotent: false,
      })
      const headers = responseHeaders(reply)
      const location = headers.get('location')
      if (!location || ![301, 302, 303, 307, 308].includes(reply.statusCode) || redirect === 'manual') {
        return responseFromReply(reply, headers, url, method, redirects > 0)
      }
      reply.body.on('error', () => {})
      reply.body.destroy()
      if (redirect === 'error') throw new Error(`受控调用不允许重定向：HTTP ${reply.statusCode}`)
      if (redirects >= 5) throw new Error('HTTP 重定向超过 5 次')
      const next = new URL(location, url)
      const options = redirectOptions(current, next, target.origin, reply.statusCode, init.body)
      method = options.method
      current = new Request(next, options)
    }
  } catch (error) {
    throw error instanceof McpHttpError ? error : new McpHttpError(error, method, url)
  }
}

export async function closeHttpTransports() {
  const active = agent; agent = undefined
  await active?.destroy()
}
