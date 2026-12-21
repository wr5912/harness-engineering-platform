import type { Context } from '@deepseek-ai/cordis'
import type { Peer } from './assistant-authority.ts'
import type { ManagementSessionAccess } from './session-read-access.ts'

const routes = ['/api/session.export', '/api/session.markdown']
type Scope = { signal: AbortSignal; access(sessionId: string): Promise<ManagementSessionAccess | undefined> }

export function bindNativeSessionDownloads(ctx: Context, sessionScope: (peer: Peer | undefined, signal?: AbortSignal) => Scope) {
  const server = ctx.webServer
  const protectedPaths = new Set(routes.flatMap(path => [path, server.publicPath(path)]))
  ctx.on('webserver/request', async (req, res, next) => {
    const url = new URL(req.url ?? '/', 'http://platform.invalid')
    if (!protectedPaths.has(url.pathname)) return next()
    const requested = url.searchParams.getAll('sessionId')
    if (requested.length !== 1 || !requested[0]) {
      res.writeHead(400, { 'cache-control': 'no-store' }); res.end(); return
    }
    const lifetime = new AbortController()
    const disconnected = () => lifetime.abort()
    res.once('close', disconnected)
    const admission = ctx.bail(server, 'webserver/authorize', {
      headers: req.headers, method: req.method, url, transport: 'http', signal: lifetime.signal, socket: req.socket,
    }, 'required')
    if (admission?.kind !== 'allow' || !admission.peer) {
      res.writeHead(admission?.kind === 'deny' ? admission.status : 503, { 'cache-control': 'no-store' }); res.end(); return
    }
    let scope: Scope
    try {
      scope = sessionScope(admission.peer, lifetime.signal)
      const access = await scope.access(requested[0])
      if (!access || access === 'review' || scope.signal.aborted) throw new Error('会话未授权导出')
    } catch {
      if (!res.destroyed) { res.writeHead(403, { 'cache-control': 'no-store' }); res.end() }
      return
    }
    const stop = () => res.destroy()
    scope.signal.addEventListener('abort', stop, { once: true })
    res.once('finish', () => scope.signal.removeEventListener('abort', stop))
    res.once('close', () => scope.signal.removeEventListener('abort', stop))
    res.setHeader('cache-control', 'no-store')
    return next()
  })
}
