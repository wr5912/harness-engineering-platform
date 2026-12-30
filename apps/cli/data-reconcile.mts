import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'

const [domain, ...args] = process.argv.slice(2)
if (domain !== 'audit' && domain !== 'instances') throw new Error('未知数据域')

async function run() {
  const { values } = parseArgs({ args, allowPositionals: false, options: {
    root: { type: 'string' }, 'data-root': { type: 'string' }, 'url-file': { type: 'string' },
    help: { type: 'boolean', short: 'h' }, json: { type: 'boolean' },
    ...(domain === 'instances' ? { 'refresh-projection': { type: 'boolean' } } : {}),
  } })
  if (values.help) {
    const refresh = domain === 'instances' ? ' [--refresh-projection]' : ''
    console.log(`hep data reconcile ${domain} [--data-root 目录] [--url-file 文件]${refresh} [--json]`)
    return
  }
  const { defaultAssetRoot, defaultProgramRoot } = await import('@harness-engineering-platform/hep-context/paths')
  const { databaseUrlFile } = await import('@harness-engineering-platform/hep-persistence-postgres/postgres-store')
  const root = resolve(values['data-root'] ?? defaultAssetRoot())
  const file = values['url-file'] ?? databaseUrlFile(resolve(values.root ?? defaultProgramRoot()))
  if (!file) throw new Error(`缺少${domain === 'instances' ? '实例' : '审计'}域 PostgreSQL 连接文件`)
  if (domain === 'audit') {
    const { reconcileAudit } = await import('@harness-engineering-platform/hep-persistence-postgres/audit')
    const report = await reconcileAudit(root, file)
    emit(report, report.active)
    return
  }
  const { loadProgramInstanceBackend } = await import('@harness-engineering-platform/hep-persistence-postgres/instance-registration')
  const registry = await loadProgramInstanceBackend(fileURLToPath(new URL('../..', import.meta.url)), 'registry')
  if (values['refresh-projection']) {
    console.log(JSON.stringify({ status: 'projected', routes: await registry.refreshInstanceGatewayProjection(root, file) }, null, 2))
    return
  }
  const report = await registry.reconcileInstanceRegistrations(root, file)
  emit(report, report.authority === 'postgres')
}

function emit(report: { issues: readonly unknown[] }, active: boolean) {
  const status = report.issues.length ? 'discrepancy' : active ? 'reconciled' : 'unconfigured'
  console.log(JSON.stringify({ status, ...report }, null, 2))
  if (status !== 'reconciled') process.exitCode = 1
}

try { await run() }
catch (error) {
  process.stderr.write(`hep data reconcile ${domain}: ${error instanceof Error ? error.message : '数据域操作失败'}\n`)
  process.exitCode = 1
}
