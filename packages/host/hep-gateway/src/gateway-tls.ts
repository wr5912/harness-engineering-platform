import { lstatSync, rmSync } from 'node:fs'
import { createServer as createHttpServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { createServer as createHttpsServer, request, type Server as HttpsServer } from 'node:https'
import type { Server } from 'node:net'
import { join } from 'node:path'
import { checkServerIdentity, type TLSSocket } from 'node:tls'
import type { Duplex } from 'node:stream'
import { gatewayHttpsOrigin } from '@harness-engineering-platform/hep-business-control/gateway-https'
import { gatewayTlsControlDirectory, gatewayTlsDirectory, gatewayTlsPreparePath, gatewayTlsSettingsHeader, gatewayTlsSettingsId,
  gatewayTlsSocket, openGatewayTlsControl } from '@harness-engineering-platform/hep-business-control/gateway-https-control'
import { background } from '@harness-engineering-platform/hep-context/background'
import { ensurePublicationParent, writeMigrationFile } from '@harness-engineering-platform/hep-context/migration-file'
import { createCertificateIssuer, inspectCertificate, readPrivateJson, type Certificate, type GatewayTlsSettings } from './certificate-issuer.ts'

type SavedCertificate = Certificate & { issuer: string }
type ActiveCertificate = SavedCertificate & ReturnType<typeof inspectCertificate>
const healthPath = '/.hep-gateway/tls-ready'
const acmePath = /^\/\.well-known\/acme-challenge\/([A-Za-z0-9_-]{1,200})$/u
const refreshInterval = 60_000
const renewalRetry = 15 * 60_000

function listen(server: Server, start: (ready: () => void) => void) {
  return new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    start(() => { server.removeListener('error', reject); resolve() })
  })
}

function close(server?: Server) {
  return new Promise<void>(resolve => server ? server.close(() => resolve()) : resolve())
}

function httpsHealth(host: string, settings: GatewayTlsSettings, certificate: ActiveCertificate, ca?: string) {
  return new Promise<void>((resolve, reject) => {
    const req = request({
      hostname: host === '0.0.0.0' ? '127.0.0.1' : host === '::' ? '::1' : host,
      port: settings.listenPort, path: healthPath, headers: { host: gatewayHttpsOrigin(settings).host }, agent: false,
      servername: '', ca, checkServerIdentity: (_host, peer) => checkServerIdentity(settings.ip, peer), signal: AbortSignal.timeout(5000),
    }, res => {
      const presented = (res.socket as TLSSocket).getPeerCertificate()
      res.resume()
      if (res.statusCode !== 204 || presented.fingerprint256 !== certificate.fingerprint) {
        reject(new Error('HTTPS 健康检查未返回本次证书及入口就绪标记'))
      } else resolve()
    })
    req.on('error', reject)
    req.end()
  })
}

type GatewayTlsServices = {
  handle: (req: IncomingMessage, res: ServerResponse) => void
  attach: (server: HttpsServer) => void
  assertCurrent: () => void
  report: (message: string) => void
  clock?: () => number
  intervalMs?: number
}

export class GatewayTls {
  private readonly lifetime = new AbortController()
  private readonly connections = new Set<Duplex>()
  private readonly gateway: { assetRoot: string; host: string; settings: GatewayTlsSettings }
  private readonly services: GatewayTlsServices
  private readonly issuer: ReturnType<typeof createCertificateIssuer>
  private readonly origin: URL
  private readonly certificateFile: string
  private readonly statusFile: string
  private readonly settingsId: string
  private readonly now: () => number
  private httpsServer?: HttpsServer
  private controlServer?: ReturnType<typeof createHttpServer>
  private control?: Awaited<ReturnType<typeof openGatewayTlsControl>>
  private timer?: NodeJS.Timeout
  private active?: ActiveCertificate
  private inflight?: Promise<void>
  private retryAt = 0
  private renewalEnabled = false

