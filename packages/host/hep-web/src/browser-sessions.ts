import { createHash, randomBytes } from 'node:crypto'
import { watch } from 'node:fs'
import { basename, dirname } from 'node:path'
import { clearTimeout, setTimeout } from 'node:timers'
import type { Context } from '@deepseek-ai/cordis'
import { credentialKey, type CredentialRecord } from '@deepseek-ai/dsh-credentials'
import type { ConnectionTrustRequest } from '@deepseek-ai/dsh-client-connection'
import type {} from '@deepseek-ai/dsh-api-settings-controller'
import type {} from '@deepseek-ai/dsh-host-webserver'
import { browserAuthority, browserRequestHeader } from './browser-origin.ts'
import { registerAuthenticatedUser, type PlatformMemberPrincipal } from '@harness-engineering-platform/hep-context/authenticated-peer'
import { verifyPlatformPassword } from '@harness-engineering-platform/hep-context/platform-account-store'
import { loginDirectory, type LoginAccount } from './account.ts'

const KEY = credentialKey('harness-platform', 'browser-sessions')
export const LEGACY_COOKIE = 'harness_platform_session'
export const MAX_AGE = 30 * 24 * 60 * 60
const BROWSER_GRANT_MS = 3 * 60_000
export const hash = (value: string) => createHash('sha256').update(value).digest('hex')
interface Session { digest: string; authority: string; expires: number }
interface AccountSession extends Session { account: LoginAccount }
interface BrowserSession extends AccountSession { parent: string; timer: NodeJS.Timeout }
interface AccountSessions { account: string; sessions: Session[] }
interface Sessions extends AccountSessions { version: 1; additional?: AccountSessions[] }
const digestPattern = /^[a-f0-9]{64}$/

function validSessions(group: AccountSessions) {
  return group && typeof group.account === 'string' && digestPattern.test(group.account) && Array.isArray(group.sessions)
    && group.sessions.every(session => session && typeof session.digest === 'string' && digestPattern.test(session.digest)
      && typeof session.authority === 'string' && Number.isSafeInteger(session.expires))
}

function stored(record: CredentialRecord | undefined): Map<string, Session[]> {
  if (!record) return new Map()
  const value = record.kind === 'grant' ? record.payload as Sessions : undefined
  const additional = value?.additional === undefined ? [] : value.additional
  if (!value || value.version !== 1 || !Array.isArray(additional) || ![value, ...additional].every(validSessions)) {
    throw new Error('平台会话记录无效，认证未启用。')
  }
  const groups = [value, ...additional]
  const sessions = groups.flatMap(group => group.sessions)
  const byAccount = new Map(groups.map(group => [group.account, group.sessions]))
  if (byAccount.size !== groups.length || new Set(sessions.map(session => session.digest)).size !== sessions.length) {
    throw new Error('平台会话记录包含重复账号或会话，认证未启用。')
  }
  return byAccount
}

function createCredentialSessions(ctx: Context, assetRoot: string) {
  const directory = loginDirectory(assetRoot)
  const revoked = new Set<string>()
  let sessions = new Map<string, AccountSession>()
  let pending = Promise.resolve()
  let activeVerifications = 0

  function update(mutate: (sessions: Session[], account: LoginAccount) => Session[] = value => value) {
    const queued = pending.then(async () => {
      const accounts = directory.accounts()
      const record = await ctx.credentials.modifyRecord(KEY, async current => {
        const previous = stored(current)
        const previousPrimary = previous.keys().next().value
        const [primary, ...additional] = Array.from(accounts.values(), account => {
          const sameScope = account.primary === (previousPrimary === account.fingerprint)
          const previousSessions = sameScope ? previous.get(account.fingerprint) : undefined
          const retained = previousSessions?.filter(session => session.expires > Date.now()) ?? []
          return { account: account.fingerprint, sessions: mutate(retained, account) }
        })
        return { kind: 'grant', payload: { version: 1, ...primary, ...(additional.length ? { additional } : {}) } }
      })
      if (!record) throw new Error('平台会话记录无法保存。')
      const saved = stored(record)
      sessions = new Map(Array.from(accounts.values()).flatMap(account =>
        (saved.get(account.fingerprint) ?? []).map(session => [session.digest, { ...session, account }])))
    })
    pending = queued.catch(() => {})
    return queued
  }

  return {
    file: directory.file,
    lookup(digest: string) {
      const session = revoked.has(digest) ? undefined : sessions.get(digest)
      if (!session) return
      try {
        const account = directory.accounts().get(session.account.username)
        if (account?.fingerprint === session.account.fingerprint) return { ...session, account }
      } catch { /* 账号文件暂不可读时拒绝继续授权。 */ }
    },
    clear: () => sessions.clear(),
    async authenticate(username: string, password: string) {
      if (activeVerifications >= 4) throw new Error('登录服务繁忙')
      const account = directory.accounts().get(username)
      activeVerifications++
      try {
        if (await verifyPlatformPassword(password, account) && directory.accounts().get(username)?.fingerprint === account?.fingerprint) return account
      } finally { activeVerifications-- }
    },
    async remove(digest: string) {
      revoked.add(digest)
      await update(value => value.filter(item => item.digest !== digest))
      revoked.delete(digest)
    },
    add(session: Session, selected: LoginAccount) {
      return update((value, account) => account.fingerprint === selected.fingerprint ? [...value, session] : value)
        .then(() => {
          if (!sessions.has(session.digest) || directory.accounts().get(selected.username)?.fingerprint !== selected.fingerprint) {
            throw new Error('账号凭据已更新，请重新登录')
          }
        })
    },
    update,
  }
}

