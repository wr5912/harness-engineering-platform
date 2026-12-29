import { closeSync, fstatSync } from 'node:fs'
import { dirname } from 'node:path'
import { workspaceLocalPath } from '../../host/hep-context/contracts/paths.ts'
import { ensurePublicationParent } from '../../host/hep-context/contracts/migration-file.ts'
import { openConfigLock, tryConfigLock } from '../../host/hep-context/contracts/config-lock.ts'
import { assertNoPendingPlatformSwitch } from './platform-update-receipt.mts'

/** 进程退出和系统重启由内核释放锁，所有更新入口使用同一个实体文件。 */
export function acquireUpdateLock(programRoot: string, transactionId?: string) {
  const lock = workspaceLocalPath(programRoot, 'platform-updates', 'update.lock')
  ensurePublicationParent(lock, programRoot, 0o700)
  let fd: number
  try { fd = openConfigLock(lock) }
  catch (error) {
    if (['ELOOP', 'EISDIR'].includes((error as NodeJS.ErrnoException).code ?? '')) throw new Error('平台更新锁归属不明')
    throw error
  }
  try {
    const entry = fstatSync(fd)
    if (!entry.isFile() || entry.nlink !== 1 || entry.uid !== process.getuid?.()) throw new Error('平台更新锁归属不明')
    if (!tryConfigLock(fd)) throw new Error('另一个平台更新仍在执行，请稍后重试')
    assertNoPendingPlatformSwitch(programRoot, transactionId)
    return { directory: dirname(lock), release: () => closeSync(fd) }
  } catch (error) {
    closeSync(fd)
    throw error
  }
}
