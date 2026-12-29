import { randomBytes } from 'node:crypto'
import type { IncomingMessage, ServerResponse } from 'node:http'
import type { Context } from '@deepseek-ai/cordis'
import type { ConnectionTrustRequest } from '@deepseek-ai/dsh-client-connection'
import { ownsInterfaceAddress } from '@harness-engineering-platform/hep-context/platform-entry'
import type { PlatformAuditEvent } from '@harness-engineering-platform/hep-context/platform-web'
import { DEFAULT_BRANDING, type Branding } from '@harness-engineering-platform/hep-branding/defaults'
import { createBrowserSessions, hash, LEGACY_COOKIE, MAX_AGE } from './browser-sessions.ts'
import { sameBrowserOrigin } from './browser-origin.ts'
import { registerAccountRoutes } from './account-routes.ts'
import { bindMemberClientGraph } from './member-client-graph.ts'
import { recordPlatformAudit } from './host-services.ts'
import { loginBrandingScriptHash, loginCarouselScriptHash, loginThemeScriptHash, loginPage } from './login.tsx'

export type Authentication = Awaited<ReturnType<typeof createBrowserSessions>>

function formBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    let size = 0
    const chunks: Buffer[] = []
    req.on('data', (chunk: Buffer) => {
      size += chunk.length
      if (size > 4096) { chunks.length = 0; reject(new Error('body too large')); return }
      chunks.push(chunk)
    })
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')))
    req.on('error', reject)
    req.on('aborted', () => reject(new Error('body aborted')))
  })
}

function redirect(res: ServerResponse, location: string, cookie?: string | string[]) {
  res.writeHead(303, { 'cache-control': 'no-store', 'referrer-policy': 'same-origin', location,
    ...(cookie ? { 'set-cookie': cookie } : {}) })
  res.end()
}

function registerEntryRoutes(ctx: Context, auth: Authentication) {
  const { cookieHeader, cookieName, fence, header, sessionOf, sessionValue } = auth
  ctx.on('webserver/entry-url', (base, entries) => {
    entries.push({ label: 'Harness 工程平台', url: base, open: true })
  })
  ctx.on('webserver/request', async (req, res, next) => {
    const target = new URL(req.url ?? '/', 'http://platform.invalid')
    if (![ctx.webServer.publicPath('/'), ctx.webServer.publicPath('/index.html')].includes(target.pathname)) return next()
    if (fence(req)) { res.writeHead(403); res.end(); return }
    if (!auth.ready() || !sessionOf(req)) { redirect(res, ctx.webServer.publicPath('/login')); return }
    if (target.searchParams.has('token')) { redirect(res, ctx.webServer.publicPath('/')); return }
    const session = sessionOf(req)
    if (session && !(header(req, 'cookie') ?? '').includes(`${cookieName(req)}=`)) {
      redirect(res, ctx.webServer.publicPath('/'), [cookieHeader(req, sessionValue(req)!, Math.max(0, Math.floor((session.expires - Date.now()) / 1000))), cookieHeader(req, '', 0, LEGACY_COOKIE)])
      return
    }
    res.setHeader('cache-control', 'no-store')
    return next()
  })
  ctx.effect(() => ctx.webServer.register({
    kind: 'exact', path: '/connect', auth: 'anonymous',
    handler(req, res) { res.writeHead(fence(req) ? 403 : 401); res.end() },
  }))
}

function migrateCookie(auth: Authentication, req: ConnectionTrustRequest, res: ServerResponse) {
  const { cookieHeader, cookieName, header, sessionOf, sessionValue } = auth
  const session = sessionOf(req)
  if (session && !(header(req, 'cookie') ?? '').split(';').some(value => value.trim().startsWith(`${cookieName(req)}=`))) {
    res.setHeader('set-cookie', [cookieHeader(req, sessionValue(req)!, Math.max(0, Math.floor((session.expires - Date.now()) / 1000))), cookieHeader(req, '', 0, LEGACY_COOKIE)])
    return true
  }
}

function showLoginPage(ctx: Context, branding: () => Branding, res: ServerResponse, status = 200, error = '') {
  let preference: 'light' | 'dark' | 'system' = 'system'
  try {
    const value = ctx.settingsController.describe().namespaces.find(item => item.ns === 'ui-theme')?.value
    const selected = value && typeof value === 'object' && !Array.isArray(value) ? value.preference : undefined
    if (selected === 'light' || selected === 'dark') preference = selected
  } catch {}
  res.writeHead(status, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store',
    'referrer-policy': 'same-origin', 'x-content-type-options': 'nosniff',
    'content-security-policy': `default-src 'none'; script-src 'sha256-${loginThemeScriptHash}' 'sha256-${loginCarouselScriptHash}' 'sha256-${loginBrandingScriptHash}'; connect-src 'self'; style-src 'unsafe-inline'; img-src data:; form-action 'self'; base-uri 'none'; frame-ancestors 'none'` })
  res.end(loginPage(ctx.webServer.publicPath('/login'), error, preference, branding(), ctx.webServer.publicPath('/api/harness-platform/branding'),
    ctx.webServer.publicPath('/account/redeem')))
}

