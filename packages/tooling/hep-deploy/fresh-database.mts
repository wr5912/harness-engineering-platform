import { lstatSync, mkdirSync, mkdtempSync, readdirSync } from 'node:fs'
import { hostname } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { loadBusinessAuthorityStore } from '@harness-engineering-platform/hep-business-control/postgres-authority'
import { requireInstalledPostgresConfiguration, setEnvironment } from '../../host/hep-context/contracts/environment.ts'
import { instanceStateRoot, workspaceLocalPath } from '../../host/hep-context/contracts/paths.ts'
import { workspaceIdentity } from '../../host/hep-context/contracts/workspace.ts'
import { backupWorkspaceDatabase, installationDatabaseDomains } from './postgres-archive.mts'
import { installationDomainDigest, requireInstalledPlatformGeneration } from '../../host/hep-context/contracts/installed-workspace-identity.ts'
import { corePostgresPaths } from './postgres-core.mts'
import { appendAuditEvent } from '@harness-engineering-platform/hep-persistence-postgres/audit'
import { backupDigest, readCutoverTarget } from '@harness-engineering-platform/hep-persistence-postgres/cutover-evidence'
import { isInstanceName } from '@harness-engineering-platform/hep-persistence-postgres/instance-database'
import { instanceOperationIdPattern } from '@harness-engineering-platform/hep-persistence-postgres/instance-operation-history'
import { loadProgramInstanceBackend } from '@harness-engineering-platform/hep-persistence-postgres/instance-registration'
import { createStore, databaseUrlFile, hasRegisteredWorkspaces, readDatabaseUrl, sql, withReadStore }
  from '@harness-engineering-platform/hep-persistence-postgres/postgres-store'

const installedProgram = fileURLToPath(new URL('../../..', import.meta.url))
export type FreshDatabaseReport =
  | { status: 'activated', domains: [...typeof installationDatabaseDomains] }
  | { status: 'requires-migration', reason: 'legacy-files' | 'registered-workspace' | 'external-database' }

function containsLegacySource(directory: string, check: (name: string) => boolean) {
  try { return readdirSync(directory).some(check) }
  catch (error) { return (error as NodeJS.ErrnoException).code !== 'ENOENT' }
}

function hasLegacyRecords(dataRoot: string) {
  if (lstatSync(workspaceLocalPath(dataRoot, 'business-control', 'state.json'), { throwIfNoEntry: false })) return true
  const instances = instanceStateRoot(dataRoot)
  if (containsLegacySource(instances, name => {
    if (!isInstanceName(name)) return false
    const directory = join(instances, name)
    const entry = lstatSync(directory, { throwIfNoEntry: false })
    return Boolean(entry?.isSymbolicLink() || entry?.isDirectory() && lstatSync(join(directory, 'instance.json'), { throwIfNoEntry: false }))
  })) return true
  const evaluationRoot = join(dataRoot, 'evolution')
  if (['runs', 'decisions'].some(name => containsLegacySource(join(evaluationRoot, name), entry => entry !== '.gitkeep'))) return true
  if (containsLegacySource(workspaceLocalPath(dataRoot, 'external-instances'), name => name !== '.gitkeep')) return true
  return containsLegacySource(workspaceLocalPath(dataRoot, 'instance-operations'),
    name => instanceOperationIdPattern.test(name.split('.')[0]))
}

async function initializeDomains(program: string, dataRoot: string, urlFile: string, archive?: string) {
  const workspace = workspaceIdentity(dataRoot), host = hostname()
  const db = createStore(readDatabaseUrl(urlFile))
  const receipts = installationDatabaseDomains.map(domain => ({
    domain, digest: installationDomainDigest(workspace, host, domain),
  }))
  try {
    return await db.transaction().execute(async transaction => {
      await sql`select pg_advisory_xact_lock(hashtextextended('hep:initialize-native-workspace', 0))`.execute(transaction)
      const { rows: owners } = await sql<{ id: string; root: string; host: string }>`select id, root, host from hep.workspaces`.execute(transaction)
      if (owners.length) {
        if (owners.length !== 1 || owners[0].id !== workspace.id || owners[0].root !== workspace.root || owners[0].host !== host) return false
        const { rows: current } = await sql<{ domain: string; source_digest: string }>`select domain, source_digest from hep.domain_imports
          where workspace_id = ${workspace.id} and row_count = 0 and activated_at is not null`.execute(transaction)
        return receipts.every(item => current.some(row => row.domain === item.domain && row.source_digest === item.digest))
      }
      if (!archive || hasLegacyRecords(dataRoot)) return false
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
      if (hasLegacyRecords(dataRoot)) throw new Error('新工作区在初始化期间发现存量文件，数据库事务已取消')
      return true
    })
  } finally { await db.destroy() }
}

