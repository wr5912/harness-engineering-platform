import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, realpathSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { workspaceLocalPath } from '@harness-engineering-platform/hep-context/paths'
import { withPostgresGcReceipt } from '@harness-engineering-platform/hep-persistence-postgres/gc-receipt'
import { databaseUrlFile } from '@harness-engineering-platform/hep-persistence-postgres/postgres-store'

type Audit = { programRoot: string; dataRoot: string; scope: string; apply: boolean; candidates: unknown[] }
type Result = { removedBytes: number; failed: unknown[] }

function localReceipt(dataRoot: string, id: string) {
  const directory = workspaceLocalPath(dataRoot, 'gc-runs')
  for (const path of [dirname(directory), directory]) {
    if (existsSync(path) && realpathSync(path) !== path) throw Error('GC 回执路径须为当前数据根下的实体目录')
  }
  mkdirSync(directory, { recursive: true, mode: 0o700 })
  return join(directory, id + '.jsonl')
}

/** 清理前持久化选择记录，后续补记实际结果。 */
export async function withGcAudit<T extends Result>(context: Audit, execute: () => Promise<T>) {
  const id = randomUUID()
  const file = databaseUrlFile(context.programRoot)
  if (file) return withPostgresGcReceipt(file, context, id, execute)
  const path = localReceipt(context.dataRoot, id)
  const record = (value: unknown, flag: 'a' | 'wx') => writeFileSync(path, JSON.stringify(value) + '\n', { mode: 0o600, flag })
  record({ id, at: new Date().toISOString(), scope: context.scope, dry_run: !context.apply, candidates: context.candidates }, 'wx')
  try {
    const result = await execute()
    record(result, 'a')
    return { ...result, audit: { kind: 'file', id, path } }
  } catch (error) {
    record({ status: 'failed' }, 'a')
    throw error
  }
}