function createBrowserPeers(ctx: Context, credentials: ReturnType<typeof createCredentialSessions>, ready: () => boolean) {
  const connection = ctx.connection
  const browserSessions = new Map<string, BrowserSession>()
  const authenticatedPeers = new Map<string, ReturnType<typeof connection.createPeer>>()

  function activeSession(digest: string) {
    const login = credentials.lookup(digest)
    if (login?.expires && login.expires > Date.now()) return login
    const browser = browserSessions.get(digest)
    const parent = browser && credentials.lookup(browser.parent)
    if (browser && parent && Math.min(browser.expires, parent.expires) > Date.now()) return browser
  }

  async function revokeBrowser(digest: string) {
    const browser = browserSessions.get(digest)
    if (!browser) return
    clearTimeout(browser.timer)
    browserSessions.delete(digest)
    const peer = authenticatedPeers.get(digest)
    authenticatedPeers.delete(digest)
    await peer?.dispose()
  }
  function issueBrowser(digest: string, name: string, target: URL) {
    const login = ready() && credentials.lookup(digest)
    if (!login || login.account.role === 'operator' || login.account.role === 'member' || login.account.role === 'developer'
      || login.expires <= Date.now() || new URL(login.authority).origin !== target.origin) return
    const value = randomBytes(32).toString('base64url')
    const key = hash(value)
    const expires = Math.min(login.expires, Date.now() + BROWSER_GRANT_MS)
    const timer = setTimeout(() => { void revokeBrowser(key).catch(() => ctx.logger.warn('浏览器登录授权回收失败')) }, expires - Date.now())
    timer.unref()
    browserSessions.set(key, { digest: key, authority: login.authority, account: login.account, parent: digest, expires, timer })
    return { name, value, url: target.origin, revoke: () => revokeBrowser(key) }
  }

  function getPeer(digest: string, name: string) {
    const existing = authenticatedPeers.get(digest)
    if (existing && !existing.signal.aborted) return existing
    const account = activeSession(digest)?.account
    if (!account) return
    const member: PlatformMemberPrincipal = { kind: 'hep-platform-member', subject: account.subject }
    const peer = connection.createPeer({ principal: account.role === 'member' || account.role === 'developer' ? member : connection.browserPeer.principal })
    const directLogin = !browserSessions.has(digest)
    registerAuthenticatedUser(peer, () => ready() ? activeSession(digest)?.account.subject : undefined,
      directLogin ? { issueBrowserGrant: target => issueBrowser(digest, name, target),
        readExistingManagementHistory: () => activeSession(digest)?.account.legacyHistory === true,
        primaryAdministrator: () => activeSession(digest)?.account.primary === true,
        platformRole: account.role === 'operator' ? undefined : account.role, platformOperator: account.role === 'operator' } : undefined)
    authenticatedPeers.set(digest, peer)
    return peer
  }

  async function prune() {
    await Promise.allSettled([...browserSessions.keys()].filter(id => !activeSession(id)).map(revokeBrowser))
    for (const [id, peer] of authenticatedPeers) {
      if (activeSession(id)) continue
      authenticatedPeers.delete(id)
      await peer.dispose()
    }
  }

  async function close() {
    await Promise.allSettled([...browserSessions.keys()].map(revokeBrowser))
    const dispose = [...authenticatedPeers.values()].map(peer => peer.dispose())
    authenticatedPeers.clear()
    await Promise.allSettled(dispose)
  }

  return { activeSession, getPeer, prune, close, revokeBrowser, hasBrowser: (digest: string) => browserSessions.has(digest) }
}

