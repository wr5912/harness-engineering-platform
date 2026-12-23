import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { pathToFileURL } from 'node:url'
import test from 'node:test'
import { registerProgramPluginSources } from '../../support/program-plugin-sources.mjs'

const programRoot = new URL('../../../', import.meta.url)
const packageRequire = createRequire(new URL('packages/tooling/hep-deploy/platform-support/plugin/package.json', programRoot))
const programSources = registerProgramPluginSources(programRoot)
test.after(() => programSources.deregister())

const { registerAuthenticatedUser } = await import('@harness-engineering-platform/hep-context/authenticated-peer')
const { createPlatformUpdateSettings } = await import('../../../packages/host/hep-web/src/platform-update-settings.ts')
const { browserAuthority, sameBrowserOrigin } = await import('../../../packages/host/hep-web/src/browser-origin.ts')
const { receivePlatformUpdate, registerPlatformUpdateUpload } = await import('../../../packages/host/hep-web/src/platform-update-upload.ts')
const { default: WebServer } = await import('../../../apps/web/dsh-adapter/lib/platform-webserver.mjs')
const { Context } = await import(pathToFileURL(packageRequire.resolve('@deepseek-ai/cordis')).href)
const Connection = await import(pathToFileURL(packageRequire.resolve('@deepseek-ai/dsh-client-connection')).href)

function peer(subject, role, primaryAdministrator = false) {
  const controller = new AbortController()
  const lifetime = { principal: { kind: 'owner' }, signal: controller.signal }
  registerAuthenticatedUser(lifetime, () => subject, { primaryAdministrator, platformRole: role })
  return lifetime
}

