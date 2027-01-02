import { createHash, randomBytes, scrypt, scryptSync, timingSafeEqual } from 'node:crypto'
import { closeSync, constants, lstatSync, openSync, readFileSync, realpathSync } from 'node:fs'
import { dirname } from 'node:path'
import { openWorkspaceConfigLock, tryConfigLock } from './config-lock.ts'
import { workspaceReplacementPending } from './installed-workspace-identity.ts'
import { workspaceLocalPath, writeWorkspaceFile } from './paths.ts'
import { parsePlatformAdministrators, type PlatformAccountRole } from './platform-accounts.ts'

const operatorUser = 'hep-local-operator'
const codePattern = /^[A-Za-z0-9_-]{43}$/u
const usernamePattern = /^[a-z][a-z0-9-]{2,63}$/u
const reservedMemberNames = new Set(['admin', 'superadmin', operatorUser])
const verifierPattern = /^scrypt:[A-Za-z0-9_-]{22}:[A-Za-z0-9_-]{43}$/u
const githubCommitPattern = /^[a-f0-9]{40}$/u
const passwordCost = { N: 32_768, r: 8, p: 3, maxmem: 48 * 1024 * 1024 }
const roles = new Set<PlatformAccountRole>(['superadmin', 'admin', 'member', 'developer'])
const codeAges = { invite: 86_400_000, reset: 900_000 } as const
export const platformPasswordMinLength = 6

type Purpose = keyof typeof codeAges
export const developerRepositoryIds = ['business-agents', 'dsh-business-plugins'] as const
export const developerBranchSuffix = '-dev'
export type DeveloperRepositoryId = typeof developerRepositoryIds[number]
export type DeveloperBinding = { githubUserId: number; repositoryIds: Record<DeveloperRepositoryId, number> }
type DeveloperHeads = Record<DeveloperRepositoryId, string>
export type DeveloperBranchPlan = Record<DeveloperRepositoryId, { base: string; existing?: string }>
type ConfirmedBranches = Partial<Record<DeveloperRepositoryId, true>>
type DeveloperReservation = DeveloperBinding & { heads?: DeveloperHeads; confirmed?: ConfirmedBranches }
export type ReserveDeveloperBranches = (binding: DeveloperBinding, plans: DeveloperBranchPlan) => {
  heads: DeveloperHeads
  confirm(id: DeveloperRepositoryId, commit: string): void
}
type DeveloperInvitation = { githubLogin: string; adoptExisting?: true }
export type StoredPlatformAccount = {
  username: string; role: PlatformAccountRole; verifier?: string; legacyPassword?: string; developer?: DeveloperBinding
}
export class PlatformAccountPermissionError extends Error {}
type Redeemable = { username: string; purpose: Purpose; sha256: string; expires: number;
  invitation?: DeveloperInvitation; reservation?: DeveloperReservation }
type ManagedAccounts = {
  schemaVersion: 2
  username: typeof operatorUser
  password: string
  primaryAdministrator: string
  legacyHistory?: true
  accounts: StoredPlatformAccount[]
  codes: Redeemable[]
}

function token() { return randomBytes(32).toString('base64url') }
function sha256(value: string) { return createHash('sha256').update(value).digest('hex') }
function accountFile(root: string) { return workspaceLocalPath(root, 'credentials', 'admin.json') }

function githubId(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0
}

function validBinding(value?: DeveloperBinding) {
  return value && githubId(value.githubUserId) && developerRepositoryIds.every(id => githubId(value.repositoryIds?.[id]))
    && value.repositoryIds['business-agents'] !== value.repositoryIds['dsh-business-plugins']
}

function validInvitation(value: DeveloperInvitation) {
  return typeof value?.githubLogin === 'string' && /^[a-z0-9][a-z0-9-]{0,38}$/iu.test(value.githubLogin)
    && (value.adoptExisting === undefined || value.adoptExisting === true)
}

function validReservation(value: DeveloperReservation) {
  return validBinding(value) && (value.heads === undefined || developerRepositoryIds.every(id => githubCommitPattern.test(value.heads?.[id] ?? '')))
    && (value.confirmed === undefined || value.heads !== undefined && value.confirmed
      && Object.entries(value.confirmed).every(([id, flag]) => developerRepositoryIds.includes(id as DeveloperRepositoryId) && flag === true))
}

