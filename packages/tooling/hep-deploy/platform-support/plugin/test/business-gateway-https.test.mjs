import assert from 'node:assert/strict'
import { randomUUID, X509Certificate } from 'node:crypto'
import { once } from 'node:events'
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer, request as httpRequest } from 'node:http'
import { request as httpsRequest } from 'node:https'
import { join } from 'node:path'
import { createRequire } from 'node:module'
import test from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { trustedBusinessProxy } from './fixtures/business-gateway.mjs'
import { startBusinessGateway } from '@harness-engineering-platform/hep-gateway/gateway'
import { businessGatewayEntry } from '@harness-engineering-platform/hep-gateway/entry'
import { gatewayTlsDirectory, prepareGatewayHttps } from '@harness-engineering-platform/hep-business-control/gateway-https-control'
import { temporaryDirectory } from '../../../../../../tests/support/testkit.mts'

const wsRequire = createRequire(createRequire(import.meta.url).resolve('@deepseek-ai/dsh-api-gateway/package.json'))
const { WebSocket, WebSocketServer } = wsRequire('ws')

async function setup(t, { https, proxyOrigin, tlsTiming }) {
  const centerRoot = temporaryDirectory(t, 'gateway-https-')
  const socketServer = new WebSocketServer({ noServer: true })
  const upstream = createServer((_req, res) => { res.writeHead(200, { 'content-type': 'text/html' }); res.end('<html>业务会话测试</html>') })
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
  const instance = { agentId: 'soc', instanceId: 'soc-business', accessMode: 'anonymous', accessProtocol: 'https-only', identityMode: 'development' }
  const config = { host: '127.0.0.1', port: 0, publicOrigin: 'http://business.localhost:0', https, instances: [instance] }
  mkdirSync(join(centerRoot, 'config'))
  const proxyProof = proxyOrigin ? trustedBusinessProxy(centerRoot, config, proxyOrigin) : undefined
  const home = join(centerRoot, '.hep/state/instances/soc-business')
  mkdirSync(home, { recursive: true })
  writeFileSync(join(centerRoot, 'workspace.json'), JSON.stringify({ schemaVersion: 1, id: workspaceId }))
  const writeConfiguration = () => writeFileSync(join(centerRoot, 'config/business-access.json'),
    JSON.stringify({ schemaVersion: 1, enabled: true, gateway: config, agents: [] }))
  writeConfiguration()
  writeFileSync(join(home, 'instance.json'), JSON.stringify({ workspace_id: workspaceId, asset_root: centerRoot, agent_id: 'soc',
    web_base_path: '/agents/soc/instances/soc-business/', source_id: 'business:soc',
    business_control: { runtime_generation: 'fixture-tls-runtime', source_digest: 'sha256:' + 'a'.repeat(64),
      origin: 'http://127.0.0.1:' + upstream.address().port, access_protocol: 'https-only' },
  }))
  const start = () => startBusinessGateway(centerRoot, config, undefined, undefined, undefined, undefined, tlsTiming)
  const gateway = await start()
  let running = gateway
  t.after(() => running.close())
  const restartGateway = async (nextHttps = config.https) => {
    await running.close()
    config.https = nextHttps
    writeConfiguration()
    running = await start()
  }
  return { gateway, restartGateway, centerRoot, proxyProof }
}

function entryStatus(url, options = {}) {
  return new Promise((resolve, reject) => {
    const req = (url.startsWith('https:') ? httpsRequest : httpRequest)(url, { agent: false, ...options }, res => {
      const peer = res.socket.getPeerCertificate?.()
      res.resume()
      res.on('end', () => resolve({ status: res.statusCode, fingerprint: peer?.fingerprint256 }))
    })
    req.on('error', reject)
    req.end(options.body)
  })
}

