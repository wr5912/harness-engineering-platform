import type { IncomingMessage, ServerResponse } from 'node:http'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import type { ReadableStream as NodeReadableStream } from 'node:stream/web'
import { ClientScripts } from './client-scripts.ts'
import { isSitePath } from '../../../../packages/host/hep-context/contracts/paths.ts'
export { transformClientUrls } from './client-urls.ts'

type Handler = (req: IncomingMessage, res: ServerResponse, peer?: unknown) => void | Promise<void>
type AuthPolicy = 'anonymous' | 'required' | 'deny'
type AuthRequest = { url: URL }
type Authorization = AuthPolicy | ((request: AuthRequest) => AuthPolicy)
type Resource = (request: Request, peer?: any) => Response | Promise<Response>
type Fallback = { auth?: Authorization } & ({ handler: Handler } | { resource: Resource })

function logical(req: IncomingMessage, prefix: string): void {
  req.url = (req.url ?? '/').slice(prefix.length) || '/'
}

function logicalUrl(input: URL, prefix: string): URL {
  const url = new URL(input)
  url.pathname = url.pathname.slice(prefix.length) || '/'
  return url
}

function routeAuth(auth: Authorization | undefined, prefix: string): Authorization | undefined {
  if (typeof auth !== 'function') return auth
  return request => auth({ ...request, url: logicalUrl(request.url, prefix) })
}

function mountResource(resource: Resource, prefix: string): Resource {
  return (request: Request, peer?: any) => resource(new Request(logicalUrl(new URL(request.url), prefix), request), peer)
}

function mountFallback(input: Handler | Fallback, basePath: string, prefix: string): Fallback {
  const fallback: Fallback = typeof input === 'function' ? { handler: input } : input
  const mappedAuth = routeAuth(fallback.auth, prefix)
  const auth = (request: AuthRequest): AuthPolicy => {
    if (!request.url.pathname.startsWith(basePath)) return 'anonymous'
    return typeof mappedAuth === 'function' ? mappedAuth(request) : mappedAuth ?? 'required'
  }
  if ('resource' in fallback) {
    const resource = mountResource(fallback.resource, prefix)
    return { auth, resource: (request: Request, peer?: any) => {
      const url = new URL(request.url)
      if ((url.pathname === '/' || url.pathname === prefix) && ['GET', 'HEAD'].includes(request.method)) {
        return new Response(null, { status: 302, headers: { location: basePath + url.search, 'cache-control': 'no-store' } })
      }
      if (!url.pathname.startsWith(basePath)) return new Response(null, { status: 404 })
      return resource(request, peer)
    } }
  }
  return { auth, handler: (req: IncomingMessage, res: ServerResponse, peer?: unknown) => {
    const raw = req.url ?? '/'
    const at = raw.indexOf('?')
    const path = at < 0 ? raw : raw.slice(0, at)
    if ((path === '/' || path === prefix) && ['GET', 'HEAD'].includes(req.method ?? '')) {
      res.writeHead(302, { location: basePath + (at < 0 ? '' : raw.slice(at)), 'cache-control': 'no-store' })
      res.end()
      return
    }
    if (!path.startsWith(basePath)) { res.writeHead(404); res.end(); return }
    logical(req, prefix)
    return fallback.handler(req, res, peer)
  } }
}

async function serveClients(registry: { fetchBundle?(request: Request): Promise<Response> } | undefined, clients: ClientScripts,
  req: IncomingMessage, res: ServerResponse): Promise<void> {
  if (!registry?.fetchBundle) throw new Error('当前 Runtime 缺少 clientModules.fetchBundle')
  const headers = new Headers()
  const condition = req.headers['if-none-match']
  if (condition !== undefined) headers.set('if-none-match', condition)
  const request = new Request(new URL(req.url ?? '/', 'http://dsh.invalid'), { method: req.method, headers })
  const response = await clients.response(request, await registry.fetchBundle(request))
  res.writeHead(response.status, Object.fromEntries(response.headers))
  if (req.method === 'HEAD' || !response.body) res.end()
  else await pipeline(Readable.fromWeb(response.body as unknown as NodeReadableStream<Uint8Array>), res)
}

export function createMountedWebServer(NativeWebServer: any, basePath: string, productTitle?: string, configSchema = NativeWebServer.Config): any {
  if (!isSitePath(basePath)) throw new Error(`无效 Web 基址：${basePath}`)
  const prefix = basePath.slice(0, -1)
  return class MountedWebServer extends NativeWebServer {
    static Config = configSchema
    readonly basePath = basePath
    private readonly siteContext: any
    private readonly clients = new ClientScripts(productTitle)

    constructor(ctx: any, config: any) {
      super(ctx, config)
      this.siteContext = ctx
      ctx.effect(() => () => this.clients.dispose(), 'web adapter: client URL transformer')
    }

    publicPath(path: string): string {
      if (!path.startsWith('/') || path.startsWith('//')) throw new Error('公开站内路径须以单个 / 开头')
      return path === prefix || path.startsWith(basePath) ? path : prefix + path
    }

    readResource(request: Request, peer: unknown): Promise<Response> {
      const url = new URL(request.url)
      url.pathname = this.publicPath(url.pathname)
      return super.readResource(new Request(url, request), peer)
    }

    register(route: any): () => void {
      const mounted = { ...route, path: this.publicPath(route.path), auth: routeAuth(route.auth, prefix) }
      if (route.resource) {
        const resource = route.kind === 'prefix' && route.path === '/plugins'
          ? async (request: Request, peer?: any) => this.clients.response(request, await route.resource(request, peer))
          : route.resource
        return super.register({ ...mounted, resource: mountResource(resource, prefix) })
      }
      const handler: Handler = route.kind === 'prefix' && route.path === '/plugins'
        ? (req, res) => serveClients(this.siteContext.get('clientModules'), this.clients, req, res)
        : route.handler
      return super.register({ ...mounted, handler: (req: IncomingMessage, res: ServerResponse, peer?: unknown) => {
        logical(req, prefix)
        return handler(req, res, peer)
      } })
    }

    registerUpgrade(route: any): () => void {
      return super.registerUpgrade({ ...route, path: this.publicPath(route.path), auth: routeAuth(route.auth, prefix), handler: (req: IncomingMessage, socket: any, head: Buffer, peer?: unknown) => {
        logical(req, prefix)
        return route.handler(req, socket, head, peer)
      } })
    }

    registerFallback(input: Handler | Fallback): () => void {
      return super.registerFallback(mountFallback(input, basePath, prefix))
    }
  }
}

export function legacyLanConfig(NativeWebServer: any, z: any): any {
  return z.object({
    ...NativeWebServer.Config.dict,
    host: z.union([z.const('0.0.0.0'), NativeWebServer.Config.dict.host]).required(),
  })
}
