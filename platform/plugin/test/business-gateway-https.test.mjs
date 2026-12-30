import assert from 'node:assert/strict'
import { createHash, randomBytes, X509Certificate } from 'node:crypto'
import { once } from 'node:events'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { createServer, request as httpRequest } from 'node:http'
import { request as httpsRequest } from 'node:https'
import { createServer as createTcpServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { startBusinessGateway } from '../lib/business-gateway.js'
import { businessHttpsOption, checkGatewayHttps, gatewayCa, gatewayHttpsStatus, gatewayTlsDirectory, requestGatewayHttps } from '../src/business-control/gateway-https-control.ts'

const workspace = 'workspace-64bc5d5d-eaa1-42a2-8542-a99cf35c1f40'
const sourceDigest = `sha256:${'a'.repeat(64)}`
const httpPath = '/agents/soc/instances/plain/'
const tlsPath = '/agents/soc/instances/secure/'

async function listen(server) {
  server.listen(0, '0.0.0.0')
  await once(server, 'listening')
  return server.address().port
}

const close = server => new Promise(resolve => server.close(resolve))

async function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'hep-tls-'))
  const tlsDir = gatewayTlsDirectory(root)
  const upstream = createServer(async (req, res) => {
    if (req.url === '/auth' || req.url === '/trust') {
      let body = ''
      for await (const chunk of req) body += chunk
      const { credential, subjectId } = JSON.parse(body)
      const expiresAt = new Date(Date.now() + 60000).toISOString()
      res.setHeader('content-type', 'application/json')
      res.end(JSON.stringify(req.url === '/trust' ? { valid: true, subjectId, expiresAt }
        : { authenticated: ['plain-user', 'secure-user'].includes(credential), subjectId: credential, credentialId: credential, expiresAt }))
      return
    }
    res.end(`${req.headers['x-forwarded-proto']}://${req.headers['x-forwarded-host']}${req.url}`)
  })
  upstream.on('upgrade', (req, socket) => {
    const accept = createHash('sha1').update(req.headers['sec-websocket-key'] + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64')
    socket.end(`HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`)
  })
  const upstreamPort = await listen(upstream)
  const blocker = createTcpServer()
  const tlsPort = await listen(blocker)
  const settings = { ip: '127.0.0.1', listenPort: tlsPort, publicPort: tlsPort, issuer: { kind: 'internal' } }
  const secret = join(root, 'secret')
  const config = { schemaVersion: 1, enabled: true,
    authentication: { endpoint: `http://127.0.0.1:${upstreamPort}/auth` },
    identityTrust: { endpoint: `http://127.0.0.1:${upstreamPort}/trust` }, agents: [],
    gateway: { host: '0.0.0.0', port: 0, publicOrigin: 'http://127.0.0.1:0', sharedSecretFile: secret, https: settings,
      instances: [{ agentId: 'soc', instanceId: 'plain', accessMode: 'anonymous' }] } }
  const save = () => writeFileSync(join(root, 'config/business-access.json'), JSON.stringify(config))
  mkdirSync(join(root, 'config'))
  writeFileSync(secret, randomBytes(48))
  writeFileSync(join(root, 'workspace.json'), JSON.stringify({ schemaVersion: 1, id: workspace }))
  const register = (name, path, protocol) => {
    const dir = join(root, '.local/instances', name)
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'instance.json'), JSON.stringify({ workspace_id: workspace, asset_root: root,
      agent_id: 'soc', source_id: 'business:soc', web_base_path: path, business_control: { runtime_generation: 'fixture-generation',
        source_digest: sourceDigest, origin: `http://127.0.0.1:${upstreamPort}`, ...(protocol ? { access_protocol: protocol } : {}) } }))
  }
  register('plain', httpPath)
  let gateway
  t.after(async () => {
    await gateway?.close()
    await close(upstream)
    if (blocker.listening) await close(blocker)
    rmSync(root, { recursive: true, force: true })
  })
  const start = async timing => {
    await gateway?.close()
    save()
    gateway = await startBusinessGateway(root, config.gateway, timing)
    return gateway.server.address().port
  }
  const enableInstance = () => {
    register('secure', tlsPath, 'https-only')
    config.gateway.instances.push({ agentId: 'soc', instanceId: 'secure', accessMode: 'anonymous', accessProtocol: 'https-only' })
    save()
  }
  return { root, tlsDir, blocker, config, settings, start, enableInstance }
}

