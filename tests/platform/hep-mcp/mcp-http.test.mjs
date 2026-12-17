import assert from 'node:assert/strict'
import test, { after } from 'node:test'
import { createServer } from 'node:http'
import { createServer as createHttpsServer } from 'node:https'
import { once } from 'node:events'
import { gzipSync } from 'node:zlib'
import { execFileSync } from 'node:child_process'
import { mkdtemp, readFile, rm, symlink } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { McpHttpError, serverFetch, closeHttpTransports } from '@harness-engineering-platform/hep-mcp/http'
import { configuredMcpFetch } from '@harness-engineering-platform/hep-mcp/client-http'
import { errorResponse, serviceFetch, closeOpenApiTransports } from '@harness-engineering-platform/hep-mcp/openapi-http'
import { ownsLocalAddressAsync } from '../../../packages/host/hep-context/contracts/platform-entry.ts'
import { assertBusinessMcpBoundary } from '../../../packages/tooling/hep-deploy/build/business-boundary.mts'
import { managerSources } from '../../../packages/tooling/hep-deploy/build/runtime-bundles.mts'
import { platformTestDependency } from './platform-dependencies.mjs'

const { Agent, MockAgent } = await platformTestDependency('undici')
const { build } = await platformTestDependency('esbuild')
const { Client, StreamableHTTPClientTransport } = await platformTestDependency('@modelcontextprotocol/client')
const { McpServer, createMcpHandler } = await platformTestDependency('@modelcontextprotocol/server')
const { toNodeHandler } = await platformTestDependency('@modelcontextprotocol/node')

const directory = await mkdtemp(join(tmpdir(), 'hep-mcp-http-'))
after(async () => { await closeOpenApiTransports(); await closeHttpTransports(); await rm(directory, { recursive: true, force: true }) })
execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1', '-subj', '/CN=localhost',
  '-addext', 'subjectAltName=IP:127.0.0.1', '-keyout', join(directory, 'key.pem'), '-out', join(directory, 'ca.pem')], { stdio: 'ignore' })
const tls = { key: await readFile(join(directory, 'key.pem')), cert: await readFile(join(directory, 'ca.pem')) }
async function listen(t, server, port = 0) {
  server.listen(port, '127.0.0.1'); await once(server, 'listening')
  t.after(async () => { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)) })
  return `${server instanceof (await import('node:https')).Server ? 'https' : 'http'}://127.0.0.1:${server.address().port}`
}

test('平台 HTTP 传输不能进入业务 Runtime 构建', async () => {
  const result = await build({ entryPoints: ['@harness-engineering-platform/hep-mcp/http'], plugins: [managerSources],
    outfile: join(directory, 'http.mjs'), write: false, bundle: true, metafile: true, platform: 'node', format: 'esm', packages: 'external' })
  assert.throws(() => assertBusinessMcpBoundary(result), /C-DEP-01 .*hep-mcp\/src\/http\.ts, undici/)
})

test('H03 公开传输出口共享 HTTP 异常类型和错误详情', () => {
  const original = new McpHttpError(new Error('本地夹具'), 'GET', 'https://example.test/inventory?token=fixture')
  const { error, details } = errorResponse(original)
  assert.equal(details, original.details)
  assert.match(error, /%5Bredacted%5D/)
})

