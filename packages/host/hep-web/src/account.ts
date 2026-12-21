import { readFileSync } from 'node:fs'
import { authenticatedPlatformRole, authenticatedUser } from '@harness-engineering-platform/hep-context/authenticated-peer'
import { workspaceLocalPath } from '@harness-engineering-platform/hep-context/paths'
import { parsePlatformAdministrators } from '@harness-engineering-platform/hep-context/platform-accounts'

const subjectPrefix = 'platform-account:'

export function administratorsAt(assetRoot: string) {
  try {
    return parsePlatformAdministrators(JSON.parse(readFileSync(workspaceLocalPath(assetRoot, 'credentials', 'admin.json'), 'utf8')))
  } catch {
    throw new Error('无法读取平台账号配置，请检查数据工作区 .hep/state/credentials/admin.json。')
  }
}

export function administratorSubject(username: string) {
  return subjectPrefix + username
}

export function currentAccount(peer: Parameters<typeof authenticatedUser>[0]) {
  const subject = authenticatedUser(peer)
  const username = subject?.startsWith(subjectPrefix) ? subject.slice(subjectPrefix.length) : undefined
  return username ? { username, role: authenticatedPlatformRole(peer) ?? 'admin' } : undefined
}
