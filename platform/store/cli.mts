import { resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { defaultAssetRoot, defaultProgramRoot } from '../paths.mts'
import { backupDatabase, restoreDatabase } from './backup.mts'
import { corePostgresImage, corePostgresPaths, initializeCorePostgres } from './core.mts'
import { databaseUrlFile, inspectStore, migrateStore } from './store.mts'

const usage = [
  'hep db status [--url-file <路径>]',
  'hep db init [--migration-url-file <路径>]',
  'hep db migrate [--url-file <所有者连接文件>]',
  'hep db backup --file <备份文件> [--url-file <连接文件>]',
  'hep db restore --file <备份文件> [--url-file <所有者连接文件>]',
].join('\n')

try {
  const [action, ...args] = process.argv.slice(2)
  if (!action || action === '--help' || args.includes('--help')) {
    process.stdout.write(usage + '\n')
  } else {
    const { values } = parseArgs({ args, allowPositionals: false, options: {
      'url-file': { type: 'string' }, 'migration-url-file': { type: 'string' },
      root: { type: 'string' }, 'data-root': { type: 'string' }, file: { type: 'string' },
      'postgres-image': { type: 'string' }, json: { type: 'boolean' },
    } })
    const root = resolve(values.root ?? defaultProgramRoot())
    const dataRoot = resolve(values['data-root'] ?? defaultAssetRoot())
    const configured = databaseUrlFile(root)
    const local = corePostgresPaths(dataRoot)
    const urlFile = values['url-file'] ?? (action !== 'status' && configured === local.appUrlFile ? local.adminUrlFile : configured)
    const image = corePostgresImage(local, values['postgres-image'])
    let receipt: unknown
    if (action === 'status') receipt = await inspectStore(urlFile)
    else if (action === 'init') receipt = await initializeCorePostgres(root, dataRoot, image, values['migration-url-file'])
    else {
      if (!['migrate', 'backup', 'restore'].includes(action)) throw new Error('未知数据库命令\n' + usage)
      if (!urlFile) throw new Error('请配置 HEP_DATABASE_URL_FILE 或指定 --url-file')
      if (action === 'migrate') receipt = { applied: await migrateStore(urlFile) }
      else {
        if (!values.file) throw new Error('请指定 --file')
        receipt = action === 'backup' ? backupDatabase(urlFile, values.file, image) : restoreDatabase(urlFile, values.file, image)
      }
    }
    process.stdout.write(JSON.stringify(receipt, null, 2) + '\n')
  }
} catch (error) {
  process.stderr.write('hep db: ' + (error instanceof Error ? error.message : '数据库操作失败') + '\n')
  process.exitCode = 1
}
