import { lstatSync, readdirSync, readlinkSync, readFileSync } from 'node:fs'
import { workspaceIdentity } from '@harness-engineering-platform/hep-context/workspace'
import { managedState, ownsPort } from '../packages/tooling/hep-deploy/platform-lifecycle.mts'
import { readUpdateActivity } from '../packages/tooling/hep-deploy/update-activity.mts'

export async function managerTasksIdle(dataRoot: string): Promise<number | false> {
  const state = managedState(dataRoot)
  if (!state || !ownsPort(state.pid, state.host, state.port)) throw new Error('无法核对运行中的管理平台')
  const busy = await readUpdateActivity({ programRoot: state.programRoot, dataRoot }, state, workspaceIdentity(dataRoot).id)
  return managedState(dataRoot)?.pid === state.pid && busy.length === 0 ? state.pid : false
}

export function pathsUnder(path: string, root: string): boolean {
  return path === root || path.startsWith(root + '/')
}

export function taskMounts(root: string): string[] {
  return readFileSync('/proc/self/mountinfo', 'utf8').trim().split('\n').map(line => {
    const path = line.split(' ')[4]
    if (!path?.startsWith('/')) throw new Error('无法解析文件系统挂载信息')
    return path.replace(/\\([0-7]{3})/g, (_, code) => String.fromCharCode(parseInt(code, 8)))
  }).filter(path => pathsUnder(path, root))
}

function whileProcessExists<T>(read: () => T): T | undefined {
  try { return read() }
  catch (error) {
    if (!['ENOENT', 'ESRCH'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error
  }
}

function belongsToPlatform(pid: number, platformPid: number): boolean {
  for (let parent = pid; parent > 0;) {
    if (parent === platformPid) return true
    const status = whileProcessExists(() => readFileSync(`/proc/${parent}/status`, 'utf8'))
    parent = Number(status?.match(/^PPid:\s+(\d+)/m)?.[1])
  }
  return false
}

function openPaths(proc: string): string[] {
  const fds = whileProcessExists(() => readdirSync(`${proc}/fd`)) ?? []
  return ['cwd', ...fds.map(fd => `fd/${fd}`)].map(name =>
    whileProcessExists(() => readlinkSync(`${proc}/${name}`))?.replace(/ \(deleted\)$/, '') ?? '')
}

/** 后台命令可能在管理会话结束后仍持有任务文件。 */
export function taskPathsInUse(root: string, platformPid: number): Set<string> {
  const uid = process.geteuid?.()
  if (uid === undefined) throw new Error('无法核对任务文件进程占用')
  const held = new Set<string>()
  for (const pid of readdirSync('/proc').filter(name => /^\d+$/.test(name))) {
    const proc = `/proc/${pid}`
    if (whileProcessExists(() => lstatSync(proc))?.uid !== uid) continue
    try {
      for (const target of openPaths(proc).filter(target => pathsUnder(target, root))) held.add(target)
    } catch (error) {
      if (!['EACCES', 'EPERM'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error
      // 同 UID 的其他服务（如 ssh-agent）可关闭 /proc 访问。平台子树则须能核对。
      if (belongsToPlatform(Number(pid), platformPid)) throw error
    }
  }
  return held
}
