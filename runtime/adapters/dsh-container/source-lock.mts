import { readFileSync } from 'node:fs'
import { join } from 'node:path'

export const dshSourceLockPath = (programRoot: string) => join(programRoot, 'runtime/adapters/dsh-container/source.lock.json')

export function readDshSourceLock(programRoot: string) {
  const path = dshSourceLockPath(programRoot)
  const value = JSON.parse(readFileSync(path, 'utf8'))
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error(`DSH 来源锁必须是 JSON 对象：${path}`)
  }
  return value as {
    repository: string
    commit: string
    tree: string
    tag: string
    cli_version: string
    package_manager: string
    node_base: string
  }
}
