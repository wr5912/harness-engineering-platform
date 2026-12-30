import { spawnSync } from 'node:child_process'
import { closeSync, constants, existsSync, fstatSync, lstatSync, mkdirSync, openSync, readFileSync, rmdirSync, rmSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { processBirth } from '../../host/hep-context/contracts/platform-entry.ts'
import { writeWorkspaceFile } from '../../host/hep-context/contracts/paths.ts'
import { bundlePaths } from './bundle-layout.mts'
import { assertNoPendingPlatformSwitch } from './platform-update-receipt.mts'
import { workspaceDirectoryLayout } from '../../host/hep-context/contracts/directory-layout.ts'

export { installationOperationPath } from '../../host/hep-context/contracts/installed-workspace-identity.ts'

export function installationLockRoot(prefix: string, dataRoot: string) {
  const workspace = dirname(prefix)
  if (prefix !== join(workspace, bundlePaths.program)) return prefix
  return dataRoot === join(workspace, workspaceDirectoryLayout(workspace).repositories.data) ? workspace : prefix
}

function reclaimStaleLease(directory: string, owner: string, operation: string, resume: boolean | 'same-operation') {
  const blocked = () => new Error(`另有安装或升级操作：${directory}`)
  const prior = lstatSync(directory)
  if (!resume || !prior.isDirectory() || process.geteuid && prior.uid !== process.geteuid()) throw blocked()
  const entry = lstatSync(owner, { throwIfNoEntry: false })
  if (!entry) {
    // 持锁进程可能在发布身份前退出，空目录还没有对应的现场操作。
    rmdirSync(directory)
    return
  }
  if (!entry.isFile() || entry.nlink !== 1 || process.geteuid && entry.uid !== process.geteuid()) throw blocked()
  const recorded = JSON.parse(readFileSync(owner, 'utf8'))
  if (resume === 'same-operation' && recorded.operation !== operation) throw blocked()
  if (recorded.birth && processBirth(recorded.pid) === recorded.birth) throw new Error('原安装操作仍在执行')
  rmSync(directory, { recursive: true })
}

/** 锁文件放在可替换的安装根之外。所有维护入口使用同一把系统锁。 */
export function acquireInstallationLease(root: string, operation: string, resume: boolean | 'same-operation' = false) {
  const directory = root + '.update-lock'
  const owner = join(directory, 'installation-process.json')
  const guard = openSync(root + '.installation-guard', constants.O_CREAT | constants.O_APPEND | constants.O_WRONLY | constants.O_NOFOLLOW, 0o600)
  try {
    const info = fstatSync(guard)
    if (!info.isFile() || info.nlink !== 1 || process.geteuid && info.uid !== process.geteuid()) throw new Error(`安装锁归属无效：${root}`)
    const locked = spawnSync(existsSync('/usr/bin/flock') ? '/usr/bin/flock' : 'flock', ['-n', '3'], { stdio: ['ignore', 'ignore', 'pipe', guard] })
    if (locked.status !== 0) throw new Error(`无法锁定安装 ${root}：${locked.error?.message ?? '另一个操作正在运行'}`)
    try { mkdirSync(directory, { mode: 0o700 }) }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
      reclaimStaleLease(directory, owner, operation, resume)
      mkdirSync(directory, { mode: 0o700 })
    }
    try {
      writeWorkspaceFile(dirname(root), owner, JSON.stringify({ pid: process.pid, birth: processBirth(process.pid), operation }) + '\n', 0o600)
    } catch (error) {
      rmSync(directory, { recursive: true, force: true })
      throw error
    }
  } catch (error) {
    closeSync(guard)
    throw error
  }
  const release = () => {
    try { rmSync(directory, { recursive: true, force: true }) }
    finally { closeSync(guard) }
  }
  return { fd: guard, release }
}

export function acquireGuardedInstallationLease(root: string, operation: string, resume: boolean | 'same-operation' = false) {
  const lease = acquireInstallationLease(root, operation, resume)
  try {
    assertNoPendingPlatformSwitch(root)
    assertNoPendingPlatformSwitch(join(root, bundlePaths.program))
    return lease
  } catch (error) {
    lease.release()
    throw error
  }
}

export function acquireInstallationGuard(root: string, operation: string, resume = false) {
  return acquireGuardedInstallationLease(root, operation, resume).release
}
