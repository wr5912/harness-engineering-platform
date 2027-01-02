import { hostname } from 'node:os'
import { installationDomainDigest } from '@harness-engineering-platform/hep-context/installed-workspace-identity'
import { workspaceIdentity } from '@harness-engineering-platform/hep-context/workspace'
import { appendAuditEvent } from './audit.ts'
import { backupDigest, readCutoverTarget } from './cutover-evidence.ts'
import { createStore, inspectStoreSchema, readDatabaseUrl, sql, withReadStore } from './postgres-store.ts'

export const installationDatabaseDomains = ['instances', 'business-control', 'evaluation', 'audit'] as const
const workspaceDatabaseLock = sql`hashtextextended('hep:initialize-native-workspace', 0)`

export async function initializeWorkspaceDatabase(program: string, dataRoot: string, urlFile: string,
  archive: string | undefined, hasLegacySources: () => boolean) {
  const workspace = workspaceIdentity(dataRoot), host = hostname()
  const db = createStore(readDatabaseUrl(urlFile))
  const receipts = installationDatabaseDomains.map(domain => ({
    domain, digest: installationDomainDigest(workspace, host, domain),
  }))
  try {
    return await db.transaction().execute(async transaction => {
      await sql`select pg_advisory_xact_lock(${workspaceDatabaseLock})`.execute(transaction)
      const { rows: owners } = await sql<{ id: string; root: string; host: string }>`select id, root, host from hep.workspaces`.execute(transaction)
      if (owners.length) {
        if (owners.length !== 1 || owners[0].id !== workspace.id || owners[0].root !== workspace.root || owners[0].host !== host) return false
        const { rows: current } = await sql<{ domain: string; source_digest: string }>`select domain, source_digest from hep.domain_imports
          where workspace_id = ${workspace.id} and row_count = 0 and activated_at is not null`.execute(transaction)
        return receipts.every(item => current.some(row => row.domain === item.domain && row.source_digest === item.digest))
      }
      if (!archive || hasLegacySources()) return false
      const sha = backupDigest(archive)
      const target = await readCutoverTarget(transaction, workspace, 'instances', program, sha)
      await sql`insert into hep.workspaces (id, root, host) values (${workspace.id}, ${workspace.root}, ${host})`.execute(transaction)
      await sql`insert into hep.business_control_epochs (workspace_id, restriction_version) values (${workspace.id}, 0)`.execute(transaction)
      for (const { domain, digest } of receipts) {
        const externalAuthority = domain === 'business-control'
        await sql`insert into hep.domain_imports (workspace_id, domain, source_digest, row_count, activated_at,
          external_access_imported, external_management_imported, external_audit_imported)
          values (${workspace.id}, ${domain}, ${digest}, 0, clock_timestamp(),
            ${externalAuthority}, ${externalAuthority}, ${externalAuthority})`.execute(transaction)
        await appendAuditEvent(transaction, workspace.id, { actor: 'local-operator', action: 'initialize',
          objectKind: domain + '-domain', objectId: digest, outcome: 'activated',
          detail: { backup_sha256: sha, backup_audit_id: target.backup_audit_id } })
      }
      if (hasLegacySources()) throw new Error('新工作区在初始化期间发现存量文件，数据库事务已取消')
      return true
    })
  } finally { await db.destroy() }
}

export async function verifyWorkspaceDatabaseAuthorities(dataRoot: string, urlFile: string, mcpEnabled: boolean) {
  const workspace = workspaceIdentity(dataRoot), host = hostname()
  await withReadStore(urlFile, async db => {
    const { rows } = await sql<{ domain: string; source_digest: string; empty_baseline: boolean }>`select
      d.domain, d.source_digest, d.row_count = 0 as empty_baseline
      from hep.workspaces w join hep.domain_imports d on w.id = d.workspace_id
      where w.id = ${workspace.id} and w.root = ${workspace.root} and w.host = ${host} and d.activated_at is not null`.execute(db)
    const unverified = installationDatabaseDomains.find(domain => !rows.some(row => row.domain === domain && row.empty_baseline
      && row.source_digest === installationDomainDigest(workspace, host, domain)))
    if (unverified) throw new Error('当前安装的 PostgreSQL 域回执无法核验：' + unverified)
    if (mcpEnabled && !rows.some(row => row.domain === 'mcp')) {
      throw new Error('当前安装的 MCP PostgreSQL 权威尚未启用')
    }
  })
}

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

export function withWorkspaceRestoreAuthority<T>(workspace: ReturnType<typeof workspaceIdentity>, host: string,
  targetUrl: string, applicationUrl: string | undefined, restore: () => Promise<T>) {
  // 会话锁跨越归属核对、pg_restore、投影及审计，不保留会阻塞归档 DDL 的查询事务。
  return withReadStore(targetUrl, db => db.connection().execute(async connection => {
    await sql`select pg_advisory_lock(${workspaceDatabaseLock})`.execute(connection)
    try {
      if ((await inspectStoreSchema(connection)).state !== 'ready') throw new Error('请先准备当前程序的目标 PostgreSQL schema')
      const expected = applicationUrl && await withReadStore(applicationUrl, databaseEndpoint)
      if (!expected || await databaseEndpoint(connection) !== expected) throw new Error('目标 PostgreSQL 与当前平台连接配置不一致')
      const { rows } = await sql<{ id: string; root: string; host: string }>`select id, root, host from hep.workspaces`.execute(connection)
      if (!rows.length) await assertUnownedDatabaseIsEmpty(connection)
      else if (rows.length !== 1 || rows[0].id !== workspace.id || rows[0].root !== workspace.root || rows[0].host !== host) {
        throw new Error('目标 PostgreSQL 归属与当前工作区、数据根或主机不一致')
      }
      return await restore()
    } finally {
      await sql`select pg_advisory_unlock(${workspaceDatabaseLock})`.execute(connection)
    }
  }))
}
