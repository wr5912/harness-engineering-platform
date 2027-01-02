import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { randomUUID, X509Certificate } from 'node:crypto'
import { once } from 'node:events'
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer, request as httpRequest } from 'node:http'
import { request as httpsRequest } from 'node:https'
import { dirname, join } from 'node:path'
import { createRequire } from 'node:module'
import test from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { switchSessionActivity } from '../../../../../runtime/hep-business-runtime/adapter/managed-instance-switch-runtime.mts'
import { platformEnvPath } from '@harness-engineering-platform/hep-context/environment'
import { writeGatewayProjection } from '@harness-engineering-platform/hep-instances/route-projection-write'
import { trustedBusinessProxy } from './fixtures/business-gateway.mjs'
import { startBusinessGateway } from '@harness-engineering-platform/hep-gateway/gateway'
import { businessGatewayEntry } from '@harness-engineering-platform/hep-gateway/entry'
import { gatewayHttpsStatus, gatewayTlsDirectory, prepareGatewayHttps } from '@harness-engineering-platform/hep-business-control/gateway-https-control'
import { overrideProgramRoot, temporaryDirectory } from '../../../../../../tests/support/testkit.mts'

const wsRequire = createRequire(createRequire(import.meta.url).resolve('@deepseek-ai/dsh-api-gateway/package.json'))
const { WebSocket, WebSocketServer } = wsRequire('ws')
test.after(overrideProgramRoot(temporaryDirectory(test, 'gateway-https-program-')))

async function freePort() {
  const server = createServer().listen(0, '127.0.0.1')
  await once(server, 'listening')
  const { port } = server.address()
  await new Promise(resolve => server.close(resolve))
  return port
}

async function internalHttps() {
  return { ip: '127.0.0.1', listenPort: await freePort(), issuer: { kind: 'internal' } }
}

async function waitForState(root, https, state = 'ready') {
  const deadline = Date.now() + 8000
  let observed
  do {
    observed = await gatewayHttpsStatus(root, https)
    if (observed.state === state) return observed
    await delay(50)
  } while (Date.now() < deadline)
  assert.fail(JSON.stringify(observed))
}

