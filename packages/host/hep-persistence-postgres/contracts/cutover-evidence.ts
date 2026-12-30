import { readFileSync, statSync } from 'node:fs'
import { hostname } from 'node:os'
import { sha256File } from '@harness-engineering-platform/hep-context/sha256-file'
import { loadEnvironment } from '@harness-engineering-platform/hep-context/environment'
import { installationDomainDigest } from '@harness-engineering-platform/hep-context/installed-workspace-identity'
import { workspaceIdentity } from '@harness-engineering-platform/hep-context/workspace'
import { createStore, inspectStoreSchema, readDatabaseUrl, sql } from './postgres-store.ts'

export const auditClockFormat = 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'

export function backupActivationKey(row: { domain: string; source_digest: string; activated_at: string }) {
  return [row.domain, row.source_digest, row.activated_at].join(' ')
}

export const domains = ['instances', 'business-control', 'evaluation', 'mcp'] as const
export type Domain = typeof domains[number]
type DomainReceipt = { domain: Domain; source_digest: string; activated_at: string | null }
type Workspace = ReturnType<typeof workspaceIdentity>
type Store = ReturnType<typeof createStore>

const flags = {
  instances: 'HEP_INSTANCE_PG_ENABLED', 'business-control': 'HEP_BUSINESS_CONTROL_PG_ENABLED',
  evaluation: 'HEP_EVALUATION_PG_ENABLED', mcp: 'HEP_MCP_PG_ENABLED',
} as const
export const digestPattern = /^[a-f0-9]{64}$/
const clockPattern = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/

export function reject(code: string, message: string): never {
  throw Object.assign(new Error(message), { code })
}

export function backupDigest(path: string): string {
  try {
    const sidecar = path + '.sha256'
    if (!statSync(path).isFile() || !statSync(sidecar).isFile() || statSync(sidecar).size > 128) throw new Error()
    const expected = readFileSync(sidecar, 'utf8').trim()
    if (digestPattern.test(expected) && sha256File(path) === expected) return expected
  } catch {}
  return reject('cutover_backup_invalid', '备份文件或 SHA-256 侧车缺失、不可读或校验不一致')
}

function assertOrder(domain: Domain, receipts: DomainReceipt[], environment: ReturnType<typeof loadEnvironment>, replay: boolean) {
  const activated = new Map(receipts.map(row => [row.domain, row]))
  const index = domains.indexOf(domain)
  const later = domains.slice(index + 1).find(next => activated.get(next)?.activated_at)
  const alreadyActive = Boolean(activated.get(domain)?.activated_at)
  if (later && !(replay && alreadyActive)) {
    reject('cutover_order_invalid', `后序域 ${later} 已激活，请先核对当前数据库与切换顺序`)
  }
  if (alreadyActive && !replay) reject('cutover_already_active', '当前域已经激活，请使用现有对账命令')
  const predecessors: { domain: Domain; source_digest: string; activated_at: string }[] = []
  for (const predecessor of domains.slice(0, index)) {
    const receipt = activated.get(predecessor)
    const at = receipt?.activated_at
    if (!at) reject('cutover_predecessor_inactive', `前序域 ${predecessor} 尚未激活`)
    const previous = predecessors.at(-1)?.activated_at
    if (previous && at < previous) reject('cutover_order_invalid', `前序域 ${predecessor} 的激活顺序不符`)
    if (environment[flags[predecessor]].value !== true) {
      reject('cutover_predecessor_filesystem', `前序域 ${predecessor} 的 PostgreSQL 权威开关尚未启用`)
    }
    predecessors.push({ domain: predecessor, source_digest: receipt.source_digest, activated_at: at })
  }
  return predecessors
}

