import { lstat } from 'node:fs/promises'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { programRoot } from '../workspace.ts'

export type ArchivedEvaluationArtifacts = {
  paths: readonly string[]
  read(path: string, signal?: AbortSignal): Promise<Buffer | undefined>
}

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

/** 只按 PostgreSQL 当前登记读取已封存的原始字节，缺少登记时由调用方处理暂存。 */
export async function archivedEvaluationArtifacts(assetRoot: string, runId: string): Promise<ArchivedEvaluationArtifacts | undefined> {
  const owner = await evaluationRunOwner()
  if (!owner) throw new Error('评测 PostgreSQL 归档所有者不可用')
  const url = pathToFileURL(join(owner.program, 'platform/store/evaluation.mts')).href
  const api: typeof import('../../../store/evaluation.mts') = await import(url)
  const rows = await api.evaluationRunArtifacts(assetRoot, owner.database, runId)
  if (!rows.length) return
  const files = new Map(rows.map(file => [file.path, file]))
  return { paths: [...files.keys()], read: async (path, signal) => {
    const row = files.get(path)
    return row ? api.readEvaluationArtifact(assetRoot, row, undefined, signal) : undefined
  } }
}