function request(port, path, { ca, tls = Boolean(ca), ip = '127.0.0.1', host = `${ip}:${port}`, method = 'GET', headers, upgrade } = {}) {
  return new Promise((resolve, reject) => {
    const send = tls ? httpsRequest : httpRequest
    const req = send({ host: ip, port, path, method, ca, agent: false, signal: AbortSignal.timeout(5000),
      headers: { host, ...headers, ...(upgrade ? { connection: 'Upgrade', upgrade: 'websocket',
        'sec-websocket-version': '13', 'sec-websocket-key': randomBytes(16).toString('base64') } : {}) } }, res => {
      let body = ''
      res.setEncoding('utf8')
      res.on('data', chunk => { body += chunk })
      res.on('end', () => resolve({ status: res.statusCode, body, cookie: res.headers['set-cookie']?.[0] }))
      res.on('error', reject)
    })
    req.once('upgrade', (res, socket) => { socket.destroy(); resolve({ status: res.statusCode }) })
    req.once('error', reject)
    req.end()
  })
}

async function ready(root, after) {
  for (let attempts = 0; attempts < 200; attempts++) {
    const status = gatewayHttpsStatus(root)
    if (status?.state === 'ready' && status.fingerprint !== after) return status
    await delay(25)
  }
  assert.fail(`HTTPS 未就绪：${JSON.stringify(gatewayHttpsStatus(root))}`)
}

test('真实 TLS 才可访问仅 HTTPS 实例，同 IP 的 HTTP 与 HTTPS 登录和退出隔离', { timeout: 30000 }, async t => {
  const { root, tlsDir, blocker, config, settings, start, enableInstance } = await fixture(t)
  let httpPort = await start()
  assert.equal(businessHttpsOption(root, config.gateway).available, false)
  await assert.rejects(requestGatewayHttps(root, settings), /EADDRINUSE/)
  assert.equal(existsSync(join(tlsDir, 'ca.crt')), false)
  const http = (path, options) => request(httpPort, path, { host: '127.0.0.1:0', ...options })
  assert.equal((await http(httpPath)).status, 200)
  await close(blocker)
  httpPort = await start()
  assert.equal(gatewayHttpsStatus(root).state, 'awaiting-creation')
  assert.equal(existsSync(join(tlsDir, 'ca.crt')), false)
  await requestGatewayHttps(root, settings)
  enableInstance()
  const ca = gatewayCa(root)
  const https = (path, options) => request(settings.listenPort, path, { ca, ...options })
  const spoof = { 'x-forwarded-proto': 'https', 'x-forwarded-host': `127.0.0.1:${settings.publicPort}` }
  for (const options of [{}, { method: 'POST' }, { upgrade: true }]) {
    assert.equal((await http(tlsPath, { ...options, headers: spoof })).status, 426)
  }
  assert.equal((await http(httpPath)).status, 200)
  await assert.rejects(request(settings.listenPort, tlsPath, { tls: true }), /certificate/i)
  assert.equal((await https(tlsPath)).body, `https://127.0.0.1:${settings.publicPort}${tlsPath}`)
  assert.equal((await https(tlsPath, { upgrade: true })).status, 101)
  assert.equal((await https(tlsPath, { headers: { origin: 'http://127.0.0.1:0' } })).status, 403)
  const login = (send, user) => send('/session', { method: 'POST', headers: { authorization: 'Bearer ' + user } })
  const plain = await login(http, 'plain-user'), secure = await login(https, 'secure-user')
  assert.equal(plain.status, 200, plain.body)
  assert.equal(secure.status, 200, secure.body)
  assert.match(plain.cookie, /^harness-business=/)
  assert.doesNotMatch(plain.cookie, /Secure/)
  assert.match(secure.cookie, /^__Host-harness-business-https=.*HttpOnly.*SameSite=Strict.*Path=\/; Secure/)
  const cookie = [plain.cookie, secure.cookie].map(value => value.split(';')[0]).join('; ')
  const headers = { cookie }
  assert.match((await http('/', { headers })).body, /当前访问者：plain-user/)
  assert.match((await https('/', { headers })).body, /当前访问者：secure-user/)
  await http('/session', { headers, method: 'DELETE' })
  assert.doesNotMatch((await http('/', { headers })).body, /当前访问者：/)
  assert.match((await https('/', { headers })).body, /当前访问者：secure-user/)
  const again = await login(http, 'plain-user')
  await https('/session', { headers, method: 'DELETE' })
  assert.doesNotMatch((await https('/', { headers })).body, /当前访问者：/)
  assert.match((await http('/', { headers: { cookie: again.cookie.split(';')[0] } })).body, /当前访问者：plain-user/)
})

