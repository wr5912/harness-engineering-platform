import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import type { domainMigration } from '@harness-engineering-platform/hep-persistence-postgres/domain-migration'

type Domain = 'audit' | 'instances'

const commonOptions = {
  root: { type: 'string' }, 'data-root': { type: 'string' }, 'url-file': { type: 'string' },
  'source-digest': { type: 'string' }, 'backup-file': { type: 'string' },
  apply: { type: 'boolean' }, reconcile: { type: 'boolean' }, 'dry-run': { type: 'boolean' }, json: { type: 'boolean' },
} as const

const instanceOptions = { activate: { type: 'boolean' }, 'refresh-projection': { type: 'boolean' },
  'operation-history': { type: 'boolean' } } as const
const modes = ['apply', 'activate', 'refresh-projection', 'dry-run', 'reconcile'] as const

function help(domain: Domain, reconcile = false) {
  if (domain === 'audit') {
    return 'hep data migrate-domain audit [--dry-run | --apply --source-digest SHA256 --backup-file 文件] [--data-root 目录] [--url-file 文件]\n'
      + 'hep data reconcile audit [--data-root 目录] [--url-file 文件] [--json]'
  }
  return reconcile ? 'hep data reconcile instances [--data-root 目录] [--url-file 文件]'
    : 'hep data migrate-domain instances [--dry-run | --apply --source-digest SHA256 --backup-file FILE | --activate --source-digest SHA256 --backup-file FILE | --refresh-projection] [--data-root 目录] [--url-file 文件]\n'
      + 'hep data migrate-domain instances --operation-history [--dry-run | --apply --source-digest SHA256 --backup-file FILE --url-file 所有者连接文件]'
}

function emit(receipt: object, failed = false) {
  console.log(JSON.stringify(receipt, null, 2))
  if (failed) process.exitCode = 1
}

function emitReconciliation(report: { issues: readonly unknown[] }, active: boolean) {
  const status = report.issues.length ? 'discrepancy' : active ? 'reconciled' : 'not_imported'
  emit({ status, ...report }, status !== 'reconciled')
}

async function invocation(domain: Domain, args: string[]) {
  const audit = domain === 'audit'
  const { values } = parseArgs({ args, allowPositionals: false, options: {
    ...commonOptions, ...(!audit ? instanceOptions : {}), help: { type: 'boolean', ...(audit ? { short: 'h' } : {}) },
  } })
  if (values.help) return { help: help(domain, values.reconcile) } as const

  const { defaultAssetRoot, defaultProgramRoot } = await import('@harness-engineering-platform/hep-context/paths')
  const root = resolve(values['data-root'] ?? defaultAssetRoot())
  const chosen = modes.filter(mode => values[mode])
  if (chosen.length > 1) throw new Error(audit ? '预览、导入和对账只能选择一项' : '对账、导入、激活、刷新与预览只能选择一项')
  const mode = chosen[0] ?? 'dry-run'
  const operationHistory = (values as { 'operation-history'?: boolean })['operation-history'] === true
  const archive = values['backup-file']
  if (archive && mode !== 'apply' && mode !== 'activate') {
    throw new Error(audit ? '--backup-file 仅用于正式导入审计域' : '--backup-file 仅用于导入或激活实例域')
  }
  const program = resolve(values.root ?? defaultProgramRoot())
  return { mode, root, archive, program, operationHistory, urlFile: values['url-file'], digest: values['source-digest'] } as const
}

async function reconcile(migration: ReturnType<typeof domainMigration>, domain: Domain, root: string, owner: string) {
  if (domain === 'audit') {
    const { reconcileAudit } = await migration.audit()
    const report = await reconcileAudit(root, owner)
    emitReconciliation(report, report.active)
  } else {
    const { reconcileInstanceRegistrations } = await migration.instances()
    const report = await reconcileInstanceRegistrations(root, owner)
    emitReconciliation(report, report.authority !== 'filesystem')
  }
}

