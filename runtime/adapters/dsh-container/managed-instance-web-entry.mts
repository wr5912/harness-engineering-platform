import { get, type IncomingHttpHeaders, type IncomingMessage } from 'node:http'

type Reply = { status: number; headers: IncomingHttpHeaders; html: string }
type Probe = { ok: boolean; reason: string }
const nativeWebBoot = '__DSH_BOOT__'
const tokenStatuses = new Set([200, 301, 302, 303, 307, 308])

function readHtml(response: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const limit = 65_536
    const chunks: Buffer[] = []
    let bytes = 0
    const complete = () => resolve(Buffer.concat(chunks, bytes).toString('utf8'))
    response.once('error', reject)
    response.once('end', complete)
    response.on('data', (chunk: Buffer) => {
      const part = chunk.subarray(0, limit - bytes)
      chunks.push(part)
      bytes += part.length
      if (bytes === limit) {
        complete()
        response.destroy()
      }
    })
  })
}

function localUrl(url: URL) {
  return url.protocol === 'http:' && url.hostname === '127.0.0.1' && !url.username && !url.password && !url.hash
}

async function requestPage(url: URL, signal: AbortSignal, options: { cookie?: string; headersOnly?: boolean } = {}): Promise<Reply> {
  if (!localUrl(url)) throw new Error('不是已登记的回环入口')
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(20_000)])
  return new Promise((resolve, reject) => {
    const request = get(url, { signal: deadline, agent: false, headers: {
      Accept: 'text/html', ...(options.cookie ? { Cookie: options.cookie } : {}),
    } }, response => {
      const status = response.statusCode ?? 0
      if (options.headersOnly || status !== 200) {
        response.destroy()
        resolve({ status, headers: response.headers, html: '' })
        return
      }
      void readHtml(response).then(html => resolve({ status, headers: response.headers, html }), reject)
    })
    request.once('error', reject)
  })
}

function result(ok: boolean, reason: string): Probe { return { ok, reason } }

async function probe(signal: AbortSignal, run: () => Promise<Probe>): Promise<Probe> {
  try { return await run() }
  catch (error) {
    signal.throwIfAborted()
    return result(false, (error as Error).name === 'AbortError' ? '请求超时' : '回环 HTTP 请求失败')
  }
}

export function probeManagedPasswordEntry(root: URL, signal: AbortSignal) {
  return probe(signal, async () => {
    const response = await requestPage(root, signal)
    const path = root.pathname + 'auth/login'
    const location = response.headers.location && new URL(response.headers.location, root)
    if (response.status !== 302 || !location || !localUrl(location) || location.origin !== root.origin || location.pathname !== path) {
      return result(false, `未认证根页面返回意外登录跳转（HTTP ${response.status}）`)
    }
    const login = await requestPage(location, signal)
    if (login.status !== 200) return result(false, `登录页面 HTTP ${login.status}`)
    if (!login.html.includes(`action="${path}"`) || !login.html.includes('name="username"')) return result(false, '登录页面缺少密码登录表单')
    return result(true, 'root 302→login 200')
  })
}

export function probeManagedPublicEntry(root: URL, signal: AbortSignal) {
  return probe(signal, async () => {
    const response = await requestPage(root, signal)
    const ready = response.status === 200 && response.html.includes(nativeWebBoot)
    return result(ready, ready ? 'root 200 without Token/Cookie' : `根页面未直接返回 DSH Web（HTTP ${response.status}）`)
  })
}

function acceptedCookie(header: string, url: URL) {
  const [pair, ...settings] = header.split(';').map(part => part.trim())
  if (!/^[!#$%&'*+.^_`|~\dA-Za-z-]+=[^\r\n]*$/.test(pair)) return
  const attributes = new Map(settings.map(part => {
    const index = part.indexOf('=')
    return index < 0 ? [part.toLowerCase(), ''] : [part.slice(0, index).toLowerCase(), part.slice(index + 1)]
  }))
  const domain = attributes.get('domain')?.replace(/^\./, '').toLowerCase()
  if (attributes.has('secure') || attributes.has('domain') && domain !== url.hostname) return
  const age = attributes.get('max-age')
  if (age !== undefined && /^-?\d+$/.test(age) ? Number(age) <= 0 : Date.parse(attributes.get('expires') ?? '') <= Date.now()) return
  const setPath = attributes.get('path')
  const path = setPath?.startsWith('/') ? setPath : url.pathname.slice(0, url.pathname.lastIndexOf('/')) || '/'
  if (url.pathname !== path && !url.pathname.startsWith(path.endsWith('/') ? path : path + '/')) return
  return { key: pair.slice(0, pair.indexOf('=')) + ';' + path, pair, path }
}

function sessionCookie(headers: IncomingHttpHeaders, url: URL) {
  const cookies = new Map<string, { pair: string; path: string }>()
  for (const header of headers['set-cookie'] ?? []) {
    const cookie = acceptedCookie(header, url)
    if (cookie) cookies.set(cookie.key, cookie)
  }
  return [...cookies.values()].sort((left, right) => right.path.length - left.path.length).map(cookie => cookie.pair).join('; ')
}

export function probeManagedTokenEntry(root: URL, tokenUrl: URL, signal: AbortSignal) {
  return probe(signal, async () => {
    if (root.origin !== tokenUrl.origin || root.pathname !== tokenUrl.pathname) return result(false, '认证 URL 与登记入口不一致')
    const token = await requestPage(tokenUrl, signal, { headersOnly: true })
    if (!tokenStatuses.has(token.status)) return result(false, `Token 入口返回意外状态（HTTP ${token.status}）`)
    const cookie = sessionCookie(token.headers, root)
    if (!cookie) return result(false, `Token 入口未建立会话 Cookie（HTTP ${token.status}）`)
    const authenticated = await requestPage(root, signal, { cookie })
    if (authenticated.status !== 200) return result(false, `认证后根页面 HTTP ${authenticated.status}`)
    if (!authenticated.html.includes(nativeWebBoot)) return result(false, '根页面缺少 __DSH_BOOT__')
    return result(true, `token(${token.status})→cookie→root 200`)
  })
}

export function uniqueManagedTokenUrl(logs: string, root: URL) {
  const candidates = new Set<string>()
  for (const [, text] of logs.matchAll(/dsh web: (http:\/\/127\.0\.0\.1:\d+\/[A-Za-z0-9/_-]*\?token=[^\s()]+)/g)) {
    try {
      const url = new URL(text)
      if (localUrl(url) && url.origin === root.origin && url.pathname === root.pathname) candidates.add(text)
    } catch { /* 非法日志行不作为入口。 */ }
  }
  return candidates.size === 1 ? [...candidates][0] : undefined
}
