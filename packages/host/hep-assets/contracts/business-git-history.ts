import { spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { type BusinessIdentity } from './business-identity.ts'

const sha = /^[a-f0-9]{40}$/
export const businessAssetHistoryRef = (commit: string, identity: BusinessIdentity) =>
  `refs/hep/asset/${commit}/${identity.id}/${identity.variantId ?? 'base'}`
export const businessAncestorRef = (commit: string, ancestor: string) => `refs/hep/ancestors/${commit}/${ancestor}`

function readGit(repository: string, ...args: string[]) {
  const result = spawnSync('git', ['--no-replace-objects', '-C', repository, ...args], { encoding: 'utf8', timeout: 8000 })
  return result.status === 0 ? result.stdout.trim() : undefined
}

/** 安装介质记录被浅边界截断的资产最后修改提交。后续本地修改仍由 Git 历史计算。 */
export function readBusinessAssetHistory(repository: string, identity: BusinessIdentity, commit: string | null) {
  if (!commit || !sha.test(commit) || !existsSync(join(repository, '.git', 'shallow'))) return commit
  return readGit(repository, 'rev-parse', '--verify', businessAssetHistoryRef(commit, identity)) ?? commit
}

/** 固定版本对的关系由完整来源仓计算并随介质保存。 */
export function isBusinessAncestor(repository: string, before: string, after: string) {
  if (readGit(repository, 'merge-base', '--is-ancestor', before, after) !== undefined) return true
  const previous = readGit(repository, 'rev-parse', '--verify', before + '^{commit}')
  const current = readGit(repository, 'rev-parse', '--verify', after + '^{commit}')
  if (!previous || !current || !sha.test(previous) || !sha.test(current)) return false
  return readGit(repository, 'rev-parse', '--verify', businessAncestorRef(current, previous)) === previous
}
