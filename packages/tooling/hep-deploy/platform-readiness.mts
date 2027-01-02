import { closeSync, openSync, readSync, statSync } from 'node:fs'
import { setTimeout as delay } from 'node:timers/promises'
import { processBirth } from '../../host/hep-context/contracts/platform-entry.ts'
import type { PlatformServiceState } from './platform-service-state.mts'

export const foregroundReadyTimeoutMs = 10 * 60_000
export const platformStartPreflightTimeoutMs = 60_000
export const defaultReadyTimeoutMs = 60_000
export const readyTimeoutExitCode = 124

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

type HttpWait = {
  url: string
  timeout: number
  full: boolean
  ownsListener: () => boolean
  checkProcess: () => void | Promise<void>
  onProgress?: (elapsedSeconds: number) => void
}

export async function waitForPlatformHttp({ url, timeout, full, ownsListener, checkProcess, onProgress }: HttpWait) {
  const started = performance.now()
  const deadline = started + timeout
  let nextProgressAt = started + 5_000
  while (remainingReadyTime(deadline)) {
    await checkProcess()
    const phase = ownsListener() ? await httpPhase(url, remainingReadyTime(deadline)) : 'unavailable'
    if (phase === 'running' || !full && phase === 'initializing') {
      await checkProcess()
      return phase
    }
    if (onProgress && performance.now() >= nextProgressAt) {
      onProgress(Math.floor((performance.now() - started) / 1000))
      nextProgressAt += 5_000
    }
    await delay(remainingReadyTime(deadline, 100))
  }
  await checkProcess()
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

async function probeModules(endpoint: URL, timeoutMs: number) {
  const response = await fetch(endpoint, {
    redirect: 'manual', headers: { connection: 'close' }, signal: AbortSignal.timeout(timeoutMs),
  }).catch(() => undefined)
  if (response?.status !== 200) {
    await response?.body?.cancel().catch(() => {})
    return { status: response?.status, ready: false }
  }
  const body = await response.json().catch(() => undefined)
  return { status: 200, ready: body?.ready === true }
}

export async function waitForPlatformModules(url: string, checkProcess: () => void | false, timeoutMs = 30_000): Promise<void> {
  const endpoint = new URL('readyz', url)
  const deadline = performance.now() + timeoutMs
  let status: number | undefined
  let remaining: number
  while ((remaining = remainingReadyTime(deadline, 1500)) > 0) {
    if (checkProcess() !== false) {
      const probe = await probeModules(endpoint, remaining)
      status = probe.status ?? status
      if (probe.ready && checkProcess() !== false) return
    }
    await delay(remainingReadyTime(deadline, 100))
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

export class ReadyTimeoutError extends Error { code = 'ETIMEDOUT'; exitCode = readyTimeoutExitCode }

export async function existingHttpPhase(state: PlatformServiceState, timeoutMs: number | undefined, systemd: boolean,
  ownsListener: () => boolean): Promise<'running' | 'initializing'> {
  if (timeoutMs !== undefined) {
    const checkProcess = () => {
      if (processBirth(state.pid) !== state.birth) throw new Error(`平台启动失败：原受管进程已退出；日志：${state.log}`)
    }
    const phase = await waitForPlatformHttp({ url: state.url, timeout: timeoutMs, full: true, ownsListener, checkProcess })
    if (!phase) throw new ReadyTimeoutError(`平台 HTTP 就绪等待超过 ${timeoutMs} 毫秒；日志：${state.log}`)
    return phase
  }
  const listener = ownsListener()
  if (!listener && !systemd) throw new Error(`平台进程仍在启动但尚未监听；请检查日志 ${state.log}`)
  const phase = listener ? await httpPhase(state.url) : 'unavailable'
  if (phase !== 'unavailable') return phase
  const detail = systemd ? '平台进程仍在运行但 HTTP 未就绪' : '平台进程仍在监听，但 HTTP 未就绪'
  throw new Error(`${detail}：${state.url}；请检查日志 ${state.log}`)
}

export function printReady(state: PlatformServiceState, phase = state.phase) {
  console.log(`平台${phase === 'initializing' ? '等待初始化' : '已启动'}：${state.publicUrl ?? state.url}\nPID：${state.pid}\n日志：${state.log}`)
}

type StatusDetails = {
  status: string
  state?: PlatformServiceState
  runtimeNodeHeapMb?: number
  logSource?: string
  database?: { state: string }
  instanceSummary: string
}

export function formatPlatformStatus({ status, state, runtimeNodeHeapMb, logSource, database, instanceSummary }: StatusDetails) {
  const lines = [status + (state ? ' ' + (state.publicUrl ?? state.url) : '')]
  if (state) {
    const configuredHeap = state.nodeHeapMb === undefined ? '未知（旧启动记录）' : `${state.nodeHeapMb} MiB`
    const runtimeHeap = runtimeNodeHeapMb === undefined ? '未知（未读取到显式参数）' : `${runtimeNodeHeapMb} MiB`
    lines.push('PID：' + state.pid, '堆启动配置：' + configuredHeap, '运行进程堆参数：' + runtimeHeap, '日志：' + logSource)
  }
  if (database) lines.push('数据库：' + database.state + (database.state === 'schema_mismatch' ? '（运行 hep db migrate）' : ''))
  lines.push(instanceSummary)
  return lines.join('\n')
}

export function preflightSummary(output: string, dataRoot: string, programRoot: string): string {
  try {
    const value = JSON.parse(output) as Record<string, unknown>
    if (value.mode === 'initialization') return `启动预检通过：数据根尚未初始化，将进入浏览器引导（${dataRoot}）`
    const dsh = typeof value.dsh_version === 'string' ? `DSH ${value.dsh_version}` : '原生 DSH'
    const profile = typeof value.profile === 'string' ? `Profile ${value.profile}` : 'Profile 待读取'
    const home = typeof value.home === 'string' ? `HOME ${value.home}` : `数据根 ${dataRoot}`
    const repository = typeof value.repository === 'string' ? `程序根 ${value.repository}` : `程序根 ${programRoot}`
    const assets = typeof value.asset_root === 'string' ? `数据根 ${value.asset_root}` : `数据根 ${dataRoot}`
    return `启动预检通过：${repository}；${assets}；Node.js ${process.versions.node}；${dsh}；${profile}；${home}`
  } catch {
    return `启动预检通过：程序根 ${programRoot}；数据根 ${dataRoot}；Node.js ${process.versions.node}`
  }
}
export async function waitForDirectHttp(state: PlatformServiceState, explicitTimeout: number | undefined, foreground: boolean,
  ownsListener: () => boolean, checkProcess: () => Promise<void>, logOffset: number, defaultTimeout: number) {
  const timeout = explicitTimeout ?? (foreground ? foregroundReadyTimeoutMs : defaultTimeout)
  console.log(`平台启动中：${state.publicUrl ?? state.url}\nPID：${state.pid}\n日志：${state.log}`)
  const phase = await waitForPlatformHttp({
    url: state.url, timeout, full: explicitTimeout !== undefined, ownsListener,
    checkProcess, onProgress: foreground ? undefined : elapsed => console.log(`平台仍在启动（已等待 ${elapsed} 秒）；日志：${state.log}`),
  })
  if (phase) return phase
  const detail = startupDiagnostic(state.log, logOffset)
  const duration = explicitTimeout === undefined ? (foreground ? '10 分钟' : '60 秒') : `${explicitTimeout} 毫秒`
  const message = `平台启动等待超过 ${duration}${detail ? `；最近诊断：\n${detail}` : ''}\n日志：${state.log}`
  throw explicitTimeout === undefined ? new Error(message) : new ReadyTimeoutError(message)
}
