import { execFileSync } from 'node:child_process'
import { chmodSync, existsSync, lstatSync, mkdirSync, renameSync, rmSync } from 'node:fs'
import { createServer as createControl, type RequestListener, type Server as ControlServer } from 'node:http'
import { createServer, type Server } from 'node:https'
import { connect, createServer as createProbe, type Server as NetServer, type Socket } from 'node:net'
import { join } from 'node:path'
import { gatewayHttpsOrigin, type GatewayHttpsSettings } from './access-protocol.ts'
import { day, inspectCa, inspectLeaf, issueGatewayCertificate, publishTlsFile, readPrivateCertificate, readPrivateCertificateFile, type CertificatePair } from './gateway-certificate.ts'
import { checkGatewayHttps, gatewayTlsDirectory, gatewayTlsReadyPath, gatewayTlsSocket, type GatewayHttpsStatus } from './gateway-https-control.ts'
import { processBirth } from './runtime-address.ts'

const retryDelay = 15 * 60 * 1000
const listen = (server: NetServer, start: (ready: () => void) => void) => new Promise<void>((resolve, reject) => {
  server.once('error', reject)
  start(() => { server.removeListener('error', reject); resolve() })
})

async function clearStaleSocket(path: string) {
  const stat = lstatSync(path, { throwIfNoEntry: false })
  if (!stat) return
  if (!stat.isSocket() || stat.uid !== process.getuid?.()) throw new Error('网关 HTTPS 控制接口路径已被占用')
  await new Promise<void>((resolve, reject) => {
    const socket = connect(path)
    socket.once('connect', () => { socket.end(); reject(new Error('已有网关进程管理 HTTPS 证书')) })
    socket.once('error', (error: NodeJS.ErrnoException) => {
      if (error.code === 'ECONNREFUSED' || error.code === 'ENOENT') resolve()
      else reject(error)
    })
  })
  rmSync(path, { force: true })
}

type ActiveCertificate = ReturnType<typeof inspectLeaf>
type Services = {
  handle: RequestListener
  attach: (server: Server) => void
  instances: () => number
  assertCurrent: () => void
  report: (message: string) => void
}

export class GatewayHttps {
  private readonly root: string
  private readonly origin: URL
  private readonly socketPath: string
  private readonly birth = processBirth(process.pid)
  private readonly lifetime = new AbortController()
  private readonly connections = new Set<Socket>()
  private server?: Server
  private control?: ControlServer
  private timer?: NodeJS.Timeout
  private ca?: CertificatePair
  private pendingCa?: CertificatePair
  private active?: ActiveCertificate
  private operation?: Promise<void>
  private preparing = false
  private retryAt = 0
  private dependencyError?: string
  private error?: string

  constructor(assetRoot: string, private readonly host: string, private readonly settings: GatewayHttpsSettings,
    private readonly services: Services, private readonly timing: { now?: () => number; interval?: number } = {}) {
    this.root = gatewayTlsDirectory(assetRoot)
    this.socketPath = gatewayTlsSocket(assetRoot)
    this.origin = gatewayHttpsOrigin(settings)
  }

  private now() { return this.timing.now?.() ?? Date.now() }
  private path(file: string) { return join(this.root, file) }

  private status(state: GatewayHttpsStatus['state']) {
    const ca = this.ca ? inspectCa(this.ca, this.now()) : undefined
    const remaining = ca ? ca.until - this.now() : Infinity
    const caWarning = remaining <= 90 * day ? '内部 CA 已进入停止签发期限，请轮换'
      : remaining <= 120 * day ? '请执行内部 CA 轮换并更新客户端信任'
        : remaining <= 180 * day ? '内部 CA 将到期，请安排客户端信任迁移' : undefined
    const value: GatewayHttpsStatus = {
      settings: this.settings, pid: process.pid, birth: this.birth, state,
      listening: this.server?.listening ?? false, instances: this.services.instances(),
      ...(this.active ? { fingerprint: this.active.fingerprint, expiresAt: new Date(this.active.until).toISOString(), renewAt: new Date(this.active.renewAt).toISOString() } : {}),
      ...(ca ? { caExpiresAt: new Date(ca.until).toISOString(), caFingerprint: ca.fingerprint, caWarning } : {}),
      ...(this.pendingCa ? { pendingCaFingerprint: inspectCa(this.pendingCa, this.now()).fingerprint } : {}),
      dependencyError: this.dependencyError, error: this.error,
      ...(this.retryAt ? { retryAt: new Date(this.retryAt).toISOString() } : {}),
    }
    publishTlsFile(this.path('status.json'), JSON.stringify(value, null, 2) + '\n')
  }

