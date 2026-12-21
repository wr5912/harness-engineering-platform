export type PlatformAccountRole = 'superadmin' | 'admin' | 'member'

type Administrator = { username: string; password: string; role?: Exclude<PlatformAccountRole, 'member'> }

function validAdministrator(value: unknown): value is Administrator {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const { username, password, role } = value as Partial<Administrator>
  return typeof username === 'string' && Boolean(username.trim()) && username.length <= 256
    && typeof password === 'string' && Boolean(password) && password.length <= 1024
    && (role === undefined || role === 'admin' || role === 'superadmin')
}

/** 管理员名单随可信部署配置保管。首项用于本地启动与无人值守验收。 */
export function parsePlatformAdministrators(config: unknown): [Administrator, ...Administrator[]] {
  const invalid = () => new Error('本地平台账号文件无效，请检查用户名、密码和管理员名单。')
  if (!validAdministrator(config)) throw invalid()
  const additional: unknown = 'additionalAdministrators' in config ? config.additionalAdministrators : []
  if (!Array.isArray(additional) || !additional.every(validAdministrator)) throw invalid()
  const accounts: [Administrator, ...Administrator[]] = [config, ...additional]
  if (new Set(accounts.map(account => account.username)).size !== accounts.length) throw invalid()
  return accounts
}