async function reconcileOperations(options: { mode: string; root: string; program: string; archive?: string; digest?: string; urlFile?: string },
  migration: ReturnType<typeof domainMigration>) {
  const { mode, root, program, archive, digest, urlFile } = options
  if (mode !== 'dry-run' && mode !== 'apply') throw new Error('实例操作回执只支持预览和应用对账')
  const target = urlFile ?? await migration.databaseUrlFile(program)
  if (!target) throw new Error('实例操作回执对账需要 PostgreSQL 连接文件')
  const { previewInstanceOperationRecovery, recoverInstanceOperations } = await import('@harness-engineering-platform/hep-persistence-postgres/instance-cutover')
  if (mode === 'dry-run') {
    const report = await previewInstanceOperationRecovery(root, target)
    emit(report, report.conflicts.length > 0)
    return
  }
  if (!urlFile || !archive || !digest || !await migration.allowsSourceDigest(digest)) {
    throw new Error('应用实例操作回执对账需要预览来源摘要、数据库备份和所有者连接文件')
  }
  emit(await recoverInstanceOperations(root, urlFile, digest, { archive: resolve(archive), program }))
}

type MigrationOptions = Exclude<Awaited<ReturnType<typeof invocation>>, { help: string }>

async function applyDomainImport(domain: Domain, options: MigrationOptions, owner: string, migration: ReturnType<typeof domainMigration>) {
  const audit = domain === 'audit'
  const { mode, root, archive, digest, program } = options
  if (!digest || !await migration.allowsSourceDigest(digest)) {
    throw new Error(audit ? '应用导入需要预览回执中的 --source-digest' : '应用导入或激活需要预览回执中的 --source-digest')
  }
  if (!archive) throw new Error(audit ? '导入审计域需要由 hep db backup 生成的 --backup-file'
    : '导入或激活实例域需要由 hep db backup 生成的 --backup-file')
  const cutover = { archive: resolve(archive), program }
  if (audit) {
    const { importAudit } = await migration.audit()
    emit(await importAudit(root, owner, digest, cutover))
  } else {
    const apply = mode === 'apply' ? (await import('@harness-engineering-platform/hep-persistence-postgres/instance-cutover')).importInstances
      : (await migration.instances()).activateInstanceDatabase
    emit(await apply(root, owner, digest, cutover))
  }
}

async function migrateDomain(domain: Domain, options: MigrationOptions, migration: ReturnType<typeof domainMigration>) {
  const { mode, root, program } = options
  if (mode === 'dry-run') {
    const report = domain === 'audit' ? (await migration.audit()).planAuditImport(root)
      : (await import('@harness-engineering-platform/hep-persistence-postgres/instance-import-source')).planInstanceImport(root)
    emit({ status: 'planned', ...report }, report.issues.length > 0)
    return
  }
  const owner = options.urlFile ?? await migration.databaseUrlFile(program)
  if (!owner) throw new Error(domain === 'audit' ? '缺少审计域 PostgreSQL 连接文件'
    : mode === 'reconcile' ? '缺少实例域 PostgreSQL 连接文件' : '需要配置 PostgreSQL 应用连接文件')
  if (mode === 'reconcile') return reconcile(migration, domain, root, owner)
  if (mode === 'refresh-projection') {
    const { refreshInstanceGatewayProjection } = await migration.instances()
    emit({ status: 'projected', routes: await refreshInstanceGatewayProjection(root, owner) })
    return
  }
  await applyDomainImport(domain, options, owner, migration)
}

async function run(domain: Domain, args: string[]) {
  const options = await invocation(domain, args)
  if ('help' in options) { console.log(options.help); return }
  const { domainMigration: openMigration } = await import('@harness-engineering-platform/hep-persistence-postgres/domain-migration')
  const migration = openMigration(fileURLToPath(new URL('../..', import.meta.url)))
  return options.operationHistory ? reconcileOperations(options, migration) : migrateDomain(domain, options, migration)
}

const [domain, ...args] = process.argv.slice(2)
if (domain !== 'audit' && domain !== 'instances') throw new Error('未知数据迁移域')
try { await run(domain, args) }
catch (error) {
  const fallback = domain === 'audit' ? '审计域对账失败' : '实例域对账或导入失败'
  process.stderr.write(`hep data migrate-domain ${domain}: ${error instanceof Error ? error.message : fallback}\n`)
  process.exitCode = 1
}
