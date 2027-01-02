import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { pathToFileURL } from 'node:url'
import { request as httpRequest } from 'node:http'
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import vm from 'node:vm'
import { sitePath } from '../src/sites.ts'
import test from 'node:test'
import { createMountedWebServer, legacyLanConfig } from '../lib/index.mjs'

const require = createRequire(new URL('../../../../packages/tooling/hep-deploy/platform-support/plugin/package.json', import.meta.url))
const { Context } = await import(pathToFileURL(require.resolve('@deepseek-ai/cordis')).href)
const { default: NativeWebServer } = await import(pathToFileURL(require.resolve('@deepseek-ai/dsh-host-webserver')).href)
const nativeRequire = createRequire(require.resolve('@deepseek-ai/dsh-host-webserver'))
const { default: z } = await import(pathToFileURL(nativeRequire.resolve('@deepseek-ai/schemastery')).href)

test('原生 Fetch 资源保留查询、请求头和 Peer，并与资源型页面共同挂载', async t => {
  const root = new Context()
  t.after(() => root.fiber.dispose())
  await root.plugin(createMountedWebServer(NativeWebServer, '/hep/'), { host: '127.0.0.1', port: 0 })
  const server = root.webServer, base = `http://127.0.0.1:${server.port}`
  const peer = { fixture: true }
  server.register({ kind: 'prefix', path: '/assets', auth: 'anonymous', resource: async (request, admitted) => {
    if (admitted) assert.equal(admitted, peer)
    return new Response(JSON.stringify({ path: new URL(request.url).pathname, query: new URL(request.url).search, header: request.headers.get('x-fixture') }))
  } })
  server.registerFallback({ auth: 'anonymous', resource: async request => new Response(new URL(request.url).pathname) })
  const response = await fetch(base + '/hep/assets/file?q=a%2Fb', { headers: { 'x-fixture': 'kept' } })
  assert.deepEqual(await response.json(), { path: '/assets/file', query: '?q=a%2Fb', header: 'kept' })
  const internal = await server.readResource(new Request(base + '/assets/file'), peer)
  assert.equal(internal.status, 200)
  for (const path of ['/', '/hep']) {
    const redirect = await fetch(base + path + '?q=a%2Fb', { redirect: 'manual' })
    assert.equal(redirect.status, 302)
    assert.equal(redirect.headers.get('location'), '/hep/?q=a%2Fb')
  }
  assert.equal(await (await fetch(base + '/hep/page')).text(), '/page')
  assert.equal((await fetch(base + '/outside')).status, 404)
})

test('既有 LAN 仅兼容明确的 IPv4 wildcard，其他原生配置校验保持有效', () => {
  const schema = legacyLanConfig(NativeWebServer, z)
  assert.equal(schema({ host: '0.0.0.0', port: 3080 }).host, '0.0.0.0')
  assert.equal(schema({ host: '127.0.0.1', port: 3080 }).host, '127.0.0.1')
  for (const host of ['::', '::ffff:0.0.0.0', 'localhost', '*']) {
    assert.throws(() => schema({ host, port: 3080 }))
  }
  for (const port of [-1, 65536]) assert.throws(() => schema({ host: '0.0.0.0', port }))
  assert.throws(() => schema({ host: '0.0.0.0', port: 3080, compression: 'invalid' }))
})

