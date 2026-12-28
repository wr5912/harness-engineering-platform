import { Readable } from 'node:stream'
import { Agent, request, interceptors, type Dispatcher } from 'undici'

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

/** 请求与响应流错误均保留真实网络原因、方法和目标；不输出认证 Header。 */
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

/** 平台服务端 Fetch 接口：使用 request，不应用浏览器的 bad-port 列表；不自动重试业务请求。 */
export async function serverFetch(input: string | URL | Request, init: RequestInit = {}, dispatcher?: Dispatcher): Promise<Response> {
  let url = input instanceof Request ? input.url : String(input)
  let method = init.method ?? (input instanceof Request ? input.method : 'GET')
  try {
    let current = new Request(input, init)
    const redirect = current.redirect
    for (let redirects = 0; ; redirects++) {
      url = current.url; method = current.method
      const target = new URL(url)
      if (!['http:', 'https:'].includes(target.protocol) || target.username || target.password) throw new Error('仅支持不含内嵌凭据的 HTTP(S) 地址')
      const reply = await request(target, {
        dispatcher: transport(dispatcher), method: method as Dispatcher.HttpMethod,
        headers: Object.fromEntries(current.headers),
        body: current.body ? Readable.fromWeb(current.body as any) : undefined,
        signal: current.signal, headersTimeout: 0, bodyTimeout: 0, idempotent: false,
      })
      const headers = new Headers()
      for (const [name, value] of Object.entries(reply.headers)) {
        for (const item of Array.isArray(value) ? value : value === undefined ? [] : [value]) headers.append(name, item)
      }
      const location = headers.get('location')
      if (location && [301, 302, 303, 307, 308].includes(reply.statusCode) && redirect !== 'manual') {
        reply.body.on('error', () => {}) // 主动丢弃跳转响应，不产生未处理的 UND_ERR_ABORTED。
        reply.body.destroy()
        if (redirect === 'error') throw new Error(`受控调用不允许重定向：HTTP ${reply.statusCode}`)
        if (redirects >= 5) throw new Error('HTTP 重定向超过 5 次')
        const next = new URL(location, url)
        const nextHeaders = new Headers(current.headers)
        if (next.origin !== target.origin) {
          for (const name of [...nextHeaders.keys()]) if (!['accept', 'content-type'].includes(name.toLowerCase())) nextHeaders.delete(name)
        }
        const toGet = reply.statusCode === 303 && method !== 'HEAD' || [301, 302].includes(reply.statusCode) && method === 'POST'
        // 可重放的字符串/Blob 等使用原始 BodyInit；上传流不缓存、不重复派发。
        let body = toGet || !current.body ? undefined : init.body
        if (!toGet && current.body && (body == null || body instanceof ReadableStream)) throw new Error('重定向无法重放流式请求体')
        if (toGet) { method = 'GET'; nextHeaders.delete('content-type'); nextHeaders.delete('content-length') }
        current = new Request(next, { method, headers: nextHeaders, body, signal: current.signal, redirect })
        continue
      }
      const responseUrl = url, responseMethod = method
      const iterator = reply.body[Symbol.asyncIterator]()
      const empty = method === 'HEAD' || [204, 205, 304].includes(reply.statusCode)
      if (empty) reply.body.resume()
      const body = empty ? null : new ReadableStream<Uint8Array>({
        async pull(controller) {
          try {
            const chunk = await iterator.next()
            if (chunk.done) controller.close()
            else controller.enqueue(chunk.value)
          } catch (error) { controller.error(new McpHttpError(error, responseMethod, responseUrl, 'body')) }
        },
        cancel() { reply.body.destroy() },
      })
      const response = new Response(body, { status: reply.statusCode, headers })
      Object.defineProperties(response, { url: { value: url }, redirected: { value: redirects > 0 } })
      return response
    }
  } catch (error) {
    throw error instanceof McpHttpError ? error : new McpHttpError(error, method, url)
  }
}

/** 只释放本模块拥有的连接池，不修改或关闭进程全局 dispatcher。 */
export async function closeHttpTransports() {
  const active = agent; agent = undefined
  await active?.destroy()
}
