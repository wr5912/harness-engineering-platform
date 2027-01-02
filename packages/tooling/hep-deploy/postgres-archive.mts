import { spawnSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { closeSync, constants, linkSync, openSync, readFileSync, rmSync, unlinkSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve, sep } from 'node:path'
import { sha256Descriptor, sha256File } from '@harness-engineering-platform/hep-context/sha256-file'
import { composeProcessEnvironment } from '../../host/hep-context/contracts/docker-process-environment.ts'
import { installationDomainDigest } from '../../host/hep-context/contracts/installed-workspace-identity.ts'
import { installationDatabaseDomains } from '@harness-engineering-platform/hep-persistence-postgres/installation-authority'
import { recordWorkspaceBackup } from '@harness-engineering-platform/hep-persistence-postgres/audit'
import { expectedStoreRevisions, postgresConnectionParameters, readDatabaseUrl } from '@harness-engineering-platform/hep-persistence-postgres/postgres-store'
import { defaultProgramRoot, sameDirectoryMount } from '@harness-engineering-platform/hep-context/paths'
import { allocatePublicationScratch, withPublicationScratch } from '../../host/hep-context/contracts/migration-file.ts'
import { installationStdio } from './fsutil.mts'

export const postgresImage = 'postgres:17-alpine'

type DbArchive = { archive: string; sha256: string }
type BackupScratch = string | { owner: string; operationDirectory: string }

function runClient(connection: string, image: string, command: 'pg_dump' | 'pg_restore' | 'psql', args: string[], data: number,
  scratchOwner = defaultProgramRoot()) {
  const { host, port, database, user, password, sslMode } = postgresConnectionParameters(connection)
  const pg = {
    PGHOST: host,
    PGPORT: port, PGUSER: user, PGDATABASE: database, PGSSLMODE: sslMode,
    PGCONNECT_TIMEOUT: '5',
    PGPASSFILE: '/run/secrets/hep_pgpass',
  }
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
  if (!sameDirectoryMount(temporary, dirname(archive))) throw new Error('PostgreSQL 归档与 .tmp 须位于同一文件系统')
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
  scratchOwner = defaultProgramRoot(), approvedDigest?: string): DbArchive {
  const archive = resolve(input)
  const descriptor = openSync(archive, constants.O_RDONLY | constants.O_NOFOLLOW)
  try {
    const sha256 = validateArchiveChecksum(archive, descriptor, approvedDigest)
    beforeRestore?.()
    const connection = readDatabaseUrl(urlFile)
    if (replaceSchema) restorePreviousSchema(connection, image, descriptor, scratchOwner)
    else runClient(connection, image, 'pg_restore', [
      '--single-transaction', '--exit-on-error', '--clean', '--if-exists', '--no-owner', '--no-password',
      ...(approvedDigest ? ['--schema=hep'] : []), '--dbname', '',
    ], descriptor, scratchOwner)
    return { archive, sha256 }
  } finally {
    closeSync(descriptor)
  }
}

function validateArchiveChecksum(archive: string, descriptor: number, approvedDigest?: string) {
  const sha256 = sha256Descriptor(descriptor)
  const expected = readFileSync(archive + '.sha256', 'utf8').trim()
  if (sha256 !== expected || (approvedDigest !== undefined && sha256 !== approvedDigest)) throw new Error('PostgreSQL 备份校验和不一致')
  return sha256
}

type ArchiveRow = Record<string, string>

function archiveTable(decoded: string, table: 'workspaces' | 'domain_imports' | 'schema_revisions'): ArchiveRow[] {
  const pattern = /^COPY hep\.(workspaces|domain_imports|schema_revisions) \(([^\n]+)\) FROM stdin;\r?\n([\s\S]*?)^\\\.\r?$/gm
  const sections = [...decoded.matchAll(pattern)].filter(section => section[1] === table)
  if (sections.length !== 1) throw new Error('备份缺少当前 PostgreSQL 安装登记')
  const [, , header, body] = sections[0]
  const fields = header.split(', ')
  return body.split(/\r?\n/u).filter(Boolean).map(line => {
    const values = line.split('\t')
    if (values.length !== fields.length) throw new Error('备份的 PostgreSQL 安装登记格式无效')
    return Object.fromEntries(fields.map((field, index) => [field, values[index]]))
  })
}

function archiveText(value: string) {
  const escapes: Record<string, string> = {
    '\\': '\\\\', '\t': '\\t', '\n': '\\n', '\r': '\\r', '\b': '\\b', '\f': '\\f', '\v': '\\v',
  }
  return value.replace(/[\\\t\n\r\b\f\v]/gu, character => escapes[character])
}

/** 仅读取归档内的 PostgreSQL 登记，预检不连接目标数据库。 */
export function verifyWorkspaceArchive(input: string, image: string, workspace: { id: string; root: string }, host: string, mcp: boolean) {
  const archive = resolve(input)
  const descriptor = openSync(archive, constants.O_RDONLY | constants.O_NOFOLLOW)
  try {
    const sha256 = validateArchiveChecksum(archive, descriptor)
    const decoded = spawnSync('docker', ['run', '--rm', '--interactive', '--network', 'none', '--pull', 'never', image,
      'pg_restore', '--data-only', '--schema=hep', '--table=workspaces', '--table=domain_imports', '--table=schema_revisions', '--file=-'], {
      stdio: installationStdio([descriptor, 'pipe', 'pipe']), encoding: 'utf8', maxBuffer: 512 * 1024, timeout: 60_000,
    })
    if (decoded.error || decoded.status !== 0) throw new Error('无法读取 PostgreSQL 备份的安装身份')
    const owners = archiveTable(decoded.stdout, 'workspaces')
    if (owners.length !== 1 || owners[0].id !== archiveText(workspace.id)
      || owners[0].root !== archiveText(workspace.root) || owners[0].host !== archiveText(host)) {
      throw new Error('PostgreSQL 备份归属与当前工作区、数据根或主机不一致')
    }
    const domains = archiveTable(decoded.stdout, 'domain_imports')
    if (domains.some(row => row.workspace_id !== archiveText(workspace.id))
      || !installationDatabaseDomains.every(domain => domains.some(row => row.domain === domain && row.activated_at && row.activated_at !== '\\N'
        && row.source_digest === installationDomainDigest(workspace, host, domain)))) {
      throw new Error('PostgreSQL 备份缺少当前安装代际的活动域登记')
    }
    const mcpActive = domains.some(row => row.domain === 'mcp' && row.activated_at && row.activated_at !== '\\N')
    if (mcpActive !== mcp) throw new Error('PostgreSQL 备份的 MCP 权威与当前安装配置不一致')
    const revisions = archiveTable(decoded.stdout, 'schema_revisions')
    const expected = expectedStoreRevisions()
    if (revisions.length !== expected.length
      || !expected.every(revision => revisions.some(row => row.name === revision.name && row.sha256 === revision.sha256))) {
      throw new Error('PostgreSQL 备份的 schema 修订与当前程序不一致')
    }
    return sha256
  } finally { closeSync(descriptor) }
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
