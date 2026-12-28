import { readFileSync } from 'node:fs'
import { join } from 'node:path'

export const dshSourceLockFile = 'packages/runtime/hep-business-runtime/adapter/source.lock.json'
export const dshSourceLockPath = (programRoot: string) => join(programRoot, dshSourceLockFile)

export type DshSourceLock = {
  schema_version: string
  repository: string
  commit: string
  tree: string
  tag?: string
  cli_package: string
  cli_version: string
  package_manager: string
  pnpm_lock_sha256: string
  node_base: string
  local_image_tag: string
}

export function readDshSourceLock(programRoot: string, { requireIdentity = false } = {}): DshSourceLock {
  const path = dshSourceLockPath(programRoot)
  const value = JSON.parse(readFileSync(path, 'utf8'))
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error(`DSH 来源锁必须是 JSON 对象：${path}`)
  }
  if (requireIdentity && (!/^[0-9a-f]{40}$/.test(value.commit) || !/^[0-9a-f]{40}$/.test(value.tree)
    || !/^[0-9a-f]{64}$/.test(value.pnpm_lock_sha256) || typeof value.cli_version !== 'string'
    || typeof value.repository !== 'string' || typeof value.package_manager !== 'string')) {
    throw Error('source.lock.json 缺少完整 DSH 来源身份')
  }
  return value as DshSourceLock
}
