import { createHash, randomBytes, scrypt, scryptSync, timingSafeEqual } from 'node:crypto'
import { closeSync, constants, openSync, readFileSync, realpathSync } from 'node:fs'
import { dirname } from 'node:path'
import { tryConfigLock } from './config-lock.ts'
import { workspaceLocalPath, writeWorkspaceFile } from './paths.ts'
import { parsePlatformAdministrators, type PlatformAccountRole } from './platform-accounts.ts'

const operatorUser = 'hep-local-operator'
const codePattern = /^[A-Za-z0-9_-]{43}$/u
const usernamePattern = /^[a-z][a-z0-9-]{2,63}$/u
const reservedMemberNames = new Set(['admin', 'superadmin', operatorUser])
const verifierPattern = /^scrypt:[A-Za-z0-9_-]{22}:[A-Za-z0-9_-]{43}$/u
const passwordCost = { N: 32_768, r: 8, p: 3, maxmem: 48 * 1024 * 1024 }
const roles = new Set<PlatformAccountRole>(['superadmin', 'admin', 'member'])
const codeAges = { invite: 86_400_000, reset: 900_000 } as const
export const platformPasswordMinLength = 6

type Purpose = keyof typeof codeAges
export type StoredPlatformAccount = { username: string; role: PlatformAccountRole; verifier?: string; legacyPassword?: string }
export class PlatformAccountPermissionError extends Error {}
type Redeemable = { username: string; purpose: Purpose; sha256: string; expires: number }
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

export function newPlatformAccountFile(): ManagedAccounts {
  return {
    schemaVersion: 2, username: operatorUser, password: token(), primaryAdministrator: 'admin',
    accounts: [{ username: 'admin', role: 'admin' }, { username: 'superadmin', role: 'superadmin' }], codes: [],
  }
}

function validManagedAccount(account: StoredPlatformAccount) {
  return account && typeof account.username === 'string' && account.username.length > 0 && account.username.length <= 256
    && account.username !== operatorUser && roles.has(account.role)
    && (account.verifier === undefined || typeof account.verifier === 'string' && verifierPattern.test(account.verifier))
    && (account.legacyPassword === undefined || typeof account.legacyPassword === 'string' && account.legacyPassword.length > 0
      && account.legacyPassword.length <= 1024 && account.verifier === undefined)
}

function parseManagedAccounts(value: ManagedAccounts) {
  if (value.username !== operatorUser || typeof value.password !== 'string' || !codePattern.test(value.password)
    || value.legacyHistory !== undefined && value.legacyHistory !== true
    || !Array.isArray(value.accounts) || !value.accounts.every(validManagedAccount)
    || new Set(value.accounts.map(account => account.username)).size !== value.accounts.length
    || !value.accounts.some(account => account.username === value.primaryAdministrator && account.role !== 'member')
    || !Array.isArray(value.codes) || !value.codes.every(code => code && usernamePattern.test(code.username)
      && Object.hasOwn(codeAges, code.purpose) && /^[a-f0-9]{64}$/u.test(code.sha256) && Number.isSafeInteger(code.expires))) {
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

function updateAccountFile<T>(root: string, update: (state: ManagedAccounts) => T): T {
  const file = accountFile(root)
  const folder = dirname(file)
  const fd = openSync(folder, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW)
  try {
    if (!tryConfigLock(fd)) throw new Error('平台账号正在更新，请重试')
    const state = currentManagedAccounts(root)
    state.codes = state.codes.filter(code => code.expires > Date.now())
    const result = update(state)
    writeWorkspaceFile(root, file, JSON.stringify(parseManagedAccounts(state), null, 2) + '\n', 0o600)
    return result
  } finally { closeSync(fd) }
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
    if (!account || account.role === 'member') throw new Error('本机恢复仅用于已登记的管理员账号')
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

export function issuePlatformAccountCode(root: string, issuer: string, username: string, purpose: Purpose) {
  validatePlatformMemberUsername(username)
  if (!Object.hasOwn(codeAges, purpose)) throw new Error('该凭据用途无效')
  return updateAccountFile(root, state => {
    if (state.accounts.find(account => account.username === issuer)?.role !== 'admin') {
      throw new PlatformAccountPermissionError('仅平台管理员可以管理成员账号')
    }
    const account = state.accounts.find(item => item.username === username)
    if (reservedMemberNames.has(username) || purpose === 'reset' && account?.role !== 'member') {
      throw new PlatformAccountPermissionError('管理员只能为普通成员签发邀请或重置凭据')
    }
    if (purpose === 'invite' && account) throw new Error('该用户名已登记')
    const secret = token()
    const expires = Date.now() + codeAges[purpose]
    state.codes = state.codes.filter(code => code.username !== username)
    state.codes.push({ username, purpose, sha256: sha256(secret), expires })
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
    if (!code || code.purpose === 'invite' && account || code.purpose === 'reset' && account?.role !== 'member') {
      throw new Error('邀请或重置凭据无效')
    }
    const verifier = securePassword(next)
    if (account) {
      if (verifyStoredPassword(next, account)) throw new Error('请输入不同的新密码')
      passwordChanged(account, verifier)
    } else state.accounts.push({ username, role: 'member', verifier })
    state.codes = state.codes.filter(item => item.username !== username)
    return { purpose: code.purpose }
  })
}
