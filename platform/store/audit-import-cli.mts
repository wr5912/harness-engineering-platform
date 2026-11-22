import { resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { defaultAssetRoot, defaultProgramRoot } from '../paths.mts'
import { importAudit, planAuditImport } from './audit.mts'
import { databaseUrlFile } from './store.mts'

try {
  const { values } = parseArgs({ allowPositionals: false, options: {
    root: { type: 'string' }, 'data-root': { type: 'string' }, 'url-file': { type: 'string' },
    'source-digest': { type: 'string' }, apply: { type: 'boolean' }, 'dry-run': { type: 'boolean' },
    json: { type: 'boolean' }, help: { type: 'boolean' },
  } })
  if (values.help) {
    console.log('hep data migrate-domain audit [--dry-run | --apply --source-digest SHA256] [--data-root 目录] [--url-file 文件]')
  } else {
    const root = resolve(values['data-root'] ?? defaultAssetRoot())
    if (values.apply) {
      const digest = values['source-digest']
      if (values['dry-run'] || !digest || !/^[a-f0-9]{64}$/.test(digest)) throw new Error('应用导入需要预览回执中的 --source-digest')
      const url = values['url-file'] ?? databaseUrlFile(resolve(values.root ?? defaultProgramRoot()))
      if (!url) throw new Error('缺少审计域 PostgreSQL 连接文件')
      console.log(JSON.stringify(await importAudit(root, url, digest), null, 2))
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