function administrator(account?: StoredPlatformAccount) {
  return account?.role === 'admin' || account?.role === 'superadmin'
}

export function developerBranch(username: string) {
  validatePlatformMemberUsername(username)
  if (reservedMemberNames.has(username)) throw new Error('该用户名保留给平台管理')
  return username + developerBranchSuffix
}

export function newPlatformAccountFile(): ManagedAccounts {
  return {
    schemaVersion: 2, username: operatorUser, password: token(), primaryAdministrator: 'admin',
    accounts: [{ username: 'admin', role: 'admin' }, { username: 'superadmin', role: 'superadmin' }], codes: [],
  }
}

function validManagedAccount(account: StoredPlatformAccount) {
  return account && typeof account.username === 'string' && account.username.length > 0 && account.username.length <= 256
    && account.username !== operatorUser && roles.has(account.role)
    && (account.role === 'developer' ? usernamePattern.test(account.username) && !reservedMemberNames.has(account.username)
      && validBinding(account.developer) : account.developer === undefined)
    && (account.verifier === undefined || typeof account.verifier === 'string' && verifierPattern.test(account.verifier))
    && (account.legacyPassword === undefined || typeof account.legacyPassword === 'string' && account.legacyPassword.length > 0
      && account.legacyPassword.length <= 1024 && account.verifier === undefined)
}

function parseManagedAccounts(value: ManagedAccounts) {
  if (value.username !== operatorUser || typeof value.password !== 'string' || !codePattern.test(value.password)
    || value.legacyHistory !== undefined && value.legacyHistory !== true
    || !Array.isArray(value.accounts) || !value.accounts.every(validManagedAccount)
    || new Set(value.accounts.map(account => account.username)).size !== value.accounts.length
    || value.accounts.filter(account => account.role === 'developer').length > 1
    || !value.accounts.some(account => account.username === value.primaryAdministrator && administrator(account))
    || !Array.isArray(value.codes) || !value.codes.every(code => code && usernamePattern.test(code.username)
      && Object.hasOwn(codeAges, code.purpose) && /^[a-f0-9]{64}$/u.test(code.sha256) && Number.isSafeInteger(code.expires)
      && (code.invitation === undefined || code.purpose === 'invite' && validInvitation(code.invitation))
      && (code.reservation === undefined || code.invitation && validReservation(code.reservation)))) {
    throw new Error('平台账号登记无效')
  }
  return value
}

export function readPlatformAccountFile(root: string) {
  const file = accountFile(root)
  if (realpathSync(file) !== file) throw new Error('平台账号文件须为工作区中的实体文件')
  const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW)
  try {
    const value = JSON.parse(readFileSync(fd, 'utf8'))
    if (value?.schemaVersion === 2) return { managed: parseManagedAccounts(value) }
    if (value?.schemaVersion !== undefined && value.schemaVersion !== 1) throw new Error('未知的平台账号登记版本')
    return { legacy: parsePlatformAdministrators(value) }
  } finally { closeSync(fd) }
}

function currentManagedAccounts(root: string): ManagedAccounts {
  const existing = readPlatformAccountFile(root)
  if (existing.managed) return existing.managed
  const [primary, ...additional] = existing.legacy
  const state = newPlatformAccountFile()
  state.accounts = [primary, ...additional].map(({ username, role = 'admin', password }) => ({ username, role, legacyPassword: password }))
  if (!state.accounts.some(account => account.username === 'superadmin' || account.role === 'superadmin')) {
    state.accounts.push({ username: 'superadmin', role: 'superadmin' })
  }
  state.primaryAdministrator = primary.username
  state.legacyHistory = true
  return parseManagedAccounts(state)
}

function lockAccounts(root: string, { replacingInstallation = false, shared = false } = {}) {
  const fd = openSync(dirname(accountFile(root)), constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW)
  try {
    if (!tryConfigLock(fd, shared)) throw new Error('平台账号正在更新或开发工作树正在修改，请重试')
    if (!replacingInstallation && workspaceReplacementPending(root)) throw new Error('平台正在替换安装，请在事务结束后重试账号操作')
    return () => closeSync(fd)
  } catch (error) {
    closeSync(fd)
    throw error
  }
}

