import { readFileSync, statSync } from 'node:fs'
import { createRequire } from 'node:module'
import { hostname } from 'node:os'
import { resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { sha256File } from '../deploy/manifest.mts'
import { loadEnvironment } from '../env/config.mts'
import { defaultAssetRoot, defaultProgramRoot } from '../paths.mts'
import { workspaceIdentity } from '../plugin/src/workspace.ts'
import { auditClockFormat, backupActivationKey, planAuditImport } from './audit.mts'
import { planBusinessControlPostgresImport } from './business-control.mts'
import { planEvaluationImport } from './evaluation-source.mts'
import { planInstanceImport } from './instances.mts'
import { planMcpRegistryImport } from './mcp-credentials.mts'
import { createStore, databaseUrlFile, inspectStore, readDatabaseUrl } from './store.mts'

const { sql } = createRequire(new URL('../plugin/package.json', import.meta.url))('kysely') as typeof import('../plugin/node_modules/kysely/dist/index.js')
const domains = ['instances', 'business-control', 'evaluation', 'mcp', 'audit'] as const
type Domain = typeof domains[number]
type DomainReceipt = { domain: Domain; source_digest: string; activated_at: string | null }
type Plan = { source_digest: string; instance_binding_digest?: string; issues?: readonly unknown[]; instance_issues?: readonly unknown[] }
const plan: Record<Domain, (dataRoot: string, urlFile: string) => Plan | Promise<Plan>> = {
  instances: planInstanceImport, 'business-control': planBusinessControlPostgresImport,
  evaluation: planEvaluationImport, mcp: planMcpRegistryImport, audit: planAuditImport,
}
const flags = {
  instances: 'HEP_INSTANCE_PG_ENABLED', 'business-control': 'HEP_BUSINESS_CONTROL_PG_ENABLED',
  evaluation: 'HEP_EVALUATION_PG_ENABLED', mcp: 'HEP_MCP_PG_ENABLED',
} as const
const digestPattern = /^[a-f0-9]{64}$/
const clockPattern = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/

function reject(code: string, message: string): never {
  throw Object.assign(new Error(message), { code })
}

function backupDigest(path: string): string {
  try {
    const sidecar = path + '.sha256'
    if (!statSync(path).isFile() || !statSync(sidecar).isFile() || statSync(sidecar).size > 128) throw new Error()
    const expected = readFileSync(sidecar, 'utf8').trim()
    if (digestPattern.test(expected) && sha256File(path) === expected) return expected
  } catch { /* 归档不可读和校验失败沿用同一处置。 */ }
  return reject('cutover_backup_invalid', '备份文件或 SHA-256 侧车缺失、不可读或校验不一致')
}

function assertOrder(domain: Domain, receipts: DomainReceipt[], environment: ReturnType<typeof loadEnvironment>) {
  const activated = new Map(receipts.map(row => [row.domain, row]))
  const index = domains.indexOf(domain)
  const later = domains.slice(index + 1).find(next => activated.get(next)?.activated_at)
  if (later) {
    reject('cutover_order_invalid', `后序域 ${later} 已激活，请先核对当前数据库与切换顺序`)
  }
  if (activated.get(domain)?.activated_at) reject('cutover_already_active', '当前域已经激活，请使用现有对账命令')
  const predecessors: { domain: Domain; source_digest: string; activated_at: string }[] = []
  for (const predecessor of domains.slice(0, index)) {
    const receipt = activated.get(predecessor)
    const at = receipt?.activated_at
    if (!at) reject('cutover_predecessor_inactive', `前序域 ${predecessor} 尚未激活`)
    const previous = predecessors.at(-1)?.activated_at
    if (previous && at < previous) reject('cutover_order_invalid', `前序域 ${predecessor} 的激活顺序不符`)
    if (predecessor !== 'audit' && environment[flags[predecessor]].value !== true) {
      reject('cutover_predecessor_filesystem', `前序域 ${predecessor} 的 PostgreSQL 权威开关尚未启用`)
    }
    predecessors.push({ domain: predecessor, source_digest: receipt.source_digest, activated_at: at })
  }
  return predecessors
}

async function checkTarget(program: string, data: string, urlFile: string, domain: Domain, sha256: string) {
  const workspace = workspaceIdentity(data)
  if ((await inspectStore(urlFile)).state !== 'ready') reject('cutover_schema_unready', '请先核对目标 PostgreSQL 连接和 schema')
  const db = createStore(readDatabaseUrl(urlFile))
  try {
    return await db.transaction().setAccessMode('read only').setIsolationLevel('repeatable read').execute(async transaction => {
      const { rows: [owner] } = await sql<{ root: string; host: string }>`select root, host from hep.workspaces
        where id = ${workspace.id}`.execute(transaction)
      if (owner && (owner.root !== workspace.root || owner.host !== hostname())) {
        reject('cutover_workspace_mismatch', '目标库工作区的宿主或数据根与当前安装不符')
      }
      const { rows: receipts } = await sql<DomainReceipt>`select domain, source_digest,
        to_char(activated_at at time zone 'UTC', ${auditClockFormat}) as activated_at from hep.domain_imports
        where workspace_id = ${workspace.id}`.execute(transaction)
      const predecessors = assertOrder(domain, receipts, loadEnvironment({ root: program }))
      const previous = predecessors.at(-1)?.activated_at
      const { rows: [backup] } = await sql<{ recorded_at: string; started_at: string | null; active_domains: unknown }>`select
        to_char(at at time zone 'UTC', ${auditClockFormat}) as recorded_at,
        detail->>'started_at' as started_at, detail->'active_domains' as active_domains from hep.audit_events
        where detail->>'workspaceId' = ${workspace.id} and actor = 'local-operator' and action = 'backup'
          and object_kind = 'postgres-archive' and object_id = ${sha256} and outcome = 'succeeded'
        order by at desc limit 1`.execute(transaction)
      if (!backup) reject('cutover_backup_unrecorded', '目标库没有本工作区对应的成功备份回执')
      if (!backup.started_at || !clockPattern.test(backup.started_at) || backup.started_at > backup.recorded_at
        || !Array.isArray(backup.active_domains)) {
        reject('cutover_backup_start_missing', '备份回执缺少 pg_dump 启动前的数据库时间或当时已激活域记录，请使用 hep db backup 重新备份')
      }
      const visible = new Set(backup.active_domains)
      if (previous && (backup.started_at <= previous || predecessors.some(row => !visible.has(backupActivationKey(row))))) {
        reject('cutover_backup_stale', '备份开始时尚未确认所需前序域已激活，请使用 hep db backup 重新备份')
      }
      return { workspace_id: workspace.id, predecessors, backup_started_at: backup.started_at, backup_recorded_at: backup.recorded_at }
    })
  } finally { await db.destroy() }
}

try {
  const { positionals, values } = parseArgs({ allowPositionals: true, options: {
    root: { type: 'string' }, 'data-root': { type: 'string' }, 'url-file': { type: 'string' },
    'backup-file': { type: 'string' }, 'source-digest': { type: 'string' }, 'instance-binding-digest': { type: 'string' }, json: { type: 'boolean' },
    help: { type: 'boolean', short: 'h' },
  } })
  if (values.help) {
    console.log('hep data cutover-check <instances|business-control|evaluation|mcp|audit> --source-digest SHA256 --backup-file 文件 [--data-root 目录] [--url-file 文件] [--json]')
    console.log('业务控制域还需传入 PostgreSQL 预览的 --instance-binding-digest SHA256。')
  } else {
    const [name] = positionals
    const domain = domains.find(value => value === name)
    const digest = values['source-digest']
    const bindingDigest = values['instance-binding-digest']
    const archive = values['backup-file']
    if (!domain || positionals.length !== 1) reject('cutover_domain_invalid', '请选择一个切换域')
    if (!digest || !digestPattern.test(digest)) reject('cutover_report_missing', '需要人工核对过的迁移预览摘要 --source-digest')
    if (domain === 'business-control' && (!bindingDigest || !digestPattern.test(bindingDigest))) {
      reject('cutover_report_missing', '业务控制域需要人工核对过的 PostgreSQL 预览实例绑定摘要 --instance-binding-digest')
    }
    if (!archive) reject('cutover_backup_missing', '需要使用 hep db backup 生成的备份 --backup-file')
    const dataRoot = resolve(values['data-root'] ?? defaultAssetRoot())
    const program = resolve(values.root ?? defaultProgramRoot())
    const urlFile = values['url-file'] ?? databaseUrlFile(program)
    if (!urlFile) reject('cutover_database_unconfigured', '缺少目标 PostgreSQL 连接文件')
    const backupSha = backupDigest(resolve(archive))
    const target = await checkTarget(program, dataRoot, urlFile, domain, backupSha)
    const current = await plan[domain](dataRoot, urlFile)
    if (current.issues?.length || current.instance_issues?.length || current.source_digest !== digest) {
      reject('cutover_source_changed', '当前迁移预览有问题或与人工核对的摘要不符')
    }
    if (domain === 'business-control' && current.instance_binding_digest !== bindingDigest) {
      reject('cutover_instance_binding_changed', '当前实例绑定或运行代次已变化，请重新预览并核对业务控制域')
    }
    console.log(JSON.stringify({ status: 'checked', domain, ...target, backup_sha256: backupSha, source_digest: digest,
      ...(current.instance_binding_digest ? { instance_binding_digest: current.instance_binding_digest } : {}) }, null, 2))
  }
} catch (error) {
  const code = (error as { code?: unknown }).code
  const message = error instanceof Error && typeof code === 'string' && code.startsWith('cutover_')
    ? error.message : '无法读取目标库或迁移来源，请先运行既有预览和数据库状态检查'
  console.log(JSON.stringify({ status: 'blocked', error: { code: typeof code === 'string' && code.startsWith('cutover_')
    ? code : 'cutover_check_failed', message } }, null, 2))
  process.exitCode = 1
}
