import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { loadBusinessAuthorityStore } from '@harness-engineering-platform/hep-business-control/postgres-authority'
import { reconcileBusinessAuthority } from '@harness-engineering-platform/hep-business-control/postgres-maintenance'
import { defaultAssetRoot, defaultProgramRoot } from '@harness-engineering-platform/hep-context/paths'
import { databaseUrlFile } from '@harness-engineering-platform/hep-persistence-postgres/postgres-store'

async function run() {
  const { values } = parseArgs({ allowPositionals: false, options: {
    root: { type: 'string' }, 'data-root': { type: 'string' }, 'url-file': { type: 'string' },
    'refresh-projection': { type: 'boolean' }, json: { type: 'boolean' }, help: { type: 'boolean', short: 'h' },
  } })
  if (values.help) {
    console.log('hep data reconcile business-control [--data-root 目录] [--url-file 文件] [--refresh-projection] [--json]')
    return
  }
  const data = resolve(values['data-root'] ?? defaultAssetRoot()), program = resolve(values.root ?? defaultProgramRoot())
  const file = values['url-file'] ?? databaseUrlFile(program)
  if (!file) throw new Error('缺少业务控制域 PostgreSQL 连接文件')
  if (values['refresh-projection']) {
    const store = await loadBusinessAuthorityStore(fileURLToPath(new URL('../..', import.meta.url)))
    console.log(JSON.stringify(await store.refreshBusinessProjection(data, file), null, 2))
    return
  }
  const report = await reconcileBusinessAuthority(data, file)
  console.log(JSON.stringify(report, null, 2))
  if (report.issues.length) process.exitCode = 1
}

try { await run() }
catch (error) {
  process.stderr.write('hep data reconcile business-control: ' + (error instanceof Error ? error.message : '业务控制对账失败') + '\n')
  process.exitCode = 1
}
