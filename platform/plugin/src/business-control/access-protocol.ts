import { isIP } from 'node:net'

export type BusinessAccessProtocol = 'http' | 'https-only'
export interface GatewayHttpsConfig {
  ip: string
  listenPort?: number
  publicPort?: number
  issuer: { kind: 'internal' }
}

export function isBusinessAccessProtocol(value: unknown): value is BusinessAccessProtocol {
  return value === 'http' || value === 'https-only'
}

export function gatewayHttps(value: unknown, httpPort?: number) {
  if (value === undefined) return undefined
  const input = value as Partial<GatewayHttpsConfig> | null
  if (!input || typeof input.ip !== 'string' || !isIP(input.ip) || input.ip.includes('%') || input.issuer?.kind !== 'internal') {
    throw new Error('业务 HTTPS 需要固定 IP 和内部 CA 签发配置')
  }
  const ip = isIP(input.ip) === 6 ? new URL('http://[' + input.ip + ']').hostname.slice(1, -1) : input.ip
  const listenPort = input.listenPort === undefined ? 443 : input.listenPort
  const publicPort = input.publicPort === undefined ? listenPort : input.publicPort
  if (![listenPort, publicPort].every(port => Number.isSafeInteger(port) && port >= 1 && port <= 65535)
    || listenPort === httpPort || publicPort === httpPort) throw new Error('业务 HTTPS 需要与 HTTP 不同的有效端口')
  return { ip, listenPort, publicPort, issuer: { kind: 'internal' as const } }
}

export type GatewayHttpsSettings = NonNullable<ReturnType<typeof gatewayHttps>>

export function gatewayHttpsOrigin(settings: GatewayHttpsSettings): URL {
  const host = isIP(settings.ip) === 6 ? '[' + settings.ip + ']' : settings.ip
  return new URL('https://' + host + ':' + settings.publicPort)
}

export function businessInstancePath(agentId: string, instanceId: string): string {
  return '/agents/' + agentId + '/instances/' + instanceId + '/'
}

export function businessInstanceUrl(gateway: { publicOrigin: string; port?: number; https?: GatewayHttpsConfig },
  instance: { agentId: string; instanceId: string; accessProtocol?: BusinessAccessProtocol }): string {
  if (instance.accessProtocol !== undefined && !isBusinessAccessProtocol(instance.accessProtocol)) throw new Error('业务实例访问协议无效')
  const settings = instance.accessProtocol === 'https-only' ? gatewayHttps(gateway.https, gateway.port) : undefined
  if (instance.accessProtocol === 'https-only' && !settings) throw new Error('业务网关尚未配置 HTTPS')
  const origin = settings ? gatewayHttpsOrigin(settings) : new URL(gateway.publicOrigin)
  if (!['http:', 'https:'].includes(origin.protocol) || origin.username || origin.password || origin.href !== origin.origin + '/') {
    throw new Error('业务网关公开来源必须是无路径和凭据的 HTTP(S) 地址')
  }
  return new URL(businessInstancePath(instance.agentId, instance.instanceId), origin).href
}