async function setup(t, { https, proxyOrigin, tlsTiming, registered = true, login }) {
  const centerRoot = temporaryDirectory(t, 'gateway-https-')
  const socketServer = new WebSocketServer({ noServer: true })
  const upstream = createServer(async (req, res) => {
    if (req.url === '/auth' || req.url === '/trust') {
      let body = ''
      for await (const bytes of req) body += bytes
      const { credential, subjectId } = JSON.parse(body)
      const expiresAt = new Date(Date.now() + 60_000).toISOString()
      res.setHeader('content-type', 'application/json')
      return res.end(JSON.stringify(req.url === '/auth'
        ? { authenticated: true, subjectId: credential, credentialId: credential, expiresAt }
        : { valid: true, subjectId, expiresAt }))
    }
    if (req.url.endsWith('/api/session/list') && req.method === 'POST') {
      res.writeHead(200, { 'content-type': 'application/json' })
      return res.end(JSON.stringify({ result: { ok: true, value: { items: [{ running: true }] } } }))
    }
    res.writeHead(200, { 'content-type': 'text/html' })
    res.end('<html>业务会话测试</html>')
  })
  upstream.on('upgrade', (req, socket, head) => socketServer.handleUpgrade(req, socket, head, ws => {
    ws.on('message', () => ws.send(JSON.stringify({ value: { type: 'baseline' } })))
  }))
  upstream.listen(0, '127.0.0.1')
  await once(upstream, 'listening')
  t.after(async () => {
    for (const ws of socketServer.clients) ws.terminate()
    await new Promise(resolve => upstream.close(resolve))
  })
  const workspaceId = 'workspace-' + randomUUID()
  const instance = { agentId: 'soc', instanceId: 'soc-business', accessMode: login ? 'authenticated' : 'anonymous',
    accessProtocol: login ? 'http' : 'https-only', identityMode: 'development', sourceDigest: 'sha256:' + 'a'.repeat(64) }
  const port = await freePort()
  const config = { host: '127.0.0.1', port, publicOrigin: 'http://127.0.0.1:' + port, https, instances: registered ? [instance] : [] }
  const origin = 'http://127.0.0.1:' + upstream.address().port
  const providers = { authentication: { endpoint: origin + '/auth' }, identityTrust: { endpoint: origin + '/trust' } }
  if (login === 'instance') {
    config.providerRegistrations = [{ id: 'instance-login', kind: 'authentication', ...providers.authentication }]
    instance.providerBindings = { authentication: 'instance-login' }
  }
  mkdirSync(join(centerRoot, 'config'))
  const proxyProof = proxyOrigin ? trustedBusinessProxy(centerRoot, config, proxyOrigin) : undefined
  const home = join(centerRoot, '.hep/state/instances/soc-business')
  mkdirSync(home, { recursive: true })
  writeFileSync(join(centerRoot, 'workspace.json'), JSON.stringify({ schemaVersion: 1, id: workspaceId }))
  const writeConfiguration = () => writeFileSync(join(centerRoot, 'config/business-access.json'),
    JSON.stringify({ schemaVersion: 1, enabled: true, gateway: config, ...providers, agents: [] }))
  writeConfiguration()
  writeFileSync(join(home, 'instance.json'), JSON.stringify({ workspace_id: workspaceId, asset_root: centerRoot, agent_id: 'soc',
    web_base_path: '/agents/soc/instances/soc-business/', source_id: 'business:soc',
    business_control: { runtime_generation: 'fixture-tls-runtime', source_digest: 'sha256:' + 'a'.repeat(64),
      origin, access_protocol: instance.accessProtocol },
  }))
  const start = () => startBusinessGateway(centerRoot, config, undefined, undefined, undefined, undefined, tlsTiming)
  const gateway = await start()
  let running = gateway
  t.after(() => running.close())
  const restartGateway = async (nextHttps = config.https) => {
    await running.close()
    config.https = nextHttps
    config.host = nextHttps.ip
    writeConfiguration()
    running = await start()
  }
  const register = () => { config.instances = [instance]; writeConfiguration() }
  return { gateway, restartGateway, centerRoot, proxyProof, register }
}

function entryStatus(url, options = {}) {
  return new Promise((resolve, reject) => {
    const req = (url.startsWith('https:') ? httpsRequest : httpRequest)(url, { agent: false, ...options }, res => {
      const peer = res.socket.getPeerCertificate?.()
      let body = ''
      res.setEncoding('utf8')
      res.on('data', chunk => { body += chunk })
      res.on('end', () => resolve({ status: res.statusCode, fingerprint: peer?.fingerprint256, cookie: res.headers['set-cookie']?.[0], body }))
    })
    req.on('error', reject)
    req.end(options.body)
  })
}

