import { resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { defaultAssetRoot, defaultProgramRoot } from '../../packages/host/hep-context/contracts/paths.ts'
import { planAuditImport } from '@harness-engineering-platform/hep-persistence-postgres/audit'
import { backupDigest, checkCutoverTarget, digestPattern, domains, reject, type Domain } from '@harness-engineering-platform/hep-persistence-postgres/cutover-evidence'
import { planInstanceImport } from '@harness-engineering-platform/hep-persistence-postgres/instance-import-source'
import { planBusinessControlPostgresImport } from '@harness-engineering-platform/hep-business-control/postgres-maintenance'
import { planEvaluationImport } from '@harness-engineering-platform/hep-evaluation/legacy-evaluation'
import { planMcpRegistryImport } from '@harness-engineering-platform/hep-deploy/mcp-registry-maintenance'
import { databaseUrlFile } from '@harness-engineering-platform/hep-persistence-postgres/postgres-store'

type Plan = { source_digest: string; instance_binding_digest?: string; issues?: readonly unknown[]; instance_issues?: readonly unknown[] }
const plan: Record<Domain, (dataRoot: string, urlFile: string) => Plan | Promise<Plan>> = {
  instances: planInstanceImport, 'business-control': planBusinessControlPostgresImport,
  evaluation: planEvaluationImport, mcp: planMcpRegistryImport, audit: planAuditImport,
}
try {
  const { positionals, values } = parseArgs({ allowPositionals: true, options: {
    root: { type: 'string' }, 'data-root': { type: 'string' }, 'url-file': { type: 'string' },
    'backup-file': { type: 'string' }, 'source-digest': { type: 'string' }, 'instance-binding-digest': { type: 'string' }, json: { type: 'boolean' },
    help: { type: 'boolean', short: 'h' },
  } })
  if (values.help) {
    console.log('hep data cutover-check <instances|business-control|evaluation|mcp|audit> --source-digest SHA256 --backup-file 文件 [--data-root 目录] [--url-file 文件] [--json]')
    console.log('业务控制域还需传入 PostgreSQL 预览的 --instance-binding-digest SHA256。')
  } else {
    const [name] = positionals
    const domain = domains.find(value => value === name)
    const digest = values['source-digest']
    const bindingDigest = values['instance-binding-digest']
    const archive = values['backup-file']
    if (!domain || positionals.length !== 1) reject('cutover_domain_invalid', '请选择一个切换域')
    if (!digest || !digestPattern.test(digest)) reject('cutover_report_missing', '需要人工核对过的迁移预览摘要 --source-digest')
    if (domain === 'business-control' && (!bindingDigest || !digestPattern.test(bindingDigest))) {
      reject('cutover_report_missing', '业务控制域需要人工核对过的 PostgreSQL 预览实例绑定摘要 --instance-binding-digest')
    }
    if (!archive) reject('cutover_backup_missing', '需要使用 hep db backup 生成的备份 --backup-file')
    const dataRoot = resolve(values['data-root'] ?? defaultAssetRoot())
    const program = resolve(values.root ?? defaultProgramRoot())
    const urlFile = values['url-file'] ?? databaseUrlFile(program)
    if (!urlFile) reject('cutover_database_unconfigured', '缺少目标 PostgreSQL 连接文件')
    const backupSha = backupDigest(resolve(archive))
    const target = await checkCutoverTarget(program, dataRoot, urlFile, domain, backupSha)
    const current = await plan[domain](dataRoot, urlFile)
    if (current.issues?.length || current.instance_issues?.length || current.source_digest !== digest) {
      reject('cutover_source_changed', '当前迁移预览有问题或与人工核对的摘要不符')
    }
    if (domain === 'business-control' && current.instance_binding_digest !== bindingDigest) {
      reject('cutover_instance_binding_changed', '当前实例绑定或运行代次已变化，请重新预览并核对业务控制域')
    }
    console.log(JSON.stringify({ status: 'checked', domain, ...target, backup_sha256: backupSha, source_digest: digest,
      ...(current.instance_binding_digest ? { instance_binding_digest: current.instance_binding_digest } : {}) }, null, 2))
  }
} catch (error) {
  const code = (error as { code?: unknown }).code
  const message = error instanceof Error && typeof code === 'string' && code.startsWith('cutover_')
    ? error.message : '无法读取目标库或迁移来源，请先运行既有预览和数据库状态检查'
  console.log(JSON.stringify({ status: 'blocked', error: { code: typeof code === 'string' && code.startsWith('cutover_')
    ? code : 'cutover_check_failed', message } }, null, 2))
  process.exitCode = 1
}