function saveAccounts(root: string, state: ManagedAccounts) {
  const file = accountFile(root)
  writeWorkspaceFile(root, file, JSON.stringify(parseManagedAccounts(state), null, 2) + '\n', 0o600)
}

function updateAccountFile<T>(root: string, update: (state: ManagedAccounts) => T): T {
  const unlock = lockAccounts(root)
  try {
    const state = currentManagedAccounts(root)
    state.codes = state.codes.filter(code => code.expires > Date.now())
    const result = update(state)
    saveAccounts(root, state)
    return result
  } finally { unlock() }
}

function securePassword(password: string) {
  if ([...password].length < platformPasswordMinLength || Buffer.byteLength(password) > 512 || !password.trim()) {
    throw new Error(`密码至少需 ${platformPasswordMinLength} 个字符，最多 512 字节`)
  }
  const salt = randomBytes(16).toString('base64url')
  return `scrypt:${salt}:${scryptSync(password, salt, 32, passwordCost).toString('base64url')}`
}

type PasswordCredential = Pick<StoredPlatformAccount, 'verifier' | 'legacyPassword'>
const emptyVerifier = `scrypt:${'A'.repeat(22)}:${'A'.repeat(43)}`

function verifyStoredPassword(password: string, account: PasswordCredential | undefined) {
  if (Buffer.byteLength(password) > 1024) return false
  if (account?.legacyPassword) {
    return timingSafeEqual(Buffer.from(sha256(password), 'hex'), Buffer.from(sha256(account.legacyPassword), 'hex'))
  }
  const [, salt, expected] = (account?.verifier ?? emptyVerifier).split(':')
  const matches = timingSafeEqual(scryptSync(password, salt!, 32, passwordCost), Buffer.from(expected!, 'base64url'))
  return Boolean(account?.verifier) && matches
}

export async function verifyPlatformPassword(password: string, account: PasswordCredential | undefined) {
  if (Buffer.byteLength(password) > 1024) return false
  if (account?.legacyPassword) return verifyStoredPassword(password, account)
  const [, salt, expected] = (account?.verifier ?? emptyVerifier).split(':')
  const key = await new Promise<Buffer>((resolve, reject) => {
    scrypt(password, salt!, 32, passwordCost, (error, value) => error ? reject(error) : resolve(value))
  })
  return timingSafeEqual(key, Buffer.from(expected!, 'base64url')) && Boolean(account?.verifier)
}

function passwordChanged(account: StoredPlatformAccount, verifier: string) {
  account.verifier = verifier
  delete account.legacyPassword
}

export function changePlatformPassword(root: string, username: string, current: string, next: string) {
  const verifier = securePassword(next)
  updateAccountFile(root, state => {
    const account = state.accounts.find(item => item.username === username)
    if (!account || !verifyStoredPassword(current, account)) throw new Error('当前密码验证失败')
    if (verifyStoredPassword(next, account)) throw new Error('请输入不同的新密码')
    passwordChanged(account, verifier)
    state.codes = state.codes.filter(code => code.username !== username)
  })
}

export function recoverPlatformAdministrator(root: string, username: string, next: string,
  { initializeOnly = false }: { initializeOnly?: boolean } = {}) {
  const verifier = securePassword(next)
  return updateAccountFile(root, state => {
    const account = state.accounts.find(item => item.username === username)
    if (!account || !administrator(account)) throw new Error('本机恢复仅用于已登记的管理员账号')
    const initialized = Boolean(account.verifier || account.legacyPassword)
    if (initialized && initializeOnly) throw new Error('管理员改密需要配置平台 PostgreSQL 审计连接')
    if (initialized && verifyStoredPassword(next, account)) throw new Error('请输入不同的新密码')
    passwordChanged(account, verifier)
    state.codes = state.codes.filter(code => code.username !== username)
    return { initialized }
  })
}

