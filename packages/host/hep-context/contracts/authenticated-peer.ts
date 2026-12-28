import type { PlatformAccountRole } from './platform-accounts.ts'

export type PlatformMemberPrincipal = { kind: 'hep-platform-member'; subject: string }
declare module '@deepseek-ai/dsh-typert-protocol' {
  interface PrincipalMap { 'hep-platform-member': PlatformMemberPrincipal }
}

type Lifetime = { signal: AbortSignal; principal?: { kind: string } }
type PeerFlag = boolean | (() => boolean)
export type BrowserGrant = { name: string; value: string; url: string; revoke(): Promise<void> }
type Registration = { user: () => string | undefined; issueBrowserGrant?: (target: URL) => BrowserGrant | undefined;
  readExistingManagementHistory?: PeerFlag; primaryAdministrator?: PeerFlag; platformRole?: PlatformAccountRole; platformOperator?: boolean }
const users = new WeakMap<Lifetime, Registration>()
const members = new WeakMap<object, Lifetime>()

/** 由完成凭据校验的宿主传输层登记 Peer。 */
export function registerAuthenticatedUser(peer: Lifetime, user: Registration['user'], options?: Omit<Registration, 'user'>) {
  if (peer.signal.aborted || users.has(peer)) throw Error('无法重复登记已认证 Peer')
  users.set(peer, { ...options, user })
  if ((options?.platformRole === 'member' || options?.platformRole === 'developer') && peer.principal?.kind === 'hep-platform-member') {
    members.set(peer.principal, peer)
  }
}

/** DSH 的同步策略只接收 Principal。按对象身份反查当前登录，不能凭相同的账号名复用授权。 */
export function authenticatedMemberSubject(principal: PlatformMemberPrincipal) {
  const peer = members.get(principal)
  if (peer?.principal === principal && authenticatedUser(peer) === principal.subject) return principal.subject
}

export function authenticatedMemberIsDeveloper(principal: PlatformMemberPrincipal) {
  return Boolean(authenticatedMemberSubject(principal) && authenticatedDeveloper(members.get(principal)))
}

export function authenticatedUser(peer?: Lifetime) {
  return !peer?.signal || peer.signal.aborted ? undefined : users.get(peer)?.user()
}

export function authenticatedManagementUser(peer?: Lifetime & { principal: { kind: string } }) {
  return peer?.principal?.kind === 'owner' ? authenticatedUser(peer) : undefined
}

export function authenticatedPlatformRole(peer?: Lifetime) {
  return authenticatedUser(peer) && peer ? users.get(peer)?.platformRole : undefined
}

export function authenticatedDeveloper(peer?: Lifetime) {
  return peer?.principal?.kind === 'hep-platform-member' && authenticatedPlatformRole(peer) === 'developer' ? authenticatedUser(peer) : undefined
}

export function authenticatedPlatformUpdater(peer?: Parameters<typeof authenticatedManagementUser>[0]) {
  return authenticatedPrimaryAdministrator(peer) ?? authenticatedDeveloper(peer)
}

export function authenticatedPlatformOperator(peer?: Lifetime) {
  return Boolean(peer && authenticatedUser(peer) && users.get(peer)?.platformOperator)
}

export function authenticatedPrimaryAdministrator(peer?: Parameters<typeof authenticatedManagementUser>[0]) {
  return peer && peerFlag(users.get(peer)?.primaryAdministrator) ? authenticatedManagementUser(peer) : undefined
}

export function authenticatedBrowserGrant(peer: Lifetime, target: URL) {
  if (authenticatedUser(peer)) return users.get(peer)?.issueBrowserGrant?.(target)
}

export function canReadExistingManagementHistory(peer: Lifetime) {
  return Boolean(authenticatedUser(peer) && peerFlag(users.get(peer)?.readExistingManagementHistory))
}

function peerFlag(value?: PeerFlag) {
  return typeof value === 'function' ? value() : value === true
}