test('IP HTTPS 首次签发、并发复用、原生 WSS、重启复用和自动续期', { timeout: 20_000 }, async t => {
  const https = await internalHttps()
  let clock = Date.now
  const { gateway, restartGateway, centerRoot, proxyProof, register } = await setup(t, {
    https, registered: false, proxyOrigin: 'https://portal.localhost:18060',
    tlsTiming: { clock: () => clock(), intervalMs: 250 },
  })
  const tlsRoot = gatewayTlsDirectory(centerRoot), certFile = join(tlsRoot, 'certificate.json')
  assert.equal((await gatewayHttpsStatus(centerRoot, https)).state, 'awaiting-creation')
  assert.equal(existsSync(certFile), false)
  await Promise.all([prepareGatewayHttps(centerRoot, https), prepareGatewayHttps(centerRoot, https)])
  register()
  const url = await businessGatewayEntry(centerRoot, 'soc', 'soc-business')
  const path = new URL(url).pathname
  assert.equal(url, `https://127.0.0.1:${https.listenPort}/agents/soc/instances/soc-business/`)
  const ca = readFileSync(join(tlsRoot, 'ca.crt'))
  const first = readFileSync(certFile, 'utf8')
  const options = { ca, headers: { origin: new URL(url).origin } }
  const route = url + 'api/session/list'
  const requestOptions = { ...options, method: 'POST', headers: { ...options.headers, 'content-type': 'application/json' },
    body: JSON.stringify({ type: 'client-request', rpcId: 'tls-list', method: 'session/list', payload: { args: { request: {} } } }) }
  const signed = await entryStatus(route, requestOptions)
  assert.equal(signed.status, 200)
  await assert.rejects(entryStatus(route), /certificate|authority/i)
  const ws = new WebSocket(url.replace('https:', 'wss:') + 'api/remote.mux', options)
  t.after(() => ws.terminate())
  await once(ws, 'open')
  const frame = once(ws, 'message')
  ws.send(JSON.stringify({ type: 'open', streamId: 'ip-https-workspace', endpoint: 'workspace/follow', payload: { args: {} } }))
  assert.equal(JSON.parse((await frame)[0].toString()).value.type, 'baseline')

  const cleartext = `http://127.0.0.1:${gateway.server.address().port}${path}`
  assert.equal((await entryStatus(cleartext)).status, 426)
  assert.equal((await entryStatus(cleartext + 'session', { method: 'POST' })).status, 426)
  const forwarded = { host: 'portal.localhost:18060', 'x-forwarded-proto': 'https', origin: 'https://portal.localhost:18060' }
  assert.equal((await entryStatus(cleartext + 'api/session/list', { ...requestOptions,
    headers: { ...requestOptions.headers, ...forwarded, 'x-hep-forwarded-secret': 'untrusted-client-value' } })).status, 426)
  assert.equal((await entryStatus(cleartext + 'api/session/list', { ...requestOptions,
    headers: { ...requestOptions.headers, ...forwarded, 'x-hep-forwarded-secret': proxyProof } })).status, 200)
  const wrongProxy = { ...forwarded, host: new URL(url).host, origin: new URL(url).origin, 'x-hep-forwarded-secret': proxyProof }
  assert.equal((await entryStatus(cleartext, { headers: wrongProxy })).status, 403)
  assert.equal((await entryStatus(cleartext, { headers: { ...wrongProxy, 'x-hep-forwarded-secret': '' } })).status, 426)
  const unencrypted = new WebSocket(cleartext.replace('http:', 'ws:') + 'api/remote.mux', { headers: forwarded })
  await assert.rejects(once(unencrypted, 'open'), /426/)
  ws.close()
  await once(ws, 'close')

  await restartGateway()
  await prepareGatewayHttps(centerRoot, https)
  assert.equal(readFileSync(certFile, 'utf8'), first)
  assert.deepEqual(readFileSync(join(tlsRoot, 'ca.crt')), ca)
  assert.equal((await entryStatus(route, requestOptions)).fingerprint, signed.fingerprint)
  clock = () => Date.now() + 61 * 86_400_000
  const deadline = Date.now() + 10_000
  let renewed = signed
  while (renewed.fingerprint === signed.fingerprint && Date.now() < deadline) {
    await delay(60)
    renewed = await entryStatus(route, requestOptions)
  }
  clock = Date.now
  assert.equal(renewed.status, 200)
  assert.notEqual(renewed.fingerprint, signed.fingerprint)
  assert.deepEqual(readFileSync(join(tlsRoot, 'ca.crt')), ca)
  assert.equal(await businessGatewayEntry(centerRoot, 'soc', 'soc-business'), url)
})

test('切换 Runtime 前经登记的 HTTPS 入口核对在途会话，拒绝未受信的证书', async t => {
  const https = await internalHttps()
  const { centerRoot } = await setup(t, { https })
  await waitForState(centerRoot, https)
  const manifest = JSON.parse(readFileSync(join(centerRoot, '.hep/state/instances/soc-business/instance.json'), 'utf8'))
  const target = { manifest, name: 'soc-business', dataRoot: centerRoot }
  const probe = () => switchSessionActivity(target, new AbortController().signal)
  await assert.rejects(probe(), /1 个在途会话/)
  writeFileSync(join(gatewayTlsDirectory(centerRoot), 'ca.crt'), 'invalid')
  assert.match((await probe()).warning, /certificate|authority/i)
})