for (const routeMode of ['resource', 'handler'])
for (const basePath of ['/assistant/', '/hep/', '/Ops/hep_1/', '/agents/security-operations-expert/', '/agents/security-operations-expert/instances/business-test/']) test(`${basePath} ${routeMode} 原生 HTTP、插件资源、SSE 和 upgrade 共同挂载且旧入口拒绝`, async t => {
  const root = new Context()
  t.after(() => root.fiber.dispose())
  const productTitle = basePath === '/hep/' ? 'Harness工程平台' : undefined
  const peer = { signal: new AbortController().signal }
  root.on('webserver/authorize', () => ({ kind: 'allow', peer }))
  await root.plugin(createMountedWebServer(NativeWebServer, basePath, productTitle), { host: '127.0.0.1', port: 0, compression: 'gzip', compressionThresholdBytes: 0 })
  const clientModules = { async fetchBundle(request) {
    if (!['GET', 'HEAD'].includes(request.method)) return new Response(null, { status: 405 })
    if (!request.url.includes('rev=current')) return new Response(null, { status: 404 })
    return new Response(request.method === 'HEAD' ? null : `const productTitle = "DeepSeek Harness";\nfetch('/api/echo');\nfetch('/openai-codex/update');\nfetch('/plugins/dsh-codex-connect/task?sessionId=fixture');\n//# sourceMappingURL=old.map`, {
      headers: { 'content-type': 'application/javascript', 'cache-control': 'public,max-age=31536000,immutable' },
    })
  } }
  root.provide('clientModules', clientModules)
  const server = root.webServer
  server.register({ kind: 'prefix', path: '/plugins', ...(routeMode === 'resource'
    ? { resource: request => clientModules.fetchBundle(request) }
    : { handler() { throw new Error('未使用公开 fetchBundle') } }) })
  server.register({ kind: 'exact', path: '/plugins/events', handler(req, res) {
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    res.write('data: first\n\n')
    setTimeout(() => res.end('data: second\n\n'), 20)
  } })
  server.register({ kind: 'prefix', path: '/api', handler(req, res) { res.end(req.url) } })
  server.register({ kind: 'prefix', path: '/mcp/groups', handler(req, res) { res.end(req.url) } })
  server.registerUpgrade({ path: '/api/socket', handler(req, socket) {
    assert.equal(req.url, '/api/socket?query=1')
    socket.end('HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n')
  } })
  server.registerFallback({ handler: (req, res) => res.end(req.url) })
  const origin = `http://127.0.0.1:${server.port}`
  const base = origin + basePath
  assert.equal(server.publicPath('/api/echo'), basePath + 'api/echo')
  assert.equal(server.publicPath(basePath + 'api/echo'), basePath + 'api/echo')
  if (basePath.startsWith('/agents/')) {
    assert.equal((await fetch(origin + '/assistant/api/echo')).status, 404)
    assert.equal((await fetch(origin + '/agents/other-agent/api/echo')).status, 404)
    if (basePath.includes('/instances/')) {
      assert.equal((await fetch(origin + '/agents/security-operations-expert/api/echo')).status, 404)
      assert.equal((await fetch(origin + '/agents/security-operations-expert/instances/other/api/echo')).status, 404)
    }
  }
  for (const path of ['/', basePath.slice(0, -1)]) {
    const response = await fetch(origin + path + '?token=fixture&next=a%2Fb', { redirect: 'manual' })
    assert.equal(response.status, 302)
    assert.equal(response.headers.get('location'), basePath + '?token=fixture&next=a%2Fb')
  }
  assert.equal(await (await fetch(base + '?entry=1')).text(), '/?entry=1')
  assert.equal(await (await fetch(base + 'api/echo?raw=a%2Fb')).text(), '/api/echo?raw=a%2Fb')
  assert.equal(await (await fetch(base + 'mcp/groups/test')).text(), '/mcp/groups/test')
  for (const path of ['/api/echo', '/mcp/groups/test', '/plugins/test', '/assistant-other/']) {
    assert.equal((await fetch(origin + path, { method: 'POST' })).status, 404)
  }
  const plugin = await fetch(base + 'plugins/example/client.js?rev=current')
  assert.equal(plugin.status, 200)
  assert.equal(plugin.headers.get('cache-control'), 'no-store')
  const code = await plugin.text()
  assert.match(code, /__harnessSiteUrl/)
  assert.ok(!code.includes('sourceMappingURL'))
  assert.ok(code.includes(`const productTitle = ${JSON.stringify(productTitle ?? 'DeepSeek Harness')};`))
  if (productTitle) assert.ok(!code.includes('DeepSeek Harness'))
  const requests = []
  vm.runInNewContext(code, { URL, Request, document: { baseURI: base }, fetch: input => requests.push(input) })
  assert.deepEqual(requests, [base + 'api/echo', base + 'openai-codex/update', base + 'plugins/dsh-codex-connect/task?sessionId=fixture'])
  assert.equal((await fetch(base + 'plugins/example/client.js?rev=wrong')).status, 404)
  assert.equal((await fetch(base + 'plugins/example/client.js?rev=current', { method: 'POST' })).status, 405)
  assert.equal((await (await fetch(base + 'plugins/example/client.js?rev=current', { method: 'HEAD' })).text()), '')
  const stream = await fetch(base + 'plugins/events')
  assert.equal(stream.headers.get('content-encoding'), null)
  assert.equal(await stream.text(), 'data: first\n\ndata: second\n\n')
  await new Promise((resolve, reject) => {
    const request = httpRequest(base + 'api/socket?query=1', { headers: { connection: 'Upgrade', upgrade: 'websocket' } })
    request.on('upgrade', (response, socket) => { socket.destroy(); assert.equal(response.statusCode, 101); resolve() })
    request.on('response', response => { response.resume(); reject(new Error(`upgrade HTTP ${response.statusCode}`)) })
    request.on('error', reject)
    request.end()
  })
})