export async function verifyInstalledDatabaseAuthority(program: string, dataRoot: string) {
  requireInstalledPlatformGeneration(program, dataRoot)
  const configuration = requireInstalledPostgresConfiguration(program)
  const workspace = workspaceIdentity(dataRoot), host = hostname()
  await withReadStore(configuration.HEP_DATABASE_URL_FILE.value as string, async db => {
    const { rows } = await sql<{ domain: string; source_digest: string; empty_baseline: boolean }>`select
      d.domain, d.source_digest, d.row_count = 0 as empty_baseline
      from hep.workspaces w join hep.domain_imports d on w.id = d.workspace_id
      where w.id = ${workspace.id} and w.root = ${workspace.root} and w.host = ${host} and d.activated_at is not null`.execute(db)
    const unverified = installationDatabaseDomains.find(domain => !rows.some(row => row.domain === domain && row.empty_baseline
      && row.source_digest === installationDomainDigest(workspace, host, domain)))
    if (unverified) throw new Error('当前安装的 PostgreSQL 域回执无法核验：' + unverified)
    if (configuration.HEP_MCP_PG_ENABLED.value === true && !rows.some(row => row.domain === 'mcp')) {
      throw new Error('当前安装的 MCP PostgreSQL 权威尚未启用')
    }
  })
}

/** 新装直接建立空白 PostgreSQL 权威，所有域在同一事务启用。 */
export async function activateFreshDatabase(program: string, dataRoot: string, image: string): Promise<FreshDatabaseReport> {
  const local = corePostgresPaths(dataRoot)
  if (databaseUrlFile(program) !== local.appUrlFile) return { status: 'requires-migration', reason: 'external-database' }
  if (hasLegacyRecords(dataRoot)) return { status: 'requires-migration', reason: 'legacy-files' }
  let archive: string | undefined
  if (!await hasRegisteredWorkspaces(local.adminUrlFile)) {
    const backupRoot = workspaceLocalPath(dataRoot, 'backups', 'postgres')
    mkdirSync(backupRoot, { recursive: true, mode: 0o700 })
    const backupDirectory = mkdtempSync(join(backupRoot, 'fresh-install-'))
    archive = (await backupWorkspaceDatabase(dataRoot, local.adminUrlFile, join(backupDirectory, 'initial.dump'), image)).archive
  }
  const urlFile = local.appUrlFile
  if (!await initializeDomains(program, dataRoot, urlFile, archive)) {
    return { status: 'requires-migration', reason: 'registered-workspace' }
  }
  const { refreshInstanceGatewayProjection } = await loadProgramInstanceBackend(installedProgram, 'registry')
  const { refreshBusinessProjection } = await loadBusinessAuthorityStore(installedProgram)
  await refreshInstanceGatewayProjection(dataRoot, urlFile)
  await refreshBusinessProjection(dataRoot, urlFile)
  setEnvironment({ root: program, entries: ['HEP_INSTANCE_PG_ENABLED=true', 'HEP_BUSINESS_CONTROL_PG_ENABLED=true', 'HEP_EVALUATION_PG_ENABLED=true'] })
  return { status: 'activated', domains: [...installationDatabaseDomains] }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const [program, dataRoot, image] = process.argv.slice(2)
    if (!program || !dataRoot || !image) throw new Error('缺少安装程序根、数据根或 PostgreSQL 镜像')
    process.stdout.write(JSON.stringify(await activateFreshDatabase(program, dataRoot, image)) + '\n')
  } catch (error) {
    process.stderr.write('全新工作区 PostgreSQL 启用失败，请对照已保留的备份和激活回执：' + (error instanceof Error ? error.message : String(error)) + '\n')
    process.exitCode = 1
  }
}