  private updateStatus(state: GatewayHttpsStatus['state']) {
    try { this.status(state) } catch (error) { this.services.report('无法写入 HTTPS 状态：' + (error as Error).message) }
  }

  private readCa() {
    try {
      const ca = readPrivateCertificate(this.path('internal-ca.json'))
      if (ca) inspectCa(ca, this.now())
      return ca
    } catch (error) { throw new Error('内部 CA 损坏或权限异常，请恢复原 CA 备份', { cause: error }) }
  }

  private publishCa(ca: CertificatePair) {
    publishTlsFile(this.path('internal-ca.json'), JSON.stringify(ca) + '\n')
    publishTlsFile(this.path('ca.crt'), ca.cert, 0o644)
    this.ca = ca
  }

  private async closeListener() {
    const server = this.server
    this.server = undefined
    this.active = undefined
    if (!server) return
    for (const socket of this.connections) socket.destroy()
    await new Promise<void>(resolve => server.close(() => resolve()))
  }

  private async serve(pair: ActiveCertificate) {
    const options = { key: pair.key, cert: pair.cert, minVersion: 'TLSv1.2' as const }
    if (this.server) { this.server.setSecureContext(options); return }
    const server = this.server = createServer(options, (req, res) => {
      if (req.url === gatewayTlsReadyPath && req.method === 'GET' && req.headers.host === this.origin.host) {
        res.writeHead(204, { 'cache-control': 'no-store' }).end()
      } else this.services.handle(req, res)
    })
    server.on('connection', socket => {
      this.connections.add(socket as Socket)
      socket.once('close', () => this.connections.delete(socket as Socket))
    })
    this.services.attach(server)
    await listen(server, ready => server.listen(this.settings.listenPort, this.host, ready))
  }

  private async assertPortAvailable() {
    const probe = createProbe(socket => socket.destroy())
    try { await listen(probe, ready => probe.listen(this.settings.listenPort, this.host, ready)) }
    catch (error) { throw new Error(`HTTPS 端口 ${this.host}:${this.settings.listenPort} 不可用：${(error as NodeJS.ErrnoException).code ?? (error as Error).message}`, { cause: error }) }
    await new Promise<void>(resolve => probe.close(() => resolve()))
  }

  private async activate(pair: ActiveCertificate, ca: CertificatePair, persist: boolean, replaceCa = false) {
    const previous = this.active, priorCa = this.ca
    this.services.assertCurrent()
    this.lifetime.signal.throwIfAborted()
    try {
      await this.serve(pair)
      await checkGatewayHttps(this.settings, this.host, ca.cert, pair.fingerprint)
      this.lifetime.signal.throwIfAborted()
      this.services.assertCurrent()
      if (persist) publishTlsFile(this.path('certificate.json'), JSON.stringify({ cert: pair.cert, key: pair.key }) + '\n')
      if (replaceCa) this.publishCa(ca)
      this.active = pair
    } catch (error) {
      if (previous && previous.until > this.now()) await this.serve(previous)
      else await this.closeListener()
      if (replaceCa && priorCa) {
        this.publishCa(priorCa)
        if (previous) publishTlsFile(this.path('certificate.json'), JSON.stringify({ cert: previous.cert, key: previous.key }) + '\n')
      }
      throw error
    }
  }