/** 认证启用前读取已持久化会话，注销和卸载时撤销对应 Peer。 */
export async function createBrowserSessions(ctx: Context, assetRoot: string, publicUrl?: string) {
  const connection = ctx.connection
  let active = false
  const credentials = createCredentialSessions(ctx, assetRoot)
  const peers = createBrowserPeers(ctx, credentials, () => active)
  const header = browserRequestHeader
  const authority = (req: ConnectionTrustRequest) => browserAuthority(ctx.webServer.protocol, req, publicUrl)
  const cookieName = (req: ConnectionTrustRequest) => `dsh-auth-${createHash('sha256').update(new URL(authority(req)).host).digest('base64url')}`
  const sessionValue = (req: ConnectionTrustRequest) => {
    const cookies = (header(req, 'cookie') ?? '').split(';').map(value => value.trim())
    const name = cookies.some(value => value.startsWith(`${cookieName(req)}=`)) ? cookieName(req) : LEGACY_COOKIE
    const values = cookies.filter(value => value.startsWith(`${name}=`)).map(value => value.slice(name.length + 1))
    if (values.length !== 1 || !/^[A-Za-z0-9_-]{43}$/.test(values[0])) return undefined
    return values[0]
  }
  const sessionOf = (req: ConnectionTrustRequest) => {
    const value = sessionValue(req), session = value && peers.activeSession(hash(value))
    return session && session.authority === authority(req) ? session : undefined
  }
  const accountSessionOf = (req: ConnectionTrustRequest) => {
    const session = sessionOf(req)
    return session && session.account.role !== 'operator' && !peers.hasBrowser(session.digest) ? session : undefined
  }
  const fence = (req: ConnectionTrustRequest) => {
    const admission = connection.admit(req)
    return 'rejection' in admission && admission.rejection === 403
  }
  const cookieHeader = (req: ConnectionTrustRequest, value: string, age: number, name = cookieName(req)) =>
    `${name}=${value}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${age}${authority(req).startsWith('https:') ? '; Secure' : ''}`
  ctx['connection:authentication'].register({
    authenticate(req) {
      const session = active && sessionOf(req)
      // 原生媒体下载没有 Session 参数，使用站点管理员的直接登录授权。
      const nativeMedia = req.url && new URL(req.url, 'http://local.invalid').pathname === ctx.webServer.publicPath('/api/file')
      if (nativeMedia && (!session || session.account.role !== 'admin' || peers.hasBrowser(session.digest))) return
      return session && (session.account.role !== 'operator' || allowsOperatorRequest(ctx, req)) ? peers.getPeer(session.digest, cookieName(req)) : undefined
    },
  })
  const watcher = watch(dirname(credentials.file), { persistent: false }, (_event, file) => {
    if (!file || file === basename(credentials.file)) void peers.prune().catch(() => ctx.logger.warn('无法回收已失效的登录连接'))
  })
  watcher.on('error', () => ctx.logger.warn('平台账号文件监听不可用'))
  ctx.effect(() => async () => {
    active = false
    watcher.close()
    credentials.clear()
    await peers.close()
  })
  await credentials.update()
  return {
    authority, header, cookieName, cookieHeader, sessionOf, accountSessionOf, sessionValue, fence,
    ready: () => active,
    activate() { active = true },
    authenticate: credentials.authenticate,
    async refreshAccounts() {
      await peers.prune()
      await credentials.update()
    },
    async logout(digest: string) {
      if (peers.hasBrowser(digest)) return peers.revokeBrowser(digest)
      await credentials.remove(digest)
      await peers.prune()
    },
    async add(session: Session, account: LoginAccount) {
      await credentials.add(session, account)
      await peers.prune()
    },
  }
}

const operatorEndpoints = [
  '/api/session/list', '/api/pluginManager/listPlugins', '/api/pluginManager/setPluginEnabled',
  '/harness-platform/inventory', '/harness-platform/mcp/list', '/harness-platform/mcp/compositionExecution',
  '/harness-platform/mcp/compositionRun', '/harness-platform/agents/eval/list', '/harness-platform/agents/sdk/list',
  '/readyz', '/logout',
]

function allowsOperatorRequest(ctx: Context, req: ConnectionTrustRequest) {
  if (!req.url || !req.method) return false
  const path = new URL(req.url, 'http://local.invalid').pathname
  return operatorEndpoints.some(endpoint => ctx.webServer.publicPath(endpoint) === path)
}
