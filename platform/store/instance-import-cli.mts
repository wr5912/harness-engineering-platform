import { resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { defaultAssetRoot, defaultProgramRoot } from '../paths.mts'
import { activateInstanceDatabase, importInstances, planInstanceImport, reconcileInstanceRegistrations, refreshInstanceGatewayProjection } from './instances.mts'
import { digestPattern } from './cutover-evidence.mts'
import { databaseUrlFile } from './store.mts'

try {
  const { values } = parseArgs({ allowPositionals: false, options: {
    root: { type: 'string' }, 'data-root': { type: 'string' }, 'url-file': { type: 'string' },
    'source-digest': { type: 'string' }, 'backup-file': { type: 'string' }, apply: { type: 'boolean' }, activate: { type: 'boolean' },
    'refresh-projection': { type: 'boolean' }, 'dry-run': { type: 'boolean' }, reconcile: { type: 'boolean' },
    json: { type: 'boolean' }, help: { type: 'boolean' },
  } })
  if (values.help) {
    console.log(values.reconcile ? 'hep data reconcile instances [--data-root 目录] [--url-file 文件]'
      : 'hep data migrate-domain instances [--dry-run | --apply --source-digest SHA256 --backup-file FILE | --activate --source-digest SHA256 --backup-file FILE | --refresh-projection] [--data-root 目录] [--url-file 文件]')
  } else {
    const data = resolve(values['data-root'] ?? defaultAssetRoot())
    let receipt
    const modes = [values.apply, values.activate, values['refresh-projection'], values['dry-run'], values.reconcile].filter(Boolean)
    if (modes.length > 1) throw new Error('对账、导入、激活、刷新与预览只能选择一项')
    if (values['backup-file'] && !values.apply && !values.activate) throw new Error('--backup-file 仅用于导入或激活实例域')
    if (values.reconcile) {
      const owner = values['url-file'] ?? databaseUrlFile(resolve(values.root ?? defaultProgramRoot()))
      if (!owner) throw new Error('缺少实例域 PostgreSQL 连接文件')
      const report = await reconcileInstanceRegistrations(data, owner)
      const status = report.issues.length ? 'discrepancy' : report.authority === 'filesystem' ? 'not_imported' : 'reconciled'
      receipt = { status, ...report }
      if (status !== 'reconciled') process.exitCode = 1
    } else if (values.apply || values.activate || values['refresh-projection']) {
      const digest = values['source-digest']
      const program = resolve(values.root ?? defaultProgramRoot())
      const owner = values['url-file'] ?? databaseUrlFile(program)
      if (!owner) throw new Error('需要配置 PostgreSQL 应用连接文件')
      if (values['refresh-projection']) {
        receipt = { status: 'projected', routes: await refreshInstanceGatewayProjection(data, owner) }
      } else {
        if (!digest || !digestPattern.test(digest)) throw new Error('应用导入或激活需要预览回执中的 --source-digest')
        if (!values['backup-file']) throw new Error('导入或激活实例域需要由 hep db backup 生成的 --backup-file')
        const cutover = { archive: resolve(values['backup-file']), program }
        receipt = values.apply ? await importInstances(data, owner, digest, cutover) : await activateInstanceDatabase(data, owner, digest, cutover)
      }
    } else {
      receipt = { status: 'planned', ...planInstanceImport(data) }
      if (receipt.issues.length) process.exitCode = 1
    }
    console.log(JSON.stringify(receipt, null, 2))
  }
} catch (error) {
  const message = error instanceof Error ? error.message : '实例域对账或导入失败'
  process.stderr.write('hep data migrate-domain instances: ' + message + '\n')
  process.exitCode = 1
}