function registerBranding(ctx: Context, auth: Authentication, branding: () => Branding) {
  ctx.effect(() => ctx.webServer.register({ kind: 'exact', path: '/api/harness-platform/branding', auth: 'anonymous', handler(req, res) {
    if (!auth.ready()) { res.writeHead(503); res.end(); return }
    if (auth.fence(req)) { res.writeHead(403); res.end(); return }
    if (req.method !== 'GET') { res.writeHead(405, { allow: 'GET' }); res.end(); return }
    const { name, subtitle } = branding()
    res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
    res.end(JSON.stringify({ name, subtitle }))
  } }))
}

async function submitLogout(ctx: Context, auth: Authentication, req: IncomingMessage, res: ServerResponse) {
  const session = auth.sessionOf(req)
  if (!session) { res.writeHead(401); res.end(); return }
  try { await auth.logout(session.digest) }
  catch { res.writeHead(503); res.end(); return }
  redirect(res, ctx.webServer.publicPath('/login'), [auth.cookieHeader(req, '', 0), auth.cookieHeader(req, '', 0, LEGACY_COOKIE)])
}

function localConnection(req: IncomingMessage) {
  const remote = req.socket.remoteAddress?.replace(/^::ffff:/u, '')
  const local = req.socket.localAddress?.replace(/^::ffff:/u, '')
  return remote === '127.0.0.1' || remote === '::1' || Boolean(remote && (remote === local || ownsInterfaceAddress(remote)))
}

async function submitLogin(ctx: Context, auth: Authentication, branding: () => Branding, req: IncomingMessage, res: ServerResponse) {
  if (req.headers['content-type']?.split(';')[0] !== 'application/x-www-form-urlencoded') {
    res.writeHead(415); res.end(); return
  }
  let body: string
  try { body = await formBody(req) }
  catch { showLoginPage(ctx, branding, res, 413, '登录信息过长或请求未完成。'); return }
  const fields = new URLSearchParams(body)
  const theme = fields.get('theme')
  if (fields.getAll('theme').length > 1 || theme && theme !== 'light' && theme !== 'dark') {
    showLoginPage(ctx, branding, res, 400, '主题选择无效，请刷新后重试。'); return
  }
  let account
  try {
    if (fields.getAll('username').length === 1 && fields.getAll('password').length === 1) {
      account = await auth.authenticate(fields.get('username')!, fields.get('password')!)
    }
  } catch { showLoginPage(ctx, branding, res, 503, '暂时无法验证登录身份，请重试。'); return }
  if (account?.role === 'operator' && !localConnection(req)) account = undefined
  if (!account) { showLoginPage(ctx, branding, res, 401, '用户名或密码错误。'); return }
  if (theme && account.role === 'admin') {
    try { await ctx.settingsController.update('ui-theme', { preference: theme }, undefined) }
    catch { showLoginPage(ctx, branding, res, 503, '暂时无法保存主题设置，请重试。'); return }
  }
  const value = randomBytes(32).toString('base64url')
  const session = { digest: hash(value), authority: auth.authority(req), expires: Date.now() + MAX_AGE * 1000 }
  try { await auth.add(session, account) }
  catch { showLoginPage(ctx, branding, res, 503, '暂时无法保存登录状态，请重试。'); return }
  redirect(res, ctx.webServer.publicPath('/'), [auth.cookieHeader(req, value, MAX_AGE), auth.cookieHeader(req, '', 0, LEGACY_COOKIE)])
}

function registerLoginRoutes(ctx: Context, auth: Authentication, branding: () => Branding) {
  for (const path of ['/login', '/logout']) {
    ctx.effect(() => ctx.webServer.register({ kind: 'exact', path, auth: 'anonymous', async handler(req, res) {
      if (!auth.ready()) { res.writeHead(503); res.end(); return }
      if (auth.fence(req)) { res.writeHead(403); res.end(); return }
      if (path === '/login' && req.method === 'GET') {
        if (auth.sessionOf(req)) { migrateCookie(auth, req, res); redirect(res, ctx.webServer.publicPath('/')) }
        else showLoginPage(ctx, branding, res)
        return
      }
      if (req.method !== 'POST') { res.writeHead(405, { allow: path === '/login' ? 'GET, POST' : 'POST' }); res.end(); return }
      if (!sameBrowserOrigin(req, auth.authority(req))) { res.writeHead(403); res.end(); return }
      return path === '/logout' ? submitLogout(ctx, auth, req, res) : submitLogin(ctx, auth, branding, req, res)
    } }))
  }
}

export async function applyAuthentication(ctx: Context, assetRoot: string, branding: () => Branding = () => DEFAULT_BRANDING,
  audit = (event: PlatformAuditEvent) => recordPlatformAudit(assetRoot, event), publicUrl?: string) {
  const auth = await createBrowserSessions(ctx, assetRoot, publicUrl)
  bindMemberClientGraph(ctx)
  registerEntryRoutes(ctx, auth)
  registerBranding(ctx, auth, branding)
  registerLoginRoutes(ctx, auth, branding)
  registerAccountRoutes(ctx, assetRoot, auth, formBody, audit)
  ctx.on('webserver/index-inject', table => {
    table.push({ kind: 'global', name: '__DSH_TRANSPORT__', value: { ownsHost: true } })
  })
  auth.activate()
}
