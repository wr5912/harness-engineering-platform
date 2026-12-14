import { mkdirSync, mkdtempSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { loadBusinessAuthorityStore } from '@harness-engineering-platform/hep-business-control/postgres-authority'
import { activateBusinessControl, importBusinessControl, planBusinessControlImport, planBusinessControlPostgresImport }
  from '@harness-engineering-platform/hep-business-control/postgres-maintenance'
import { planEvaluationImport } from '@harness-engineering-platform/hep-evaluation/legacy-evaluation'
import { activateEvaluation, importEvaluation } from '@harness-engineering-platform/hep-evaluation/postgres-maintenance'
import { setEnvironment } from '../../host/hep-context/contracts/environment.ts'
import { workspaceLocalPath } from '../../host/hep-context/contracts/paths.ts'
import { backupWorkspaceDatabase } from './postgres-archive.mts'
import { corePostgresPaths } from './postgres-core.mts'
import { importInstances } from '@harness-engineering-platform/hep-persistence-postgres/instance-cutover'
import { planInstanceImport } from '@harness-engineering-platform/hep-persistence-postgres/instance-import-source'
import { loadProgramInstanceBackend } from '@harness-engineering-platform/hep-persistence-postgres/instance-registration'
import { databaseUrlFile, hasRegisteredWorkspaces } from '@harness-engineering-platform/hep-persistence-postgres/postgres-store'

const installedProgram = fileURLToPath(new URL('../../..', import.meta.url))

export type FreshDatabaseReport =
  | { status: 'activated', domains: ['instances', 'business-control', 'evaluation'] }
  | { status: 'requires-migration', reason: 'legacy-files' | 'registered-workspace' | 'external-database' }

function hasBusinessRecords(source: ReturnType<typeof planBusinessControlImport>) {
  return source.issues.length || source.instance_issues.length || source.restriction_version
    || source.sessions || source.restrictions || source.archived_sessions || source.archived_restrictions
    || source.external_sessions || source.external_invocations || source.external_registrations
    || source.external_management_receipts || source.external_audit_records
}

/** 在首次启动前使用正式备份、对账和激活流程接管没有旧记录的新工作区。 */
export async function activateFreshDatabase(program: string, dataRoot: string, image: string): Promise<FreshDatabaseReport> {
  const local = corePostgresPaths(dataRoot)
  if (databaseUrlFile(program) !== local.appUrlFile) return { status: 'requires-migration', reason: 'external-database' }

  const instances = planInstanceImport(dataRoot)
  const business = planBusinessControlImport(dataRoot)
  const evaluation = planEvaluationImport(dataRoot)
  if (instances.issues.length || instances.instances.length || hasBusinessRecords(business)
    || evaluation.issues.length || evaluation.runs.length || evaluation.decisions.length) {
    return { status: 'requires-migration', reason: 'legacy-files' }
  }

  if (await hasRegisteredWorkspaces(local.adminUrlFile)) return { status: 'requires-migration', reason: 'registered-workspace' }

  const urlFile = local.appUrlFile
  const backupRoot = workspaceLocalPath(dataRoot, 'backups', 'postgres')
  mkdirSync(backupRoot, { recursive: true, mode: 0o700 })
  const backupDirectory = mkdtempSync(join(backupRoot, 'fresh-install-'))
  const backup = async (domain: string) => {
    const { archive } = await backupWorkspaceDatabase(dataRoot, local.adminUrlFile, join(backupDirectory, domain + '.dump'), image)
    return { program, archive }
  }

  const { activateInstanceDatabase } = await loadProgramInstanceBackend(installedProgram, 'registry')
  const { refreshBusinessProjection } = await loadBusinessAuthorityStore(installedProgram)
  const instanceCutover = await backup('instances')
  await importInstances(dataRoot, urlFile, instances.source_digest, instanceCutover)
  await activateInstanceDatabase(dataRoot, urlFile, instances.source_digest, instanceCutover)
  setEnvironment({ root: program, entries: ['HEP_INSTANCE_PG_ENABLED=true'] })

  const bound = await planBusinessControlPostgresImport(dataRoot, urlFile)
  if (hasBusinessRecords(bound) || bound.source_digest !== business.source_digest) {
    throw new Error('安装期间业务控制旧数据发生变化，请保留安装并对账')
  }
  const businessCutover = { ...await backup('business-control'), instanceBindingDigest: bound.instance_binding_digest }
  await importBusinessControl(dataRoot, urlFile, bound.source_digest, businessCutover)
  await activateBusinessControl(dataRoot, urlFile, bound.source_digest, businessCutover)
  await refreshBusinessProjection(dataRoot, urlFile)
  setEnvironment({ root: program, entries: ['HEP_BUSINESS_CONTROL_PG_ENABLED=true'] })

  const evaluationCutover = await backup('evaluation')
  await importEvaluation(dataRoot, urlFile, evaluation.source_digest, evaluationCutover)
  await activateEvaluation(dataRoot, urlFile, evaluation.source_digest, evaluationCutover)
  setEnvironment({ root: program, entries: ['HEP_EVALUATION_PG_ENABLED=true'] })

  return { status: 'activated', domains: ['instances', 'business-control', 'evaluation'] }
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
