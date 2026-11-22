import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { workspaceLocalPath } from '../paths.mts'

export const sourceLockPath = 'runtime/adapters/dsh-container/source.lock.json'
export type DshLock = {
  schema_version: string
  repository: string
  commit: string
  tree: string
  cli_package: string
  cli_version: string
  package_manager: string
  pnpm_lock_sha256: string
  node_base: string
  local_image_tag: string
}

const json = <T,>(path: string): T => JSON.parse(readFileSync(path, 'utf8'))
const hash = (data: Buffer) => createHash('sha256').update(data).digest('hex')

export function readDshLock(root: string): DshLock {
  const lock = json<DshLock>(join(root, sourceLockPath))
  if (!/^[0-9a-f]{40}$/.test(lock.commit) || !/^[0-9a-f]{40}$/.test(lock.tree)
    || !/^[0-9a-f]{64}$/.test(lock.pnpm_lock_sha256) || typeof lock.cli_version !== 'string'
    || typeof lock.repository !== 'string' || typeof lock.package_manager !== 'string') throw Error('source.lock.json 缺少完整 DSH 来源身份')
  return lock
}

function checkSnapshot(root: string, lock: DshLock) {
  const manifest = json<{ version?: string; packageManager?: string }>(join(root, 'package.json'))
  if (manifest.version !== lock.cli_version || manifest.packageManager?.split('+')[0] !== lock.package_manager
    || hash(readFileSync(join(root, 'pnpm-lock.yaml'))) !== lock.pnpm_lock_sha256) {
    throw Error('DSH 声明目录的版本、包管理器或 pnpm 锁摘要不匹配')
  }
  if (existsSync(join(root, '.git'))) {
    const git = (ref: string) => spawnSync('git', ['-C', root, 'rev-parse', ref], { encoding: 'utf8', timeout: 5000 }).stdout?.trim()
    if (git('HEAD') !== lock.commit || git('HEAD^{tree}') !== lock.tree) throw Error('DSH 声明目录的 Git 提交或树不匹配')
  }
}

export function declarationsRoot(programRoot: string, lock: DshLock, explicit?: string): string {
  const arch = process.arch === 'arm64' ? 'arm64' : 'amd64'
  const supplied = explicit || process.env.HEP_DSH_DECLARATIONS_ROOT
  const candidates = supplied ? [resolve(supplied)] : [
    join(programRoot, 'runtime/dsh'),
    workspaceLocalPath(programRoot, 'deploy-platform-assets', arch, 'dsh'),
  ]
  const notes: string[] = []
  for (const root of candidates) {
    if (!existsSync(root)) continue
    try { checkSnapshot(root, lock); return root }
    catch (error) { notes.push(`${root} ${(error as Error).message}`) }
  }
  throw Error(`未找到与 ${lock.cli_version} / ${lock.commit.slice(0, 9)} 一致的 DSH 声明。请先准备锁定版离线 DSH 资产，或指定 HEP_DSH_DECLARATIONS_ROOT。 ${notes.join(' | ')}`)
}
