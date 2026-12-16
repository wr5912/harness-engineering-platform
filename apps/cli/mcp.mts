import { existsSync, readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { loadProgramInstanceBackend } from '@harness-engineering-platform/hep-persistence-postgres/instance-registration'
import { defaultAssetRoot, defaultProgramRoot } from '../../packages/host/hep-context/contracts/paths.ts'
import { loadEnvironment } from '../../packages/host/hep-context/contracts/environment.ts'
import { platformMcpConfigurationScope } from '@harness-engineering-platform/hep-mcp/mcp-configuration-scope'

type Options = { dataRoot?: string; id?: string; json: boolean; requestId?: string; dryRun?: boolean }

function parse(argv: string[]): { command: string; options: Options } {
  const command = argv[0] ?? 'help'
  const options: Options = { json: false }
  for (let index = 1; index < argv.length; index++) {
    const value = argv[index]!
    if (value === '--dry-run') { options.dryRun = true; continue }
    if (value === '--json') { options.json = true; continue }
    if (value === '--help' || value === '-h') { options.json = argv.includes('--json'); return { command: 'help', options } }
    if (command === 'probe' && !options.id && !value.startsWith('-')) { options.id = value; continue }
    if (!value.startsWith('--')) throw Object.assign(new Error(`无法识别的参数：${value}`), { code: 'invalid_argument' })
    const key = value.slice(2)
    const next = argv[++index]
    if (!next || next.startsWith('--')) throw Object.assign(new Error(`选项 --${key} 需要值`), { code: 'invalid_argument' })
    if (key === 'data-root') options.dataRoot = next
    else if (key === 'id') options.id = next
    else if (key === 'request-id') options.requestId = next
    else throw Object.assign(new Error(`不支持的选项：--${key}`), { code: 'invalid_argument' })
  }
  return { command, options }
}

function readJson(path: string): any {
  try { return JSON.parse(readFileSync(path, 'utf8')) }
  catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    throw Object.assign(new Error(code === 'ENOENT' ? `文件不存在：${path}` : `JSON 文件无效：${path}`), { code: code === 'ENOENT' ? 'not_found' : 'invalid_json' })
  }
}

async function managerSummary(root: string) {
  let manager
  if (loadEnvironment({ root: defaultProgramRoot() }).HEP_MCP_PG_ENABLED.value === true) {
    const { McpConfigStore } = await import('../../packages/host/hep-mcp/contracts/configuration-store.ts')
    manager = new McpConfigStore(platformMcpConfigurationScope(root), () => {}).view().value
  } else manager = readJson(join(root, 'mcp/manager.json'))
  return {
    server_ids: Array.isArray(manager.servers) ? manager.servers.map((item: any) => item?.id).filter((id: unknown): id is string => typeof id === 'string').sort() : [],
    group_ids: Array.isArray(manager.groups) ? manager.groups.map((item: any) => item?.id).filter((id: unknown): id is string => typeof id === 'string').sort() : [],
  }
}

function receipt(status: string, options: Options, value?: unknown, error?: { code: string; message: string; orphans?: string[] }) {
  return { schema_version: 1, status, request_id: options.requestId ?? null, ...(status === 'succeeded' ? { value } : { error }), next_action: status === 'succeeded' ? null : 'inspect_error' }
}

function usage(jsonOutput = false, dataDoctor = false) {
  if (dataDoctor) {
    const usage = 'packages/tooling/hep-deploy/platform-support/hep data doctor [--data-root <数据根>] [--request-id <id>] [--json]'
    if (jsonOutput) return emit({ schema_version: 1, name: 'hep-data', status: 'succeeded', usage }, { json: true })
    process.stdout.write(`用法：${usage}\n核对现行 MCP 组合目录并报告各数据域的权威与对账状态。\n`)
    return
  }
  const value = {
    schema_version: 1,
    name: 'hep-mcp',
    status: 'succeeded',
    usage: 'packages/tooling/hep-deploy/platform-support/hep mcp <catalog|validate|show|migrate|probe [服务 ID]> [选项]',
    options: ['--data-root <数据根>', '--id <组合或服务 ID>', '--request-id <id>', '--json', '--dry-run（migrate）'],
    notes: ['catalog/validate/show 只读当前 MCP 清单和 server/group ID。', '配置保存、发布、下架和实际执行继续通过平台 GUI/RPC。', 'migrate 转发到 dsh-deploy mcp-migrate。'],
  }
  if (jsonOutput) process.stdout.write(JSON.stringify(value, null, 2) + '\n')
  else process.stdout.write(`用法：${value.usage}\n  catalog   读取当前组合清单\n  validate  重新校验组合源并输出清单\n  show      显示指定组合和平台 server/group ID\n  migrate   迁移 MCP 配置（转发 dsh-deploy）\n  probe     获取上游规范或工具目录，记录合同状态\n\n配置写入和组合执行使用平台 GUI/RPC。\n`)
}

