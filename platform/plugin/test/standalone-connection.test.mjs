import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import test from 'node:test'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { build } from 'esbuild'
import { standaloneOptions, writeStandaloneBundles } from '../../../packages/tooling/hep-deploy/build/runtime-bundles.mts'
import { assertBusinessMcpBoundary } from '../../../packages/tooling/hep-deploy/build/business-boundary.mts'
import { runtimeModule } from '../../../packages/host/hep-context/contracts/dsh-runtime.ts'

const { Context } = await runtimeModule('@deepseek-ai/cordis')
const { Loader } = await runtimeModule('@deepseek-ai/cordis-plugin-loader')
const { default: WebServer } = await runtimeModule('@deepseek-ai/dsh-host-webserver')

const directory = mkdtempSync(join(tmpdir(), 'hep-h08-standalone-adapters-'))
test.after(() => rmSync(directory, { recursive: true, force: true }))
writeFileSync(join(directory, 'package.json'), '{"type":"module"}\n')
const cwd = standaloneOptions.absWorkingDir
const compiled = assertBusinessMcpBoundary(await build({ ...standaloneOptions,
  nodePaths: [join(cwd, 'node_modules')], outdir: directory, write: false }), { role: 'standalone', cwd })
await writeStandaloneBundles(compiled)
const moduleUrl = name => pathToFileURL(join(directory, name)).href

test('独立适配器产物与 Bootstrap 和桥接口约定一致', async () => {
  assert.deepEqual(compiled.outputFiles.map(file => basename(file.path)).sort(),
    ['standalone-bootstrap.js', 'standalone-bridge.js', 'standalone-connection.js', 'standalone-plugin.js'])
  const bootstrap = await import(moduleUrl('standalone-bootstrap.js'))
  const bridge = await import(moduleUrl('standalone-bridge.js'))
  assert.equal(typeof bootstrap.initializeStandalone, 'function')
  assert.equal(typeof bootstrap.prepareStandaloneSdk, 'function')
  assert.deepEqual(bootstrap.projectManagedPatch('- insert: [{ id: hep-mcp, name: hep-mcp }, { id: native-tool, name: native-tool }]'),
    [{ insert: [{ id: 'native-tool', name: 'native-tool' }] }])
  assert.deepEqual(Object.keys(bridge).sort(), ['Config', 'apply', 'inject', 'name'])
  const rejected = spawnSync(process.execPath, [join(directory, 'standalone-bootstrap.js'), 'configure-mcp'], {
    input: 'invalid\0', encoding: 'utf8', timeout: 10_000,
  })
  assert.equal(rejected.status, 1)
  assert.equal(rejected.stderr, 'MCP 参数格式无效\n')
})

test('独立原生连接无需 Token 或 Cookie，保留共享 Peer、二进制传输及请求大小边界', async t => {
  const ctx = new Context()
  t.after(() => ctx.fiber.dispose())
  await ctx.plugin(WebServer, { host: '127.0.0.1', port: 0 })
  await ctx.plugin(Loader)
  const entry = await ctx.loader.create({ id: 'standalone-connection', name: moduleUrl('standalone-connection.js'),
    config: { trustedHosts: [], maxRequestBodyBytes: 8 } })
  await ctx.loader.await()
  assert.equal(ctx.loader.resolve(entry).fiber.state, 2)
  const connection = ctx.get('connection'), address = ctx.webServer.getOrigin()
  const request = { headers: { host: new URL(address).host } }
  const admission = connection.admit(request)
  assert.ok(admission.peer, `实例 Connection 拒绝本机请求（${admission.rejection}）`)
  assert.equal(admission.peer.principal.kind, 'owner')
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
