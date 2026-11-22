import { createHash, randomUUID } from 'node:crypto'
import { existsSync, lstatSync, readFileSync, readdirSync } from 'node:fs'
import { createRequire } from 'node:module'
import { hostname } from 'node:os'
import { join, resolve } from 'node:path'
import { DEFAULT_INSTANCE_START, DEFAULT_INSTANCE_END } from '../env/schema.mts'
import { instanceStateRoot } from '../paths.mts'
import { workspaceIdentity } from '../plugin/src/workspace.ts'
import { createStore, readDatabaseUrl } from './store.mts'

const { sql } = createRequire(new URL('../plugin/package.json', import.meta.url))('kysely') as typeof import('../plugin/node_modules/kysely/dist/index.js')
const namePattern = /^[a-z0-9]+(?:-[a-z0-9]+)*$/
const instanceStatuses = new Set(['creating', 'starting', 'running', 'stopping', 'stopped', 'deleting', 'deleted', 'failed', 'unknown'])
type InstancePayload = Record<string, unknown>
type LegacyRecord = {
  name: string
  agentId: string
  harnessCommit: string | null
  imageRef: string | null
  status: string
  mode: 'managed' | 'explicit' | 'sdk'
  port: number | null
  payload: InstancePayload
}

function nonempty(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value : null
}

function readRecord(path: string, name: string, workspace: ReturnType<typeof workspaceIdentity>): { row: LegacyRecord; content: Buffer } {
  if (!lstatSync(path).isFile()) throw new Error('实例登记须为普通文件')
  const content = readFileSync(path)
  const payload = JSON.parse(content.toString('utf8')) as InstancePayload
  const recordedRoot = nonempty(payload?.asset_root)
  if (payload?.name !== name || (payload.workspace_id && payload.workspace_id !== workspace.id)
    || (!recordedRoot || ![workspace.root, ...workspace.legacyRoots].includes(resolve(recordedRoot)))) {
    throw new Error('实例名称或工作区归属与现场文件不一致')
  }
  const agentId = nonempty(payload.agent_id)
  if (!agentId || !namePattern.test(agentId)) throw new Error('实例缺少有效的 agent_id')
  const sdk = payload.profile === 'sdk'
  const port = payload.port ?? null
  if ((sdk && port !== null) || (!sdk && (typeof port !== 'number' || !Number.isInteger(port) || port < 1 || port > 65535))) {
    throw new Error('实例登记的监听端口无效')
  }
  const explicit = typeof port === 'number' && (port < DEFAULT_INSTANCE_START || port > DEFAULT_INSTANCE_END)
  const status = nonempty(payload.status)
  const commit = nonempty(payload.source_ref)?.match(/^(?:[^@]+@)?([a-f0-9]{40})$/)?.[1] ?? null
  return { content, row: {
    name, agentId, harnessCommit: commit, imageRef: nonempty(payload.image_id) ?? nonempty(payload.image_tag),
    mode: sdk ? 'sdk' : explicit ? 'explicit' : 'managed', port: port as number | null,
    status: status && instanceStatuses.has(status) ? status : 'unknown', payload,
  } }
}

function legacyInstances(dataRoot: string) {
  const workspace = workspaceIdentity(dataRoot)
  const root = instanceStateRoot(workspace.root)
  const records: LegacyRecord[] = []
  const issues: { path: string; reason: string }[] = []
  const ports = new Map<number, string>()
  const hash = createHash('sha256').update(workspace.id + '\0')
  for (const name of existsSync(root) ? readdirSync(root).sort() : []) {
    const directory = join(root, name)
    if (!namePattern.test(name)) continue
    if (lstatSync(directory).isSymbolicLink()) {
      issues.push({ path: directory, reason: '实例目录是符号链接' })
      continue
    }
    const path = join(directory, 'instance.json')
    if (!existsSync(path)) continue
    try {
      const { row, content } = readRecord(path, name, workspace)
      if (row.port !== null && row.status !== 'deleted') {
        const existing = ports.get(row.port)
        if (existing) throw new Error('端口与实例 ' + existing + ' 重复')
        ports.set(row.port, name)
      }
      records.push(row)
      hash.update(name + '\0').update(createHash('sha256').update(content).digest()).update('\0')
    } catch (error) {
      issues.push({ path, reason: error instanceof SyntaxError ? '实例 JSON 无效' : (error as Error).message })
    }
  }
  return { workspace, records, issues, digest: hash.digest('hex') }
}

export function planInstanceImport(dataRoot: string) {
  const { workspace, records, issues, digest } = legacyInstances(dataRoot)
  return { workspace_id: workspace.id, source_digest: digest, instances: records.map(({ name, port, mode, status }) => ({ name, port, mode, status })), issues }
}

export async function importInstances(dataRoot: string, urlFile: string, expectedDigest: string) {
  const { workspace, records, issues, digest } = legacyInstances(dataRoot)
  if (issues.length || digest !== expectedDigest) throw new Error('实例对账报告包含错误或已变化，请重新预览')
  const db = createStore(readDatabaseUrl(urlFile))
  try {
    return await db.transaction().execute(async transaction => {
      const lock = 'hep:import:instances:' + workspace.id
      await sql`select pg_advisory_xact_lock(hashtextextended(${lock},0))`.execute(transaction)
      const host = hostname()
      await sql`insert into hep.workspaces (id, root, host) values (${workspace.id}, ${workspace.root}, ${host})
        on conflict (id) do nothing`.execute(transaction)
      const identity = (await sql<{ root: string; host: string }>`select root, host from hep.workspaces where id = ${workspace.id}`.execute(transaction)).rows[0]
      if (!identity || identity.root !== workspace.root || identity.host !== host) throw new Error('数据库工作区登记与现场不一致')
      const previous = (await sql<{ source_digest: string; row_count: number }>`
        select source_digest, row_count from hep.domain_imports where workspace_id = ${workspace.id} and domain = 'instances'`.execute(transaction)).rows[0]
      if (previous) {
        if (previous.source_digest !== digest) throw new Error('该实例域已有来源不同的导入回执')
        return { status: 'unchanged', workspace_id: workspace.id, source_digest: digest, imported: previous.row_count }
      }
      for (const row of records) {
        const id = randomUUID()
        const deletedAt = row.status === 'deleted' ? new Date().toISOString() : null
        await sql`insert into hep.instances
          (id, workspace_id, name, agent_id, harness_commit, image_ref, port, mode, status, deleted_at, payload)
          values (${id}, ${workspace.id}, ${row.name}, ${row.agentId}, ${row.harnessCommit}, ${row.imageRef},
                  ${row.port}, ${row.mode}, ${row.status}::hep.instance_status, ${deletedAt}, ${JSON.stringify(row.payload)}::jsonb)`.execute(transaction)
      }
      if (legacyInstances(dataRoot).digest !== digest) throw new Error('导入期间实例登记发生变化，事务已取消')
      await sql`insert into hep.domain_imports (workspace_id, domain, source_digest, row_count)
        values (${workspace.id}, 'instances', ${digest}, ${records.length})`.execute(transaction)
      return { status: 'imported', workspace_id: workspace.id, source_digest: digest, imported: records.length }
    })
  } finally {
    await db.destroy()
  }
}
