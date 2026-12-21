import { closeSync, constants, lstatSync, openSync, realpathSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { tryConfigLock } from '../../host/hep-context/contracts/config-lock.ts'
import { contract, workspaceDirectoryLayout } from '../../host/hep-context/contracts/directory-layout.ts'
import { isHepLabRoot, workspaceLocalPath } from '../../host/hep-context/contracts/paths.ts'

export const workspaceLayoutJournal = '.hep/state/migrations/data-root-v3.json'

export function sourceWorkspaceRoot(prefix: string) {
  if (process.platform !== 'linux') return
  const root = dirname(prefix)
  if (prefix === join(root, contract.repositories.program) && isHepLabRoot(root)
    && lstatSync(join(root, '.git'), { throwIfNoEntry: false })
    && !lstatSync(workspaceLocalPath(prefix, 'installation.json'), { throwIfNoEntry: false })
    && !lstatSync(workspaceLocalPath(prefix, 'applied-platform.json'), { throwIfNoEntry: false })) return root
}

/** 控制仓 .hep 的 inode 在迁移前后保持不变，工作区命令与迁移共用此锁。 */
export function lockSourceWorkspaceLayout(root: string, operation: 'use' | 'inspect' | 'migrate') {
  const directory = join(root, '.hep')
  const fd = openSync(directory, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW)
  try {
    if (realpathSync(`/proc/self/fd/${fd}`) !== directory) throw new Error('控制仓 .hep 目录已变化')
    if (!tryConfigLock(fd, operation !== 'migrate')) throw new Error('源码工作区正在执行其他操作或迁移数据根，请稍后重试')
    if (operation === 'use' && lstatSync(join(root, workspaceLayoutJournal), { throwIfNoEntry: false })) {
      throw new Error('源码工作区数据根迁移待恢复，请先执行 dsh-deploy relocate --workspace --resume')
    }
    return () => closeSync(fd)
  } catch (error) {
    closeSync(fd)
    throw error
  }
}

export function checkSourceWorkspaceDataRoot(prefix: string, dataRoot: string) {
  const root = sourceWorkspaceRoot(prefix)
  if (!root) return
  const current = join(root, workspaceDirectoryLayout(root).repositories.data)
  const selected = resolve(dataRoot)
  if (selected !== current && [contract.repositories.data, contract.splitWorkspace.data].some(path => selected === join(root, path))) {
    throw new Error(`该数据根已不属于当前源码工作区：${selected}。请在新的 Shell 中重新加载工作区环境`)
  }
}
