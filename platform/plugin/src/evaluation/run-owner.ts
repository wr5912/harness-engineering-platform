import { lstat } from 'node:fs/promises'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { programRoot } from '../workspace.ts'

/** 查询已登记的评测存储及其暂存目录，供资产清单和评测模块共用。 */
export async function evaluationRunOwner() {
  const program = programRoot()
  const registration = join(program, 'platform/store/evaluation-registration.mts')
  try { await lstat(registration) }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return
    throw error
  }
  const url = pathToFileURL(registration).href
  const selected: typeof import('../../../store/evaluation-registration.mts') = await import(url)
  const database = selected.evaluationDatabase(program)
  if (database) return { database, staging: selected.evaluationStaging, program }
}
