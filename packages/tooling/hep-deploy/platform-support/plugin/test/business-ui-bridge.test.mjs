import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { createServer, request as httpRequest } from 'node:http'
import { createRequire, registerHooks } from 'node:module'
import { join } from 'node:path'
import test from 'node:test'
import { pathToFileURL } from 'node:url'
import { Context } from '@deepseek-ai/cordis'
import WebServer from '@deepseek-ai/dsh-host-webserver'
import { businessAgentsRoot } from '../../../../../host/hep-context/contracts/workspace.ts'

// 直接装载业务唯一源码；只为其缺省的裸包依赖解析到已有真实锁定包，不改源码或构建 lib。
const assetRoot = process.env.HARNESS_ASSET_ROOT
assert.ok(assetRoot, '通过 source packages/tooling/hep-deploy/platform-support/tool-env.sh 定位真实业务仓')
const bridgeRoot = join(businessAgentsRoot(assetRoot), 'agents/security-operations-expert/dsh/managed/dsh-ui-html/lib')
const require = createRequire(import.meta.url)
const dependencies = {
  '@deepseek-ai/dsh-llm': require.resolve('@deepseek-ai/dsh-llm'),
  '@deepseek-ai/schemastery': createRequire(require.resolve('@deepseek-ai/cordis')).resolve('@deepseek-ai/schemastery'),
}
const hook = registerHooks({ resolve(specifier, context, next) {
  if (context.parentURL?.startsWith(pathToFileURL(bridgeRoot + '/').href) && dependencies[specifier]) {
    return { url: pathToFileURL(dependencies[specifier]).href, shortCircuit: true }
  }
  return next(specifier, context)
} })
let createBridge, createSettings, protocol
try {
  ;[{ createBridge }, { createSettings }, protocol] = await Promise.all(['bridge', 'config', 'protocol']
    .map(name => import(pathToFileURL(join(bridgeRoot, `${name}.js`)).href)))
} finally { hook.deregister() }
const { BRIDGE_PATH, STATUS_PATH, EVENT_VERSION, DEFAULT_MAX_EVENT_BYTES, isLoopbackAddress } = protocol
const API_STATUS = '/api/dsh-ui-html/status', API_EVENT = '/api/dsh-ui-html/event'
const BASE_PATH = '/agents/security-operations-expert/instances/ui-bridge-fixture'
const FIXTURE_HOP_HEADER = 'x-harness-fixture-gateway-hop', GATEWAY_PEER = '192.0.2.20'
const sessionId = 'ui-bridge-fixture-session', digest = 'a'.repeat(64)
const draft = () => ({ session: sessionId, preview_digest: digest, draft_rows: [{ row_id: 'fixture-row', ip: '192.0.2.10', name: '边界夹具' }] })
const event = (uiId, name = 'asset-table:draft', payload = draft()) => ({ v: EVENT_VERSION, uiId, name, payload })

function expectReply(actual, status, code, message) {
  assert.equal(actual.status, status, JSON.stringify(actual.body))
  if (code !== undefined) assert.equal(actual.body?.code, code)
  if (message !== undefined) assert.equal(actual.body?.message, message)
}

