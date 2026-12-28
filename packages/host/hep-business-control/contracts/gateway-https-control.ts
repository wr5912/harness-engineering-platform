import { constants, lstatSync } from 'node:fs'
import { open, realpath } from 'node:fs/promises'
import { request } from 'node:http'
import { join } from 'node:path'
import { createHash } from 'node:crypto'
import { workspaceLocalPath } from '../../hep-context/contracts/paths.ts'
import { gatewayHttps } from './gateway-https.ts'

export const gatewayTlsSocket = 'prepare.sock'
export const gatewayTlsPreparePath = '/prepare'
export const gatewayTlsSettingsHeader = 'x-hep-tls-settings'
export const gatewayTlsTimeoutMs = 185_000

export function gatewayTlsDirectory(assetRoot: string) {
  return workspaceLocalPath(assetRoot, 'gateway-tls')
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

/** 本机托管启动命令只等待入口完成准备。签发和动态加载始终由在运行的网关完成。 */
export async function prepareGatewayHttps(assetRoot: string, value: Parameters<typeof gatewayHttps>[0], signal?: AbortSignal) {
  const settings = gatewayHttps(value)
  if (!settings) throw new Error('业务网关未配置固定 IP 和 HTTPS 签发方式')
  const control = await openGatewayTlsControl(assetRoot).catch(error => {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') throw new Error('业务网关尚未启用证书控制入口，请重启平台并核对 HTTPS 配置')
    throw error
  })
  try {
    if (!lstatSync(control.socketPath, { throwIfNoEntry: false })?.isSocket()) {
      throw new Error('业务网关证书控制入口未就绪，请核对平台运行状态')
    }
    return await new Promise<void>((resolve, reject) => {
      const timeout = AbortSignal.timeout(gatewayTlsTimeoutMs)
      const req = request({ socketPath: control.socketPath, path: gatewayTlsPreparePath, method: 'POST', agent: false,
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
          if (res.statusCode === 204) return resolve()
          let message = '业务网关未能准备 HTTPS 证书'
          try { if (typeof JSON.parse(body).error === 'string') message = JSON.parse(body).error } catch { }
          reject(new Error(message))
        })
      })
      req.on('error', (error: NodeJS.ErrnoException) => reject(
        ['ECONNREFUSED', 'ENOENT'].includes(error.code ?? '') ? new Error('业务网关证书控制入口不可用，请核对平台运行状态')
          : timeout.aborted ? new Error('等待业务网关签发或加载 HTTPS 证书超时') : error))
      req.end()
    })
  } finally { await control.fd.close() }
}