test('HTTP/HTTPS 的完整 Fetch 禁止端口集合均能派发至底层传输', async () => {
  // 仅作为回归样本；生产代码不维护端口名单，不需要特权监听这些端口。
  const ports = [1, 7, 9, 11, 13, 15, 17, 19, 20, 21, 22, 23, 25, 37, 42, 43, 53, 69, 77, 79, 87, 95,
    101, 102, 103, 104, 109, 110, 111, 113, 115, 117, 119, 123, 135, 137, 139, 143, 161, 179, 389, 427,
    465, 512, 513, 514, 515, 526, 530, 531, 532, 540, 548, 554, 556, 563, 587, 601, 636, 989, 990, 993,
    995, 1719, 1720, 1723, 2049, 3659, 4045, 4190, 5060, 5061, 6000, 6566, 6665, 6666, 6667, 6668, 6669, 6679, 6697, 10080]
  const mock = new MockAgent(); mock.disableNetConnect()
  try {
    for (const protocol of ['http', 'https']) for (const port of ports) {
      const origin = `${protocol}://example.test:${port}`
      mock.get(origin).intercept({ path: '/echo', method: 'POST' }).reply(200, { origin })
      const response = await serverFetch(origin + '/echo', { method: 'POST', body: 'once' }, mock)
      assert.equal(response.url, origin + '/echo')
      assert.deepEqual(await response.json(), { origin })
    }
    mock.assertNoPendingInterceptors()
  } finally { await mock.close() }
})

test('真实 HTTP 10080 支持 Request 输入、Header、状态和压缩响应', async t => {
  const calls = []
  const origin = await listen(t, createServer(async (req, res) => {
    let body = ''; for await (const chunk of req) body += chunk
    calls.push({ method: req.method, body, key: req.headers['x-test'] })
    const json = JSON.stringify({ ok: true, port: 10080 })
    res.writeHead(400, { 'content-type': 'application/json', 'content-encoding': 'gzip', 'content-length': gzipSync(json).length,
      'set-cookie': ['one=1', 'two=2'] }).end(gzipSync(json))
  }), 10080)
  const response = await serverFetch(new Request(origin + '/post', { method: 'POST', body: '中文', headers: { 'x-test': 'yes' } }))
  assert.equal(response.status, 400)
  assert.deepEqual(await response.json(), { ok: true, port: 10080 })
  assert.deepEqual(response.headers.getSetCookie(), ['one=1', 'two=2'])
  assert.deepEqual(calls, [{ method: 'POST', body: '中文', key: 'yes' }])
})

test('真实 HTTPS 10080 保留服务级证书开关与私有 CA', async t => {
  const origin = await listen(t, createHttpsServer(tls, (req, res) => res.end('tls-ok')), 10080)
  const spec = { id: 'tls', specUrl: origin }
  assert.equal(await (await serviceFetch(spec, origin)).text(), 'tls-ok')
  await assert.rejects(serviceFetch({ ...spec, insecureSkipVerify: false }, origin), error => {
    assert.match(error.message, /SELF_SIGNED_CERT/); assert.match(error.message, /https:\/\/127\.0\.0\.1:10080/); return true
  })
  const trusted = new Agent({ connect: { ca: tls.cert } })
  try { assert.equal(await (await serverFetch(origin, {}, trusted)).text(), 'tls-ok') } finally { await trusted.close() }
})

test('重定向保持显式端口，按规则改写方法并剥离跨源凭据', async t => {
  const received = []
  const target = await listen(t, createServer(async (req, res) => {
    let body = ''; for await (const chunk of req) body += chunk
    received.push({ method: req.method, body, headers: req.headers })
    res.end('done')
  }))
  const origin = await listen(t, createServer((req, res) => {
    if (req.url === '/chain') return res.writeHead(303, { location: '/307' }).end()
    const status = Number(req.url.slice(1)) || 302
    res.writeHead(status, { location: target + '/final' }).end()
  }))
  const init = { method: 'POST', body: 'one', headers: { 'X-API-Key': 'secret', Authorization: 'Bearer secret', 'content-type': 'text/plain' } }
  const changed = await serverFetch(origin + '/303', init)
  assert.equal(await changed.text(), 'done'); assert.equal(changed.redirected, true); assert.equal(changed.url, target + '/final')
  await (await serverFetch(origin + '/307', init)).text()
  assert.equal(received[0].method, 'GET'); assert.equal(received[0].body, '')
  assert.equal(received[1].method, 'POST'); assert.equal(received[1].body, 'one')
  await (await serverFetch(origin + '/chain', init)).text()
  assert.equal(received[2].method, 'GET'); assert.equal(received[2].body, '')
  for (const item of received) { assert.equal(item.headers.authorization, undefined); assert.equal(item.headers['x-api-key'], undefined) }
  await assert.rejects(serverFetch(origin, { redirect: 'error' }), /不允许重定向/)
  const manual = await serverFetch(origin, { redirect: 'manual' }); assert.equal(manual.status, 302); await manual.body.cancel()
  const loop = await listen(t, createServer((req, res) => res.writeHead(302, { location: '/loop' }).end()))
  await assert.rejects(serverFetch(loop), /重定向超过 5 次/)
})