async function fixture(t, { runtime = 'none', requiresAuth = false } = {}) {
  const ctx = new Context(), messages = [], agentLookups = [], managedRequests = [], managedLifecycle = []
  const admission = { allowed: true, dispatched: 0 }, authentication = { required: requiresAuth }
  let bridge, gateway
  t.after(async () => {
    if (gateway) { gateway.closeAllConnections(); await new Promise(resolve => gateway.close(resolve)) }
    await bridge?.dispose()
    await ctx.fiber.dispose()
    for (const { message } of messages) globalThis[Symbol.for('dsh.ui-html.receipts')]?.delete(message.source?.dshUiReceipt)
  })
  await ctx.plugin(WebServer, { host: '127.0.0.1', port: 0 })
  ctx.webServer.server.prependListener('request', req => {
    if (req.headers[FIXTURE_HOP_HEADER] !== '1') return
    delete req.headers[FIXTURE_HOP_HEADER]
    // 宿主可能归一化环回 TCP 源地址。在夹具入口设置接收端观察的代理 peer。
    Object.defineProperty(req.socket, 'remoteAddress', { configurable: true, value: GATEWAY_PEER })
  })
  await ctx.plugin({ name: 'ui-bridge-agent-boundary', apply(inner) {
    inner.provide('agents', { get(id) {
      agentLookups.push(id)
      // agent.followup 是模型边界；不启动 Agent，也不装载 SOC 写入实现。
      return id === sessionId ? { followup: message => messages.push({ sessionId: id, message }) } : undefined
    } })
  } })
  let generation = 0
  const provideRuntime = (mode = 'managed') => {
    const id = ++generation
    return ctx.plugin({ name: `ui-bridge-runtime-boundary-${id}`, apply(inner) {
      inner.provide('businessRuntime', {
        requiresAuthentication: () => authentication.required,
        ...(mode !== 'managed' ? {} : { registerApiRoute(path, handler) {
          assert.match(path, /^\/api\//, '只使用公开受管 API 扩展点')
          const unregister = ctx.webServer.register({ kind: 'exact', path, handler: async (req, res) => {
            managedRequests.push({ path: req.url, peer: req.socket.remoteAddress, headers: { ...req.headers } })
            // 仅隔离公开 businessRuntime 的 admission 外部边界；不是 BusinessConnection.admit 的实测。
            if (!admission.allowed) return res.writeHead(403, { 'content-type': 'application/json' })
              .end(JSON.stringify({ ok: false, code: 'fixture-admission-denied' }))
            admission.dispatched += 1
            await handler(req, res, { scope: { agentId: 'security-operations-expert', instanceId: 'ui-bridge-fixture' } })
          } })
          managedLifecycle.push(['register', id, path])
          return () => { managedLifecycle.push(['dispose', id, path]); return unregister() }
        } }),
      })
    } })
  }
  // 等待真实 Cordis 注入 fiber 完成，不用 sleep 或伪造桥内部注册状态。
  const settleManaged = () => Promise.all([...ctx.registry.values()].flatMap(runtime => [...runtime.fibers])
    .filter(fiber => 'businessRuntime' in fiber.inject).map(fiber => fiber.await()))
  if (runtime !== 'none') await provideRuntime(runtime)
  bridge = createBridge({ ctx, settings: createSettings({}) })
  await bridge.setEnabled(true)
  await settleManaged()
  const upstreamOrigin = new URL(`http://127.0.0.1:${ctx.webServer.port}`)
  let publicOrigin
  gateway = createServer((req, res) => {
    const url = new URL(req.url, publicOrigin)
    if (!url.pathname.startsWith(BASE_PATH + '/')) return res.writeHead(404).end()
    const headers = { ...req.headers }
    // 与 gateway.ts 的公开来源重建相同：客户端 forwarded 不传入业务插件。
    for (const name of Object.keys(headers)) if (name.startsWith('x-harness-') ||
      ['authorization', 'cookie', 'forwarded', 'x-forwarded-for', 'x-forwarded-host', 'x-forwarded-proto'].includes(name)) delete headers[name]
    headers.host = upstreamOrigin.host
    headers['x-forwarded-host'] = publicOrigin.host
    headers['x-forwarded-proto'] = publicOrigin.protocol.slice(0, -1)
    headers[FIXTURE_HOP_HEADER] = '1'
    const upstream = httpRequest(new URL(url.pathname.slice(BASE_PATH.length) + url.search, upstreamOrigin), {
      method: req.method, headers, agent: false,
    }, response => { res.writeHead(response.statusCode, response.headers); response.pipe(res) })
    upstream.on('error', error => { if (!res.headersSent) res.writeHead(502).end(error.message); else res.destroy(error) })
    req.pipe(upstream)
  })
  gateway.listen(0, '127.0.0.1'); await once(gateway, 'listening')
  publicOrigin = new URL(`http://127.0.0.1:${gateway.address().port}`)
  const send = async (path, { method = 'GET', headers = {}, body } = {}) => {
    const outgoing = { origin: publicOrigin.origin, 'sec-fetch-site': 'same-origin',
      ...(method === 'POST' ? { 'content-type': 'application/json', 'x-dsh-ui-html': '1' } : {}), ...headers }
    const response = await fetch(new URL(BASE_PATH + path, publicOrigin), { method,
      headers: Object.fromEntries(Object.entries(outgoing).filter(([, value]) => value !== undefined)),
      body: body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body) })
    const text = await response.text()
    return { status: response.status, body: text ? JSON.parse(text) : null }
  }
  return { ctx, bridge, send, messages, agentLookups, managedRequests, admission, authentication, publicOrigin, upstreamOrigin,
    provideRuntime, settleManaged, managedLifecycle }
}