test('原生插件 resource 保留请求与 Peer，只有成功脚本经过转换，资源及错误缓存原样返回', async t => {
  const root = new Context()
  t.after(() => root.fiber.dispose())
  await root.plugin(createMountedWebServer(NativeWebServer, '/hep/'), { host: '127.0.0.1', port: 0 })
  const server = root.webServer, origin = `http://127.0.0.1:${server.port}`
  const peer = { signal: new AbortController().signal }, requests = []
  let permitted = true
  root.on('webserver/authorize', () => permitted ? { kind: 'allow', peer } : { kind: 'deny', status: 403 })
  let source = "fetch('/plugins/dsh-codex-connect/task?sessionId=fixture')"
  server.register({ kind: 'prefix', path: '/plugins', auth: 'required', resource: async (request, admitted) => {
    requests.push({ request, peer: admitted })
    const path = new URL(request.url).pathname
    const headers = { 'x-resource': 'native', 'cache-control': 'public,max-age=31536000,immutable' }
    if (path.endsWith('/rejected')) return new Response('method', { status: 405, headers: { ...headers, allow: 'GET, HEAD' } })
    if (path.endsWith('/missing')) return new Response('missing', { status: 404, headers })
    if (path.endsWith('/cached')) return new Response(null, { status: 304, headers: { ...headers, etag: 'fixture' } })
    if (path.endsWith('/data')) return new Response(Uint8Array.of(0, 255, 123), { headers: { ...headers, 'content-type': 'application/octet-stream', 'content-length': '3' } })
    return new Response(request.method === 'HEAD' ? null : source, { headers: { ...headers, 'content-type': 'application/javascript', 'content-length': String(Buffer.byteLength(source)) } })
  } })
  const versioned = origin + '/hep/plugins/client.js?rev=abcdef012345'
  const script = await server.readResource(new Request(versioned, { headers: { 'x-fixture': 'kept' } }), peer)
  assert.equal(requests[0].peer, peer)
  assert.equal(new URL(requests[0].request.url).pathname, '/plugins/client.js')
  assert.equal(new URL(requests[0].request.url).search, '?rev=abcdef012345')
  assert.equal(requests[0].request.headers.get('x-fixture'), 'kept')
  assert.equal(script.status, 200)
  assert.equal(script.headers.get('x-resource'), 'native')
  assert.equal(script.headers.get('cache-control'), 'private, no-cache')
  assert.equal(script.headers.get('content-length'), null)
  assert.match(await script.text(), /__harnessSiteUrl/)
  const etag = script.headers.get('etag')
  assert.match(etag, /^W\/"hep-js-[a-f0-9]{64}"$/)
  const head = await fetch(versioned, { method: 'HEAD' })
  assert.equal(head.status, 200)
  assert.equal(head.headers.get('cache-control'), 'private, no-cache')
  assert.equal(head.headers.get('etag'), etag)
  assert.equal(await head.text(), '')
  const conditional = await fetch(versioned, { headers: { 'if-none-match': etag } })
  assert.equal(conditional.status, 304)
  assert.equal(await conditional.text(), '')
  permitted = false
  assert.equal((await fetch(versioned, { headers: { 'if-none-match': etag } })).status, 403)
  permitted = true
  source = "fetch('/api/fresh-revision')"
  const newer = await fetch(versioned.replace('abcdef', 'fedcba'), { headers: { 'if-none-match': etag } })
  assert.equal(newer.status, 200)
  assert.notEqual(newer.headers.get('etag'), etag)
  assert.match(await newer.text(), /api\/fresh-revision/)
  source = "fetch('/plugins/dsh-codex-connect/task?sessionId=fixture')"
  const unversioned = origin + '/hep/plugins/client.js'
  const first = await fetch(unversioned)
  assert.equal(first.headers.get('cache-control'), 'no-store')
  assert.match(await first.text(), /sessionId=fixture/)
  source = "fetch('/api/current')"
  const updated = await fetch(unversioned, { headers: { 'if-none-match': etag } })
  assert.equal(updated.status, 200)
  assert.equal(updated.headers.get('etag'), null)
  assert.match(await updated.text(), /api\/current/)
  for (const [path, status, body] of [['missing', 404, 'missing'], ['cached', 304, ''], ['rejected', 405, 'method']]) {
    const response = await fetch(origin + '/hep/plugins/' + path)
    assert.equal(response.status, status)
    assert.equal(response.headers.get('x-resource'), 'native')
    assert.equal(response.headers.get('cache-control'), 'public,max-age=31536000,immutable')
    assert.equal(await response.text(), body)
    if (status === 304) assert.equal(response.headers.get('etag'), 'fixture')
    if (status === 405) assert.equal(response.headers.get('allow'), 'GET, HEAD')
  }
  const data = await fetch(origin + '/hep/plugins/data')
  assert.equal(data.headers.get('cache-control'), 'public,max-age=31536000,immutable')
  assert.equal(data.headers.get('content-length'), '3')
  assert.deepEqual(new Uint8Array(await data.arrayBuffer()), Uint8Array.of(0, 255, 123))
  const observed = requests.length
  const post = await fetch(origin + '/hep/plugins/client.js', { method: 'POST' })
  assert.equal(post.status, 405)
  assert.equal(post.headers.get('allow'), 'GET, HEAD')
  assert.equal(requests.length, observed, '原生资源方法限制先于 owner 执行')
})


