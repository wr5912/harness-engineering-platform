import { closeSync, openSync, readSync, statSync } from 'node:fs'

export function remainingReadyTime(deadline: number, max = 1000): number {
  return Math.max(0, Math.min(max, Math.ceil(deadline - performance.now())))
}

export async function httpPhase(url: string, timeoutMs = 1000): Promise<'running' | 'initializing' | 'unavailable'> {
  if (!timeoutMs) return 'unavailable'
  try {
    const response = await fetch(url, { redirect: 'manual', signal: AbortSignal.timeout(timeoutMs) })
    void response.body?.cancel().catch(() => {})
    return [200, 302, 303].includes(response.status)
      ? (response.headers.get('x-harness-bootstrap') ? 'initializing' : 'running') : 'unavailable'
  } catch { return 'unavailable' }
}

export async function platformHealthEndpointsMissing(url: string): Promise<boolean> {
  const missing = await Promise.all(['healthz', 'readyz'].map(async path => {
    const response = await fetch(new URL(path, url), {
      method: 'HEAD', redirect: 'manual', headers: { connection: 'close' }, signal: AbortSignal.timeout(1500),
    }).catch(() => undefined)
    return response?.status === 404
  }))
  return missing.every(Boolean)
}

export async function waitForPlatformModules(url: string, checkProcess: () => void, timeoutMs = 30_000): Promise<void> {
  const endpoint = new URL('readyz', url)
  const deadline = performance.now() + timeoutMs
  const remaining = (max: number) => Math.max(0, Math.min(max, Math.ceil(deadline - performance.now())))
  let status: number | undefined
  let requestTimeout
  while ((requestTimeout = remaining(1500)) > 0) {
    checkProcess()
    const response = await fetch(endpoint, {
      redirect: 'manual', headers: { connection: 'close' }, signal: AbortSignal.timeout(requestTimeout),
    }).catch(() => undefined)
    if (response) status = response.status
    if (response?.status === 200) {
      const body = await response.json().catch(() => undefined)
      if (body?.ready === true) {
        checkProcess()
        return
      }
    } else await response?.body?.cancel().catch(() => {})
    await new Promise(resolve => setTimeout(resolve, remaining(100)))
  }
  throw new Error(`平台模块未就绪${status ? `（HTTP ${status}）` : ''}`)
}

export function stripLauncherPrefix(value: string): string {
  return value.replace(/^dsh-platform:\s*/gm, '')
}

function redactDiagnostic(value: string): string {
  return value
    .replace(/((?:password|token|secret|api[-_ ]?key)\s*[:=]\s*)("[^"]*"|'[^']*'|[^,\s]+)/gi, '$1[REDACTED]')
    .replace(/(authorization\s*:\s*bearer\s+|\bbearer\s+)[^\s,]+/gi, '$1[REDACTED]')
    .replace(/([?&](?:token|secret|password|api[-_]?key)=)[^&\s]+/gi, '$1[REDACTED]')
    .replace(/\bsk-[A-Za-z0-9_-]+\b/g, '[REDACTED]')
}
export function startupDiagnostic(log: string, offset = 0): string {
  let descriptor: number | undefined
  try {
    const size = statSync(log).size
    const lower = Math.max(0, Math.min(offset, size))
    const start = Math.max(lower, size - 64 * 1024)
    const buffer = Buffer.alloc(size - start)
    descriptor = openSync(log, 'r')
    readSync(descriptor, buffer, 0, buffer.length, start)
    const lines = buffer.toString('utf8').split(/\r?\n/).filter(Boolean)
    const matches = lines.filter(line => /dsh-platform:|error|fail|failure|incompatible|invalid|cannot|无法|失败|不兼容|错误|异常/i.test(line))
    return matches.slice(-3).map(line => redactDiagnostic(stripLauncherPrefix(line))).join('\n')
  } catch {
    return ''
  } finally {
    if (descriptor !== undefined) closeSync(descriptor)
  }
}