test('未受管桥保留环回默认，代理夹具的非环回请求及调用方自报可信均拒绝', async t => {
  const f = await fixture(t)
  assert.equal(isLoopbackAddress(GATEWAY_PEER), false, '代理夹具必须命中非环回分支')
  const direct = await fetch(new URL(STATUS_PATH, f.upstreamOrigin))
  assert.equal(direct.status, 200, '真实桥已启用，不能用未注册路由伪造拒绝')
  expectReply(await f.send(STATUS_PATH), 403, 'forbidden', 'not-loopback')
  expectReply(await f.send(BRIDGE_PATH + '?trustedManaged=true', { method: 'POST',
    headers: { 'x-trusted-managed': 'true' }, body: { ...event('unknown-ui'), trustedManaged: true } }), 403, 'forbidden', 'not-loopback')
  assert.deepEqual(f.messages, [])
})

for (const requiresAuth of [true, false]) test(`只有登录要求而无受管 API 能力时，不推断 socket 可信（requiresAuth=${requiresAuth}）`, async t => {
  const f = await fixture(t, { runtime: 'legacy', requiresAuth })
  expectReply(await f.send(STATUS_PATH), 403, 'forbidden', 'not-loopback')
  expectReply(await f.send(BRIDGE_PATH, { method: 'POST', body: event('unknown-ui') }), 403, 'forbidden', 'not-loopback')
  assert.deepEqual(f.messages, [])
})

for (const requiresAuth of [false, true]) test(`受管 API 仅支持共享实例，forwarded 重建且 legacy 无豁免（requiresAuth=${requiresAuth}）`, async t => {
  const f = await fixture(t, { runtime: 'managed', requiresAuth })
  const status = await f.send(API_STATUS, { headers: { forwarded: 'host=caller.invalid',
    'x-forwarded-for': '127.0.0.1', 'x-forwarded-host': 'caller.invalid', 'x-forwarded-proto': 'https' } })
  expectReply(status, requiresAuth ? 403 : 200, requiresAuth ? 'forbidden' : undefined)
  if (requiresAuth) {
    assert.match(status.body.message, /共享/)
    const blocked = await f.send(API_EVENT, { method: 'POST', body: event('unknown-ui', 'asset-table:confirm') })
    expectReply(blocked, 403, 'forbidden')
    assert.match(blocked.body.message, /共享/)
  } else assert.equal(status.body.bridgeEnabled, true)
  const observed = f.managedRequests.at(-1)
  assert.equal(observed.peer, GATEWAY_PEER)
  assert.equal(isLoopbackAddress(observed.peer), false)
  assert.equal(observed.headers[FIXTURE_HOP_HEADER], undefined)
  assert.equal(observed.headers.host, f.upstreamOrigin.host)
  assert.equal(observed.headers['x-forwarded-host'], f.publicOrigin.host)
  assert.equal(observed.headers['x-forwarded-proto'], 'http')
  assert.equal(observed.headers.forwarded, undefined)
  assert.equal(observed.headers['x-forwarded-for'], undefined)
  expectReply(await f.send(STATUS_PATH + '?trustedManaged=true', { headers: { 'x-trusted-managed': 'true' } }), 403, 'forbidden', 'not-loopback')
  const dispatched = f.admission.dispatched
  f.admission.allowed = false
  expectReply(await f.send(API_STATUS), 403, 'fixture-admission-denied')
  expectReply(await f.send(API_EVENT, { method: 'POST', body: event('unknown-ui') }), 403, 'fixture-admission-denied')
  assert.equal(f.admission.dispatched, dispatched, 'admission 拒绝后不派发桥回调')
  assert.deepEqual(f.messages, [])
})

test('已挂载后切为需要登录立即拒绝，恢复共享后可继续且不重新注册', async t => {
  const f = await fixture(t, { runtime: 'managed' }), uiId = `fixture-${randomUUID()}`
  f.bridge.registerInteractive({ uiId, sessionId })
  expectReply(await f.send(API_STATUS), 200)
  expectReply(await f.send(API_EVENT, { method: 'POST', body: event(uiId) }), 200, 'draft-saved')
  f.authentication.required = true
  for (const [path, options] of [[API_STATUS, {}], [API_EVENT, { method: 'POST', body: event(uiId, 'asset-table:confirm') }]]) {
    const blocked = await f.send(path, options)
    expectReply(blocked, 403, 'forbidden')
    assert.match(blocked.body.message, /共享/)
  }
  assert.equal(f.bridge.stats().registered, 1, '切换访问方式不消耗原清单或重放草稿')
  assert.deepEqual(f.agentLookups, [])
  assert.deepEqual(f.messages, [])
  f.authentication.required = false
  expectReply(await f.send(API_STATUS), 200)
  assert.deepEqual(f.messages, [], '恢复共享不自动重放写操作')
  expectReply(await f.send(API_EVENT, { method: 'POST', body: event(uiId, 'asset-table:confirm') }), 200, 'injected')
  assert.equal(f.messages.length, 1)
  assert.deepEqual(f.managedLifecycle, [['register', 1, API_STATUS], ['register', 1, API_EVENT]], '每次请求读取实时状态，无需重新挂载')
})

