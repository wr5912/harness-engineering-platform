import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { workspaceLocalPath } from '../../host/hep-context/contracts/paths.ts'
import { ensurePublicationParent } from '../../host/hep-context/contracts/migration-file.ts'
import { processBirth } from '../../host/hep-context/contracts/platform-entry.ts'
import { programFile } from '../../host/hep-context/contracts/program-io.ts'
import { assertNoPendingPlatformSwitch } from './platform-update-receipt.mts'

function staleUpdateLock(parent: string) {
  try {
    const file = programFile(parent, 'update.lock/owner.json', '平台更新锁')
    if (!file) return false
    const { pid, birth } = JSON.parse(readFileSync(file, 'utf8'))
    return Number.isSafeInteger(pid) && pid > 0 && typeof birth === 'string' && /^\d+$/u.test(birth) && processBirth(pid) !== birth
  } catch { return false }
}

export function acquireUpdateLock(programRoot: string, transactionId?: string) {
  const lock = workspaceLocalPath(programRoot, 'platform-updates', 'update.lock')
  ensurePublicationParent(lock, programRoot, 0o700)
  try { mkdirSync(lock, { mode: 0o700 }) }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
    if (!staleUpdateLock(dirname(lock))) throw new Error('另一个平台更新仍在执行或更新锁归属不明，请稍后重试')
    rmSync(lock, { recursive: true })
    return
  }
  try {
    writeFileSync(join(lock, 'owner.json'), JSON.stringify({ pid: process.pid, birth: processBirth(process.pid) }), { mode: 0o600, flag: 'wx' })
    assertNoPendingPlatformSwitch(programRoot, transactionId)
    return lock
  } catch (error) {
    rmSync(lock, { recursive: true, force: true })
    throw error
  }
}
