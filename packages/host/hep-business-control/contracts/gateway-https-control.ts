import { constants, lstatSync, readFileSync } from 'node:fs'
import { open, realpath } from 'node:fs/promises'
import { request } from 'node:http'
import { join } from 'node:path'
import { createHash } from 'node:crypto'
import { workspaceLocalPath } from '../../hep-context/contracts/paths.ts'
import { gatewayHttps } from './gateway-https.ts'

export const gatewayTlsSocket = 'prepare.sock'
export const gatewayTlsPreparePath = '/prepare'
export const gatewayTlsStatusPath = '/status'
export type GatewayTlsStatus = {
  state: 'awaiting-creation' | 'issuing' | 'ready' | 'failed' | 'degraded'
  origin: string
  ip: string
  issuer: 'internal' | 'acme'
  updatedAt: string
  expiresAt?: string
  fingerprint?: string
  caExpiresAt?: string
  caFingerprint?: string
  warning?: string
  error?: string
  retryAt?: string
}
export const gatewayTlsSettingsHeader = 'x-hep-tls-settings'
export const gatewayTlsTimeoutMs = 185_000

export function gatewayTlsDirectory(assetRoot: string) {
  return workspaceLocalPath(assetRoot, 'gateway-tls')
}

export function gatewayClientCa(assetRoot: string, https: Parameters<typeof gatewayHttps>[0]) {
  if (https?.issuer.kind === 'internal') {
    return readFileSync(join(gatewayTlsDirectory(assetRoot), 'ca.crt'), { flag: constants.O_RDONLY | constants.O_NOFOLLOW })
  }
}

export function gatewayTlsControlDirectory(assetRoot: string) {
  return workspaceLocalPath(assetRoot, 'platform-service', 'tls-control')
}

export function gatewayTlsSettingsId(settings: NonNullable<ReturnType<typeof gatewayHttps>>): string {
  return createHash('sha256').update(JSON.stringify(settings)).digest('hex')
}

export async function openGatewayTlsControl(assetRoot: string) {
  const directory = gatewayTlsControlDirectory(assetRoot)
  const fd = await open(directory, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW)
  try {
    const anchor = '/proc/self/fd/' + fd.fd
    const info = await fd.stat()
    if (await realpath(anchor) !== directory || info.uid !== process.getuid?.() || (info.mode & 0o077) !== 0) {
      throw new Error('证书控制目录须属于平台服务用户，且仅该用户可访问')
    }
    return { fd, socketPath: join(anchor, gatewayTlsSocket) }
  } catch (error) { await fd.close(); throw error }
}

type Settings = NonNullable<ReturnType<typeof gatewayHttps>>

async function controlRequest(assetRoot: string, settings: Settings, method: 'POST' | 'GET', signal?: AbortSignal) {
  const control = await openGatewayTlsControl(assetRoot).catch(error => {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') throw new Error('业务网关尚未启用证书控制入口，请重启平台并核对 HTTPS 配置')
    throw error
  })
  try {
    if (!lstatSync(control.socketPath, { throwIfNoEntry: false })?.isSocket()) {
      throw new Error('业务网关证书控制入口未就绪，请核对平台运行状态')
    }
    return await new Promise<string>((resolve, reject) => {
      const prepare = method === 'POST'
      const timeout = AbortSignal.timeout(prepare ? gatewayTlsTimeoutMs : 6500)
      const req = request({ socketPath: control.socketPath, path: prepare ? gatewayTlsPreparePath : gatewayTlsStatusPath, method, agent: false,
        signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
        headers: { [gatewayTlsSettingsHeader]: gatewayTlsSettingsId(settings), 'content-length': '0' },
      }, res => {
        res.setEncoding('utf8')
        let body = ''
        res.on('data', (chunk: string) => {
          body += chunk
          if (body.length > 4096) req.destroy(new Error('业务网关证书准备回执过大'))
        })
        res.on('error', reject)
        res.on('end', () => {
          if (res.statusCode === (prepare ? 204 : 200)) return resolve(body)
          let message = prepare ? '业务网关未能准备 HTTPS 证书' : '业务网关未能报告 HTTPS 状态'
          try { if (typeof JSON.parse(body).error === 'string') message = JSON.parse(body).error } catch { }
          reject(new Error(message))
        })
      })
      req.on('error', (error: NodeJS.ErrnoException) => reject(
        ['ECONNREFUSED', 'ENOENT'].includes(error.code ?? '') ? new Error('业务网关证书控制入口不可用，请核对平台运行状态')
          : timeout.aborted ? new Error(prepare ? '等待业务网关签发或加载 HTTPS 证书超时' : '查询业务 HTTPS 状态超时') : error))
      req.end()
    })
  } finally { await control.fd.close() }
}

/** 签发和动态加载始终由在运行的网关完成。 */
export async function prepareGatewayHttps(assetRoot: string, value: Parameters<typeof gatewayHttps>[0], signal?: AbortSignal) {
  const settings = gatewayHttps(value)
  if (!settings) throw new Error('业务网关未配置固定 IP 和 HTTPS 签发方式')
  await controlRequest(assetRoot, settings, 'POST', signal)
}

export async function gatewayHttpsStatus(assetRoot: string, value: Parameters<typeof gatewayHttps>[0], signal?: AbortSignal) {
  const settings = gatewayHttps(value)
  if (!settings) return { state: 'unconfigured' as const }
  try {
    return JSON.parse(await controlRequest(assetRoot, settings, 'GET', signal)) as GatewayTlsStatus
  } catch (error) {
    signal?.throwIfAborted()
    return { state: 'unavailable' as const, error: (error as Error).message }
  }
}
