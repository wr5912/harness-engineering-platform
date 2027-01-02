import { isIP } from 'node:net'
import type { BusinessAccessProtocol, BusinessGatewayConfig, BusinessGatewayHttps, BusinessGatewayInstance } from './contract.ts'

export const defaultIpAcmeDirectory = 'https://acme-v02.api.letsencrypt.org/directory'

export function validAccessProtocol(value: unknown): value is BusinessAccessProtocol {
  return value === 'http' || value === 'https-only'
}

/** 旧登记缺少协议时按 HTTP 读取，创建后的两份记录和启动请求必须一致。 */
export function instanceAccessProtocol(route?: { accessProtocol?: unknown }, recorded?: { access_protocol?: unknown },
  requested?: unknown): BusinessAccessProtocol {
  const registered = route && (route.accessProtocol === undefined ? 'http' : route.accessProtocol)
  const saved = recorded && (recorded.access_protocol === undefined ? 'http' : recorded.access_protocol)
  const protocol = registered ?? saved ?? requested ?? 'http'
  if (!validAccessProtocol(protocol) || [registered, saved, requested].some(value => value !== undefined && !validAccessProtocol(value))) {
    throw new Error('业务实例登记的访问协议无效')
  }
  if (registered && saved && registered !== saved) throw new Error('实例与网关登记的访问协议不一致')
  if (requested !== undefined && protocol !== requested) throw new Error('既有业务实例不能切换访问协议')
  return protocol
}

export function normalizedIp(value: string): string {
  if (isIP(value) === 4) return value
  if (isIP(value) !== 6) throw new Error('业务 HTTPS 需要配置浏览器实际访问的固定 IP')
  return new URL('http://[' + value + ']').hostname.slice(1, -1)
}

export function gatewayHttps(value: BusinessGatewayHttps | undefined) {
  if (value === undefined) return undefined
  if (!value || typeof value.ip !== 'string' || !isIP(value.ip) || value.ip.includes('%')) {
    throw new Error('业务 HTTPS 需要配置浏览器实际访问的固定 IP')
  }
  const ip = normalizedIp(value.ip)
  if (ip === '0.0.0.0' || ip === '::') throw new Error('业务 HTTPS 固定 IP 不能使用通配监听地址')
  const listenPort = value.listenPort ?? 443, publicPort = value.publicPort ?? listenPort
  if (![listenPort, publicPort].every(port => Number.isSafeInteger(port) && port >= 1 && port <= 65535)) {
    throw new Error('业务 HTTPS 的监听端口和公开端口须在 1 至 65535 之间')
  }
  const issuer = value.issuer
  if (!issuer || !['internal', 'acme'].includes(issuer.kind)) throw new Error('业务 HTTPS 需要选择内部 CA 或 ACME 签发')
  if (issuer.kind === 'acme') {
    if (typeof issuer.email !== 'string' || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/u.test(issuer.email)) {
      throw new Error('业务 HTTPS 的 ACME 签发需要有效的联系人邮箱')
    }
    const directory = new URL(issuer.directoryUrl ?? defaultIpAcmeDirectory)
    if (directory.protocol !== 'https:' || directory.username || directory.password || directory.hash) {
      throw new Error('业务 HTTPS 的 ACME 目录必须使用不含凭据的 HTTPS 地址')
    }
    return { ip, listenPort, publicPort, issuer: { kind: 'acme' as const, email: issuer.email, directoryUrl: directory.href } }
  }
  return { ip, listenPort, publicPort, issuer: { kind: 'internal' as const } }
}

export function gatewayHttpsOrigin(settings: NonNullable<ReturnType<typeof gatewayHttps>>): URL {
  const host = isIP(settings.ip) === 6 ? '[' + settings.ip + ']' : settings.ip
  return new URL('https://' + host + ':' + settings.publicPort)
}

export function gatewayInstanceAccessUrl(gateway: Pick<BusinessGatewayConfig, 'publicOrigin' | 'https'>,
  instance: Pick<BusinessGatewayInstance, 'agentId' | 'instanceId' | 'accessProtocol'>): string {
  const secure = instanceAccessProtocol(instance) === 'https-only'
  const settings = secure ? gatewayHttps(gateway.https) : undefined
  if (secure && !settings) throw new Error('业务网关未配置固定 IP 和 HTTPS 签发方式')
  const origin = settings ? gatewayHttpsOrigin(settings) : new URL(gateway.publicOrigin)
  if (!['http:', 'https:'].includes(origin.protocol) || origin.username || origin.password || origin.href !== origin.origin + '/') {
    throw new Error('业务网关公开来源无效')
  }
  return new URL(`/agents/${instance.agentId}/instances/${instance.instanceId}/`, origin).href
}
