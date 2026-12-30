import { chmodSync, constants, copyFileSync, lstatSync, readFileSync, writeFileSync } from 'node:fs'
import { hostname } from 'node:os'
import { join, resolve } from 'node:path'
import { loadEnvironment } from '@harness-engineering-platform/hep-context/environment'
import { workspaceIdentity } from '@harness-engineering-platform/hep-context/workspace'
import { recordWorkspaceAudit } from '@harness-engineering-platform/hep-persistence-postgres/audit'
import { requireInstalledPlatformGeneration } from '../../host/hep-context/contracts/installed-workspace-identity.ts'
import { allocatePublicationScratch } from '../../host/hep-context/contracts/migration-file.ts'
import { databaseUrlFile, inspectStoreSchema, readDatabaseUrl, sql, withReadStore, type createStore }
  from '@harness-engineering-platform/hep-persistence-postgres/postgres-store'
import { verifyWorkspaceArchive } from './postgres-archive.mts'

export { backupWorkspaceDatabase } from './postgres-archive.mts'
export {
  corePostgresImage, corePostgresPaths, corePostgresResources, initializeCorePostgres, purgeCorePostgres,
  startCorePostgres, stopCorePostgres, type CorePostgresPaths,
} from './postgres-core.mts'

type Database = ReturnType<typeof createStore>

async function databaseEndpoint(db: Database) {
  const { rows: [row] } = await sql<{ identity: string }>`select
    jsonb_build_array(datname, oid::text, current_setting('port'), extract(epoch from pg_postmaster_start_time()))::text as identity
    from pg_database where datname = current_database()`.execute(db)
  return row.identity
}

async function assertUnownedDatabaseIsEmpty(db: Database) {
  const { rows } = await sql<{ name: string }>`select c.relname as name from pg_class c join pg_namespace n on n.oid = c.relnamespace
    where n.nspname = 'hep' and c.relkind in ('r', 'p')
      and c.relname not in ('schema_revisions', 'workspaces', 'kysely_migration', 'kysely_migration_lock')`.execute(db)
  for (const { name } of rows) {
    const scope = name === 'audit_events'
      ? sql`where not (actor = 'local-operator' and object_kind in ('postgres-archive', 'postgres-schema'))` : sql``
    if ((await sql`select 1 from ${sql.id('hep', name)} ${scope} limit 1`.execute(db)).rows.length) {
      throw new Error('未登记的目标 PostgreSQL 已有现场数据，请核对归属')
    }
  }
}

export async function restoreWorkspacePostgres(program: string, data: string, urlFile: string, archive: string, image: string) {
  requireInstalledPlatformGeneration(program, data)
  const workspace = workspaceIdentity(data), host = hostname()
  const environment = loadEnvironment({ root: program })
  const source = resolve(archive), sidecar = source + '.sha256', configured = databaseUrlFile(program)
  if (!lstatSync(source, { throwIfNoEntry: false })?.isFile() || !lstatSync(sidecar, { throwIfNoEntry: false })?.isFile()
    || lstatSync(sidecar).size > 128) throw new Error('PostgreSQL 归档或校验和文件缺失或不符合要求')
  const scratch = allocatePublicationScratch(data)
  try {
    const targetUrl = join(scratch.path, 'restore.url'), applicationUrl = join(scratch.path, 'application.url')
    writeFileSync(targetUrl, readDatabaseUrl(urlFile) + '\n', { mode: 0o400 })
    if (configured) writeFileSync(applicationUrl, readDatabaseUrl(configured) + '\n', { mode: 0o400 })
    const input = join(scratch.path, 'restore.dump')
    writeFileSync(input + '.sha256', readFileSync(sidecar), { mode: 0o400 })
    copyFileSync(source, input, constants.COPYFILE_FICLONE | constants.COPYFILE_EXCL)
    chmodSync(input, 0o400)
    const approved = verifyWorkspaceArchive(input, image, workspace, host, environment.HEP_MCP_PG_ENABLED.value === true)
    await withReadStore(targetUrl, async db => {
      if ((await inspectStoreSchema(db)).state !== 'ready') throw new Error('请先准备当前程序的目标 PostgreSQL schema')
      const expected = configured && await withReadStore(applicationUrl, databaseEndpoint)
      if (!expected || await databaseEndpoint(db) !== expected) throw new Error('目标 PostgreSQL 与当前平台连接配置不一致')
      const { rows } = await sql<{ id: string; root: string; host: string }>`select id, root, host from hep.workspaces`.execute(db)
      if (!rows.length) {
        await assertUnownedDatabaseIsEmpty(db)
        return
      }
      if (rows.length !== 1 || rows[0].id !== workspace.id || rows[0].root !== workspace.root || rows[0].host !== host) {
        throw new Error('目标 PostgreSQL 归属与当前工作区、数据根或主机不一致')
      }
    })
    const { loadPostgresProjections } = await import('./postgres-projection-entry.mts')
    const projections = await loadPostgresProjections(program, true)
    await projections.restoreAuthoritativePostgres(program, data, targetUrl, input, image, false, approved)
    await recordWorkspaceAudit(data, targetUrl, { actor: 'local-operator', action: 'restore',
      objectKind: 'postgres-archive', objectId: approved, outcome: 'succeeded' })
    return { archive: source, sha256: approved }
  } finally { scratch.close() }
}
