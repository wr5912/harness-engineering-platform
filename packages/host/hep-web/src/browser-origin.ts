import type { ConnectionTrustRequest } from '@deepseek-ai/dsh-client-connection'

export function browserRequestHeader(req: ConnectionTrustRequest, name: string) {
  const value = req.headers instanceof Headers ? req.headers.get(name) : req.headers[name]
  return typeof value === 'string' ? value : undefined
}

export function browserAuthority(protocol: string, req: ConnectionTrustRequest, publicUrl?: string) {
  const host = browserRequestHeader(req, 'host')?.toLowerCase()
  const entry = publicUrl && new URL(publicUrl)
  // 显式部署入口只用于同一 Host。代理来源由原生连接入口校验。
  return entry && entry.host === host ? entry.origin : `${protocol}//${host}`
}

export function sameBrowserOrigin(req: ConnectionTrustRequest, authority: string) {
  return browserRequestHeader(req, 'origin')?.toLowerCase() === authority
}
