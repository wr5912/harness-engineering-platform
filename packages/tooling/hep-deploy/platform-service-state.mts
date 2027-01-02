import { existsSync, readFileSync, readdirSync, readlinkSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { processBirth } from '../../host/hep-context/contracts/platform-entry.ts'
import { defaultProgramRoot, workspaceLocalPath } from '../../host/hep-context/contracts/paths.ts'
import { remainingReadyTime, waitForPlatformModules } from './platform-readiness.mts'

export type PlatformServiceState = { pid: number; birth: string; programRoot: string; dataRoot: string; url: string; publicUrl?: string; publicUrlExplicit?: boolean; host: string; port: number; log: string; phase: string; detached: boolean; nodeHeapMb?: number; bootstrapTarget?: string; startRequestId?: string }

export function managedState(dataRoot: string, expectedProgram = defaultProgramRoot()): PlatformServiceState | undefined {
  const path = workspaceLocalPath(dataRoot, 'platform-service', 'state.json')
  if (!existsSync(path)) return undefined
  const state = JSON.parse(readFileSync(path, 'utf8')) as PlatformServiceState
  if (state.pid === 0 && state.phase === 'stopped') return undefined
  if (!Number.isInteger(state.pid) || state.pid <= 1 || !state.birth) throw new Error('平台进程记录无效；请检查 state.json')
  if (processBirth(state.pid) !== state.birth) return undefined
  if (state.dataRoot !== resolve(dataRoot) || state.programRoot !== resolve(expectedProgram)) {
    throw new Error('该数据根绑定了另一程序目录；请使用原启动入口停止后再切换')
  }
  return state
}

function listeningSockets(host: string, port: number): Set<string> {
  const address = host.split('.').reverse().map(n => Number(n).toString(16).padStart(2, '0')).join('').toUpperCase()
  const endpoint = `${address}:${port.toString(16).padStart(4, '0').toUpperCase()}`
  return new Set(readFileSync('/proc/net/tcp', 'utf8').trim().split('\n').slice(1).map(line => line.trim().split(/\s+/))
    .filter(row => row[1] === endpoint && row[3] === '0A').map(row => `socket:[${row[9]}]`))
}

function processListenerSockets(pid: number, sockets: ReadonlySet<string>): string[] {
  const directory = `/proc/${pid}/fd`
  return readdirSync(directory).flatMap(fd => {
    try {
      const link = readlinkSync(join(directory, fd))
      return sockets.has(link) ? [link] : []
    } catch { return [] }
  })
}

type ListenerProcess = { pid: number; birth: string }

/** 在原进程树仍可核对时记录实际持有的 IPv4 监听。 */
function* listenerOwners(pid: number, birth: string, sockets: ReadonlySet<string>) {
  if (!sockets.size) return
  const pids = [pid]
  for (const current of pids) {
    const observedBirth = processBirth(current)
    if (!observedBirth || (current === pid && observedBirth !== birth)) continue
    try {
      const matches = processListenerSockets(current, sockets)
      if (processBirth(current) !== observedBirth) continue
      if (matches.length) yield { pid: current, birth: observedBirth, sockets: matches }
      const children = readFileSync(`/proc/${current}/task/${current}/children`, 'utf8').trim()
      if (children) pids.push(...children.split(' ').map(Number))
    } catch { /* 进程可能已退出，继续核对其余已发现的进程。 */ }
  }
}

/** 同一受管进程树中真正持有监听描述符的进程。 */
export function platformListeners(pid: number, host: string, port: number): ListenerProcess[] {
  try {
    const birth = processBirth(pid)
    if (!birth) return []
    return Array.from(listenerOwners(pid, birth, listeningSockets(host, port)), ({ pid, birth }) => ({ pid, birth }))
  } catch { return [] }
}

/** 初始化服务器也可能是受管进程的子进程。 */
export function ownsPort(pid: number, host: string, port: number): boolean {
  const birth = processBirth(pid)
  try {
    return Boolean(birth && !listenerOwners(pid, birth, listeningSockets(host, port)).next().done)
  } catch { /* 进程退出或尚未监听。 */ }
  return false
}

function signalPlatformStop({ pid, birth, detached }: PlatformServiceState, signal: 'SIGTERM' | 'SIGKILL') {
  if (processBirth(pid) !== birth) return
  try { process.kill(detached ? -pid : pid, signal) }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error }
}

export async function stopPlatformProcess(state: PlatformServiceState, signal: 'SIGTERM' | 'SIGKILL' = 'SIGTERM'): Promise<void> {
  const { pid, birth, host, port, log } = state
  const owned = new Set(Array.from(listenerOwners(pid, birth, listeningSockets(host, port))).flatMap(owner => owner.sockets))
  signalPlatformStop(state, signal)
  const deadline = performance.now() + 30_000
  for (;;) {
    const exited = processBirth(pid) !== birth
    // 进程退出后，按停机前确认的 socket 核对子进程是否释放监听。
    if (exited && (!owned.size || ![...listeningSockets(host, port)].some(socket => owned.has(socket)))) return
    const remaining = remainingReadyTime(deadline, 100)
    if (!remaining) {
      const pending = exited ? `平台 PID ${pid} 的监听 ${host}:${port} 未在 30 秒内释放` : `平台 PID ${pid} 未在 30 秒内退出`
      const detail = signal === 'SIGTERM' ? '，未强制终止' : ''
      throw new Error(`${pending}；请检查日志 ${log}${detail}`)
    }
    await delay(remaining)
  }
}

export function waitForPlatformModuleReadiness(state: PlatformServiceState, timeoutMs?: number, options?: { waitForListener: boolean }): Promise<void> {
  return waitForPlatformModules(state.url, () => {
    const current = managedState(state.dataRoot, state.programRoot)
    if (current?.pid !== state.pid || current.birth !== state.birth || current.url !== state.url) {
      throw new Error('核对模块就绪时受管平台进程已退出或地址已变化')
    }
    const listeners = listeningSockets(state.host, state.port)
    if (!listeners.size && options?.waitForListener) return false
    const owned = new Set(Array.from(listenerOwners(state.pid, state.birth, listeners)).flatMap(owner => owner.sockets))
    if (listeners.size && owned.size === listeners.size) return
    throw new Error('核对模块就绪时监听不属于当前平台进程')
  }, timeoutMs)
}
