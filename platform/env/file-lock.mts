import { spawnSync } from 'node:child_process'
import { closeSync, constants, mkdirSync, openSync } from 'node:fs'
import { join } from 'node:path'
import { workspaceLocalPath } from '../paths.mts'

export function openConfigLock(file: string, create = true): number {
  return openSync(file, constants.O_RDWR | constants.O_NOFOLLOW | (create ? constants.O_CREAT : 0), 0o600)
}

/** flock 使用继承的同一文件描述符；父进程关闭后由内核释放，不删除锁文件。 */
export function tryConfigLock(descriptor: number, shared = false): boolean {
  const result = spawnSync('flock', [shared ? '--shared' : '--exclusive', '--nonblock', '3'],
    { stdio: ['ignore', 'ignore', 'pipe', descriptor] })
  if (result.error) throw result.error
  if (result.status === 0) return true
  if (result.status === 1) return false
  throw new Error('配置文件锁失败')
}

type WorkspaceConfigFile = 'business-access.json' | 'external-instances.json'

export function openWorkspaceConfigLock(root: string, file: WorkspaceConfigFile): number {
  const directory = workspaceLocalPath(root, 'config-locks')
  mkdirSync(directory, { recursive: true, mode: 0o700 })
  return openConfigLock(join(directory, file + '.lock'))
}

export function withWorkspaceConfigLockSync<T>(root: string, file: WorkspaceConfigFile, busy: () => never, write: () => T): T {
  const descriptor = openWorkspaceConfigLock(root, file)
  try {
    if (!tryConfigLock(descriptor)) return busy()
    return write()
  } finally { closeSync(descriptor) }
}
