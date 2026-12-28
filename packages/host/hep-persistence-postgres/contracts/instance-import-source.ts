import { createHash } from 'node:crypto'
import { existsSync, lstatSync, readFileSync, readdirSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { DEFAULT_INSTANCE_END, DEFAULT_INSTANCE_START } from '@harness-engineering-platform/hep-context/environment-schema'
import { instanceStateRoot } from '@harness-engineering-platform/hep-context/paths'
import { workspaceIdentity } from '@harness-engineering-platform/hep-context/workspace'
import type { InstancePayload } from './instance-database.ts'

export function isInstanceName(value: string): boolean {
  return /^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(value)
}

const instanceStatuses = new Set(['creating', 'starting', 'running', 'stopping', 'stopped', 'deleting', 'deleted', 'failed', 'unknown'])
export type LegacyRecord = {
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

export function registrationRecord(payload: InstancePayload, name: string, workspace: ReturnType<typeof workspaceIdentity>): LegacyRecord {
  const recordedRoot = nonempty(payload?.asset_root)
  if (!isInstanceName(name) || payload?.name !== name || (payload.workspace_id && payload.workspace_id !== workspace.id)
    || (!recordedRoot || ![workspace.root, ...workspace.legacyRoots].includes(resolve(recordedRoot)))) {
    throw new Error('实例名称或工作区归属与现场文件不一致')
  }
  const agentId = nonempty(payload.agent_id)
  if (!agentId || !isInstanceName(agentId)) throw new Error('实例缺少有效的 agent_id')
  const sdk = payload.profile === 'sdk'
  const port = payload.port ?? null
  if ((sdk && port !== null) || (!sdk && (typeof port !== 'number' || !Number.isInteger(port) || port < 1 || port > 65535))) {
    throw new Error('实例登记的监听端口无效')
  }
  const explicit = typeof port === 'number' && (port < DEFAULT_INSTANCE_START || port > DEFAULT_INSTANCE_END)
  const status = nonempty(payload.status)
  const commit = nonempty(payload.source_ref)?.match(/^(?:git:|[^@]+@)?([a-f0-9]{40})$/)?.[1] ?? null
  return {
    name, agentId, harnessCommit: commit, imageRef: nonempty(payload.image_id) ?? nonempty(payload.image_tag),
    mode: sdk ? 'sdk' : explicit ? 'explicit' : 'managed', port: port as number | null,
    status: status && instanceStatuses.has(status) ? status : 'unknown', payload,
  }
}

export function legacyInstances(dataRoot: string) {
  const workspace = workspaceIdentity(dataRoot)
  const root = instanceStateRoot(workspace.root)
  const records: LegacyRecord[] = []
  const issues: { path: string; reason: string }[] = []
  const ports = new Map<number, string>()
  const hash = createHash('sha256').update(workspace.id + '\0')
  for (const name of existsSync(root) ? readdirSync(root).sort() : []) {
    const directory = join(root, name)
    if (!isInstanceName(name)) continue
    const directoryInfo = lstatSync(directory, { throwIfNoEntry: false })
    if (directoryInfo?.isSymbolicLink()) {
      issues.push({ path: directory, reason: '实例目录是符号链接' })
      continue
    }
    if (!directoryInfo?.isDirectory()) continue
    const path = join(directory, 'instance.json')
    try {
      const file = lstatSync(path, { throwIfNoEntry: false })
      if (!file) continue
      if (!file.isFile()) throw new Error('实例登记须为普通文件')
      const content = readFileSync(path)
      const row = registrationRecord(JSON.parse(content.toString('utf8')), name, workspace)
      const port = row.status === 'deleted' ? null : row.port
      const existing = port === null ? undefined : ports.get(port)
      if (existing) throw new Error('端口与实例 ' + existing + ' 重复')
      if (port !== null) ports.set(port, name)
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
