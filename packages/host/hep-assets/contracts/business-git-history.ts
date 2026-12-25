import { spawnSync } from 'node:child_process'
import { existsSync, lstatSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { businessIdentityPath, BUSINESS_AGENT_ID, BUSINESS_VARIANT_ID, type BusinessIdentity } from './business-identity.ts'
import { atomicWrite } from './asset-files.ts'

const sha = /^[a-f0-9]{40}$/
export const businessAssetHistoryRef = (commit: string, identity: BusinessIdentity) =>
  `refs/hep/asset/${commit}/${identity.id}/${identity.variantId ?? 'base'}`
export const businessAncestorRef = (commit: string, ancestor: string) => `refs/hep/ancestors/${commit}/${ancestor}`
export type BusinessAssetHistory = { schemaVersion: 1; entries: Array<{ id: string; variantId?: string; commit: string }> }

export function validateBusinessAssetHistory(value: unknown): BusinessAssetHistory {
  const data = value as BusinessAssetHistory
  if (data?.schemaVersion !== 1 || !Array.isArray(data.entries)) throw Error('业务资产历史元数据格式无效')
  const seen = new Set<string>()
  for (const e of data.entries) {
    if (typeof e?.id !== 'string' || !BUSINESS_AGENT_ID.test(e.id) || typeof e.commit !== 'string' || !sha.test(e.commit)
      || e.variantId !== undefined && (typeof e.variantId !== 'string' || !BUSINESS_VARIANT_ID.test(e.variantId))) {
      throw Error('业务资产历史元数据身份无效')
    }
    const path = businessIdentityPath(e)
    if (seen.has(path)) throw Error(`重复的业务资产历史：${path}`)
    seen.add(path)
  }
  return data
}

function readGit(repository: string, ...args: string[]) {
  const result = spawnSync('git', ['--no-replace-objects', '-C', repository, ...args], { encoding: 'utf8', timeout: 8000 })
  return result.status === 0 ? result.stdout.trim() : undefined
}

function historyFile(repository: string, snapshot: string) {
  if (!sha.test(snapshot)) throw Error('业务资产历史须绑定完整 Git 提交')
  const gitDir = readGit(repository, 'rev-parse', '--absolute-git-dir')
  if (!gitDir) throw Error('无法定位业务仓 Git 目录')
  return join(gitDir, `hep-asset-history-${snapshot}.json`)
}

export function installBusinessAssetHistory(repository: string, snapshot: string, history: BusinessAssetHistory) {
  for (const entry of validateBusinessAssetHistory(history).entries) {
    if (readGit(repository, 'cat-file', '-t', `${snapshot}:${businessIdentityPath(entry)}/harness.yaml`) !== 'blob') {
      throw Error('业务资产历史引用了快照中不存在的 Harness')
    }
  }
  const file = historyFile(repository, snapshot)
  atomicWrite(dirname(file), file, JSON.stringify(history) + '\n', 0o600)
}

/** 浅快照用元数据记录资产修改提交，早期介质可按原引用读取。 */
export function readBusinessAssetHistory(repository: string, identity: BusinessIdentity, commit: string | null) {
  if (!commit || !sha.test(commit)) return commit
  const gitDir = readGit(repository, 'rev-parse', '--absolute-git-dir')
  if (!gitDir || !existsSync(join(gitDir, 'shallow'))) return commit
  const file = historyFile(repository, commit)
  const info = lstatSync(file, { throwIfNoEntry: false })
  if (info) {
    if (!info.isFile() || info.size > 1024 * 1024) throw Error('业务资产历史元数据须为普通文件')
    const { entries } = validateBusinessAssetHistory(JSON.parse(readFileSync(file, 'utf8')))
    return entries.find(entry => entry.id === identity.id && entry.variantId === identity.variantId)?.commit ?? commit
  }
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