export async function readCutoverTarget(db: Store, workspace: Workspace, domain: Domain, program: string, sha256: string,
  options: { replay?: boolean; backupAuditId?: string } = {}) {
  const schemaUnavailable = () => reject('cutover_schema_unready', '请先核对目标 PostgreSQL 连接和 schema')
  if ((await inspectStoreSchema(db).catch(schemaUnavailable)).state !== 'ready') schemaUnavailable()
  const { rows: [owner] } = await sql<{ root: string; host: string }>`select root, host from hep.workspaces
    where id = ${workspace.id}`.execute(db)
  if (owner && (owner.root !== workspace.root || owner.host !== hostname())) {
    reject('cutover_workspace_mismatch', '目标库工作区的宿主或数据根与当前安装不符')
  }
  const { rows: receipts } = await sql<DomainReceipt>`select domain, source_digest,
    to_char(activated_at at time zone 'UTC', ${auditClockFormat}) as activated_at from hep.domain_imports
    where workspace_id = ${workspace.id}`.execute(db)
  const predecessors = assertOrder(domain, receipts, loadEnvironment({ root: program }), options.replay === true)
  if (domain === 'mcp' && predecessors.some(row => row.source_digest !== installationDomainDigest(workspace, hostname(), row.domain))) {
    reject('cutover_generation_invalid', 'MCP 登记需要当前代际的前序 PostgreSQL 权威回执')
  }
  const previous = predecessors.at(-1)?.activated_at
  const { rows: [backup] } = await sql<{ id: string; recorded_at: string; started_at: string | null;
    active_domains: unknown; data_root: string | null; host: string | null }>`select
    id, to_char(at at time zone 'UTC', ${auditClockFormat}) as recorded_at,
    detail->>'started_at' as started_at, detail->'active_domains' as active_domains,
    detail->>'backup_data_root' as data_root, detail->>'backup_host' as host from hep.audit_events
    where detail->>'workspaceId' = ${workspace.id} and actor = 'local-operator' and action = 'backup'
      and object_kind = 'postgres-archive' and object_id = ${sha256} and outcome = 'succeeded'
      and (${options.backupAuditId ?? null}::text is null or id = ${options.backupAuditId ?? null})
    order by at desc, id desc limit 1`.execute(db)
  if (!backup) reject('cutover_backup_unrecorded', '目标库没有本工作区对应的成功备份回执')
  if (!backup.data_root || !backup.host) {
    reject('cutover_backup_installation_missing', '备份回执缺少安装身份，请使用 hep db backup 重新备份')
  }
  if (backup.data_root !== workspace.root || backup.host !== hostname()) {
    reject('cutover_backup_installation_mismatch', '备份回执的宿主或数据根与当前安装不符')
  }
  if (!backup.started_at || !clockPattern.test(backup.started_at) || backup.started_at > backup.recorded_at
    || !Array.isArray(backup.active_domains)) {
    reject('cutover_backup_start_missing', '备份回执缺少 pg_dump 启动前的数据库时间或当时已激活域记录，请使用 hep db backup 重新备份')
  }
  const visible = new Set(backup.active_domains)
  if (previous && (backup.started_at <= previous || predecessors.some(row => !visible.has(backupActivationKey(row))))) {
    reject('cutover_backup_stale', '备份开始时尚未确认所需前序域已激活，请使用 hep db backup 重新备份')
  }
  return { workspace_id: workspace.id, predecessors, backup_started_at: backup.started_at,
    backup_recorded_at: backup.recorded_at, backup_audit_id: backup.id }
}

export async function checkCutoverTarget(program: string, data: string, urlFile: string, domain: Domain, sha256: string) {
  const db = createStore(readDatabaseUrl(urlFile))
  let connected = false
  try {
    return await db.transaction().setAccessMode('read only').setIsolationLevel('repeatable read').execute(transaction => {
      connected = true
      return readCutoverTarget(transaction, workspaceIdentity(data), domain, program, sha256)
    })
  } catch (error) {
    if (!connected) reject('cutover_schema_unready', '请先核对目标 PostgreSQL 连接和 schema')
    throw error
  } finally { await db.destroy() }
}
