import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { request as httpRequest } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import test from 'node:test'
import { loadWebSource, requireFromWebPackage } from '../../../packages/host/hep-web/tests/web-test-source.mjs'

test('真实登录 HTTP 的 CSP 允许且仅允许当前脚本，错误登录、成功登录及退出保持原认证流程', async t => {
  const { Context, Service } = await import(pathToFileURL(requireFromWebPackage.resolve('@deepseek-ai/cordis')).href)
  const Connection = await import(pathToFileURL(requireFromWebPackage.resolve('@deepseek-ai/dsh-client-connection')).href)
  const { default: WebServer } = await import('../../../runtime/adapters/dsh-web/lib/platform-webserver.mjs')
  const { applyAuthentication } = await loadWebSource('auth.ts')
  const root = new Context()
  const assetRoot = mkdtempSync(join(tmpdir(), 'harness-login-page-'))
  t.after(async () => { await root.fiber.dispose(); rmSync(assetRoot, { recursive: true, force: true }) })
  mkdirSync(join(assetRoot, '.hep/state/credentials'), { recursive: true })
  writeFileSync(join(assetRoot, '.hep/state/credentials/admin.json'), JSON.stringify({ username: 'login-test', password: 'fixture-password' }))
  // 只替换凭据持久化，不启动模型或业务网关；Cordis、WebServer、Connection、认证与 HTTP 均为真实实现。
  class Credentials extends Service {
    records = new Map()
    constructor(ctx) { super(ctx, 'credentials') }
    async modifyRecord(key, update) {
      const next = await update(this.records.get(key))
      if (next) this.records.set(key, next)
      return this.records.get(key)
    }
  }
  await root.plugin({ name: 'login-test-credentials', apply(ctx) { new Credentials(ctx) } })
  await root.plugin(WebServer, { host: '127.0.0.1', port: 0 })
  await root.plugin(Connection)
  let preference = 'system', writes = 0, refuseTheme = false
  let branding = { name: '配置平台', subtitle: 'Configurable Platform' }
  await root.plugin({ name: 'login-test-theme', apply(ctx) { ctx.provide('settingsController', {
    describe: () => ({ namespaces: [{ ns: 'ui-theme', value: { preference } }] }),
    async update(ns, patch) { assert.equal(ns, 'ui-theme'); if (refuseTheme) throw new Error('fixture unavailable'); preference = patch.preference; writes++ },
  }) } })
  await root.plugin({ name: 'login-test-auth', inject: ['connection', 'credentials', 'webServer', 'settingsController'], apply(ctx) { return applyAuthentication(ctx, assetRoot, () => branding) } })
  const origin = `http://127.0.0.1:${root.webServer.port}`
  const base = origin + root.webServer.publicPath('/')
  const loginUrl = origin + root.webServer.publicPath('/login')
  const login = (password, theme = '') => fetch(loginUrl, { method: 'POST', redirect: 'manual',
    headers: { 'content-type': 'application/x-www-form-urlencoded', origin },
    body: new URLSearchParams({ username: 'login-test', password, theme }) })
  const page = await fetch(loginUrl)
  assert.equal(page.status, 200)
  assert.equal(page.headers.get('referrer-policy'), 'same-origin')
  const html = await page.text()
  const scripts = Array.from(html.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/gi))
  assert.equal(scripts.length, 3)
  const digests = scripts.map(script => createHash('sha256').update(script[1]).digest('base64'))
  const policy = page.headers.get('content-security-policy')
  const scriptSources = policy.match(/(?:^|;)\s*script-src\s+([^;]+)/)?.[1].trim().split(/\s+/)
  assert.deepEqual(scriptSources, digests.map(digest => `'sha256-${digest}'`))
  assert.match(html, /登录 · 配置平台/)
  const brandingUrl = origin + root.webServer.publicPath('/api/harness-platform/branding')
  const publicBranding = await fetch(brandingUrl)
  assert.equal(publicBranding.status, 200)
  assert.equal(publicBranding.headers.get('cache-control'), 'no-store')
  assert.deepEqual(await publicBranding.json(), branding)
  assert.equal((await fetch(brandingUrl, { method: 'POST' })).status, 405)
  assert.equal((await fetch(brandingUrl, { headers: { origin: 'http://other.invalid' } })).status, 403)
  const untrustedHost = await new Promise((resolve, reject) => {
    const request = httpRequest(brandingUrl, { headers: { host: 'other.invalid' } }, response => {
      response.resume(); response.on('end', () => resolve(response.statusCode))
    })
    request.on('error', reject); request.end()
  })
  assert.equal(untrustedHost, 403)
  branding = { name: '已热更新', subtitle: '' }
  assert.deepEqual(await (await fetch(brandingUrl)).json(), branding)
  assert.match(await (await fetch(loginUrl)).text(), /登录 · 已热更新/)
  const wrong = await login('incorrect-fixture-password', 'dark')
  assert.equal(wrong.status, 401)
  assert.equal(wrong.headers.get('set-cookie'), null)
  assert.match(await wrong.text(), /用户名或密码错误/)
  assert.equal(writes, 0)
  assert.equal((await login('fixture-password', 'invalid')).status, 400)
  assert.equal(writes, 0)
  refuseTheme = true
  const failedTheme = await login('fixture-password', 'dark')
  assert.equal(failedTheme.status, 503)
  assert.equal(failedTheme.headers.get('set-cookie'), null)
  assert.match(await failedTheme.text(), /暂时无法保存主题设置/)
  refuseTheme = false
  const success = await login('fixture-password', 'dark')
  assert.equal(writes, 1)
  assert.match(await (await fetch(loginUrl)).text(), /data-theme-preference="dark" data-ds-dark-theme=""/)
  assert.equal(success.status, 303)
  assert.equal(success.headers.get('location'), root.webServer.publicPath('/'))
  const cookieHeader = success.headers.get('set-cookie')
  assert.match(cookieHeader, /HttpOnly; SameSite=Strict/)
  const cookie = cookieHeader.split(';')[0]
  const nativeName = `dsh-auth-${createHash('sha256').update(new URL(origin).host).digest('base64url')}`
  assert.equal(cookie.split('=')[0], nativeName, '插件任务身份使用 DSH 原生的 authority Cookie 名称')
  const legacyCookie = cookie.replace(nativeName, 'harness_platform_session')
  const migrated = await fetch(loginUrl, { redirect: 'manual', headers: { cookie: legacyCookie } })
  assert.equal(migrated.status, 303)
  assert.ok(migrated.headers.getSetCookie().some(value => value.startsWith(cookie + ';')))
  assert.ok(migrated.headers.getSetCookie().some(value => value.startsWith('harness_platform_session=;') && value.includes('Max-Age=0')))
  for (const invalid of [`${nativeName}=${'x'.repeat(43)}`, `${cookie}; ${cookie}`, `${nativeName}=${'x'.repeat(43)}; ${legacyCookie}`]) {
    assert.equal((await fetch(loginUrl, { redirect: 'manual', headers: { cookie: invalid } })).status, 200)
  }
  const signedIn = await fetch(loginUrl, { redirect: 'manual', headers: { cookie } })
  assert.equal(signedIn.status, 303)
  assert.equal(new URL(signedIn.headers.get('location'), origin).href, base)
  const logout = await fetch(origin + root.webServer.publicPath('/logout'), { method: 'POST', redirect: 'manual', headers: { origin, cookie } })
  assert.equal(logout.status, 303)
  assert.equal(logout.headers.get('location'), root.webServer.publicPath('/login'))
  assert.match(logout.headers.get('set-cookie'), /Max-Age=0/)
  const signedOut = await fetch(loginUrl, { redirect: 'manual', headers: { cookie } })
  assert.equal(signedOut.status, 200)
  assert.match(await signedOut.text(), /action="\/hep\/login"/)
  assert.equal((await fetch(loginUrl, { redirect: 'manual', headers: { cookie: legacyCookie } })).status, 200)
})