test('入口证书损坏和固定 IP 变更后自行恢复，并能自动续期和分阶段轮换 CA', { timeout: 30000 }, async t => {
  const { root, tlsDir, blocker, settings, start, enableInstance } = await fixture(t)
  await close(blocker)
  await start()
  await requestGatewayHttps(root, settings)
  enableInstance()
  const original = await ready(root), ca = gatewayCa(root)
  const stateFile = join(tlsDir, 'certificate.json')
  assert.equal(statSync(stateFile).mode & 0o077, 0)
  const originalPair = JSON.parse(readFileSync(stateFile, 'utf8'))
  let recovered = original
  rmSync(join(tlsDir, 'ca.crt'))
  for (const damage of ['损坏的证书', JSON.stringify({ ...originalPair, cert: '非法 PEM' }),
    JSON.stringify({ ...originalPair, key: '非法 PEM' })]) {
    writeFileSync(stateFile, damage)
    await start()
    recovered = await ready(root, recovered.fingerprint)
    assert.ok(existsSync(join(tlsDir, 'certificate.rejected.json')))
    assert.equal(gatewayCa(root), ca)
    assert.equal(recovered.caFingerprint, original.caFingerprint)
    assert.equal((await request(settings.listenPort, tlsPath, { ca })).status, 200)
  }
  const duration = Date.parse(recovered.renewAt) - Date.now()
  assert.ok(duration > 59 * 86400000 && duration < 61 * 86400000)
  settings.ip = '127.0.0.2'
  let now
  await start({ now: () => now ?? Date.now(), interval: 100 })
  const moved = await ready(root, recovered.fingerprint)
  assert.equal(moved.caFingerprint, original.caFingerprint)
  await checkGatewayHttps(settings, '0.0.0.0', ca, moved.fingerprint)
  const movedEntry = await request(settings.listenPort, tlsPath, { ca, ip: settings.ip })
  assert.equal(movedEntry.status, 200)
  assert.equal(movedEntry.body, `https://${settings.ip}:${settings.publicPort}${tlsPath}`)
  const leaf = new X509Certificate(JSON.parse(readFileSync(stateFile, 'utf8')).cert)
  assert.equal(leaf.checkIP(settings.ip), settings.ip)
  assert.equal(leaf.checkIP('127.0.0.1'), undefined)
  now = Date.parse(moved.renewAt) + 1
  const renewed = await ready(root, moved.fingerprint)
  now = undefined
  await checkGatewayHttps(settings, '0.0.0.0', ca, renewed.fingerprint)
  assert.equal(renewed.caFingerprint, original.caFingerprint)
  await requestGatewayHttps(root, settings, 'stage-ca')
  const staged = gatewayHttpsStatus(root)
  assert.equal(staged.caFingerprint, original.caFingerprint)
  assert.notEqual(staged.pendingCaFingerprint, staged.caFingerprint)
  await assert.rejects(requestGatewayHttps(root, settings, 'activate-ca', original.caFingerprint), /SHA-256/)
  assert.equal(gatewayHttpsStatus(root).state, 'ready')
  await requestGatewayHttps(root, settings, 'activate-ca', staged.pendingCaFingerprint)
  const rotated = await ready(root)
  assert.equal(rotated.caFingerprint, staged.pendingCaFingerprint)
  await assert.rejects(checkGatewayHttps(settings, '0.0.0.0', ca, rotated.fingerprint), /certificate/i)
  await checkGatewayHttps(settings, '0.0.0.0', gatewayCa(root), rotated.fingerprint)

  now = Date.parse(rotated.caExpiresAt) - 90 * 86400000
  await start({ now: () => now })
  await assert.rejects(requestGatewayHttps(root, settings), /内部 CA 剩余有效期不超过 90 天/)
  assert.match(gatewayHttpsStatus(root).caWarning, /停止签发期限/)
})
