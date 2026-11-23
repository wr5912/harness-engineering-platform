import { resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { defaultAssetRoot, defaultProgramRoot } from '../paths.mts'
import { importAudit, planAuditImport, reconcileAudit } from './audit.mts'
import { databaseUrlFile } from './store.mts'

try {
  const { values } = parseArgs({ allowPositionals: false, options: {
    root: { type: 'string' }, 'data-root': { type: 'string' }, 'url-file': { type: 'string' },
    'source-digest': { type: 'string' }, apply: { type: 'boolean' }, reconcile: { type: 'boolean' }, 'dry-run': { type: 'boolean' },
    json: { type: 'boolean' }, help: { type: 'boolean', short: 'h' },
  } })
  if (values.help) {
    console.log('hep data migrate-domain audit [--dry-run | --apply --source-digest SHA256] [--data-root 目录] [--url-file 文件]\n'
      + 'hep data reconcile audit [--data-root 目录] [--url-file 文件] [--json]')
  } else {
    const root = resolve(values['data-root'] ?? defaultAssetRoot())
    const modes = [values.apply, values.reconcile, values['dry-run']].filter(Boolean)
    if (modes.length > 1) throw new Error('预览、导入和对账只能选择一项')
    if (values.apply || values.reconcile) {
      const url = values['url-file'] ?? databaseUrlFile(resolve(values.root ?? defaultProgramRoot()))
      if (!url) throw new Error('缺少审计域 PostgreSQL 连接文件')
      if (values.reconcile) {
        const report = await reconcileAudit(root, url)
        const status = report.issues.length ? 'discrepancy' : report.active ? 'reconciled' : 'not_imported'
        console.log(JSON.stringify({ status, ...report }, null, 2))
        if (status !== 'reconciled') process.exitCode = 1
      } else {
        const digest = values['source-digest']
        if (!digest || !/^[a-f0-9]{64}$/.test(digest)) throw new Error('应用导入需要预览回执中的 --source-digest')
        console.log(JSON.stringify(await importAudit(root, url, digest), null, 2))
      }
    } else {
      const report = planAuditImport(root)
      console.log(JSON.stringify({ status: 'planned', ...report }, null, 2))
      if (report.issues.length) process.exitCode = 1
    }
  }
} catch (error) {
  process.stderr.write('hep data migrate-domain audit: ' + (error instanceof Error ? error.message : '审计域对账失败') + '\n')
  process.exitCode = 1
}
