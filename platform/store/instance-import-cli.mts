import { resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { defaultAssetRoot, defaultProgramRoot } from '../paths.mts'
import { importInstances, planInstanceImport } from './instances.mts'
import { databaseUrlFile } from './store.mts'

try {
  const { values } = parseArgs({ allowPositionals: false, options: {
    root: { type: 'string' }, 'data-root': { type: 'string' }, 'url-file': { type: 'string' },
    'source-digest': { type: 'string' }, apply: { type: 'boolean' }, 'dry-run': { type: 'boolean' },
    json: { type: 'boolean' }, help: { type: 'boolean' },
  } })
  if (values.help) {
    console.log('hep data migrate-domain instances [--dry-run | --apply --source-digest SHA256] [--data-root 目录] [--url-file 文件]')
  } else {
    const data = resolve(values['data-root'] ?? defaultAssetRoot())
    let receipt
    if (values.apply) {
      const digest = values['source-digest']
      if (values['dry-run'] || !digest || !/^[a-f0-9]{64}$/.test(digest)) throw new Error('应用导入需要预览回执中的 --source-digest')
      const owner = values['url-file'] ?? databaseUrlFile(resolve(values.root ?? defaultProgramRoot()))
      if (!owner) throw new Error('需要配置 PostgreSQL 应用连接文件')
      receipt = await importInstances(data, owner, digest)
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
