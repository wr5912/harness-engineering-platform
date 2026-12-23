import { existsSync, readFileSync, readdirSync, readlinkSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { processBirth } from '../../host/hep-context/contracts/platform-entry.ts'
import { defaultProgramRoot, workspaceLocalPath } from '../../host/hep-context/contracts/paths.ts'
import { waitForPlatformModules } from './platform-readiness.mts'

export type PlatformServiceState = { pid: number; birth: string; programRoot: string; dataRoot: string; url: string; publicUrl?: string; publicUrlExplicit?: boolean; host: string; port: number; log: string; phase: string; detached: boolean; nodeHeapMb?: number; bootstrapTarget?: string }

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

/** 核对监听 socket 归属；初始化服务器是受管进程的子进程。 */
export function ownsPort(pid: number, host: string, port: number): boolean {
  try {
    const address = host.split('.').reverse().map(n => Number(n).toString(16).padStart(2, '0')).join('').toUpperCase()
    const sockets = new Set(readFileSync('/proc/net/tcp', 'utf8').trim().split('\n').slice(1).map(line => line.trim().split(/\s+/))
      .filter(row => row[1] === `${address}:${port.toString(16).padStart(4, '0').toUpperCase()}` && row[3] === '0A').map(row => `socket:[${row[9]}]`))
    const pids = [pid]
    for (let index = 0; index < pids.length; index++) {
      const current = pids[index]
      const directory = `/proc/${current}/fd`
      const listening = readdirSync(directory).some(fd => {
        try { return sockets.has(readlinkSync(join(directory, fd))) }
        catch { return false }
      })
      if (listening) return true
      const children = readFileSync(`/proc/${current}/task/${current}/children`, 'utf8').trim()
      if (children) pids.push(...children.split(' ').map(Number))
    }
  } catch { /* 进程退出或尚未监听。 */ }
  return false
}

export function waitForPlatformModuleReadiness(state: PlatformServiceState, timeoutMs?: number): Promise<void> {
  return waitForPlatformModules(state.url, () => {
    const current = managedState(state.dataRoot, state.programRoot)
    if (current?.pid !== state.pid || current.birth !== state.birth || current.url !== state.url
      || !ownsPort(state.pid, state.host, state.port)) throw new Error('核对模块就绪时受管平台进程或监听地址已变化')
  }, timeoutMs)
}
