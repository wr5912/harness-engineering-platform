import { lstatSync, mkdirSync, mkdtempSync, readdirSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { loadBusinessAuthorityStore } from '@harness-engineering-platform/hep-business-control/postgres-authority'
import { requireInstalledPostgresConfiguration, setEnvironment } from '../../host/hep-context/contracts/environment.ts'
import { instanceStateRoot, workspaceLocalPath } from '../../host/hep-context/contracts/paths.ts'
import { backupWorkspaceDatabase } from './postgres-archive.mts'
import { requireInstalledPlatformGeneration } from '../../host/hep-context/contracts/installed-workspace-identity.ts'
import { corePostgresPaths } from './postgres-core.mts'
import { initializeWorkspaceDatabase, installationDatabaseDomains, verifyWorkspaceDatabaseAuthorities }
  from '@harness-engineering-platform/hep-persistence-postgres/installation-authority'
import { isInstanceName } from '@harness-engineering-platform/hep-persistence-postgres/instance-database'
import { instanceOperationIdPattern } from '@harness-engineering-platform/hep-persistence-postgres/instance-operation-history'
import { loadProgramInstanceBackend } from '@harness-engineering-platform/hep-persistence-postgres/instance-registration'
import { databaseUrlFile, hasRegisteredWorkspaces }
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

export async function verifyInstalledDatabaseAuthority(program: string, dataRoot: string) {
  requireInstalledPlatformGeneration(program, dataRoot)
  const configuration = requireInstalledPostgresConfiguration(program)
  await verifyWorkspaceDatabaseAuthorities(dataRoot, configuration.HEP_DATABASE_URL_FILE.value as string,
    configuration.HEP_MCP_PG_ENABLED.value === true)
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
  if (!await initializeWorkspaceDatabase(program, dataRoot, urlFile, archive, () => hasLegacyRecords(dataRoot))) {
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