test('真实 Cordis 支持晚到 provider、撤销和替换，重复启用不重复注册', async t => {
  const f = await fixture(t)
  expectReply(await f.send(API_STATUS), 404)
  const first = await f.provideRuntime()
  await f.settleManaged()
  expectReply(await f.send(API_STATUS), 200)
  assert.deepEqual(f.managedLifecycle, [['register', 1, API_STATUS], ['register', 1, API_EVENT]])
  await f.bridge.setEnabled(true)
  await f.bridge.setEnabled(true)
  assert.equal(f.managedLifecycle.length, 2)
  await first.dispose()
  await f.settleManaged()
  expectReply(await f.send(API_STATUS), 404)
  expectReply(await f.send(API_EVENT, { method: 'POST', body: event('unknown-ui') }), 404)
  assert.equal((await fetch(new URL(STATUS_PATH, f.upstreamOrigin))).status, 200, '撤销 service 不影响独立 legacy 桥')
  assert.equal(f.managedLifecycle.filter(([action]) => action === 'dispose').length, 2)
  await f.provideRuntime()
  await f.settleManaged()
  expectReply(await f.send(API_STATUS), 200)
  assert.deepEqual(f.managedLifecycle.slice(-2), [['register', 2, API_STATUS], ['register', 2, API_EVENT]])
})

test('快速 off/on 跳过过期挂载，取消等待并最终释放全部路由', async t => {
  const f = await fixture(t, { runtime: 'managed' })
  f.bridge.registerInteractive({ uiId: `registered-${randomUUID()}`, sessionId })
  const waiting = f.bridge.waitForEvent({ uiId: `waiting-${randomUUID()}`, sessionId, signal: new AbortController().signal })
  const off = f.bridge.setEnabled(false)
  assert.equal(f.bridge.setEnabled(false), off, '重复关闭仍等待同一次异步释放')
  const on = f.bridge.setEnabled(true), offAgain = f.bridge.setEnabled(false), finalOn = f.bridge.setEnabled(true)
  await Promise.all([off, on, offAgain, finalOn])
  await f.settleManaged()
  assert.deepEqual(await waiting, { status: 'cancelled' })
  assert.equal(f.bridge.stats().registered, 0)
  expectReply(await f.send(API_STATUS), 200)
  assert.equal(f.managedLifecycle.filter(([action]) => action === 'register').length, 4, '仅初始与最终开启各注册两条')
  await f.bridge.dispose()
  await f.settleManaged()
  expectReply(await f.send(API_STATUS), 404)
  expectReply(await f.send(API_EVENT, { method: 'POST', body: event('unknown-ui') }), 404)
  expectReply(await f.send(STATUS_PATH), 404)
  assert.equal(f.managedLifecycle.filter(([action]) => action === 'dispose').length, 4)
  await f.bridge.dispose()
  assert.equal(f.managedLifecycle.length, 8, '最终 disposer 幂等，不遗留或重复释放路由')
})

test('第二条受管路由冲突会回滚首条；显式重开后恢复，不移除他人的路由', async t => {
  const f = await fixture(t)
  const removeConflict = f.ctx.webServer.register({ kind: 'exact', path: API_EVENT, handler: (_req, res) =>
    res.writeHead(418, { 'content-type': 'application/json' }).end(JSON.stringify({ code: 'fixture-route-conflict' })) })
  t.after(removeConflict)
  await f.provideRuntime()
  await assert.rejects(f.settleManaged, /duplicate exact route.*\/api\/dsh-ui-html\/event/)
  expectReply(await f.send(API_STATUS), 404)
  expectReply(await f.send(API_EVENT, { method: 'POST', body: event('unknown-ui') }), 418, 'fixture-route-conflict')
  assert.deepEqual(f.managedLifecycle, [['register', 1, API_STATUS], ['dispose', 1, API_STATUS]])
  assert.equal((await fetch(new URL(STATUS_PATH, f.upstreamOrigin))).status, 200)
  await f.bridge.setEnabled(false)
  await removeConflict()
  await f.bridge.setEnabled(true)
  await f.settleManaged()
  expectReply(await f.send(API_STATUS), 200)
})

