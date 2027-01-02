import { resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { defaultAssetRoot, defaultProgramRoot } from '../../packages/host/hep-context/contracts/paths.ts'
import { backupDigest, checkCutoverTarget, digestPattern, reject } from '@harness-engineering-platform/hep-persistence-postgres/cutover-evidence'
import { planMcpRegistryImport } from '@harness-engineering-platform/hep-deploy/mcp-registry-maintenance'
import { databaseUrlFile } from '@harness-engineering-platform/hep-persistence-postgres/postgres-store'

try {
  const { positionals, values } = parseArgs({ allowPositionals: true, options: {
    root: { type: 'string' }, 'data-root': { type: 'string' }, 'url-file': { type: 'string' },
    'backup-file': { type: 'string' }, 'source-digest': { type: 'string' }, json: { type: 'boolean' },
    help: { type: 'boolean', short: 'h' },
  } })
  if (values.help) {
    console.log('hep data cutover-check mcp --source-digest SHA256 --backup-file 文件 [--data-root 目录] [--url-file 文件] [--json]')
  } else {
    const [domain] = positionals
    const digest = values['source-digest']
    const archive = values['backup-file']
    if (domain !== 'mcp' || positionals.length !== 1) reject('cutover_domain_invalid', '请指定 MCP 域')
    if (!digest || !digestPattern.test(digest)) reject('cutover_report_missing', '需要人工核对过的迁移预览摘要 --source-digest')
    if (!archive) reject('cutover_backup_missing', '需要使用 hep db backup 生成的备份 --backup-file')
    const dataRoot = resolve(values['data-root'] ?? defaultAssetRoot())
    const program = resolve(values.root ?? defaultProgramRoot())
    const urlFile = values['url-file'] ?? databaseUrlFile(program)
    if (!urlFile) reject('cutover_database_unconfigured', '缺少目标 PostgreSQL 连接文件')
    const backupSha = backupDigest(resolve(archive))
    const target = await checkCutoverTarget(program, dataRoot, urlFile, domain, backupSha)
    const current = planMcpRegistryImport(dataRoot)
    if (current.source_digest !== digest) {
      reject('cutover_source_changed', '当前迁移预览有问题或与人工核对的摘要不符')
    }
    console.log(JSON.stringify({ status: 'checked', domain, ...target, backup_sha256: backupSha, source_digest: digest }, null, 2))
  }
} catch (error) {
  const code = (error as { code?: unknown }).code
  const message = error instanceof Error && typeof code === 'string' && code.startsWith('cutover_')
    ? error.message : '无法读取目标库或迁移来源，请先运行既有预览和数据库状态检查'
  console.log(JSON.stringify({ status: 'blocked', error: { code: typeof code === 'string' && code.startsWith('cutover_')
    ? code : 'cutover_check_failed', message } }, null, 2))
  process.exitCode = 1
}
