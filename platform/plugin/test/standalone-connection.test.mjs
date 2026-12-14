import assert from 'node:assert/strict'
import test from 'node:test'
import * as standalone from '../lib/standalone-connection.js'
import { runtimeModule } from '../../../runtime/adapters/dsh-web/src/resolve-runtime.ts'

const { Context } = await runtimeModule('@deepseek-ai/cordis')
const { default: WebServer } = await runtimeModule('@deepseek-ai/dsh-host-webserver')

test('独立原生连接无需 Token 或 Cookie，保留共享 Peer、二进制传输及请求大小边界', async t => {
  const ctx = new Context()
  t.after(() => ctx.fiber.dispose())
  await ctx.plugin(WebServer, { host: '127.0.0.1', port: 0 })
  await ctx.plugin(standalone, { trustedHosts: [], maxRequestBodyBytes: 8 })
  const connection = ctx.get('connection'), address = `http://127.0.0.1:${ctx.webServer.port}`
  const request = { headers: { host: new URL(address).host } }
  assert.equal(connection.admit(request).peer.principal.kind, 'owner')
  assert.equal(connection.admit(request).peer, connection.admit(request).peer)
  assert.equal(connection.admit({ headers: { host: 'unexpected.invalid' } }).rejection, 403)
  await connection.fetch.register({ path: '/api/echo', methods: ['POST'], requestBody: 'buffered', fetch: async request => new Response(await request.arrayBuffer()) })
  await connection.fetch.register({ path: '/api/upload', methods: ['POST'], requestBody: 'streaming', fetch: async request => new Response(await request.arrayBuffer()) })
  const response = await fetch(address + '/api/echo', { method: 'POST', body: Buffer.from([0, 1, 255]) })
  assert.equal(response.status, 200)
  assert.equal(response.headers.get('set-cookie'), null)
  assert.deepEqual(Buffer.from(await response.arrayBuffer()), Buffer.from([0, 1, 255]))
  assert.equal((await fetch(address + '/api/echo', { method: 'POST', body: 'too-large' })).status, 413)
  assert.equal((await fetch(address + '/api/upload', { method: 'POST', body: 'streaming-upload' })).status, 200)
})
