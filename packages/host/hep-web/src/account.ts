import { createHash } from 'node:crypto'
import { statSync } from 'node:fs'
import { authenticatedPlatformRole, authenticatedUser } from '@harness-engineering-platform/hep-context/authenticated-peer'
import { workspaceLocalPath } from '@harness-engineering-platform/hep-context/paths'
import type { PlatformAccountRole } from '@harness-engineering-platform/hep-context/platform-accounts'
import { readPlatformAccountFile, type StoredPlatformAccount } from '@harness-engineering-platform/hep-context/platform-account-store'

const subjectPrefix = 'platform-account:'

export type LoginAccount = Omit<StoredPlatformAccount, 'role'> & {
  role: PlatformAccountRole | 'operator'; fingerprint: string; subject: string; primary: boolean; legacyHistory?: boolean
}

function accountFingerprint(username: string, credential: string | undefined, role: LoginAccount['role']) {
  return createHash('sha256').update(JSON.stringify(role === 'admin' ? [username, credential] : [username, credential, role])).digest('hex')
}

function accountIdentity(account: Omit<LoginAccount, 'fingerprint' | 'subject'>): LoginAccount {
  const { username, role, verifier, legacyPassword } = account
  return { ...account, fingerprint: accountFingerprint(username, verifier ?? legacyPassword, role),
    subject: role === 'operator' ? 'platform-service:local-operator' : subjectPrefix + username }
}

function loadLoginAccounts(assetRoot: string) {
  const { legacy, managed } = readPlatformAccountFile(assetRoot)
  if (!managed) return legacy.map(({ username, password, role = 'admin' }, index) => accountIdentity({
    username, role, legacyPassword: password, primary: index === 0, legacyHistory: index === 0,
  }))
  return [...managed.accounts.map(account => {
    const primary = account.username === managed.primaryAdministrator
    return accountIdentity({ ...account, primary, legacyHistory: primary && managed.legacyHistory === true })
  }),
    accountIdentity({ username: managed.username, role: 'operator', primary: false, legacyPassword: managed.password })]
    .sort((a, b) => Number(b.primary) - Number(a.primary))
}

export function loginDirectory(assetRoot: string) {
  const file = workspaceLocalPath(assetRoot, 'credentials', 'admin.json')
  let previous: { revision: string; accounts: Map<string, LoginAccount> } | undefined
  return {
    file,
    accounts() {
      try {
        const { ino, mtimeNs, ctimeNs } = statSync(file, { bigint: true })
        const revision = `${ino}:${mtimeNs}:${ctimeNs}`
        if (previous?.revision !== revision) {
          previous = { revision, accounts: new Map(loadLoginAccounts(assetRoot).map(account => [account.username, account])) }
        }
        return previous.accounts
      } catch {
        throw new Error('无法读取平台账号配置，请检查数据工作区 .hep/state/credentials/admin.json。')
      }
    },
  }
}

export function currentAccount(peer: Parameters<typeof authenticatedUser>[0]) {
  const subject = authenticatedUser(peer)
  const username = subject?.startsWith(subjectPrefix) ? subject.slice(subjectPrefix.length) : undefined
  const role = authenticatedPlatformRole(peer)
  return username && role ? { username, role } : undefined
}