test('IP HTTPS 首次签发、并发复用、原生 WSS、重启复用和自动续期', { timeout: 20_000 }, async t => {
  const reserve = createServer().listen(0, '127.0.0.1')
  await once(reserve, 'listening')
  const https = { ip: '127.0.0.1', listenPort: reserve.address().port, issuer: { kind: 'internal' } }
  await new Promise(resolve => reserve.close(resolve))
  let clock = Date.now
  const { gateway, restartGateway, centerRoot, proxyProof } = await setup(t, {
    https, proxyOrigin: 'https://portal.localhost:18060',
    tlsTiming: { clock: () => clock(), intervalMs: 250 },
  })
  const tlsRoot = gatewayTlsDirectory(centerRoot), certFile = join(tlsRoot, 'certificate.json')
  assert.equal(existsSync(certFile), false)
  const url = await businessGatewayEntry(centerRoot, 'soc', 'soc-business')
  const path = new URL(url).pathname
  assert.equal(url, `https://127.0.0.1:${https.listenPort}/agents/soc/instances/soc-business/`)
  await Promise.all([prepareGatewayHttps(centerRoot, https), prepareGatewayHttps(centerRoot, https)])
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

test('更换固定 IP 后由首次创建触发签发，旧证书不会进入续期', { timeout: 15_000 }, async t => {
  const reserve = createServer().listen(0, '127.0.0.1')
  await once(reserve, 'listening')
  const https = { ip: '127.0.0.1', listenPort: reserve.address().port, issuer: { kind: 'internal' } }
  await new Promise(resolve => reserve.close(resolve))
  const observed = Promise.withResolvers()
  let watchRenewal = false, ticks = 0
  const { restartGateway, centerRoot } = await setup(t, { https, tlsTiming: { intervalMs: 120, clock: () => {
    if (watchRenewal && ++ticks === 3) observed.resolve()
    return Date.now()
  } } })
  await prepareGatewayHttps(centerRoot, https)
  const tlsRoot = gatewayTlsDirectory(centerRoot)
  const statusFile = join(tlsRoot, 'status.json'), certFile = join(tlsRoot, 'certificate.json')
  const originalCert = readFileSync(certFile, 'utf8')
  const updated = { ...https, ip: '127.0.0.2' }
  await restartGateway(updated)
  const awaiting = readFileSync(statusFile, 'utf8')
  assert.equal(JSON.parse(awaiting).ip, updated.ip)
  assert.equal(JSON.parse(awaiting).state, 'awaiting-creation')
  watchRenewal = true
  await observed.promise
  assert.equal(readFileSync(statusFile, 'utf8'), awaiting)
  assert.equal(readFileSync(certFile, 'utf8'), originalCert)
  await prepareGatewayHttps(centerRoot, updated)
  const leaf = new X509Certificate(JSON.parse(readFileSync(certFile, 'utf8')).cert)
  assert.equal(leaf.checkIP(updated.ip), updated.ip)
  assert.equal(leaf.checkIP(https.ip), undefined)
})

test('重启后损坏的入口证书由创建请求重新签发，保留内部 CA', { timeout: 15_000 }, async t => {
  const reserve = createServer().listen(0, '127.0.0.1')
  await once(reserve, 'listening')
  const https = { ip: '127.0.0.1', listenPort: reserve.address().port, issuer: { kind: 'internal' } }
  await new Promise(resolve => reserve.close(resolve))
  const { restartGateway, centerRoot } = await setup(t, { https })
  const root = gatewayTlsDirectory(centerRoot), certFile = join(root, 'certificate.json')
  await prepareGatewayHttps(centerRoot, https)
  const ca = readFileSync(join(root, 'ca.crt'))
  const url = await businessGatewayEntry(centerRoot, 'soc', 'soc-business')

  for (const damage of [() => '{', pair => JSON.stringify({ ...pair, key: undefined })]) {
    const previous = await entryStatus(url, { ca })
    const damaged = damage(JSON.parse(readFileSync(certFile, 'utf8')))
    writeFileSync(certFile, damaged)
    await restartGateway()
    assert.equal(JSON.parse(readFileSync(join(root, 'status.json'), 'utf8')).state, 'awaiting-creation')
    assert.equal(readFileSync(certFile, 'utf8'), damaged)
    await prepareGatewayHttps(centerRoot, https)
    const recovered = await entryStatus(url, { ca })
    assert.equal(recovered.status, 200)
    assert.notEqual(recovered.fingerprint, previous.fingerprint)
    assert.deepEqual(readFileSync(join(root, 'ca.crt')), ca)
  }
})

test('IP HTTPS 签发和加载失败保留具体原因，入口可在修复后重试', { timeout: 15_000 }, async t => {
  const blocker = createServer().listen(0, '127.0.0.1')
  await once(blocker, 'listening')
  t.after(() => { blocker.close() })
  const https = { ip: '127.0.0.1', listenPort: blocker.address().port, issuer: { kind: 'internal' } }
  const { centerRoot } = await setup(t, { https })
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
