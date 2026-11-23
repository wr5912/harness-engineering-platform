import { resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { defaultAssetRoot, defaultProgramRoot } from '../paths.mts'
import { activateBusinessControl, backfillExternalBusinessControl, importBusinessControl, planBusinessControlImport, planBusinessControlPostgresImport,
  reconcileBusinessAuthority, refreshBusinessProjection } from './business-control.mts'
import { postgresInstanceRegistry } from './registration.mts'
import { databaseUrlFile } from './store.mts'

try {
  const { values } = parseArgs({ allowPositionals: false, options: {
    root: { type: 'string' }, 'data-root': { type: 'string' }, 'url-file': { type: 'string' },
    'source-digest': { type: 'string' }, apply: { type: 'boolean' }, activate: { type: 'boolean' }, 'dry-run': { type: 'boolean' },
    reconcile: { type: 'boolean' }, 'refresh-projection': { type: 'boolean' }, 'backfill-external': { type: 'boolean' },
    json: { type: 'boolean' }, help: { type: 'boolean' },
  } })
  if (values.help) {
    console.log(values.reconcile ? 'hep data reconcile business-control [--data-root 目录] [--url-file 文件]'
      : 'hep data migrate-domain business-control [--dry-run | --apply --source-digest SHA256 | --activate --source-digest SHA256 | --refresh-projection | --backfill-external [--apply --source-digest SHA256]] [--data-root 目录] [--url-file 文件]')
  } else {
    const dataRoot = resolve(values['data-root'] ?? defaultAssetRoot())
    const program = resolve(values.root ?? defaultProgramRoot())
    const connectionFile = () => {
      const file = values['url-file'] ?? databaseUrlFile(program)
      if (!file) throw new Error('缺少业务控制域 PostgreSQL 连接文件')
      return file
    }
    if ([values.apply, values.activate, values['dry-run'], values.reconcile, values['refresh-projection']].filter(Boolean).length > 1) {
      throw new Error('对账、导入、激活、刷新和预览只能选择一项')
    }
    if (values['backfill-external']) {
      if (values.activate || values.reconcile || values['refresh-projection']) throw new Error('外接补录只能预览或应用')
      const digest = values['source-digest']
      if (values.apply ? !digest || !/^[a-f0-9]{64}$/.test(digest) : digest !== undefined) {
        throw new Error('应用外接补录需要使用预览回执中的 --source-digest')
      }
      console.log(JSON.stringify(await backfillExternalBusinessControl(dataRoot, connectionFile(), digest), null, 2))
    } else if (values.apply || values.activate || values.reconcile || values['refresh-projection']) {
      const url = connectionFile()
      if (values.reconcile) {
        const report = await reconcileBusinessAuthority(dataRoot, url)
        console.log(JSON.stringify(report, null, 2))
        if (report.issues.length) process.exitCode = 1
      } else if (values['refresh-projection']) {
        console.log(JSON.stringify(await refreshBusinessProjection(dataRoot, url), null, 2))
      } else {
        const digest = values['source-digest']
        if (!digest || !/^[a-f0-9]{64}$/.test(digest)) throw new Error('导入或激活需要使用预览回执中的 --source-digest')
        const run = values.activate ? activateBusinessControl : importBusinessControl
        console.log(JSON.stringify(await run(dataRoot, url, digest), null, 2))
      }
    } else {
      const result = values['url-file'] !== undefined || postgresInstanceRegistry(program)
        ? await planBusinessControlPostgresImport(dataRoot, connectionFile()) : planBusinessControlImport(dataRoot)
      console.log(JSON.stringify({ status: 'planned', ...result }, null, 2))
      if (result.issues.length || result.instance_issues.length) process.exitCode = 1
    }
  }
} catch (error) {
  process.stderr.write('hep data migrate-domain business-control: ' + (error instanceof Error ? error.message : '业务控制迁移失败') + '\n')
  process.exitCode = 1
}
