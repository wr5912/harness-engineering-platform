import { randomUUID } from 'node:crypto'
import { lstatSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { isAbsolute } from 'node:path'

export function readDatabaseUrl(file: string): string {
  if (!isAbsolute(file)) throw new Error('数据库凭据文件必须指定绝对路径')
  try {
    const stat = statSync(file)
    if (!stat.isFile() || stat.mode & 0o077) throw new Error()
    const value = readFileSync(file, 'utf8').trim()
    const url = new URL(value)
    if (!['postgres:', 'postgresql:'].includes(url.protocol) || url.hash || url.pathname.length < 2
      || (!url.hostname && !url.searchParams.get('host'))) throw new Error()
    return value
  } catch {
    throw new Error('数据库凭据须为权限 0600 的 PostgreSQL 连接文件')
  }
}

export function readLocalPostgresPassword(path: string): string {
  const stat = lstatSync(path)
  if (!stat.isFile() || stat.mode & 0o077) throw new Error('PostgreSQL 私有凭据文件必须为权限 0600 的实体文件')
  const value = readFileSync(path, 'utf8').trim()
  if (!/^[a-f0-9]{64}$/.test(value)) throw new Error('PostgreSQL 私有凭据文件格式无效')
  return value
}

export function writePrivatePostgresFile(path: string, value: string): void {
  const temporary = path + '.' + randomUUID()
  try {
    writeFileSync(temporary, value + '\n', { mode: 0o600, flag: 'wx' })
    renameSync(temporary, path)
  } finally { rmSync(temporary, { force: true }) }
}