async function main(argv = process.argv.slice(2)): Promise<number> {
  const { command, options } = parse(argv)
  if (command === 'help') { usage(options.json, argv[0] === 'doctor'); return 0 }
  const root = resolve(options.dataRoot ?? defaultAssetRoot())
  if (command === 'probe') {
    const [{ openMcpContractStore }, { mcpCatalogPolicy }] = await Promise.all([
      import('../../packages/host/hep-persistence-postgres/contracts/mcp-contract-store.ts'),
      import('../../packages/host/hep-mcp/contracts/contract-catalog.ts'),
    ])
    const store = await openMcpContractStore(defaultProgramRoot(), root, mcpCatalogPolicy)
    if (!store) throw Object.assign(new Error('MCP 合同探测需要已初始化的 PostgreSQL'), { code: 'postgres_unconfigured' })
    const { probeConfiguredMcp } = await import('@harness-engineering-platform/hep-mcp/contract-probe')
    const { McpConfigStore } = await import('../../packages/host/hep-mcp/contracts/configuration-store.ts')
    const settings = new McpConfigStore(platformMcpConfigurationScope(root), () => {})
    const results = await probeConfiguredMcp(settings.probeServers(), store, options.id)
    return emit(receipt('succeeded', options, results), options)
  }
  if (command === 'migrate') {
    const cli = fileURLToPath(new URL('../../packages/tooling/hep-deploy/cli.mts', import.meta.url))
    const result = spawnSync(process.execPath, [cli, 'mcp-migrate', '--data-root', root,
      ...(options.dryRun ? ['--dry-run'] : []), ...(options.json ? ['--json'] : [])], { cwd: root, encoding: 'utf8', env: process.env })
    process.stdout.write(result.stdout ?? '')
    process.stderr.write(result.stderr ?? '')
    return result.status ?? 1
  }
  if (!['catalog', 'validate', 'show', 'doctor'].includes(command)) throw Object.assign(new Error(`未知 MCP 命令：${command}`), { code: 'unknown_command' })
  const script = join(root, 'mcp/validate-catalog.mts')
  if (!existsSync(script) || !existsSync(join(root, 'mcp/manager.json'))) {
    throw Object.assign(new Error('MCP 清单校验器或 manager.json 不存在，请先准备数据根'), { code: 'mcp_catalog_missing' })
  }
  const result = spawnSync(process.execPath, [script, '--json'], {
    cwd: root, encoding: 'utf8',
  })
  let manifest: any
  try { manifest = JSON.parse(result.stdout ?? '') } catch { /* The command failure is reported below. */ }
  if (result.status !== 0 || !manifest) {
    emit(receipt('failed', options, undefined, { code: 'mcp_catalog_invalid',
      message: manifest?.errors?.join('; ') || 'MCP 当前清单校验失败' }), options)
    return 1
  }
  if (command === 'doctor') {
    const orphans: string[] = manifest.compositions.filter((item: any) => item.status === 'unregistered').map((item: any) => item.id)
    if (orphans.length) {
      emit(receipt('failed', options, undefined, { code: 'mcp_catalog_orphans',
        message: 'MCP 组合目录存在未登记的项目', orphans }), options)
      return 1
    }
    const { registered_count, published_count, draft_count, unregistered_count } = manifest
    return dataDoctor(root, options, { registered_count, published_count, draft_count, unregistered_count, orphans })
  }
  if (command === 'show') {
    const entries = Array.isArray(manifest.compositions) ? manifest.compositions : []
    if (options.id) {
      const composition = entries.find((item: any) => item?.id === options.id)
      if (!composition) throw Object.assign(new Error(`未找到组合：${options.id}`), { code: 'mcp_composition_not_found' })
      return emit(receipt('succeeded', options, { composition, manager: await managerSummary(root) }), options)
    }
    return emit(receipt('succeeded', options, { summary: { registered_count: manifest.registered_count, published_count: manifest.published_count, draft_count: manifest.draft_count, unregistered_count: manifest.unregistered_count }, manager: await managerSummary(root) }), options)
  }
  return emit(receipt('succeeded', options, { ...manifest, manager: await managerSummary(root) }), options)
}

type DomainReport = { authority?: string; active?: boolean; issues: readonly unknown[] }
type DomainStatus = {
  authority: 'filesystem' | 'postgres' | 'unverified'
  status: 'pending' | 'unconfigured' | 'reconciled' | 'discrepancy' | 'unavailable'
}
type DoctorCheck = {
  domain: string
  enabled: boolean
  optional?: boolean
  reconcile: (urlFile: string) => Promise<DomainReport>
  unavailable: string
  discrepancy: { code: string; message: string }
}