test('已有实例更换固定 IP 自动签发，旧 IP 不再受信，未登记实例保持按需签发', { timeout: 15_000 }, async t => {
  const https = await internalHttps()
  const { restartGateway, centerRoot } = await setup(t, { https })
  const initial = await waitForState(centerRoot, https)
  const root = gatewayTlsDirectory(centerRoot), ca = readFileSync(join(root, 'ca.crt'))
  const updated = { ...https, ip: '127.0.0.2' }
  await restartGateway(updated)
  const current = await waitForState(centerRoot, updated)
  assert.notEqual(current.fingerprint, initial.fingerprint)
  assert.equal(current.caFingerprint, initial.caFingerprint)
  const leaf = new X509Certificate(JSON.parse(readFileSync(join(root, 'certificate.json'), 'utf8')).cert)
  assert.equal(leaf.checkIP(updated.ip), updated.ip)
  assert.equal(leaf.checkIP(https.ip), undefined)
  const url = await businessGatewayEntry(centerRoot, 'soc', 'soc-business')
  assert.equal(new URL(url).hostname, updated.ip)
  assert.equal((await entryStatus(url, { ca })).status, 200)
  assert.equal((await gatewayHttpsStatus(centerRoot, https)).state, 'unavailable')
})

test('已有实例重启后自动恢复损坏或缺失的入口证书，复用原 CA', { timeout: 20_000 }, async t => {
  const https = await internalHttps()
  const { restartGateway, centerRoot } = await setup(t, { https })
  const root = gatewayTlsDirectory(centerRoot), certFile = join(root, 'certificate.json')
  await waitForState(centerRoot, https)
  const ca = readFileSync(join(root, 'ca.crt'))
  const url = await businessGatewayEntry(centerRoot, 'soc', 'soc-business')
  for (const damage of [() => writeFileSync(certFile, '{'), pair => writeFileSync(certFile, JSON.stringify({ ...pair, key: undefined })),
    () => rmSync(certFile)]) {
    const previous = await entryStatus(url, { ca })
    damage(JSON.parse(readFileSync(certFile, 'utf8')))
    await restartGateway()
    await waitForState(centerRoot, https)
    const recovered = await entryStatus(url, { ca })
    assert.equal(recovered.status, 200)
    assert.notEqual(recovered.fingerprint, previous.fingerprint)
    assert.deepEqual(readFileSync(join(root, 'ca.crt')), ca)
  }
  rmSync(join(root, 'ca.crt'))
  await restartGateway()
  await waitForState(centerRoot, https)
  assert.deepEqual(readFileSync(join(root, 'ca.crt')), ca)
})

test('IP HTTPS 签发和加载失败保留具体原因，入口可在修复后重试', { timeout: 15_000 }, async t => {
  const blocker = createServer().listen(0, '127.0.0.1')
  await once(blocker, 'listening')
  t.after(() => { blocker.close() })
  const https = { ip: '127.0.0.1', listenPort: blocker.address().port, issuer: { kind: 'internal' } }
  const { centerRoot } = await setup(t, { https, registered: false })
  const root = gatewayTlsDirectory(centerRoot)
  mkdirSync(root, { recursive: true, mode: 0o700 })
  const caPath = join(root, 'internal-ca.json')
  writeFileSync(caPath, JSON.stringify({ cert: 'invalid ca' }), { mode: 0o600 })
  await assert.rejects(prepareGatewayHttps(centerRoot, https), /证书签发失败/)
  assert.equal(existsSync(join(root, 'certificate.json')), false)
  rmSync(caPath)
  await assert.rejects(prepareGatewayHttps(centerRoot, https), /证书加载或健康检查失败.*EADDRINUSE/)
  assert.equal(existsSync(join(root, 'certificate.json')), false)
  await new Promise(resolve => blocker.close(resolve))
  await prepareGatewayHttps(centerRoot, https)
  assert.equal(existsSync(join(root, 'certificate.json')), true)
})

