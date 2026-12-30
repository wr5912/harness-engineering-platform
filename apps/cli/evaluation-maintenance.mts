import { resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { defaultAssetRoot, defaultProgramRoot } from '@harness-engineering-platform/hep-context/paths'
import { readEvaluationDecisionSource } from '@harness-engineering-platform/hep-evaluation/evaluation-files'
import { reconcileEvaluation } from '@harness-engineering-platform/hep-evaluation/postgres-maintenance'
import { readEvaluationDecision, recordEvaluationDecision } from '@harness-engineering-platform/hep-persistence-postgres/evaluation-decisions'
import { evaluationDatabase } from '@harness-engineering-platform/hep-persistence-postgres/evaluation-registration'
import { databaseUrlFile } from '@harness-engineering-platform/hep-persistence-postgres/postgres-store'

async function main() {
  const { values } = parseArgs({ allowPositionals: false, options: {
    root: { type: 'string' }, 'data-root': { type: 'string' }, 'url-file': { type: 'string' },
    reconcile: { type: 'boolean' }, 'record-decision': { type: 'string' }, 'export-decision': { type: 'string' },
    json: { type: 'boolean' }, help: { type: 'boolean', short: 'h' },
  } })
  if (values.help) {
    console.log('hep data reconcile evaluation [--data-root 目录] [--url-file 文件]\n'
      + 'hep eval record-decision <JSON文件> [--root 程序根] [--data-root 目录]\n'
      + 'hep eval export-decision <ID> [--data-root 目录] [--url-file 文件]')
    return
  }
  const data = resolve(values['data-root'] ?? defaultAssetRoot()), program = resolve(values.root ?? defaultProgramRoot())
  const record = values['record-decision'], exportId = values['export-decision']
  if ([values.reconcile, record !== undefined, exportId !== undefined].filter(Boolean).length !== 1) {
    throw new Error('一次只能选择对账、登记或导出中的一项')
  }
  if (record !== undefined) {
    if (values['url-file'] !== undefined) throw new Error('Decision 登记使用已安装平台的 PostgreSQL 配置')
    const file = evaluationDatabase(program)
    if (!file) throw new Error('评测域 PostgreSQL 尚未启用')
    console.log(JSON.stringify(await recordEvaluationDecision(data, file, readEvaluationDecisionSource(resolve(record))), null, 2))
    return
  }
  const file = values['url-file'] ?? databaseUrlFile(program)
  if (!file) throw new Error('缺少评测域 PostgreSQL 连接文件')
  if (exportId !== undefined) {
    console.log(JSON.stringify(await readEvaluationDecision(data, file, exportId), null, 2))
    return
  }
  const report = await reconcileEvaluation(data, file)
  console.log(JSON.stringify({ status: report.issues.length ? 'discrepancy' : 'reconciled', ...report }, null, 2))
  if (report.issues.length) process.exitCode = 1
}

try { await main() }
catch (error) {
  process.stderr.write('hep data evaluation: ' + (error instanceof Error ? error.message : '评测域操作失败') + '\n')
  process.exitCode = 1
}
