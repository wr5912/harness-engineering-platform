import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { request as httpRequest } from 'node:http'
import { networkInterfaces, tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import test from 'node:test'
import { runtimeModule } from '@harness-engineering-platform/hep-context/dsh-runtime'
import { registerWebSourceAssets, requireFromWebPackage } from '../../../packages/host/hep-web/tests/web-test-source.mjs'
import {
  authenticatedBrowserGrant, authenticatedManagementUser, authenticatedUser, canReadExistingManagementHistory,
} from '../../../packages/host/hep-context/contracts/authenticated-peer.ts'
import { registerManagement } from '../../../packages/host/hep-mcp/src/management-dispatch.ts'
import { changePlatformPassword, newPlatformAccountFile, recoverPlatformAdministrator } from '../../../packages/host/hep-context/contracts/platform-account-store.ts'

const webAssets = registerWebSourceAssets()
test.after(() => webAssets.deregister())

async function browserHost(t, account) {
  const { Context } = await import(pathToFileURL(requireFromWebPackage.resolve('@deepseek-ai/cordis')).href)
  const Connection = await import(pathToFileURL(requireFromWebPackage.resolve('@deepseek-ai/dsh-client-connection')).href)
  const { default: WebServer } = await import('../../../apps/web/dsh-adapter/lib/platform-webserver.mjs')
  const { applyAuthentication } = await import('../../../packages/host/hep-web/src/auth.ts')
  const root = new Context()
  const assetRoot = mkdtempSync(join(tmpdir(), 'harness-login-page-'))
  t.after(async () => { await root.fiber.dispose(); rmSync(assetRoot, { recursive: true, force: true }) })
  mkdirSync(join(assetRoot, '.hep/state/credentials'), { recursive: true })
  const accountPath = join(assetRoot, '.hep/state/credentials/admin.json')
  const configure = value => writeFileSync(accountPath, JSON.stringify(value))
  configure(account)
  const { default: Credentials } = await runtimeModule('@deepseek-ai/dsh-credentials-local')
  await root.plugin(Credentials, { path: join(assetRoot, '.credentials.yaml'), watch: false })
  await root.plugin(WebServer, { host: '127.0.0.1', port: 0 })
  await root.plugin(Connection)
  const installAuth = (branding, audit) => root.plugin({ name: 'login-test-auth',
    inject: ['connection', 'connection:authentication', 'credentials', 'webServer', 'settingsController'],
    apply(ctx) { return applyAuthentication(ctx, assetRoot, branding, audit) } })
  const origin = `http://127.0.0.1:${root.webServer.port}`
  return { root, assetRoot, accountPath, configure, installAuth, origin, loginUrl: origin + root.webServer.publicPath('/login') }
}

test('本机维护账号可从另一块本机网卡登录', async t => {
  const source = Object.values(networkInterfaces()).flat().find(entry => entry.family === 'IPv4' && !entry.internal)
  if (!source) { t.skip('需要第二个本机 IPv4 地址'); return }
  const account = newPlatformAccountFile()
  const { root, installAuth, origin, loginUrl } = await browserHost(t, account)
  root.provide('settingsController', { describe: () => ({ namespaces: [] }) })
  await installAuth()
  const status = await new Promise((resolve, reject) => {
    const request = httpRequest(loginUrl, {
      localAddress: source.address, method: 'POST', headers: { origin, 'content-type': 'application/x-www-form-urlencoded' },
    }, response => {
      response.resume()
      response.on('end', () => resolve(response.statusCode))
    })
    request.on('error', reject)
    request.end(new URLSearchParams({ username: account.username, password: account.password }).toString())
  })
  assert.equal(status, 303)
})

test('初始化两位管理员，邀请凭据、已有成员改密及重置使用真实 HTTP', async t => {
  const initial = newPlatformAccountFile()
  const adminPassword = 'Fixture admin password 1'
  const reviewerPassword = 'Fixture reviewer password 2'
  const firstPassword = 'Fixture member password 3'
  const changedPassword = 'qZ4!7n'
  const resetPassword = 'p8!Z4q'
  const previousPassword = 'Fixture existing member password'
  initial.accounts.push(...['alice-test', 'bob-test'].map(username => ({ username, role: 'member', legacyPassword: previousPassword })))
  const { root, assetRoot, accountPath, installAuth, origin, loginUrl } = await browserHost(t, initial)
  for (const username of ['alice-test', 'bob-test']) changePlatformPassword(assetRoot, username, previousPassword, firstPassword)
  const audit = []
  const requestRecorded = Promise.withResolvers(), continueIssue = Promise.withResolvers()
  const conversation = '@deepseek-ai/dsh-client-ui-conversation'
  const cordis = ['@deepseek-ai/dsh-cordis-client-runner', '@deepseek-ai/dsh-client-ui-cordis']
  const graph = {
    rev: 'fixture', entries: [conversation, ...cordis].map(id => ({ id })),
    batches: [{ url: './conversation.js', entries: [conversation, cordis[0]] }, { url: './cordis.js', entries: [cordis[1]] }],
  }
  await root.plugin({ name: 'account-audit-fixture', apply(ctx) {
    ctx.provide('settingsController', { describe: () => ({ namespaces: [] }) })
    const modules = { graphFor: () => graph }
    ctx.provide('clientModules', modules)
    ctx.on('webserver/index-inject', (table, peer) => {
      table.push({ kind: 'global', name: '__DSH_BOOT__', value: modules.graphFor(peer.principal) })
    })
  } })
  await installAuth(undefined, async entry => {
    audit.push(entry)
    if (entry.objectId === 'revoked-test' && entry.outcome === 'requested') {
      requestRecorded.resolve()
      await continueIssue.promise
    }
  })
  const post = (url, fields, cookie) => fetch(url, { method: 'POST', redirect: 'manual', headers: {
    'content-type': 'application/x-www-form-urlencoded', origin, ...(cookie && { cookie }),
  }, body: new URLSearchParams(fields) })
  const login = (username, password) => post(loginUrl, { username, password })
  const cookie = response => response.headers.getSetCookie()[0]?.split(';')[0]
  const accountUrl = origin + root.webServer.publicPath('/account')
  const enrollmentUrl = origin + root.webServer.publicPath('/account/redeem')
  const openAccount = session => fetch(accountUrl, { redirect: 'manual', headers: { cookie: session } })
  assert.equal((await login('admin', adminPassword)).status, 401)
  recoverPlatformAdministrator(assetRoot, 'admin', adminPassword, { initializeOnly: true })
  assert.throws(() => recoverPlatformAdministrator(assetRoot, 'admin', reviewerPassword, { initializeOnly: true }),
    /管理员改密需要配置平台 PostgreSQL 审计连接/)
  recoverPlatformAdministrator(assetRoot, 'superadmin', reviewerPassword, { initializeOnly: true })
  const [admin, superadmin, operator] = await Promise.all([
    login('admin', adminPassword), login('superadmin', reviewerPassword), login(initial.username, initial.password),
  ])
  for (const signedIn of [admin, superadmin, operator]) assert.equal(signedIn.status, 303)
  assert.equal((await openAccount(cookie(operator))).status, 401)
  const reviewerAccount = await openAccount(cookie(superadmin))
  assert.equal(reviewerAccount.status, 200)
  // 浏览器表单必须携带同源 Origin，才能通过服务端的提交校验。
  assert.equal(reviewerAccount.headers.get('referrer-policy'), 'same-origin')
  const enrollment = await fetch(enrollmentUrl)
  assert.equal(enrollment.headers.get('referrer-policy'), 'same-origin')
  for (const page of [reviewerAccount, enrollment]) {
    assert.equal((await page.text()).match(/minlength="6"/g)?.length, 2)
  }
  const admitOperator = path => root.connection.admit({ method: 'POST', url: root.webServer.publicPath(path),
    headers: { host: new URL(origin).host, cookie: cookie(operator) } })
  assert.ok(authenticatedUser(admitOperator('/api/session/list').peer))
  assert.equal(authenticatedUser(admitOperator('/api/session/events').peer), undefined)

  const admit = session => root.connection.admit({ headers: { host: new URL(origin).host, cookie: session } }).peer
  const grant = authenticatedBrowserGrant(admit(cookie(admin)), new URL(origin))
  const delegated = `${grant.name}=${grant.value}`
  const { currentAccount } = await import('../../../packages/host/hep-web/src/account.ts')
  assert.equal(currentAccount(admit(delegated)), undefined)
  const admitMedia = session => root.connection.admit({ method: 'GET', url: root.webServer.publicPath('/api/file') + '?url=fixture',
    headers: { host: new URL(origin).host, cookie: session } }).peer
  assert.ok(authenticatedUser(admitMedia(cookie(admin))))
  for (const denied of [delegated, cookie(superadmin), cookie(operator)]) {
    assert.equal(authenticatedUser(admitMedia(denied)), undefined)
  }
  assert.equal((await openAccount(delegated)).status, 401)
  assert.equal((await post(accountUrl, { action: 'issue', username: 'delegated-test', purpose: 'invite' }, delegated)).status, 401)
  assert.equal((await post(accountUrl, { action: 'issue', username: firstPassword, purpose: 'invite' }, cookie(admin))).status, 400)
  assert.equal(audit.length, 0)

  const toRevoke = cookie(await login('admin', adminPassword))
  const pending = post(accountUrl, { action: 'issue', username: 'revoked-test', purpose: 'invite', githubLogin: 'revoked-test' }, toRevoke)
  try {
    await Promise.race([requestRecorded.promise, pending.then(() => assert.fail('操作没有先登记审计'))])
    assert.equal((await post(origin + root.webServer.publicPath('/logout'), {}, toRevoke)).status, 303)
  } finally { continueIssue.resolve() }
  assert.equal((await pending).status, 401)
  assert.ok(audit.some(row => row.objectId === 'revoked-test' && row.outcome === 'rejected'))
  assert.ok(!JSON.parse(readFileSync(accountPath, 'utf8')).codes.some(row => row.username === 'revoked-test'))

  const issue = async (username, purpose, session = cookie(admin)) => {
    const response = await post(accountUrl, { action: 'issue', purpose, username, ...(purpose === 'invite' && { githubLogin: username }) }, session)
    const body = await response.text()
    assert.equal(response.status, 200, body)
    return body.match(/<code>([A-Za-z0-9_-]{43})<\/code>/)[1]
  }
  const redeem = (username, code, password) => post(enrollmentUrl, { username, code, newPassword: password, confirmation: password })
  assert.equal((await post(accountUrl, { action: 'issue', purpose: 'invite', username: 'missing-git' }, cookie(admin))).status, 400)
  const expiry = await issue('expired-test', 'invite')
  const expiredReset = await issue('alice-test', 'reset')
  const stored = JSON.parse(readFileSync(accountPath, 'utf8'))
  stored.codes.find(item => item.username === 'expired-test').expires = Date.now() - 1
  stored.codes.find(item => item.username === 'alice-test' && item.purpose === 'reset').expires = Date.now() - 1
  writeFileSync(accountPath, JSON.stringify(stored))
  assert.equal((await redeem('expired-test', expiry, firstPassword)).status, 400)
  assert.equal((await redeem('alice-test', expiredReset, resetPassword)).status, 400)
  const [alice, second, bob] = await Promise.all([
    login('alice-test', firstPassword), login('alice-test', firstPassword), login('bob-test', firstPassword),
  ])
  for (const signedIn of [alice, second, bob]) assert.equal(signedIn.status, 303)
  const [alicePeer, secondPeer, bobPeer] = [alice, second, bob].map(session => admit(cookie(session)))
  assert.equal(authenticatedUser(admitMedia(cookie(alice))), undefined)
  const bootFor = peer => root.webServer.collectIndexInjections(peer).find(row => row.name === '__DSH_BOOT__').value
  const memberBoot = bootFor(alicePeer)
  assert.deepEqual(memberBoot.entries.map(({ id }) => id), [conversation])
  assert.deepEqual(memberBoot.batches, [{ url: './conversation.js', entries: [conversation] }])
  assert.notEqual(memberBoot.rev, graph.rev)
  for (const signedIn of [admin, superadmin]) {
    const administratorBoot = bootFor(admit(cookie(signedIn)))
    assert.deepEqual(administratorBoot.entries.map(({ id }) => id), [conversation, ...cordis])
    assert.equal(administratorBoot, graph)
  }
  assert.equal((await post(accountUrl, { action: 'issue', username: 'bob-test', purpose: 'reset' }, cookie(alice))).status, 403)
  assert.equal((await post(accountUrl, { action: 'issue', username: 'superadmin', purpose: 'reset' }, cookie(admin))).status, 403)
  for (const [actor, target] of [['alice-test', 'bob-test'], ['admin', 'superadmin']]) {
    assert.ok(audit.some(row => row.actor === `platform-account:${actor}` && row.action === 'account/reset-issue'
      && row.objectId === target && row.outcome === 'rejected'))
    assert.ok(!JSON.parse(readFileSync(accountPath, 'utf8')).codes.some(row => row.username === target))
  }
  const shortPassword = changedPassword.slice(0, -1)
  const rejected = await post(accountUrl, { action: 'change', currentPassword: firstPassword,
    newPassword: shortPassword, confirmation: shortPassword }, cookie(alice))
  assert.equal(rejected.status, 400)
  assert.match(await rejected.text(), /密码至少需 6 个字符/)
  assert.equal((await post(accountUrl, { action: 'change', currentPassword: firstPassword,
    newPassword: changedPassword, confirmation: changedPassword }, cookie(alice))).status, 303)
  assert.equal((await openAccount(cookie(alice))).status, 401)
  assert.equal((await openAccount(cookie(second))).status, 401)
  assert.equal((await openAccount(cookie(bob))).status, 200)
  assert.deepEqual([alicePeer.signal.aborted, secondPeer.signal.aborted, bobPeer.signal.aborted], [true, true, false])
  assert.equal((await login('alice-test', firstPassword)).status, 401)
  const refreshed = await login('alice-test', changedPassword)
  assert.equal(refreshed.status, 303)
  const refreshedPeer = admit(cookie(refreshed))
  const reset = await issue('alice-test', 'reset')
  assert.equal((await redeem('alice-test', reset, resetPassword)).status, 303)
  assert.equal((await redeem('alice-test', reset, resetPassword)).status, 400)
  assert.equal((await openAccount(cookie(refreshed))).status, 401)
  assert.equal(refreshedPeer.signal.aborted, true)
  assert.equal((await login('alice-test', changedPassword)).status, 401)
  assert.equal((await login('alice-test', resetPassword)).status, 303)
  const recovered = 'Fixture recovered admin 6'
  recoverPlatformAdministrator(assetRoot, 'admin', recovered)
  assert.equal((await openAccount(cookie(admin))).status, 401)
  assert.equal((await login('admin', adminPassword)).status, 401)
  assert.equal((await login('admin', recovered)).status, 303)
  assert.equal((await openAccount(cookie(superadmin))).status, 200)
  assert.ok(audit.some(row => row.action === 'account/password-change' && row.actor === 'platform-account:alice-test' && row.outcome === 'completed'))
  for (const secret of [previousPassword, firstPassword, changedPassword, resetPassword, expiry, expiredReset, reset, recovered]) {
    assert.equal(JSON.stringify(audit).includes(secret), false)
    assert.equal(readFileSync(accountPath, 'utf8').includes(secret), false)
  }
})

test('真实登录 HTTP 的 CSP 允许且仅允许当前脚本，错误登录、成功登录及退出保持原认证流程', async t => {
  const { root, installAuth, origin, loginUrl } = await browserHost(t, { username: 'login-test', password: 'fixture-password' })
  let preference = 'system', writes = 0, refuseTheme = false
  let branding = { name: '配置平台', subtitle: 'Configurable Platform' }
  await root.plugin({ name: 'login-test-theme', apply(ctx) { ctx.provide('settingsController', {
    describe: () => ({ namespaces: [{ ns: 'ui-theme', value: { preference } }] }),
    async update(ns, patch) { assert.equal(ns, 'ui-theme'); if (refuseTheme) throw new Error('fixture unavailable'); preference = patch.preference; writes++ },
  }) } })
  await installAuth(() => branding)
  const base = origin + root.webServer.publicPath('/')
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
  const admit = value => root.connection.admit({ headers: { host: new URL(origin).host, cookie: value } })
  const { peer } = admit(cookie)
  assert.ok(peer && peer !== root.connection.browserPeer)
  assert.equal(authenticatedUser(peer), 'platform-account:login-test')
  assert.equal(authenticatedBrowserGrant(peer, new URL('http://other.invalid')), undefined)
  const grant = authenticatedBrowserGrant(peer, new URL(base))
  const driverCookie = `${grant.name}=${grant.value}`
  assert.notEqual(driverCookie, cookie)
  const { peer: driverPeer } = admit(driverCookie)
  assert.ok(driverPeer && driverPeer !== peer)
  assert.equal(authenticatedUser(driverPeer), authenticatedUser(peer))
  assert.equal(authenticatedBrowserGrant(driverPeer, new URL(base)), undefined)
  assert.equal((await fetch(loginUrl, { redirect: 'manual', headers: { cookie: driverCookie } })).status, 303)
  await grant.revoke()
  assert.deepEqual(admit(driverCookie), { rejection: 401 })
  assert.equal(driverPeer.signal.aborted, true)
  const grantOnLogout = authenticatedBrowserGrant(peer, new URL(base))
  const liveDriverCookie = `${grantOnLogout.name}=${grantOnLogout.value}`
  const { peer: liveDriver } = admit(liveDriverCookie)
  const logout = await fetch(origin + root.webServer.publicPath('/logout'), { method: 'POST', redirect: 'manual', headers: { origin, cookie } })
  assert.equal(logout.status, 303)
  assert.equal(logout.headers.get('location'), root.webServer.publicPath('/login'))
  assert.match(logout.headers.get('set-cookie'), /Max-Age=0/)
  assert.deepEqual(admit(liveDriverCookie), { rejection: 401 })
  assert.equal(liveDriver.signal.aborted, true)
  assert.equal(peer.signal.aborted, true)
  const signedOut = await fetch(loginUrl, { redirect: 'manual', headers: { cookie } })
  assert.equal(signedOut.status, 200)
  assert.match(await signedOut.text(), /action="\/hep\/login"/)
  assert.equal((await fetch(loginUrl, { redirect: 'manual', headers: { cookie: legacyCookie } })).status, 200)
})

test('两个真实 HTTP 管理登录保持各自身份，撤销一个账号不影响另一个账号', async t => {
  const primary = { username: 'primary', password: 'primary-fixture-password' }
  const second = { username: 'second', password: 'second-fixture-password' }
  const accounts = { ...primary, additionalAdministrators: [second] }
  const { root, assetRoot, configure, installAuth, origin, loginUrl } = await browserHost(t, accounts)
  await root.plugin({ name: 'login-test-theme', apply(ctx) { ctx.provide('settingsController', { describe: () => ({ namespaces: [] }) }) } })
  await root.plugin({ name: 'login-test-mcp-management', inject: ['connection', 'webServer'], apply(ctx) {
    registerManagement(ctx, { servers: { get: () => [] }, groups: { get: () => [] }, sharedToken: { get: () => '' },
      withManagement: run => run(), isManagementPeer: peer => Boolean(authenticatedManagementUser(peer)) },
    path => ctx.webServer.publicPath(path), true, {})
  } })
  let auth = await installAuth()
  const login = async account => {
    const reply = await fetch(loginUrl, { method: 'POST', redirect: 'manual',
      headers: { origin, 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(account) })
    assert.equal(reply.status, 303)
    return reply.headers.getSetCookie()[0].split(';')[0]
  }
  const admit = cookie => root.connection.admit({ headers: { host: new URL(origin).host, cookie } })
  const [firstCookie, secondCookie] = await Promise.all([login(primary), login(second)])
  const firstPeer = admit(firstCookie).peer, secondPeer = admit(secondCookie).peer
  assert.equal(authenticatedUser(firstPeer), 'platform-account:primary')
  assert.equal(authenticatedUser(secondPeer), 'platform-account:second')
  assert.equal(canReadExistingManagementHistory(firstPeer), true)
  assert.equal(canReadExistingManagementHistory(secondPeer), false)
  const management = cookie => fetch(origin + root.webServer.publicPath('/api/mcp-manager'), { headers: { cookie } })
  const response = await management(secondCookie)
  assert.equal(response.status, 200, await response.text())
  const grant = authenticatedBrowserGrant(secondPeer, new URL(origin))
  assert.equal(authenticatedUser(admit(`${grant.name}=${grant.value}`).peer), 'platform-account:second')
  const logout = await fetch(origin + root.webServer.publicPath('/logout'), { method: 'POST', redirect: 'manual',
    headers: { origin, cookie: firstCookie } })
  assert.equal(logout.status, 303)
  assert.deepEqual(admit(firstCookie), { rejection: 401 })
  assert.equal((await management(firstCookie)).status, 401)
  assert.equal(authenticatedUser(secondPeer), 'platform-account:second')
  const activePrimary = await login(primary)
  await auth.dispose()
  auth = await installAuth()
  assert.equal(authenticatedUser(admit(secondCookie).peer), 'platform-account:second')
  await auth.dispose()
  configure(primary)
  auth = await installAuth()
  assert.deepEqual(admit(secondCookie), { rejection: 401 })
  assert.equal(authenticatedUser(admit(activePrimary).peer), 'platform-account:primary')
  await auth.dispose()
  configure(accounts)
  auth = await installAuth()
  assert.deepEqual(admit(secondCookie), { rejection: 401 })
  const renewedSecondary = await login(second)
  assert.equal(authenticatedUser(admit(renewedSecondary).peer), 'platform-account:second')
  await auth.dispose()
  configure({ ...second, additionalAdministrators: [primary] })
  await installAuth()
  assert.deepEqual(admit(renewedSecondary), { rejection: 401 })
  assert.deepEqual(admit(activePrimary), { rejection: 401 })
  const previous = await login(second)
  assert.equal(canReadExistingManagementHistory(admit(previous).peer), true)
  const afterRecovery = { ...second, password: 'Fixture recovered legacy administrator' }
  recoverPlatformAdministrator(assetRoot, afterRecovery.username, afterRecovery.password)
  assert.deepEqual(admit(previous), { rejection: 401 })
  assert.equal(canReadExistingManagementHistory(admit(await login(afterRecovery)).peer), true)
  assert.equal(canReadExistingManagementHistory(admit(await login(primary)).peer), false)
})