function updateConfig(t) {
  const root = mkdtempSync(join(tmpdir(), 'hep-platform-updates-web-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  mkdirSync(join(root, 'config'))
  const key = join(root, 'existing-upgrade.pub')
  writeFileSync(key, '测试执行器公钥引用', { mode: 0o600 })
  writeFileSync(join(root, 'config/platform-update.json'), JSON.stringify({ trustedKey: '../existing-upgrade.pub',
    sourceUrl: 'https://updates.example.test/platform.zip' }), { mode: 0o600 })
  return { root, key }
}

function receipt(id, status = 'preflight-passed') {
  const programCommit = 'a'.repeat(40), manifestSha256 = 'b'.repeat(64), target = 'c'.repeat(40)
  return { id, status, release: { arch: 'amd64', manifestSha256, compatibility: { programCommit }, components: { program: { commit: target } } },
    preview: { program: { changes: ['program.js'], conflicts: [] }, managerHome: { changes: [], preserveLocal: ['profiles/current.yml'] } } }
}

test('平台更新 RPC 复用主管理员、部署来源和已预检事务，重连只查询状态', async t => {
  const { root, key } = updateConfig(t)
  const calls = [], records = new Map()
  const run = async (_data, command, args) => {
    const id = args[1]
    calls.push([command, ...args])
    if (command === 'platform-update-status') return records.get(id)
    const status = command === 'apply-platform-update' ? 'queued' : command === 'recover-platform-update' ? 'recovering' : 'preflight-passed'
    const result = receipt(id, status)
    records.set(id, result)
    return result
  }
  const first = createPlatformUpdateSettings(root, '/hep/api/harness-platform/platform-updates/upload', run)
  const operator = peer('platform-account:owner', 'admin', true)
  const other = peer('platform-account:delegated', 'admin')
  const member = peer('platform-account:member', 'member')
  const call = (action, input = {}, caller = operator) => first.handle(action, input, t.signal, caller)
  assert.equal((await call('options', {}, other)).error.code, 'forbidden')
  assert.equal((await call('prepare-online', {}, member)).error.code, 'forbidden')
  assert.equal((await call('prepare-online', { url: 'https://other.example.test/zip' })).ok, false)
  assert.equal((await call('prepare-online', { trustedKey: '/ignored.pem' })).ok, false)
  assert.equal(calls.length, 0)
  const options = (await call('options')).value
  assert.deepEqual(options, { online: true, offline: true, uploadPath: '/hep/api/harness-platform/platform-updates/upload' })
  const result = await call('prepare-online')
  assert.equal(result.ok, true, result.error?.message)
  const { id, canApply, managerLocalOverrides } = result.value
  assert.equal(canApply, true)
  assert.equal(managerLocalOverrides, 1)
  assert.deepEqual(calls[0], ['prepare-platform-update', '--transaction-id', id,
    '--bundle-url', 'https://updates.example.test/platform.zip', '--trusted-key', key])
  for (const denied of [await call('apply', { id, confirm: false }), await call('apply', { id, confirm: true }, other),
    await call('apply', { id, confirm: true, bundle: '/ignored.zip' })]) assert.equal(denied.ok, false)
  assert.equal(calls.length, 1)
  assert.equal((await call('apply', { id, confirm: true })).value.status, 'queued')
  first.dispose()
  const reconnected = createPlatformUpdateSettings(root, options.uploadPath, run)
  t.after(() => reconnected.dispose())
  const again = (action, payload) => reconnected.handle(action, payload, t.signal, peer('platform-account:owner', 'admin', true))
  assert.equal((await again('status', { id })).value.status, 'queued')
  assert.equal((await again('apply', { id, confirm: true })).ok, false)
  assert.equal((await again('recover', { id })).ok, false)
  assert.equal((await again('recover', { id, confirm: true })).value.status, 'recovering')
  assert.deepEqual(calls.map(([command]) => command), ['prepare-platform-update', 'apply-platform-update', 'platform-update-status', 'recover-platform-update'])
  assert.ok(calls.every(([, , current]) => current === id))
})

test('平台更新 HTTP 上传使用原生认证和同源约束，只有获准 ZIP 交给暂存器', async t => {
  const root = new Context()
  t.after(() => root.fiber.dispose())
  await root.plugin(WebServer, { host: '127.0.0.1', port: 0, basePath: '/hep' })
  await root.plugin(Connection)
  const uploads = []
  const valid = '2ff21769-bd90-4f3b-ac62-f66e221e7087'
  await root.plugin({ name: 'platform-update-web-fixture', inject: ['webServer', 'connection', 'connection.authentication'], apply(ctx) {
    const peers = ['owner', 'member'].map(name => {
      const peer = ctx.connection.createPeer({ principal: ctx.connection.browserPeer.principal })
      registerAuthenticatedUser(peer, () => `platform-account:${name}`, { primaryAdministrator: name === 'owner' })
      return peer
    })
    ctx['connection.authentication'].register({ authenticate: request => ({
      'Bearer owner': peers[0], 'Bearer member': peers[1],
    })[request.headers.authorization] })
    registerPlatformUpdateUpload(ctx, async ({ stream, contentLength }, _peer, id) => {
      const chunks = []
      for await (const chunk of stream) chunks.push(chunk)
      uploads.push({ id, contentLength, bytes: Buffer.concat(chunks).toString() })
      return { id, status: 'preflight-passed' }
    })
  } })
  const origin = root.webServer.getOrigin()
  const url = new URL(root.webServer.publicPath('/api/harness-platform/platform-updates/upload'), origin)
  url.searchParams.set('id', valid)
  const headers = { origin, authorization: 'Bearer owner', 'content-type': 'application/zip' }
  const upload = (overrides = headers) => fetch(url, { method: 'POST', body: 'zip-bytes', headers: overrides })
  assert.equal((await upload({ ...headers, authorization: 'Bearer member' })).status, 403)
  assert.equal((await upload({ origin, 'content-type': 'application/zip' })).status, 401)
  assert.equal((await upload({ ...headers, origin: 'http://other.example.test' })).status, 403)
  assert.equal((await upload({ ...headers, 'content-type': 'text/plain' })).status, 415)
  assert.deepEqual(uploads, [])
  const response = await upload()
  assert.equal(response.status, 200)
  assert.deepEqual(await response.json(), { id: valid, status: 'preflight-passed' })
  assert.deepEqual(uploads, [{ id: valid, contentLength: '9', bytes: 'zip-bytes' }])
})

test('离线 ZIP 暂存按流核对长度，释放租约后清掉档案', async t => {
  const { root } = updateConfig(t)
  const input = Buffer.from('zip-bytes')
  const stored = await receivePlatformUpdate(root, { stream: Readable.from([input]), contentLength: '9' }, t.signal)
  assert.deepEqual(readFileSync(stored.value), input)
  assert.match(stored.value, /\/\.tmp\/work\/.+\/platform-update\.zip$/u)
  stored.close()
  assert.equal(existsSync(stored.value), false)
  await assert.rejects(() => receivePlatformUpdate(root, { stream: Readable.from([input]), contentLength: '100' }, t.signal), /上传不完整/)
})

test('同源校验使用已配置的 HTTPS 入口，转发协议标记不会变更授权来源', () => {
  const publicUrl = 'https://platform.example.test/hep/'
  const request = { headers: { host: 'platform.example.test', origin: 'https://platform.example.test', 'x-forwarded-proto': 'http' } }
  assert.equal(browserAuthority('http:', request, publicUrl), 'https://platform.example.test')
  assert.equal(sameBrowserOrigin(request, browserAuthority('http:', request, publicUrl)), true)
  const direct = { headers: { host: '127.0.0.1:18120', origin: 'https://127.0.0.1:18120', 'x-forwarded-proto': 'https' } }
  assert.equal(browserAuthority('http:', direct, publicUrl), 'http://127.0.0.1:18120')
  assert.equal(sameBrowserOrigin(direct, browserAuthority('http:', direct, publicUrl)), false)
})
