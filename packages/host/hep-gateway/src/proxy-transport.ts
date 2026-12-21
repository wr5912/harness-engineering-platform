import { timingSafeEqual } from 'node:crypto'
import { constants, lstatSync, readFileSync, realpathSync } from 'node:fs'
import type { IncomingMessage } from 'node:http'
import { isIPv4 } from 'node:net'
import { join } from 'node:path'
import type { BusinessGatewayConfig } from '@harness-engineering-platform/hep-business-control/contract'
import { normalizedIp } from '@harness-engineering-platform/hep-business-control/gateway-https'

export const forwardedSecretHeader = 'x-hep-forwarded-secret'
const peerIp = (address: string) =>
  address.startsWith('::ffff:') && isIPv4(address.slice(7)) ? address.slice(7) : normalizedIp(address)

export function trustedProxyScheme(assetRoot: string, config?: BusinessGatewayConfig['trustedProxy']) {
  const addresses = new Set(config?.addresses.map(peerIp))
  const file = config ? join(assetRoot, config.secretFile) : undefined
  function readSecret() {
    if (!file) return undefined
    const info = lstatSync(file)
    if (realpathSync(file) !== file || !info.isFile() || info.uid !== process.getuid?.() || (info.mode & 0o077) !== 0 || info.size > 256) {
      throw new Error('业务网关代理凭据须为平台服务用户独占的普通文件')
    }
    const secret = readFileSync(file, { encoding: 'utf8', flag: constants.O_RDONLY | constants.O_NOFOLLOW }).trim()
    if (!/^[A-Za-z0-9_-]{43,128}$/u.test(secret)) throw new Error('业务网关代理凭据须为至少 43 字符的 Base64URL 随机值')
    return Buffer.from(secret)
  }
  const secret = readSecret()
  return (req: IncomingMessage): 'http' | 'https' | undefined => {
    const remote = req.socket.remoteAddress
    const proto = req.headers['x-forwarded-proto'], proof = req.headers[forwardedSecretHeader]
    if (secret && remote && addresses.has(peerIp(remote))
      && typeof proof === 'string' && Buffer.byteLength(proof) === secret.length
      && timingSafeEqual(Buffer.from(proof), secret) && (proto === 'http' || proto === 'https')) return proto
    return undefined
  }
}