test('受管 API 保留跨源、专用 header、JSON、schema、uiId 和草稿会话校验', async t => {
  const f = await fixture(t, { runtime: 'managed' }), uiId = `fixture-${randomUUID()}`
  f.bridge.registerInteractive({ uiId, sessionId })
  const crossOrigin = new URL(f.publicOrigin); crossOrigin.protocol = 'https:'
  expectReply(await f.send(API_STATUS, { headers: { origin: crossOrigin.origin } }), 403, 'forbidden', 'cross-origin')
  const cases = [
    [{ headers: { origin: crossOrigin.origin } }, 403, 'forbidden', 'cross-origin'],
    [{ headers: { 'sec-fetch-site': 'cross-site' } }, 403, 'forbidden', 'cross-origin'],
    [{ headers: { 'x-dsh-ui-html': undefined } }, 403, 'forbidden', 'missing-package-header'],
    [{ headers: { 'content-type': 'text/plain' } }, 415, 'invalid'],
    [{ body: '{' }, 400, 'invalid'],
    [{ body: { ...event(uiId), v: EVENT_VERSION + 1 } }, 400, 'invalid'],
    [{ body: { ...event(uiId), name: 'invalid event name' } }, 400, 'invalid'],
    [{ body: event(uiId, 'submit', 'x'.repeat(DEFAULT_MAX_EVENT_BYTES)) }, 400, 'too-large'],
    [{ body: event('wrong-ui') }, 404, 'unknown-ui'],
    [{ body: event(uiId, 'asset-table:draft', { ...draft(), session: 'other-session' }) }, 404, 'invalid'],
  ]
  for (const [options, status, code, message] of cases) {
    expectReply(await f.send(API_EVENT, { method: 'POST', body: event(uiId), ...options }), status, code, message)
  }
  assert.equal(f.bridge.stats().registered, 1, '失败请求不消耗原清单')
  assert.deepEqual(f.agentLookups, [], '校验失败不进入模型边界')
  assert.deepEqual(f.messages, [])
})

test('合法 draft 仅暂存；确认和取消各注入一次，重复请求不能再产生消息', async t => {
  const f = await fixture(t, { runtime: 'managed' })
  for (const [name, text] of [['asset-table:confirm', '确认纳管'], ['asset-table:cancel', '取消纳管']]) {
    const uiId = `fixture-${randomUUID()}`
    f.bridge.registerInteractive({ uiId, sessionId, title: '无外部副作用的资产清单' })
    const before = f.messages.length, lookups = f.agentLookups.length
    expectReply(await f.send(API_EVENT, { method: 'POST', body: event(uiId) }), 200, 'draft-saved')
    assert.equal(f.messages.length, before)
    assert.equal(f.agentLookups.length, lookups, 'draft 不查找或启动模型')
    const saved = globalThis[Symbol.for('dsh.ui-html.drafts')].get(uiId)
    assert.equal(saved.sessionId, sessionId)
    assert.deepEqual(saved.payload, draft())
    const submitted = event(uiId, name)
    expectReply(await f.send(API_EVENT, { method: 'POST', body: submitted }), 200, 'injected')
    assert.equal(f.messages.length, before + 1)
    const delivered = f.messages.at(-1)
    assert.equal(delivered.sessionId, sessionId)
    assert.deepEqual(delivered.message.content, [{ type: 'text', text }])
    assert.equal(delivered.message.source.kind, 'user')
    const receipt = globalThis[Symbol.for('dsh.ui-html.receipts')].get(delivered.message.source.dshUiReceipt)
    assert.equal(receipt.sessionId, sessionId)
    assert.equal(receipt.uiId, uiId)
    assert.equal(receipt.eventName, name)
    assert.equal(receipt.digest, digest)
    assert.equal(receipt.consumed, false)
    assert.equal(globalThis[Symbol.for('dsh.ui-html.drafts')].has(uiId), false)
    expectReply(await f.send(API_EVENT, { method: 'POST', body: submitted }), 409, 'already-settled')
    expectReply(await f.send(API_EVENT, { method: 'POST', body: event(uiId,
      name === 'asset-table:confirm' ? 'asset-table:cancel' : 'asset-table:confirm') }), 409, 'already-settled')
    assert.equal(f.messages.length, before + 1)
  }
  assert.equal(f.bridge.stats().injected, 2)
  assert.deepEqual(f.agentLookups, [sessionId, sessionId])
})
