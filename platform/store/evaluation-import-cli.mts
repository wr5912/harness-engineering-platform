import { resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { defaultAssetRoot, defaultProgramRoot } from '../paths.mts'
import { planEvaluationImport, shaPattern } from './evaluation-source.mts'
import { activateEvaluation, importEvaluation, readEvaluationDecision, reconcileEvaluation } from './evaluation.mts'
import { databaseUrlFile } from './store.mts'

try {
  const { values } = parseArgs({ allowPositionals: false, options: {
    root: { type: 'string' }, 'data-root': { type: 'string' }, 'url-file': { type: 'string' },
    'source-digest': { type: 'string' }, apply: { type: 'boolean' }, activate: { type: 'boolean' }, reconcile: { type: 'boolean' },
    'export-decision': { type: 'string' }, 'dry-run': { type: 'boolean' }, json: { type: 'boolean' }, help: { type: 'boolean', short: 'h' },
  } })
  if (values.help) {
    console.log('hep data migrate-domain evaluation [--dry-run | --apply --source-digest SHA256 | --activate --source-digest SHA256]\n'
      + 'hep data reconcile evaluation [--data-root 目录] [--url-file 文件]\n'
      + 'hep eval export-decision <ID> [--data-root 目录] [--url-file 文件]\n'
      + '备份后预览，导入并复核两个存储的记录。激活后由平台安装配置 HEP_EVALUATION_PG_ENABLED 决定切换时点。')
  } else {
    const data = resolve(values['data-root'] ?? defaultAssetRoot())
    const modes = [values.apply, values.activate, values.reconcile, values['dry-run'], values['export-decision']].filter(Boolean)
    if (modes.length > 1) throw new Error('一次只允许预览、对账、导入、激活或导出中的一项')
    if (values.reconcile || values.apply || values.activate || values['export-decision']) {
      const file = values['url-file'] ?? databaseUrlFile(resolve(values.root ?? defaultProgramRoot()))
      if (!file) throw new Error('缺少评测域 PostgreSQL 连接文件')
      if (values['export-decision']) console.log(JSON.stringify(await readEvaluationDecision(data, file, values['export-decision']), null, 2))
      else if (values.reconcile) {
        const report = await reconcileEvaluation(data, file)
        console.log(JSON.stringify({ status: report.issues.length ? 'discrepancy' : 'reconciled', ...report }, null, 2))
        if (report.issues.length) process.exitCode = 1
      } else {
        const digest = values['source-digest']
        if (!digest || !shaPattern.test(digest)) throw new Error('导入与激活需要使用预览回执中的 --source-digest')
        console.log(JSON.stringify(values.apply ? await importEvaluation(data, file, digest) : await activateEvaluation(data, file, digest), null, 2))
      }
    } else {
      const report = planEvaluationImport(data)
      console.log(JSON.stringify({ status: 'planned', ...report }, null, 2))
      if (report.issues.length) process.exitCode = 1
    }
  }
} catch (error) {
  process.stderr.write('hep data evaluation: ' + (error instanceof Error ? error.message : '评测域操作失败') + '\n')
  process.exitCode = 1
}
