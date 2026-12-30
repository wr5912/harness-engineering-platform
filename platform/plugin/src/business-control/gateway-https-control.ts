import { constants, lstatSync, readFileSync } from 'node:fs'
import { request } from 'node:http'
import { request as requestHttps } from 'node:https'
import { join } from 'node:path'
import { checkServerIdentity, type TLSSocket } from 'node:tls'
import { gatewayHttps, gatewayHttpsOrigin, type GatewayHttpsSettings } from './access-protocol.ts'
import { processBirth } from './runtime-address.ts'

export const gatewayTlsDirectory = (assetRoot: string) => join(assetRoot, '.local', 'gateway-tls')
export const gatewayTlsSocket = (assetRoot: string) => join(gatewayTlsDirectory(assetRoot), 'prepare.sock')
export const gatewayCa = (assetRoot: string) => readFileSync(join(gatewayTlsDirectory(assetRoot), 'ca.crt'), { encoding: 'utf8', flag: constants.O_RDONLY | constants.O_NOFOLLOW })
export const gatewayTlsReadyPath = '/.hep-gateway/tls-ready'

export interface GatewayHttpsStatus {
  settings: GatewayHttpsSettings
  pid: number
  birth: string | undefined
  state: 'awaiting-creation' | 'issuing' | 'recovering' | 'ready' | 'degraded' | 'failed'
  listening: boolean
  instances: number
  fingerprint?: string
  expiresAt?: string
  renewAt?: string
  caExpiresAt?: string
  caFingerprint?: string
  caWarning?: string
  pendingCaFingerprint?: string
  dependencyError?: string
  error?: string
  retryAt?: string
}

export function gatewayHttpsStatus(assetRoot: string): GatewayHttpsStatus | undefined {
  try {
    const stat = lstatSync(gatewayTlsSocket(assetRoot), { throwIfNoEntry: false })
    if (!stat?.isSocket() || stat.uid !== process.getuid?.() || (stat.mode & 0o077)) return
    const status: GatewayHttpsStatus = JSON.parse(readFileSync(join(gatewayTlsDirectory(assetRoot), 'status.json'), 'utf8'))
    if (status.birth && processBirth(status.pid) === status.birth) return status
  } catch { return undefined }
}

export function checkGatewayHttps(settings: GatewayHttpsSettings, host: string, ca: string, expectedFingerprint: string | undefined) {
  return new Promise<void>((resolve, reject) => {
    const req = requestHttps({
      host: host === '0.0.0.0' ? '127.0.0.1' : host === '::' ? '::1' : host,
      port: settings.listenPort, path: gatewayTlsReadyPath, headers: { host: gatewayHttpsOrigin(settings).host },
      servername: '', ca, rejectUnauthorized: true, agent: false, signal: AbortSignal.timeout(5000),
      checkServerIdentity: (_, peer) => checkServerIdentity(settings.ip, peer),
    }, res => {
      const fingerprint = (res.socket as TLSSocket).getPeerCertificate().fingerprint256
      res.resume()
      if (res.statusCode === 204 && fingerprint === expectedFingerprint) resolve()
      else reject(new Error('HTTPS 握手未返回预期证书或入口就绪标记'))
    })
    req.once('error', reject)
    req.end()
  })
}

export function businessHttpsOption(assetRoot: string, gateway: { https?: unknown; port?: number } | undefined) {
  try {
    const settings = gatewayHttps(gateway?.https, gateway?.port)
    if (!settings) return { available: false, detail: '业务网关尚未配置 HTTPS' }
    const status = gatewayHttpsStatus(assetRoot)
    if (!status || JSON.stringify(status.settings) !== JSON.stringify(settings)) {
      return { available: false, detail: 'HTTPS 配置未由运行中的网关加载，请检查平台状态' }
    }
    if (status.dependencyError) return { available: false, detail: status.dependencyError }
    return { available: status.state !== 'failed', detail: status.error ?? '首次访问需在客户端信任平台内部 CA' }
  } catch (error) {
    return { available: false, detail: (error as Error).message }
  }
}

export type GatewayTlsAction = 'prepare' | 'stage-ca' | 'activate-ca'

export function requestGatewayHttps(assetRoot: string, settings: GatewayHttpsSettings, action: GatewayTlsAction = 'prepare', fingerprint?: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const socketPath = gatewayTlsSocket(assetRoot)
    const stat = lstatSync(socketPath, { throwIfNoEntry: false })
    if (!stat?.isSocket() || stat.uid !== process.getuid?.() || (stat.mode & 0o077)) {
      return reject(new Error('业务 HTTPS 控制接口未就绪，请检查平台状态'))
    }
    const req = request({ socketPath, path: '/' + action, method: 'POST', agent: false, signal: AbortSignal.timeout(60000),
      headers: { 'x-hep-https-settings': JSON.stringify(settings), ...(fingerprint ? { 'x-hep-ca-fingerprint': fingerprint } : {}) } }, response => {
      let body = ''
      response.setEncoding('utf8')
      response.on('data', chunk => { body += chunk })
      response.once('error', reject)
      response.once('end', () => {
        if (response.statusCode === 204) resolve()
        else reject(new Error(body.trim() || '业务 HTTPS 准备失败'))
      })
    })
    req.once('error', error => reject(new Error('业务 HTTPS 控制请求失败：' + error.message, { cause: error })))
    req.end()
  })
}