test('SSE 返回流而非等待结束；读取可取消且关闭底层连接', async t => {
  let closed
  const done = new Promise(resolve => { closed = resolve })
  const origin = await listen(t, createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' }); res.write('data: first\n\n')
    res.on('close', closed)
  }))
  const controller = new AbortController()
  const response = await serverFetch(origin, { signal: controller.signal })
  const reader = response.body.getReader()
  assert.match(new TextDecoder().decode((await reader.read()).value), /data: first/)
  controller.abort()
  await assert.rejects(reader.read(), /abort/i)
  await done
  const next = await serverFetch(origin)
  await next.body.cancel()
})

test('连接失败和响应中断保留真实原因、阶段、HTTP 方法及 URL', async t => {
  const refused = createServer(); refused.listen(0, '127.0.0.1'); await once(refused, 'listening')
  const port = refused.address().port; await new Promise(resolve => refused.close(resolve))
  await assert.rejects(serverFetch(`http://127.0.0.1:${port}/command`, { method: 'POST', body: '{}' }), error => {
    assert.equal(error.code, 'ECONNREFUSED'); assert.equal(error.details.method, 'POST')
    assert.equal(error.details.url, `http://127.0.0.1:${port}/command`); return true
  })
  const origin = await listen(t, createServer((req, res) => {
    res.writeHead(200, { 'content-length': '100' }); res.write('first')
    setTimeout(() => res.destroy(), 20)
  }))
  const response = await serverFetch(origin + '/broken')
  await assert.rejects(response.text(), error => {
    assert.equal(error.details.stage, 'body'); assert.equal(error.details.url, origin + '/broken')
    assert.match(error.message, /UND_ERR_SOCKET|socket|terminated/i); return true
  })
})

