import { spawnSync } from 'node:child_process'
import { closeSync, linkSync, mkdtempSync, openSync, readFileSync, rmSync, unlinkSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { sha256File } from '../deploy/manifest.mts'
import { composeProcessEnvironment } from '../../runtime/adapters/dsh-container/instance-compose.mts'
import { recordWorkspaceBackup } from './audit.mts'
import { readDatabaseUrl } from './store.mts'

export const postgresImage = 'postgres:17-alpine'

type DbArchive = { archive: string; sha256: string }

function runClient(connection: string, image: string, command: 'pg_dump' | 'pg_restore', args: string[], data: number) {
  const url = new URL(connection)
  const host = decodeURIComponent(url.searchParams.get('host') || url.hostname.replace(/^\[|\]$/g, ''))
  const pg = {
    PGHOST: host,
    PGPORT: url.searchParams.get('port') || url.port || '5432',
    PGUSER: url.searchParams.get('user') || decodeURIComponent(url.username),
    PGDATABASE: decodeURIComponent(url.pathname.slice(1)),
    PGSSLMODE: url.searchParams.get('sslmode') || 'prefer',
    PGCONNECT_TIMEOUT: '5',
    PGPASSFILE: '/run/secrets/hep_pgpass',
  }
  const password = url.searchParams.get('password') || decodeURIComponent(url.password)
  const escaped = (value: string) => value.replaceAll('\\', '\\\\').replaceAll(':', '\\:')
  const fields = [pg.PGHOST, pg.PGPORT, pg.PGDATABASE, pg.PGUSER, password]
  if (fields.some(value => value.includes('\r') || value.includes('\n') || value.includes('\0')) || !pg.PGUSER) {
    throw new Error('数据库连接凭据包含无效字段')
  }
  const secretDirectory = mkdtempSync('/var/tmp/hep-pg-client-')
  try {
    const secret = join(secretDirectory, 'pgpass')
    writeFileSync(secret, fields.map(escaped).join(':') + '\n', { mode: 0o600 })
    const socket = host.startsWith('/') ? ['--volume', host + ':' + host + ':ro'] : []
    const out = spawnSync('docker', ['run', '--rm', '--interactive', '--network', 'host', '--pull', 'never',
      '--volume', secret + ':' + pg.PGPASSFILE + ':ro', ...socket,
      ...Object.keys(pg).flatMap(key => ['--env', key]), image, command, ...args], {
      env: composeProcessEnvironment(pg),
      stdio: command === 'pg_dump' ? ['ignore', data, 'pipe'] : [data, 'ignore', 'pipe'],
      timeout: 20 * 60 * 1000,
    })
    if (out.error || out.status !== 0) throw new Error(command + ' 失败，请核对数据库连通性、客户端镜像和操作角色')
  } finally {
    rmSync(secretDirectory, { recursive: true, force: true })
  }
}

export function backupDatabase(urlFile: string, output: string, image = postgresImage): DbArchive {
  return dumpDatabase(readDatabaseUrl(urlFile), output, image)
}

export function backupWorkspaceDatabase(root: string, urlFile: string, output: string, image = postgresImage) {
  return recordWorkspaceBackup(root, urlFile, connection => dumpDatabase(connection, output, image))
}

function dumpDatabase(connection: string, output: string, image: string): DbArchive {
  const archive = resolve(output)
  const temporary = mkdtempSync(join(dirname(archive), '.hep-db-backup-'))
  try {
    const stage = join(temporary, 'archive.dump')
    const descriptor = openSync(stage, 'wx', 0o600)
    try {
      runClient(connection, image, 'pg_dump', ['--format=custom', '--schema=hep', '--no-password'], descriptor)
    } finally {
      closeSync(descriptor)
    }
    const sha256 = sha256File(stage)
    const checksum = join(temporary, 'checksum')
    writeFileSync(checksum, sha256 + '\n', { mode: 0o600 })
    linkSync(stage, archive)
    try {
      linkSync(checksum, archive + '.sha256')
    } catch (error) {
      unlinkSync(archive)
      throw error
    }
    return { archive, sha256 }
  } finally {
    rmSync(temporary, { recursive: true, force: true })
  }
}

export function restoreDatabase(urlFile: string, input: string, image = postgresImage, beforeRestore?: () => void): DbArchive {
  const archive = resolve(input)
  const expected = readFileSync(archive + '.sha256', 'utf8').trim()
  const sha256 = sha256File(archive)
  if (sha256 !== expected) throw new Error('PostgreSQL 备份校验和不一致')
  const descriptor = openSync(archive, 'r')
  try {
    beforeRestore?.()
    runClient(readDatabaseUrl(urlFile), image, 'pg_restore', [
      '--single-transaction', '--exit-on-error', '--clean', '--if-exists', '--no-owner', '--no-password', '--dbname', '',
    ], descriptor)
  } finally {
    closeSync(descriptor)
  }
  return { archive, sha256 }
}
