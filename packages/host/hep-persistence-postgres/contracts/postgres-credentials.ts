import { lstatSync, readFileSync, statSync } from 'node:fs'
import { isAbsolute } from 'node:path'
import { writeMigrationFile } from '@harness-engineering-platform/hep-context/migration-file'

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

export function writePrivatePostgresFile(dataRoot: string, path: string, value: string): void {
  writeMigrationFile(dataRoot, path, value + '\n', 0o600)
}