  constructor(assetRoot: string, host: string, settings: GatewayTlsSettings, services: GatewayTlsServices) {
    this.gateway = { assetRoot, host, settings }
    this.services = services
    this.issuer = createCertificateIssuer(assetRoot, settings)
    this.origin = gatewayHttpsOrigin(settings)
    const directory = gatewayTlsDirectory(assetRoot)
    this.certificateFile = join(directory, 'certificate.json')
    this.statusFile = join(directory, 'status.json')
    this.settingsId = gatewayTlsSettingsId(settings)
    this.now = services.clock ?? Date.now
  }

  private available(item: ActiveCertificate | undefined): item is ActiveCertificate {
    return !!item && item.from <= this.now() && item.until > this.now()
  }

  private status(state: string, error?: string) {
    const { assetRoot, settings } = this.gateway, active = this.active
    ensurePublicationParent(this.statusFile, assetRoot, 0o700)
    writeMigrationFile(assetRoot, this.statusFile, JSON.stringify({
      ip: settings.ip, issuer: settings.issuer.kind, state, updatedAt: new Date(this.now()).toISOString(),
      ...(active ? { expiresAt: new Date(active.until).toISOString(), fingerprint: active.fingerprint } : {}),
      ...(error ? { error } : {}),
    }) + '\n')
  }

  private updateStatus(state: string, error?: string) {
    try { this.status(state, error) }
    catch (failure) { this.services.report('写入 HTTPS 状态失败：' + (failure as Error).message) }
  }

  private inspect(pair: SavedCertificate): ActiveCertificate {
    return { ...pair, ...inspectCertificate(pair, this.gateway.settings.ip) }
  }

  private health(pair: ActiveCertificate) {
    return httpsHealth(this.gateway.host, this.gateway.settings, pair, this.issuer.trust())
  }

  private async serveCertificate(pair: ActiveCertificate) {
    const options = { key: pair.key, cert: pair.cert, minVersion: 'TLSv1.2' as const }
    if (this.httpsServer) {
      this.httpsServer.setSecureContext(options)
      return
    }
    const server = this.httpsServer = createHttpsServer(options, (req, res) => {
      if (req.url === healthPath && req.method === 'GET' && req.headers.host === this.origin.host) {
        res.writeHead(204, { 'cache-control': 'no-store' }).end()
        return
      }
      this.services.handle(req, res)
    })
    server.on('connection', socket => {
      this.connections.add(socket)
      socket.once('close', () => this.connections.delete(socket))
    })
    this.services.attach(server)
    await listen(server, ready => server.listen(this.gateway.settings.listenPort, this.gateway.host, ready))
  }

  private async dropHttps() {
    for (const socket of this.connections) socket.destroy()
    await close(this.httpsServer)
    this.httpsServer = undefined
    this.active = undefined
  }

  private async activate(pair: ActiveCertificate, persist: boolean) {
    this.lifetime.signal.throwIfAborted()
    this.services.assertCurrent()
    if (!this.available(pair)) throw new Error('签发结果尚未生效或已经过期')
    const previous = this.active
    try {
      await this.serveCertificate(pair)
      await this.health(pair)
      this.lifetime.signal.throwIfAborted()
      this.services.assertCurrent()
      if (persist) writeMigrationFile(this.gateway.assetRoot, this.certificateFile, JSON.stringify({ issuer: pair.issuer,
        cert: pair.cert, key: pair.key }) + '\n')
      this.active = pair
      this.renewalEnabled = true
    } catch (error) {
      if (this.httpsServer && this.available(previous)) await this.serveCertificate(previous)
      else await this.dropHttps()
      throw new Error('HTTPS 证书加载或健康检查失败：' + (error as Error).message, { cause: error })
    }
  }

  private readSavedCertificate() {
    let saved: SavedCertificate | undefined
    try { saved = readPrivateJson<SavedCertificate>(this.certificateFile) }
    catch (error) {
      if (error instanceof SyntaxError) return undefined
      throw error
    }
    if (saved?.issuer !== this.issuer.identity) return undefined
    try { return this.inspect(saved) }
    catch { return undefined }
  }

  private async restore() {
    const pair = this.readSavedCertificate()
    if (!pair) return
    this.renewalEnabled = true
    if (this.available(pair)) await this.activate(pair, false)
  }

