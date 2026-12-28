import { resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { defaultAssetRoot, defaultProgramRoot } from '../../packages/host/hep-context/contracts/paths.ts'
import { backupWorkspaceDatabase, corePostgresImage, corePostgresPaths, initializeCorePostgres,
  restoreAuthoritativePostgres } from '@harness-engineering-platform/hep-deploy/database-lifecycle'
import { databaseUrlFile, inspectStore, migrateStore } from '@harness-engineering-platform/hep-persistence-postgres/postgres-store'
import { listWorkspaceAudit, recordWorkspaceAudit } from '@harness-engineering-platform/hep-persistence-postgres/audit'

const usage = [
  'hep db status [--url-file <路径>]',
  'hep db init [--migration-url-file <路径>]',
  'hep db migrate [--url-file <所有者连接文件>]',
  'hep db backup --file <备份文件> [--url-file <连接文件>]',
  'hep db restore --file <备份文件> [--url-file <所有者连接文件>]',
  'hep db audit [--limit <数量>] [--url-file <连接文件>]',
].join('\n')

try {
  const [action, ...args] = process.argv.slice(2)
  if (!action || action === '--help' || args.includes('--help')) {
    process.stdout.write(usage + '\n')
  } else {
    const { values } = parseArgs({ args, allowPositionals: false, options: {
      'url-file': { type: 'string' }, 'migration-url-file': { type: 'string' },
      root: { type: 'string' }, 'data-root': { type: 'string' }, file: { type: 'string' },
      'postgres-image': { type: 'string' }, limit: { type: 'string' }, json: { type: 'boolean' },
    } })
    const root = resolve(values.root ?? defaultProgramRoot())
    const dataRoot = resolve(values['data-root'] ?? defaultAssetRoot())
    const configured = databaseUrlFile(root)
    const local = corePostgresPaths(dataRoot)
    const urlFile = values['url-file'] ?? (!['status', 'audit'].includes(action) && configured === local.appUrlFile ? local.adminUrlFile : configured)
    const image = corePostgresImage(local, values['postgres-image'])
    let receipt: unknown
    if (action === 'status') receipt = await inspectStore(urlFile)
    else if (action === 'init') receipt = await initializeCorePostgres(root, dataRoot, image, values['migration-url-file'])
    else {
      if (!['migrate', 'backup', 'restore', 'audit'].includes(action)) throw new Error('未知数据库命令\n' + usage)
      if (!urlFile) throw new Error('请配置 HEP_DATABASE_URL_FILE 或指定 --url-file')
      if (action === 'audit') receipt = { events: await listWorkspaceAudit(dataRoot, urlFile, Number(values.limit ?? 100)) }
      else if (action === 'migrate') {
        const revisions = await migrateStore(urlFile)
        if (revisions.length) await recordWorkspaceAudit(dataRoot, urlFile, { actor: 'local-operator', action,
          objectKind: 'postgres-schema', objectId: revisions.at(-1)!, outcome: 'succeeded', detail: { count: revisions.length } })
        receipt = { applied: revisions }
      }
      else {
        if (!values.file) throw new Error('请指定 --file')
        if (action === 'backup') receipt = await backupWorkspaceDatabase(dataRoot, urlFile, values.file, image)
        else {
          const archive = await restoreAuthoritativePostgres(root, dataRoot, urlFile, values.file, image)
          await recordWorkspaceAudit(dataRoot, urlFile, { actor: 'local-operator', action,
            objectKind: 'postgres-archive', objectId: archive.sha256, outcome: 'succeeded' })
          receipt = archive
        }
      }
    }
    process.stdout.write(JSON.stringify(receipt, null, 2) + '\n')
  }
} catch (error) {
  process.stderr.write('hep db: ' + (error instanceof Error ? error.message : '数据库操作失败') + '\n')
  process.exitCode = 1
}