  private async ensure(renew: boolean) {
    this.services.assertCurrent()
    this.ca = this.readCa()
    if (this.active && this.ca && this.active.until > this.now() && (!renew || this.active.renewAt > this.now())) {
      await checkGatewayHttps(this.settings, this.host, this.ca.cert, this.active.fingerprint)
      return
    }
    const existing = this.services.instances() > 0
    if (!this.ca && (existing || existsSync(this.path('ca.crt')) || existsSync(this.path('certificate.json')))) {
      throw new Error('HTTPS 入口缺少原内部 CA，请恢复 CA 状态备份')
    }
    if (!this.active && this.ca) {
      publishTlsFile(this.path('ca.crt'), this.ca.cert, 0o644)
      const certificatePath = this.path('certificate.json')
      const content = readPrivateCertificateFile(certificatePath)
      let saved: ActiveCertificate | undefined
      if (content !== undefined) {
        try { saved = inspectLeaf(JSON.parse(content), this.ca, this.settings.ip, this.now()) }
        catch {
          renameSync(certificatePath, this.path('certificate.rejected.json'))
          this.services.report('已隔离无法校验的 HTTPS 入口证书，将使用原内部 CA 重新签发')
        }
      }
      if (saved) {
        await this.activate(saved, this.ca, false)
        return
      }
    }
    if (this.dependencyError) throw new Error(this.dependencyError)
    if (!this.active) await this.assertPortAvailable()
    this.updateStatus(existing && !this.active ? 'recovering' : 'issuing')
    const signal = this.lifetime.signal
    if (!this.ca) this.publishCa(await issueGatewayCertificate(this.root, signal))
    const pair = await issueGatewayCertificate(this.root, signal, { ca: this.ca!, ip: this.settings.ip, now: this.now() })
    await this.activate(inspectLeaf(pair, this.ca!, this.settings.ip, this.now()), this.ca!, true)
  }

  private run(work: () => Promise<void>, preparing = false): Promise<void> {
    if (this.operation) {
      if (preparing) return this.preparing ? this.operation : this.operation.then(() => this.run(work, true))
      throw new Error('网关正在准备证书，请稍后重试')
    }
    this.preparing = preparing
    this.operation = work().then(() => {
      this.retryAt = 0
      this.error = undefined
      this.updateStatus(this.active ? 'ready' : 'awaiting-creation')
    }).catch(error => {
      this.error = (error as Error).message
      this.retryAt = this.now() + retryDelay
      this.updateStatus(this.active ? 'degraded' : 'failed')
      this.services.report(this.error)
      throw error
    }).finally(() => { this.operation = undefined; this.preparing = false })
    return this.operation
  }

  private async stageCa() {
    this.services.assertCurrent()
    this.ca = this.readCa()
    if (!this.ca) throw new Error('尚无内部 CA，请先恢复或创建 HTTPS 入口')
    this.pendingCa ??= readPrivateCertificate(this.path('internal-ca.next.json'))
      ?? await issueGatewayCertificate(this.root, this.lifetime.signal)
    inspectCa(this.pendingCa, this.now())
    publishTlsFile(this.path('internal-ca.next.json'), JSON.stringify(this.pendingCa) + '\n')
    publishTlsFile(this.path('ca.next.crt'), this.pendingCa.cert, 0o644)
  }

  private stagedCa(fingerprint: string | string[] | undefined) {
    const ca = readPrivateCertificate(this.path('internal-ca.next.json'))
    if (!ca || inspectCa(ca, this.now()).fingerprint !== fingerprint) {
      throw new Error('请先准备新 CA，并在客户端信任后提供其 SHA-256 指纹')
    }
    return ca
  }