test('真实第三方 MCP 10080 经管理页面 API 发现、SDK SSE 调用及关闭', async t => {
  const requests = []
  let redirectRequests = 0
  let redirected = false
  const handler = createMcpHandler(() => {
    const mcp = new McpServer({ name: 'port-test', version: '1' }, { capabilities: { tools: {} } })
    mcp.server.setRequestHandler('tools/list', async () => ({ tools: [{ name: 'echo', inputSchema: { type: 'object' } }] }))
    mcp.server.setRequestHandler('tools/call', async request => ({ content: [{ type: 'text', text: request.params.arguments.value }] }))
    return mcp
  })
  const origin = await listen(t, createServer((req, res) => {
    if (req.url === '/redirect') { redirectRequests++; return res.writeHead(307, { location: '/redirected' }).end() }
    if (req.url === '/redirected') { redirected = true; return res.writeHead(204).end() }
    requests.push(req.method)
    return toNodeHandler(handler)(req, res)
  }), 10080)
  await symlink(fileURLToPath(new URL('../../../packages/tooling/hep-deploy/platform-support/plugin/node_modules', import.meta.url)), join(directory, 'node_modules'), 'dir')
  process.env.HARNESS_DSH_ENTRY ??= fileURLToPath(new URL('../../../packages/tooling/hep-deploy/platform-support/plugin/package.json', import.meta.url))
  await build({ stdin: { contents: "export * from '@harness-engineering-platform/hep-mcp/platform-gateway'", resolveDir: fileURLToPath(new URL('../../../packages/tooling/hep-deploy/platform-support/plugin/', import.meta.url)), loader: 'ts' },
    outfile: join(directory, 'manager.mjs'), bundle: true, platform: 'node', format: 'esm', packages: 'external', plugins: [managerSources] })
  const manager = await import(pathToFileURL(join(directory, 'manager.mjs')))
  const routes = [], disposers = [], token = 'a'.repeat(64)
  const ctx = { webServer: { register(route) { routes.push(route); return () => {} }, publicPath: path => path },
    connection: { requestRejection: () => undefined }, effect(create) { const dispose = create(); if (dispose) disposers.push(dispose) },
    on: () => {}, provide(name, value) { this[name] = value } }
  const server = (id, path) => ({ id, url: origin + path, enabled: true, tools: { mode: 'all', names: [] } })
  const platformMcpLocalTransport = { ownsAddress: ownsLocalAddressAsync, fetch: serverFetch }
  manager.apply(ctx, { servers: { get: () => [server('upstream', '/mcp'), server('redirect', '/redirect')] },
    platformMcpLocalTransport,
    groups: { get: () => [{ id: 'saved', members: [{ serverId: 'upstream', names: ['echo'] }] }] },
    groupUrl: () => origin + '/mcp', sharedToken: { get: () => token } })
  const platform = await listen(t, createServer((req, res) => {
    const path = new URL(req.url, 'http://localhost').pathname
    const route = routes.find(route => route.kind === 'exact' ? route.path === path : path.startsWith(route.path))
    if (!route) return res.writeHead(404).end()
    Promise.resolve(route.handler(req, res)).catch(error => res.writeHead(500).end(error.message))
  }))
  try {
    assert.equal(await configuredMcpFetch({}, origin + '/mcp'), undefined)
    assert.equal(await configuredMcpFetch({ platformMcpLocalTransport }, 'http://192.0.2.7:10080/mcp'), undefined)
    const dispatch = await configuredMcpFetch({ platformMcpLocalTransport }, origin + '/mcp')
    await assert.rejects(dispatch(origin + '/redirected'), /当前连接地址已变化/)
    const discovery = await fetch(platform + '/api/mcp-manager', { method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ action: 'test', serverId: 'upstream' }) })
    assert.equal(discovery.status, 200, await discovery.clone().text())
    const rejected = await fetch(platform + '/api/mcp-manager', { method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ action: 'test', serverId: 'redirect' }) })
    assert.equal(rejected.status, 400, await rejected.clone().text())
    assert.equal(redirectRequests, 1)
    assert.equal(redirected, false)
    const groupDiscovery = await fetch(platform + '/api/mcp-manager', { method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ action: 'test', groupId: 'saved' }) })
    assert.equal(groupDiscovery.status, 200, await groupDiscovery.clone().text())
    const groupResponse = await ctx.mcpSessionManager.groupFetch('saved')(origin + '/mcp', {
      method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'group-fetch', version: '1' } } }),
    })
    assert.equal(groupResponse.status, 200, await groupResponse.clone().text()); await groupResponse.body?.cancel()
    const client = new Client({ name: 'mcp-10080', version: '1' })
    try {
      await client.connect(new StreamableHTTPClientTransport(new URL(platform + '/mcp/servers/upstream/v2'), { requestInit: { headers: { Authorization: `Bearer ${token}` } } }))
      assert.equal((await client.listTools()).tools[0].name, 'echo')
      const result = await client.callTool({ name: 'echo', arguments: { value: '真实调用10080' } })
      assert.equal(result.content[0].text, '真实调用10080')
    } finally { await client.close() }
    assert.ok(requests.includes('POST')); assert.ok(requests.includes('GET'))
  } finally {
    for (const dispose of disposers.reverse()) await dispose()
    await handler.close()
  }
})
