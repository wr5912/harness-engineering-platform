import { resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { defaultAssetRoot, defaultProgramRoot } from '@harness-engineering-platform/hep-context/paths'
import { planEvaluationImport, readEvaluationDecisionSource } from '@harness-engineering-platform/hep-evaluation/legacy-evaluation'
import { activateEvaluation, importEvaluation, reconcileEvaluation } from '@harness-engineering-platform/hep-evaluation/postgres-maintenance'
import { readEvaluationDecision, recordEvaluationDecision } from '@harness-engineering-platform/hep-persistence-postgres/evaluation-decisions'
import { shaPattern } from '@harness-engineering-platform/hep-persistence-postgres/evaluation-format'
import { evaluationDatabase } from '@harness-engineering-platform/hep-persistence-postgres/evaluation-registration'
import { databaseUrlFile } from '@harness-engineering-platform/hep-persistence-postgres/postgres-store'

function writeEvaluation(data: string, file: string, program: string, activate: boolean, digest?: string, archive?: string) {
  if (!digest || !shaPattern.test(digest)) throw new Error('导入与激活需要使用预览回执中的 --source-digest')
  if (!archive) throw new Error('导入与激活需要由 hep db backup 生成的 --backup-file')
  const cutover = { archive: resolve(archive), program }
  return activate ? activateEvaluation(data, file, digest, cutover) : importEvaluation(data, file, digest, cutover)
}

async function main() {
  const values = parseArgs({ allowPositionals: false, options: {
    root: { type: 'string' }, 'data-root': { type: 'string' }, 'url-file': { type: 'string' },
    'source-digest': { type: 'string' }, 'backup-file': { type: 'string' },
    apply: { type: 'boolean' }, activate: { type: 'boolean' }, reconcile: { type: 'boolean' },
    'record-decision': { type: 'string' }, 'export-decision': { type: 'string' }, 'dry-run': { type: 'boolean' },
    json: { type: 'boolean' }, help: { type: 'boolean', short: 'h' },
  } }).values
  if (values.help) {
    console.log('hep data migrate-domain evaluation [--dry-run | --apply --source-digest SHA256 --backup-file FILE | --activate --source-digest SHA256 --backup-file FILE]\n'
      + 'hep data reconcile evaluation [--data-root 目录] [--url-file 文件]\n'
      + 'hep eval record-decision <JSON文件> [--root 程序根] [--data-root 目录]\n'
      + 'hep eval export-decision <ID> [--data-root 目录] [--url-file 文件]\n'
      + '备份后预览，导入并复核两个存储的记录。激活后由平台安装配置 HEP_EVALUATION_PG_ENABLED 决定切换时点。')
    return
  }
  const data = resolve(values['data-root'] ?? defaultAssetRoot())
  const program = resolve(values.root ?? defaultProgramRoot())
  const record = values['record-decision']
  const modes = [values.apply, values.activate, values.reconcile, values['dry-run'], values['export-decision'], record !== undefined].filter(Boolean)
  if (modes.length > 1) throw new Error('一次只允许预览、对账、导入、激活、登记或导出中的一项')
  if (values['backup-file'] !== undefined && !values.apply && !values.activate) throw new Error('--backup-file 仅用于导入或激活评测域')
  if (record !== undefined) {
    if (values['url-file'] !== undefined) throw new Error('Decision 登记使用已安装平台的 PostgreSQL 配置')
    const file = evaluationDatabase(program)
    if (!file) throw new Error('评测域 PostgreSQL 尚未启用')
    console.log(JSON.stringify(await recordEvaluationDecision(data, file, readEvaluationDecisionSource(resolve(record))), null, 2))
    return
  }
  if (!values.reconcile && !values.apply && !values.activate && !values['export-decision']) {
    const report = planEvaluationImport(data)
    console.log(JSON.stringify({ status: 'planned', ...report }, null, 2))
    if (report.issues.length) process.exitCode = 1
    return
  }
  const file = values['url-file'] ?? databaseUrlFile(program)
  if (!file) throw new Error('缺少评测域 PostgreSQL 连接文件')
  if (values['export-decision']) {
    console.log(JSON.stringify(await readEvaluationDecision(data, file, values['export-decision']), null, 2))
    return
  }
  if (values.reconcile) {
    const report = await reconcileEvaluation(data, file)
    console.log(JSON.stringify({ status: report.issues.length ? 'discrepancy' : 'reconciled', ...report }, null, 2))
    if (report.issues.length) process.exitCode = 1
    return
  }
  const report = await writeEvaluation(data, file, program, values.activate === true, values['source-digest'], values['backup-file'])
  console.log(JSON.stringify(report, null, 2))
}

try {
  await main()
} catch (error) {
  process.stderr.write('hep data evaluation: ' + (error instanceof Error ? error.message : '评测域操作失败') + '\n')
  process.exitCode = 1
}
