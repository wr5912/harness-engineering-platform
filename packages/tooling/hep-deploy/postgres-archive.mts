import { spawnSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { closeSync, linkSync, openSync, readFileSync, rmSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve, sep } from 'node:path'
import { sha256File } from '@harness-engineering-platform/hep-context/sha256-file'
import { composeProcessEnvironment } from '../../host/hep-context/contracts/docker-process-environment.ts'
import { recordWorkspaceBackup } from '@harness-engineering-platform/hep-persistence-postgres/audit'
import { readDatabaseUrl } from '@harness-engineering-platform/hep-persistence-postgres/postgres-store'
import { defaultProgramRoot } from '@harness-engineering-platform/hep-context/paths'
import { allocatePublicationScratch, withPublicationScratch } from '../../host/hep-context/contracts/migration-file.ts'
import { installationStdio } from './fsutil.mts'

export const postgresImage = 'postgres:17-alpine'

type DbArchive = { archive: string; sha256: string }
type BackupScratch = string | { owner: string; operationDirectory: string }

function runClient(connection: string, image: string, command: 'pg_dump' | 'pg_restore' | 'psql', args: string[], data: number,
  scratchOwner = defaultProgramRoot()) {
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
  const scratch = allocatePublicationScratch(scratchOwner)
  try {
    const secret = join(scratch.path, 'pgpass')
    writeFileSync(secret, fields.map(escaped).join(':') + '\n', { mode: 0o600 })
    const socket = host.startsWith('/') ? ['--volume', host + ':' + host + ':ro'] : []
    const out = spawnSync('docker', ['run', '--rm', '--interactive', '--network', 'host', '--pull', 'never',
      '--volume', secret + ':' + pg.PGPASSFILE + ':ro', ...socket,
      ...Object.keys(pg).flatMap(key => ['--env', key]), image, command, ...args], {
      env: composeProcessEnvironment(pg),
      stdio: installationStdio(command === 'pg_dump' ? ['ignore', data, 'pipe'] : [data, 'ignore', 'pipe']),
      timeout: 20 * 60 * 1000,
    })
    if (out.error || out.status !== 0) {
      const state = command === 'psql' && /(?:ERROR|FATAL):\s+([A-Z0-9]{5})\b/u.exec(out.stderr?.toString() ?? '')?.[1]
      const detail = state === '42704' ? '；归档引用的对象或角色在目标库中未找到' : ''
      throw new Error(`${command} 失败${state ? `（SQLSTATE ${state}）` : ''}${detail}，请核对数据库连通性、客户端镜像和操作角色`)
    }
  } finally {
    scratch.close()
  }
}

export function backupDatabase(urlFile: string, output: string, image = postgresImage, scratch: BackupScratch = defaultProgramRoot()): DbArchive {
  return dumpDatabase(readDatabaseUrl(urlFile), output, image, scratch)
}

export function backupWorkspaceDatabase(root: string, urlFile: string, output: string, image = postgresImage) {
  return recordWorkspaceBackup(root, urlFile, connection => dumpDatabase(connection, output, image, root))
}

function dumpDatabase(connection: string, output: string, image: string, scratch: BackupScratch): DbArchive {
  const archive = resolve(output)
  if (typeof scratch === 'string') {
    return withPublicationScratch(scratch, stage => publishDump(connection, archive, image, stage, scratch))
  }
  const stage = resolve(scratch.operationDirectory)
  if (stage !== dirname(archive) || !stage.split(sep).includes('.tmp')) throw new Error('安装数据库归档须位于已分配的 .tmp 事务目录')
  return publishDump(connection, archive, image, stage, scratch.owner)
}

function publishDump(connection: string, archive: string, image: string, temporary: string, scratchOwner: string): DbArchive {
  if (statSync(temporary).dev !== statSync(dirname(archive)).dev) throw new Error('PostgreSQL 归档与 .tmp 须位于同一文件系统')
  const id = randomUUID(), stage = join(temporary, `archive-${id}.dump`), checksum = join(temporary, `checksum-${id}`)
  try {
    const descriptor = openSync(stage, 'wx', 0o600)
    try {
      runClient(connection, image, 'pg_dump', ['--format=custom', '--schema=hep', '--no-password'], descriptor, scratchOwner)
    } finally {
      closeSync(descriptor)
    }
    const sha256 = sha256File(stage)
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
    rmSync(stage, { force: true })
    rmSync(checksum, { force: true })
  }
}

export function restoreDatabase(urlFile: string, input: string, image = postgresImage, beforeRestore?: () => void, replaceSchema = false,
  scratchOwner = defaultProgramRoot()): DbArchive {
  const archive = resolve(input)
  const expected = readFileSync(archive + '.sha256', 'utf8').trim()
  const sha256 = sha256File(archive)
  if (sha256 !== expected) throw new Error('PostgreSQL 备份校验和不一致')
  const descriptor = openSync(archive, 'r')
  try {
    beforeRestore?.()
    const connection = readDatabaseUrl(urlFile)
    if (replaceSchema) restorePreviousSchema(connection, image, descriptor, scratchOwner)
    else runClient(connection, image, 'pg_restore', [
      '--single-transaction', '--exit-on-error', '--clean', '--if-exists', '--no-owner', '--no-password', '--dbname', '',
    ], descriptor, scratchOwner)
  } finally {
    closeSync(descriptor)
  }
  return { archive, sha256 }
}

/** 回退已迁移的本地数据库时，在同一事务内移除新版本新增的 schema 对象并恢复原归档。 */
function restorePreviousSchema(connection: string, image: string, dump: number, scratchOwner: string): void {
  const scratch = allocatePublicationScratch(scratchOwner), temporary = scratch.path
  try {
    const script = join(temporary, 'restore.sql')
    writeFileSync(script, 'DROP SCHEMA IF EXISTS hep CASCADE;\n', { mode: 0o600, flag: 'wx' })
    const sql = openSync(script, 'a')
    try {
      const decoded = spawnSync('docker', ['run', '--rm', '--interactive', '--network', 'none', '--pull', 'never', image,
        'pg_restore', '--no-owner', '--exit-on-error', '--file=-'], { cwd: temporary, stdio: installationStdio([dump, sql, 'pipe']), timeout: 20 * 60 * 1000 })
      if (decoded.error || decoded.status !== 0) throw new Error('无法将 PostgreSQL 原 schema 归档转为还原脚本')
    } finally { closeSync(sql) }
    const input = openSync(script, 'r')
    try { runClient(connection, image, 'psql', ['--no-password', '--no-psqlrc', '--single-transaction', '--set=ON_ERROR_STOP=1', '--set=VERBOSITY=sqlstate', '--file=-'], input, scratchOwner) }
    finally { closeSync(input) }
  } finally { scratch.close() }
}