test('业务 Agent 与实例身份派生入口，历史 Agent 入口及平台站点配置保留', t => {
  const root = mkdtempSync(join(tmpdir(), 'harness-business-site-'))
  const siteConfig = join(root, 'sites.json'), oldAgent = process.env.HARNESS_BUSINESS_AGENT_ID,
    oldInstance = process.env.HARNESS_BUSINESS_INSTANCE_ID, oldSites = process.env.HARNESS_SITES_CONFIG
  t.after(() => {
    if (oldAgent === undefined) delete process.env.HARNESS_BUSINESS_AGENT_ID; else process.env.HARNESS_BUSINESS_AGENT_ID = oldAgent
    if (oldInstance === undefined) delete process.env.HARNESS_BUSINESS_INSTANCE_ID; else process.env.HARNESS_BUSINESS_INSTANCE_ID = oldInstance
    if (oldSites === undefined) delete process.env.HARNESS_SITES_CONFIG; else process.env.HARNESS_SITES_CONFIG = oldSites
    rmSync(root, { recursive: true, force: true })
  })
  writeFileSync(siteConfig, JSON.stringify({ assistant: '/existing-assistant/', platform: '/Ops/hep_1/' }))
  process.env.HARNESS_SITES_CONFIG = siteConfig
  process.env.HARNESS_BUSINESS_AGENT_ID = 'security-operations-expert'
  delete process.env.HARNESS_BUSINESS_INSTANCE_ID
  assert.equal(sitePath('assistant'), '/agents/security-operations-expert/')
  process.env.HARNESS_BUSINESS_INSTANCE_ID = 'business-test'
  assert.equal(sitePath('assistant'), '/agents/security-operations-expert/instances/business-test/')
  assert.equal(sitePath('platform'), '/Ops/hep_1/')
  for (const invalid of ['../other', 'instance/other', 'instance--other', 'Instance', '1instance']) {
    process.env.HARNESS_BUSINESS_INSTANCE_ID = invalid
    assert.throws(() => sitePath('assistant'), /无效业务实例 ID/)
  }
  process.env.HARNESS_BUSINESS_INSTANCE_ID = 'business-test'
  for (const invalid of ['../other', 'agent/other', 'agent--other', 'Agent']) {
    process.env.HARNESS_BUSINESS_AGENT_ID = invalid
    assert.throws(() => sitePath('assistant'), /无效业务 Agent ID/)
  }
  delete process.env.HARNESS_BUSINESS_AGENT_ID
  assert.throws(() => sitePath('assistant'), /无效业务 Agent ID/)
  process.env.HARNESS_BUSINESS_AGENT_ID = process.env.HARNESS_BUSINESS_INSTANCE_ID = ''
  assert.equal(sitePath('assistant'), '/existing-assistant/')
  assert.equal(sitePath('platform', '/container/'), '/Ops/hep_1/')
  process.env.HARNESS_SITES_CONFIG = join(root, 'unavailable-host-config.json')
  assert.equal(sitePath('assistant', '/isolated/assistant/'), '/isolated/assistant/')
  assert.throws(() => sitePath('assistant', '/isolated//assistant/'), /无效 assistant 站点基址/)
  process.env.HARNESS_BUSINESS_AGENT_ID = 'security-operations-expert'
  process.env.HARNESS_BUSINESS_INSTANCE_ID = 'business-test'
  assert.equal(sitePath('assistant', '/isolated/assistant/'), '/isolated/assistant/')
})

