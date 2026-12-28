import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { loadBusinessAuthorityStore } from '@harness-engineering-platform/hep-business-control/postgres-authority'
import { defaultAssetRoot, defaultProgramRoot } from '@harness-engineering-platform/hep-context/paths'
import { activateBusinessControl, importBusinessControl, planBusinessControlImport, planBusinessControlPostgresImport,
  reconcileBusinessAuthority } from '@harness-engineering-platform/hep-business-control/postgres-maintenance'
import { backfillExternalBusinessControl } from '@harness-engineering-platform/hep-persistence-postgres/external-backfill'
import { digestPattern } from '@harness-engineering-platform/hep-persistence-postgres/cutover-evidence'
import { postgresInstanceRegistry } from '@harness-engineering-platform/hep-persistence-postgres/instance-registration'
import { databaseUrlFile } from '@harness-engineering-platform/hep-persistence-postgres/postgres-store'

function options() {
  return parseArgs({ allowPositionals: false, options: {
    root: { type: 'string' }, 'data-root': { type: 'string' }, 'url-file': { type: 'string' },
    'source-digest': { type: 'string' }, 'instance-binding-digest': { type: 'string' }, 'backup-file': { type: 'string' },
    apply: { type: 'boolean' }, activate: { type: 'boolean' }, 'dry-run': { type: 'boolean' },
    reconcile: { type: 'boolean' }, 'refresh-projection': { type: 'boolean' }, 'backfill-external': { type: 'boolean' },
    json: { type: 'boolean' }, help: { type: 'boolean' },
  } }).values
}

type Options = ReturnType<typeof options>

function selectAction(values: Options) {
  const actions = ['apply', 'activate', 'dry-run', 'reconcile', 'refresh-projection'] as const
  const chosen = actions.filter(key => values[key])
  if (chosen.length > 1) throw new Error('对账、导入、激活、刷新和预览只能选择一项')
  const action = chosen[0] ?? 'dry-run'
  if (values['backup-file'] !== undefined || values['instance-binding-digest'] !== undefined) {
    if (values['backfill-external'] || !['apply', 'activate'].includes(action)) {
      throw new Error('--backup-file 和 --instance-binding-digest 仅用于业务控制域的正式导入或激活')
    }
  }
  return action
}

function cutoverProof(values: Options, program: string) {
  const digest = values['source-digest']
  const archive = values['backup-file']
  const bindingDigest = values['instance-binding-digest']
  if (!digest || !digestPattern.test(digest)) throw new Error('导入或激活需要使用预览回执中的 --source-digest')
  if (!bindingDigest || !digestPattern.test(bindingDigest)) {
    throw new Error('导入或激活需要使用 PostgreSQL 预览回执中的 --instance-binding-digest')
  }
  if (!archive) throw new Error('导入或激活需要由 hep db backup 生成的 --backup-file')
  return { digest, cutover: { program, archive: resolve(archive), instanceBindingDigest: bindingDigest } }
}

function backfill(values: Options, action: ReturnType<typeof selectAction>, dataRoot: string, connectionFile: () => string) {
  if (action !== 'dry-run' && action !== 'apply') throw new Error('外接补录只能预览或应用')
  const digest = values['source-digest']
  if (action === 'apply' ? !digest || !digestPattern.test(digest) : digest !== undefined) {
    throw new Error('应用外接补录需要使用预览回执中的 --source-digest')
  }
  return backfillExternalBusinessControl(dataRoot, connectionFile(), digest)
}

async function run(values: Options) {
  const dataRoot = resolve(values['data-root'] ?? defaultAssetRoot())
  const program = resolve(values.root ?? defaultProgramRoot())
  const connectionFile = () => {
    const file = values['url-file'] ?? databaseUrlFile(program)
    if (!file) throw new Error('缺少业务控制域 PostgreSQL 连接文件')
    return file
  }
  const action = selectAction(values)
  if (values['backfill-external']) return backfill(values, action, dataRoot, connectionFile)
  if (action === 'reconcile') {
    const report = await reconcileBusinessAuthority(dataRoot, connectionFile())
    if (report.issues.length) process.exitCode = 1
    return report
  }
  if (action === 'refresh-projection') {
    const file = connectionFile()
    const store = await loadBusinessAuthorityStore(fileURLToPath(new URL('../..', import.meta.url)))
    return store.refreshBusinessProjection(dataRoot, file)
  }
  if (action === 'apply' || action === 'activate') {
    const { digest, cutover } = cutoverProof(values, program)
    const migrate = action === 'activate' ? activateBusinessControl : importBusinessControl
    return migrate(dataRoot, connectionFile(), digest, cutover)
  }
  const report = values['url-file'] !== undefined || postgresInstanceRegistry(program)
    ? await planBusinessControlPostgresImport(dataRoot, connectionFile()) : planBusinessControlImport(dataRoot)
  if (report.issues.length || report.instance_issues.length) process.exitCode = 1
  return { status: 'planned', ...report }
}

try {
  const values = options()
  if (values.help) {
    console.log(values.reconcile ? 'hep data reconcile business-control [--data-root 目录] [--url-file 文件]'
      : 'hep data migrate-domain business-control [--dry-run | --apply | --activate | --refresh-projection | --backfill-external [--apply --source-digest SHA256]] [--data-root 目录] [--url-file 文件]')
    if (!values.reconcile) console.log('正式导入与激活均需 --source-digest SHA256 --instance-binding-digest SHA256 --backup-file FILE。')
  } else console.log(JSON.stringify(await run(values), null, 2))
} catch (error) {
  process.stderr.write('hep data migrate-domain business-control: ' + (error instanceof Error ? error.message : '业务控制迁移失败') + '\n')
  process.exitCode = 1
}