  private async switchCa(ca: CertificatePair) {
    const previous = this.readCa()
    if (!previous) throw new Error('缺少原内部 CA，请恢复备份')
    const pair = await issueGatewayCertificate(this.root, this.lifetime.signal, { ca, ip: this.settings.ip, now: this.now() })
    publishTlsFile(this.path('internal-ca.previous.json'), JSON.stringify(previous) + '\n')
    await this.activate(inspectLeaf(pair, ca, this.settings.ip, this.now()), ca, true, true)
    this.pendingCa = undefined
    rmSync(this.path('internal-ca.next.json'), { force: true })
    rmSync(this.path('ca.next.crt'), { force: true })
  }

  private async tick() {
    const now = this.now()
    if (this.operation) return
    if (this.active && this.active.until <= now) await this.closeListener()
    if (now >= this.retryAt && (this.active ? this.active.renewAt <= now : this.services.instances() > 0)) {
      await this.run(() => this.ensure(true), true).catch(() => undefined)
    } else if (this.error && now >= this.retryAt && !this.active && !this.services.instances()) {
      await this.run(() => this.assertPortAvailable()).catch(() => undefined)
    } else this.updateStatus(this.error ? this.active ? 'degraded' : 'failed' : this.active ? 'ready' : 'awaiting-creation')
  }

  async start() {
    mkdirSync(this.root, { recursive: true, mode: 0o700 })
    const dir = lstatSync(this.root)
    if (!dir.isDirectory() || dir.uid !== process.getuid?.()) throw new Error('网关证书目录须为平台服务用户所有')
    chmodSync(this.root, 0o700)
    await clearStaleSocket(this.socketPath)
    try { execFileSync('openssl', ['version'], { timeout: 5000, stdio: 'ignore' }) }
    catch { this.dependencyError = '平台服务无法执行 OpenSSL' }
    const control = createControl(async (req, res) => {
      if (req.method !== 'POST' || !['/prepare', '/stage-ca', '/activate-ca'].includes(req.url ?? '')) return res.writeHead(404).end()
      try {
        if (req.headers['x-hep-https-settings'] !== JSON.stringify(this.settings)) throw new Error('HTTPS 配置已变化，请重启平台')
        if (req.url === '/prepare') await this.run(() => this.ensure(false), true)
        else if (req.url === '/stage-ca') await this.run(() => this.stageCa())
        else {
          const ca = this.stagedCa(req.headers['x-hep-ca-fingerprint'])
          await this.run(() => this.switchCa(ca))
        }
        res.writeHead(204).end()
      } catch (error) {
        res.writeHead(503, { 'content-type': 'text/plain; charset=utf-8' }).end((error as Error).message)
      }
    })
    await listen(control, ready => control.listen(this.socketPath, ready))
    this.control = control
    chmodSync(this.socketPath, 0o600)
    if (this.services.instances() || existsSync(this.path('certificate.json'))) {
      this.updateStatus('recovering')
      try {
        this.ca = this.readCa()
        this.pendingCa = readPrivateCertificate(this.path('internal-ca.next.json'))
      } catch (error) { this.services.report((error as Error).message) }
      void this.run(() => this.ensure(false), true).catch(() => undefined)
    } else if (existsSync(this.path('internal-ca.json'))) {
      try { this.ca = this.readCa(); this.pendingCa = readPrivateCertificate(this.path('internal-ca.next.json')) }
      catch (error) { this.error = (error as Error).message; this.services.report(this.error) }
      this.updateStatus(this.error ? 'failed' : 'awaiting-creation')
    } else await this.run(() => this.assertPortAvailable()).catch(() => undefined)
    this.timer = setInterval(() => { void this.tick().catch(error => this.services.report((error as Error).message)) }, this.timing.interval ?? 60000)
    this.timer.unref()
  }

  async close() {
    if (this.timer) clearInterval(this.timer)
    this.lifetime.abort()
    if (this.control) {
      const done = new Promise<void>(resolve => this.control!.close(() => resolve()))
      this.control.closeAllConnections()
      await done
    }
    await this.operation?.catch(() => undefined)
    await this.closeListener()
  }
}