for (const login of ['gateway', 'instance']) test(`同一 IP 不同端口的 ${login} 登录、退出与 WebSocket 按来源隔离`, { timeout: 15_000 }, async t => {
  const https = await internalHttps()
  const { centerRoot, gateway } = await setup(t, { https, login })
  await prepareGatewayHttps(centerRoot, https)
  const ca = readFileSync(join(gatewayTlsDirectory(centerRoot), 'ca.crt'))
  const http = gateway.origin, secure = 'https://127.0.0.1:' + https.listenPort
  const path = '/agents/soc/instances/soc-business/'
  const endpoint = login === 'instance' ? path + 'session' : '/session'
  const create = async (origin, subject) => {
    const response = await entryStatus(origin + endpoint, { ca, method: 'POST', headers: { origin, authorization: 'Bearer ' + subject } })
    assert.equal(response.status, 200, response.body)
    assert.equal(JSON.parse(response.body).subject.id, subject)
    return response.cookie
  }
  const plain = await create(http, 'plain'), tls = await create(secure, 'secure')
  assert.doesNotMatch(plain, /; Secure/)
  assert.match(tls, /; Secure/)
  assert.match(tls, login === 'instance' ? /^__Secure-harness-business-instance=/ : /^__Host-harness-business=/)
  const first = plain.split(';')[0], second = tls.split(';')[0]
  const get = async (origin, cookie) => (await entryStatus(origin + path, { ca, headers: { origin, cookie } })).status
  const end = (origin, cookie) => entryStatus(origin + endpoint, { ca, method: 'DELETE', headers: { origin, cookie } })
  assert.equal(await get(http, first), 200)
  assert.equal(await get(secure, first), 401)
  assert.equal(await get(secure, first + '; ' + second), 200)
  const renamed = first.split('=')[0] + '=' + second.split('=')[1]
  assert.equal(await get(http, renamed), 401)
  await end(http, renamed)
  assert.equal(await get(secure, second), 200)
  const connect = (origin, cookie) => new WebSocket(origin.replace('http', 'ws') + path + 'api/remote.mux', { ca, headers: { origin, cookie } })
  const ws = connect(http, first), wss = connect(secure, first + '; ' + second)
  t.after(() => { ws.terminate(); wss.terminate() })
  await Promise.all([once(ws, 'open'), once(wss, 'open')])
  const closed = once(wss, 'close')
  assert.match((await end(secure, first + '; ' + second)).cookie, /; Secure; Max-Age=0/)
  await closed
  assert.equal(ws.readyState, WebSocket.OPEN)
  assert.equal(await get(secure, second), 401)
  assert.equal(await get(http, first), 200)
  const replacement = (await create(secure, 'next')).split(';')[0]
  const disconnected = once(ws, 'close')
  assert.match((await end(http, first)).cookie, /; Max-Age=0/)
  await disconnected
  assert.equal(await get(http, first), 401)
  assert.equal(await get(secure, replacement), 200)
})

test('PostgreSQL 路由投影在网关启动后恢复时，自动准备仅 HTTPS 实例入口', async t => {
  const program = temporaryDirectory(t, 'gateway-projection-program-')
  t.after(overrideProgramRoot(program))
  mkdirSync(dirname(platformEnvPath(program)), { recursive: true })
  writeFileSync(platformEnvPath(program), 'HEP_INSTANCE_PG_ENABLED=true\n')
  const https = await internalHttps()
  const { centerRoot, gateway } = await setup(t, { https, registered: false, tlsTiming: { intervalMs: 100 } })
  const path = join(centerRoot, '.hep/state/instances/soc-business/instance.json')
  const manifest = JSON.parse(readFileSync(path, 'utf8'))
  rmSync(path)
  assert.equal((await gatewayHttpsStatus(centerRoot, https)).state, 'awaiting-creation')
  Object.assign(manifest.business_control, { access_mode: 'anonymous', identity_mode: 'development' })
  writeGatewayProjection(centerRoot, [{ ...manifest, name: 'soc-business' }])
  const { origin } = await waitForState(centerRoot, https)
  assert.equal(gateway.routes.readRoutes()[0].accessProtocol, 'https-only')
  const ca = readFileSync(join(gatewayTlsDirectory(centerRoot), 'ca.crt'))
  assert.equal((await entryStatus(origin + manifest.web_base_path, { ca })).status, 200)
  assert.equal((await entryStatus(gateway.origin + manifest.web_base_path)).status, 426)
})