export function validatePlatformMemberUsername(username: string) {
  if (!usernamePattern.test(username)) throw new Error('用户名需为 3 至 64 位小写字母、数字或连字符')
}

export function issuePlatformAccountCode(root: string, issuer: string, username: string, purpose: Purpose, invitation?: DeveloperInvitation) {
  validatePlatformMemberUsername(username)
  if (!Object.hasOwn(codeAges, purpose)) throw new Error('该凭据用途无效')
  if (purpose === 'invite' && (!invitation || !validInvitation(invitation))) throw new Error('邀请须指定开发者本人的 GitHub 用户名')
  return updateAccountFile(root, state => {
    if (state.accounts.find(account => account.username === issuer)?.role !== 'admin') {
      throw new PlatformAccountPermissionError('仅平台管理员可以管理成员账号')
    }
    const account = state.accounts.find(item => item.username === username)
    if (reservedMemberNames.has(username) || purpose === 'reset' && (!account || administrator(account))) {
      throw new PlatformAccountPermissionError('管理员只能为开发者和普通成员管理凭据')
    }
    if (purpose === 'invite' && (account && account.role !== 'member' || state.accounts.some(item => item.role === 'developer'))) {
      throw new Error('个人开发安装已绑定账号或所选用户名不可用')
    }
    const prior = state.codes.find(item => item.username === username && item.invitation?.githubLogin === invitation?.githubLogin)
    const secret = token()
    const expires = Date.now() + codeAges[purpose]
    state.codes = state.codes.filter(code => code.username !== username)
    state.codes.push({ username, purpose, sha256: sha256(secret), expires,
      ...(purpose === 'invite' && { invitation, reservation: invitation?.adoptExisting ? undefined : prior?.reservation }) })
    return { secret, expires }
  })
}

export function platformAccountCodePurpose(root: string, username: string, secret: string) {
  if (!codePattern.test(secret)) return
  return readPlatformAccountFile(root).managed?.codes.find(item =>
    item.username === username && item.sha256 === sha256(secret) && item.expires > Date.now())?.purpose
}

export function redeemPlatformAccountCode(root: string, username: string, secret: string, next: string) {
  if (!codePattern.test(secret)) throw new Error('邀请或重置凭据无效')
  return updateAccountFile(root, state => {
    const code = state.codes.find(item => item.username === username && item.sha256 === sha256(secret))
    const account = state.accounts.find(item => item.username === username)
    if (code?.purpose !== 'reset' || !account || administrator(account)) {
      throw new Error('邀请或重置凭据无效')
    }
    const verifier = securePassword(next)
    if (verifyStoredPassword(next, account)) throw new Error('请输入不同的新密码')
    passwordChanged(account, verifier)
    state.codes = state.codes.filter(item => item.username !== username)
    return { purpose: code.purpose }
  })
}

function reserveDeveloperBranches(code: Redeemable, binding: DeveloperBinding, plans: DeveloperBranchPlan) {
  if (!validBinding(binding)) throw new Error('无法核对开发者的 GitHub 身份与仓库')
  const reservation = code.reservation
  if (reservation && !sameDeveloperBinding(reservation, binding)) throw new Error('本次邀请已保留给另一 GitHub 身份或项目')
  const confirmed: ConfirmedBranches = { ...reservation?.confirmed }
  for (const id of developerRepositoryIds) {
    const existing = plans[id].existing
    checkReservedBranch(code, reservation, id, existing)
    if (existing && code.invitation?.adoptExisting) confirmed[id] = true
  }
  const heads = reservation?.heads ?? Object.fromEntries(developerRepositoryIds.map(id =>
    [id, plans[id].existing ?? plans[id].base])) as DeveloperHeads
  code.reservation = { ...binding, heads, confirmed }
  return { heads, confirmed }
}

function checkReservedBranch(code: Redeemable, reservation: DeveloperReservation | undefined, id: DeveloperRepositoryId, existing?: string) {
  const confirmed = reservation?.confirmed?.[id] === true
  if (confirmed ? existing !== reservation?.heads?.[id] : existing && (reservation || !code.invitation?.adoptExisting)) {
    throw new Error(`${id} 的同名分支缺少本次绑定证据或已变化，请管理员核对归属后签发接回邀请`)
  }
}