test('站点挂载拒绝根路径、空路径段及缺失末尾斜线', () => {
  for (const invalid of ['/', '/agents//soc/', '//agents/soc/', '/agents/soc']) assert.throws(() => createMountedWebServer(NativeWebServer, invalid), /无效 Web 基址/)
})

test('首次大插件转换期间控制请求继续响应，并发同资源共用转换结果', async t => {
  const root = new Context()
  t.after(() => root.fiber.dispose())
  const peer = { signal: new AbortController().signal }
  root.on('webserver/authorize', () => ({ kind: 'allow', peer }))
  await root.plugin(createMountedWebServer(NativeWebServer, '/agents/soc/'), { host: '127.0.0.1', port: 0 })
  let requested
  const started = new Promise(resolve => { requested = resolve })
  const source = Array.from({ length: 40000 }, (_, index) => `function item${index}(x){const result=x+${index};return result*result}`).join('\n') + "\nfetch('/api/heartbeat')"
  root.provide('clientModules', { async fetchBundle() {
    requested()
    return new Response(source, { headers: { 'content-type': 'application/javascript' } })
  } })
  const server = root.webServer
  server.register({ kind: 'prefix', path: '/plugins', handler() { throw new Error('未使用公开 fetchBundle') } })
  let heartbeats = 0
  server.register({ kind: 'exact', path: '/api/heartbeat', handler(_req, res) { heartbeats++; res.end('alive') } })
  const origin = `http://127.0.0.1:${server.port}/agents/soc/`
  let transformed = false
  const resources = Promise.all([1, 2].map(() => fetch(origin + 'plugins/large.js').then(response => response.text())))
    .then(results => { transformed = true; return results })
  await started
  const before = performance.now()
  assert.equal(await (await fetch(origin + 'api/heartbeat')).text(), 'alive')
  assert.equal(transformed, false, '大插件尚在转换时控制响应必须已送达')
  assert.ok(performance.now() - before < 2000, '控制请求不能等待AST完成而耗尽两秒租约')
  const [first, second] = await resources
  assert.equal(first, second)
  assert.match(first, /__harnessSiteUrl/)
  assert.equal(heartbeats, 1)
})