test('路由晚于监听恢复，自动签发失败后退避重试，根 CA 丢失时保留信任边界', { timeout: 20_000 }, async t => {
  const https = await internalHttps()
  let advance = 0
  const { register, restartGateway, centerRoot } = await setup(t, { https, registered: false,
    tlsTiming: { clock: () => Date.now() + advance, intervalMs: 80 } })
  const root = gatewayTlsDirectory(centerRoot), key = join(root, 'internal-ca.json')
  assert.equal((await gatewayHttpsStatus(centerRoot, https)).state, 'awaiting-creation')
  register()
  const ready = await waitForState(centerRoot, https)
  const backup = readFileSync(key)
  rmSync(key)
  rmSync(join(root, 'certificate.json'))
  await restartGateway()
  const failed = await waitForState(centerRoot, https, 'failed')
  assert.match(failed.error, /缺少原内部 CA/)
  assert.ok(Date.parse(failed.retryAt) > Date.now())
  assert.equal(existsSync(key), false)
  writeFileSync(key, backup, { mode: 0o600 })
  advance = 16 * 60_000
  assert.equal((await waitForState(centerRoot, https)).caFingerprint, ready.caFingerprint)
})

test('续期失败保留有效 TLS，恢复原 CA 后自动续期', { timeout: 20_000 }, async t => {
  const https = await internalHttps()
  let advance = 0
  const { centerRoot } = await setup(t, { https, tlsTiming: { clock: () => Date.now() + advance, intervalMs: 200 } })
  const initial = await waitForState(centerRoot, https)
  const url = await businessGatewayEntry(centerRoot, 'soc', 'soc-business')
  const root = gatewayTlsDirectory(centerRoot), file = join(root, 'internal-ca.json')
  const backup = readFileSync(file), ca = readFileSync(join(root, 'ca.crt'))
  rmSync(file)
  advance = 61 * 86_400_000
  const failed = await waitForState(centerRoot, https, 'degraded')
  assert.match(failed.error, /缺少原内部 CA/)
  assert.equal(failed.fingerprint, initial.fingerprint)
  assert.equal((await entryStatus(url, { ca })).fingerprint, initial.fingerprint)
  writeFileSync(file, backup, { mode: 0o600 })
  advance += 16 * 60_000
  const renewed = await waitForState(centerRoot, https)
  advance = 0
  assert.notEqual(renewed.fingerprint, initial.fingerprint)
  assert.equal((await entryStatus(url, { ca })).fingerprint, renewed.fingerprint)
})

test('临期内部 CA 提前告警且缩短入口证书期限，不自动更换信任根', async t => {
  const https = await internalHttps()
  const { centerRoot, restartGateway } = await setup(t, { https })
  const previous = await waitForState(centerRoot, https)
  const root = gatewayTlsDirectory(centerRoot), previousCa = readFileSync(join(root, 'ca.crt'))
  execFileSync('openssl', ['req', '-config', '/dev/null', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:P-256',
    '-nodes', '-sha256', '-days', '35', '-subj', '/CN=Test short-lived CA', '-addext', 'basicConstraints=critical,CA:TRUE',
    '-keyout', 'test-ca.key', '-out', 'test-ca.crt'], { cwd: root, stdio: 'pipe' })
  const cert = readFileSync(join(root, 'test-ca.crt'), 'utf8')
  writeFileSync(join(root, 'internal-ca.json'), JSON.stringify({ cert, key: readFileSync(join(root, 'test-ca.key'), 'utf8') }), { mode: 0o600 })
  await restartGateway()
  const status = await waitForState(centerRoot, https)
  assert.notEqual(status.fingerprint, previous.fingerprint)
  const url = await businessGatewayEntry(centerRoot, 'soc', 'soc-business')
  await assert.rejects(entryStatus(url, { ca: previousCa }), /certificate|authority|issuer/i)
  assert.equal((await entryStatus(url, { ca: cert })).status, 200)
  assert.equal(status.caFingerprint, new X509Certificate(cert).fingerprint256)
  assert.match(status.warning, /更新访问设备信任/)
  assert.ok(Date.parse(status.expiresAt) < Date.parse(status.caExpiresAt))
  assert.ok(Date.parse(status.expiresAt) > Date.now() + 30 * 86_400_000)
  assert.doesNotMatch(JSON.stringify(status), /PRIVATE KEY|BEGIN CERTIFICATE/)
})
