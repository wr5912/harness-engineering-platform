import { httpControlEndpoint, type ProviderConfig } from './contract.ts'

export function isFutureTimestamp(value: unknown): value is string {
  return typeof value === 'string' && Date.parse(value) > Date.now()
}

export function isNonemptyString(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0
}

export async function postProviderJson(config: ProviderConfig, body: unknown, signal: AbortSignal): Promise<any> {
  const url = new URL(httpControlEndpoint(config))
  if (!['http:', 'https:'].includes(url.protocol)) throw new Error('控制提供方必须使用 HTTP 或 HTTPS')
  const response = await fetch(url, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
    signal: AbortSignal.any([signal, AbortSignal.timeout(config.timeoutMs ?? 1500)]), redirect: 'error',
  })
  if (!response.ok) throw new Error('控制提供方不可用')
  return response.json()
}
