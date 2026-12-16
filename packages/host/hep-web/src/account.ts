import { readFileSync } from 'node:fs'
import { workspaceLocalPath } from '@harness-engineering-platform/hep-context/paths'

export function accountAt(assetRoot: string): { username: string; password: string } {
  try {
    const account = JSON.parse(readFileSync(workspaceLocalPath(assetRoot, 'credentials', 'admin.json'), 'utf8'))
    if (typeof account.username !== 'string' || !account.username.trim() || account.username.length > 256
      || typeof account.password !== 'string' || !account.password || account.password.length > 1024) throw new Error()
    return account
  } catch {
    throw new Error('无法读取平台账号配置，请检查数据工作区 .hep/state/credentials/admin.json。')
  }
}

export function currentAccount(assetRoot: string) {
  return { username: accountAt(assetRoot).username }
}