async function dataDoctor(root: string, options: Options, catalog: Record<string, unknown>): Promise<number> {
  const environment = loadEnvironment({ root: defaultProgramRoot() })
  const database = environment.HEP_DATABASE_URL_FILE.value
  const urlFile = typeof database === 'string' && database ? database : undefined
  const checks: DoctorCheck[] = [
    {
      domain: 'instances',
      enabled: environment.HEP_INSTANCE_PG_ENABLED.value === true,
      reconcile: async file => {
        const registry = await loadProgramInstanceBackend(fileURLToPath(new URL('../..', import.meta.url)), 'registry')
        return registry.reconcileInstanceRegistrations(root, file)
      },
      unavailable: '无法核对实例登记',
      discrepancy: { code: 'instance_reconcile_failed', message: 'PostgreSQL 实例登记未通过对账' },
    },
    {
      domain: 'evaluation',
      enabled: environment.HEP_EVALUATION_PG_ENABLED.value === true,
      reconcile: async file => (await import('@harness-engineering-platform/hep-evaluation/postgres-maintenance')).reconcileEvaluation(root, file),
      unavailable: '无法核对评测登记',
      discrepancy: { code: 'evaluation_reconcile_failed', message: 'PostgreSQL 评测登记未通过对账' },
    },
    {
      domain: 'business_control',
      enabled: environment.HEP_BUSINESS_CONTROL_PG_ENABLED.value === true,
      reconcile: async file => (await import('@harness-engineering-platform/hep-business-control/postgres-maintenance')).reconcileBusinessAuthority(root, file),
      unavailable: '无法核对业务控制登记',
      discrepancy: { code: 'business_control_reconcile_failed', message: 'PostgreSQL 业务控制登记未通过对账' },
    },
    {
      domain: 'mcp',
      enabled: environment.HEP_MCP_PG_ENABLED.value === true,
      reconcile: async file => (await import('@harness-engineering-platform/hep-mcp/postgres-registry')).reconcileMcpRegistry(root, file),
      unavailable: '无法核对 MCP 服务登记',
      discrepancy: { code: 'mcp_reconcile_failed', message: 'PostgreSQL MCP 登记未通过对账' },
    },
    {
      domain: 'audit',
      enabled: Boolean(urlFile),
      optional: true,
      reconcile: async file => (await import('../../packages/host/hep-persistence-postgres/contracts/audit.ts')).reconcileAudit(root, file),
      unavailable: '无法核对审计域',
      discrepancy: { code: 'audit_reconcile_failed', message: 'PostgreSQL 审计域未通过对账' },
    },
  ]
  const results = await Promise.all(checks.map(async check => ({
    domain: check.domain, ...await checkDoctorDomain(check, urlFile),
  })))
  const domains = Object.fromEntries(results.map(({ domain, state }) => [domain, state]))
  const reports = Object.fromEntries(results.filter(item => item.report).map(({ domain, report }) => [domain, report]))
  const error = results.find(item => item.error)?.error
  if (error) {
    emit({ ...receipt('failed', options, undefined, error), domains, ...reports }, options)
    return 1
  }
  return emit(receipt('succeeded', options, { ...catalog, ...reports, domains }), options)
}

async function checkDoctorDomain(check: DoctorCheck, urlFile?: string): Promise<{
  state: DomainStatus; report?: DomainReport; error?: { code: string; message: string }
}> {
  if (!check.enabled) {
    return { state: check.optional ? { authority: 'unverified', status: 'unconfigured' } : { authority: 'filesystem', status: 'pending' } }
  }
  if (urlFile) {
    let report: DomainReport | undefined
    try { report = await check.reconcile(urlFile) } catch { /* 保留其他域的回执。 */ }
    if (report) {
      const active = report.authority === 'postgres' || report.active === true
      const authority = active ? 'postgres' : report.authority === 'filesystem' ? 'filesystem' : 'unverified'
      if (report.issues.length) return { state: { authority, status: 'discrepancy' }, report, error: check.discrepancy }
      if (active) return { state: { authority, status: 'reconciled' }, report }
      return { state: { authority, status: 'pending' }, report, ...(!check.optional ? { error: check.discrepancy } : {}) }
    }
  }
  const message = urlFile ? '数据服务不可用，' : '缺少 PostgreSQL 连接文件，'
  return { state: { authority: 'unverified', status: 'unavailable' }, error: { code: 'postgres_unavailable', message: message + check.unavailable } }
}

function emit(value: unknown, options: Options): number {
  process.stdout.write(options.json ? JSON.stringify(value, null, 2) + '\n' : JSON.stringify(value.value ?? value, null, 2) + '\n')
  return 0
}

try { process.exitCode = await main() }
catch (error) {
  const code = (error as { code?: string }).code ?? 'command_failed'
  const message = error instanceof Error ? error.message : String(error)
  const output = receipt('failed', { json: true }, undefined, { code, message })
  process.stdout.write(JSON.stringify(output, null, 2) + '\n')
  process.exitCode = 1
}