  private async issue() {
    this.status('issuing')
    let pair: Certificate
    try { pair = await this.issuer.issue(this.lifetime.signal, this.active?.fingerprint) }
    catch (error) { throw new Error('业务网关证书签发失败：' + (error as Error).message, { cause: error }) }
    await this.activate(this.inspect({ ...pair, issuer: this.issuer.identity }), true)
    this.retryAt = 0
    this.updateStatus('ready')
  }

  private prepare(renew: boolean) {
    this.lifetime.signal.throwIfAborted()
    this.services.assertCurrent()
    const pending = this.inflight
    if (!renew && pending && this.available(this.active)) return this.health(this.active).catch(() => pending)
    if (pending) return pending
    this.inflight = this.prepareCertificate(renew).catch(error => {
      this.retryAt = this.now() + renewalRetry
      if (!this.lifetime.signal.aborted) this.updateStatus('failed', (error as Error).message)
      throw error
    }).finally(() => { this.inflight = undefined })
    return this.inflight
  }

  private async prepareCertificate(renew: boolean) {
    if (this.available(this.active) && (!renew || this.active.renewAt > this.now())) {
      await this.health(this.active)
      return
    }
    if (!renew && !this.active) {
      await this.restore()
      if (this.available(this.active)) { this.updateStatus('ready'); return }
    }
    await this.issue()
  }

  private controlResponse(req: IncomingMessage, res: ServerResponse) {
    if (req.url !== gatewayTlsPreparePath || req.method !== 'POST') { res.writeHead(404).end(); return }
    background('准备业务入口 HTTPS 证书', async () => {
      try {
        if (req.headers[gatewayTlsSettingsHeader] !== this.settingsId) throw new Error('业务网关 HTTPS 配置已变化，请重启平台后重试')
        await this.prepare(false)
        res.writeHead(204).end()
      } catch (error) {
        res.writeHead(503, { 'content-type': 'application/json', 'cache-control': 'no-store' })
        res.end(JSON.stringify({ error: (error as Error).message }))
      }
    }, { onError() { res.destroy() } })
  }

  challenge(req: IncomingMessage, res: ServerResponse) {
    const match = acmePath.exec(req.url ?? '')
    if (!match || this.gateway.settings.issuer.kind !== 'acme') return false
    const body = ['GET', 'HEAD'].includes(req.method ?? '') ? this.issuer.challenge(match[1]) : undefined
    res.writeHead(body ? 200 : 404, { 'content-type': 'text/plain', 'cache-control': 'no-store' })
    res.end(req.method === 'HEAD' ? undefined : body)
    return true
  }

  private async renewWhenDue() {
    const now = this.now()
    if (!this.renewalEnabled || now < this.retryAt || this.active && now < this.active.renewAt) return
    await this.prepare(true)
  }

  async start() {
    const { assetRoot } = this.gateway
    ensurePublicationParent(join(gatewayTlsControlDirectory(assetRoot), gatewayTlsSocket), assetRoot, 0o700)
    const control = this.control = await openGatewayTlsControl(assetRoot)
    const old = lstatSync(control.socketPath, { throwIfNoEntry: false })
    if (old && !old.isSocket()) throw new Error('业务网关证书控制路径已被非套接字文件占用')
    if (old) rmSync(control.socketPath)
    try {
      await this.restore()
      if (this.active) this.updateStatus('ready')
      else if (!this.renewalEnabled) this.updateStatus('awaiting-creation')
    } catch (error) {
      const message = (error as Error).message
      this.updateStatus('failed', message)
      this.services.report(message)
    }
    const server = this.controlServer = createHttpServer((req, res) => this.controlResponse(req, res))
    await listen(server, ready => server.listen(control.socketPath, ready))
    this.timer = setInterval(() => {
      background('续期业务入口 HTTPS 证书', () => this.renewWhenDue().catch(error => {
        if (!this.lifetime.signal.aborted) this.services.report((error as Error).message)
      }), { signal: this.lifetime.signal })
    }, this.services.intervalMs ?? refreshInterval)
    this.timer.unref()
  }

  async close() {
    clearInterval(this.timer)
    this.lifetime.abort()
    this.controlServer?.closeAllConnections()
    const stopped = close(this.controlServer)
    await this.inflight?.catch(() => undefined)
    await Promise.all([stopped, this.dropHttps()])
    await this.control?.fd.close()
  }
}