function confirmedDeveloperBinding(reservation: DeveloperReservation | undefined, binding: DeveloperBinding) {
  return reservation && sameDeveloperBinding(reservation, binding) && developerRepositoryIds.every(id => reservation.confirmed?.[id] === true)
}

export async function activatePlatformDeveloper(root: string, username: string, secret: string, password: string,
  provision: (invitation: DeveloperInvitation, reserve: ReserveDeveloperBranches) => Promise<DeveloperBinding>) {
  developerBranch(username)
  if (!codePattern.test(secret)) throw new Error('邀请或重置凭据无效')
  const unlock = lockAccounts(root)
  let repositoryLock: number | undefined
  try {
    const state = currentManagedAccounts(root)
    const code = state.codes.find(item => item.username === username && item.sha256 === sha256(secret)
      && item.purpose === 'invite' && item.expires > Date.now())
    if (!code) throw new Error('邀请凭据无效或已过期')
    if (!code.invitation) throw new Error('请管理员重新签发包含 GitHub 身份的开发邀请')
    const existing = state.accounts.find(account => account.username === username)
    if (existing && existing.role !== 'member' || state.accounts.some(account => account.role === 'developer')) {
      throw new Error('个人开发安装只能绑定一名开发者')
    }
    const verifier = securePassword(password)
    repositoryLock = openWorkspaceConfigLock(root, 'repositories.json')
    if (!tryConfigLock(repositoryLock, true)) throw new Error('业务仓登记正在更新，请重试双仓绑定')
    const developer = await provision(code.invitation, (binding, plans) => {
      const { heads, confirmed } = reserveDeveloperBranches(code, binding, plans)
      saveAccounts(root, state)
      return { heads, confirm(id, commit) {
        if (heads[id] !== commit) throw new Error(`${id} 的远端提交与本次绑定计划不一致`)
        confirmed[id] = true
        saveAccounts(root, state)
      } }
    })
    if (!confirmedDeveloperBinding(code.reservation, developer)) throw new Error('两仓分支绑定未获得有效回执')
    state.accounts = state.accounts.filter(item => item !== existing)
    state.accounts.push({ username, role: 'developer', verifier, developer })
    state.codes = state.codes.filter(item => item !== code)
    saveAccounts(root, state)
  } finally {
    if (repositoryLock !== undefined) closeSync(repositoryLock)
    unlock()
  }
}

function sameDeveloperBinding(left: DeveloperBinding, right: DeveloperBinding) {
  return left.githubUserId === right.githubUserId
    && developerRepositoryIds.every(id => left.repositoryIds[id] === right.repositoryIds[id])
}

export function platformDeveloper(root: string, subject?: string) {
  if (!lstatSync(accountFile(root), { throwIfNoEntry: false })) return
  const { managed } = readPlatformAccountFile(root)
  const account = managed?.accounts.find(item => item.role === 'developer')
  if (account?.developer && (!subject || subject === 'platform-account:' + account.username)) {
    return { username: account.username, branch: developerBranch(account.username), binding: account.developer }
  }
}

export function assertDeveloperEnrollmentComplete(root: string) {
  if (!lstatSync(accountFile(root), { throwIfNoEntry: false })) return
  const { managed } = readPlatformAccountFile(root)
  if (managed?.codes.some(code => code.reservation)) {
    throw new Error('存在尚未完成的开发者双仓绑定。请保全本机工作树并完成绑定后再替换安装。')
  }
}

export async function withPlatformAccountChangesPaused<T>(root: string, replace: () => Promise<T>): Promise<T> {
  if (!lstatSync(dirname(accountFile(root)), { throwIfNoEntry: false })) return replace()
  const unlock = lockAccounts(root, { replacingInstallation: true })
  try {
    assertDeveloperEnrollmentComplete(root)
    return await replace()
  } finally { unlock() }
}

export async function withDeveloperWorkspaceWrite<T>(root: string, write: () => Promise<T>): Promise<T> {
  const unlock = lockAccounts(root, { shared: true })
  try { return await write() } finally { unlock() }
}
