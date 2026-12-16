import { createHash } from 'node:crypto'
import { lstatSync, readFileSync } from 'node:fs'
import { workspaceConfigPath } from '@harness-engineering-platform/hep-context/workspace'
import { sql, type createStore } from './postgres-store.ts'

export type ExternalRuntimeRegistration = {
  id: string
  revision: number
  updatedAt: string
  entryState: 'pending' | 'enabled' | 'disabled'
  bindingDigest: string
  verification?: {
    ok: boolean; bindingDigest: string; adapterVersion: string; observedAt: string; observedVersion?: string
    checks: Array<{ name: string; ok: boolean; detail: string }>
  }
  activation?: { bindingDigest: string; policyDigest: string; activatedAt: string }
  removed: boolean
}

type LegacyRuntimeRegistration = Omit<ExternalRuntimeRegistration, 'removed'> & { state: 'draft' | 'registered' | 'removed' }

export type ManagementReceipt = { id: string; digest: string; instanceId: string }

type Store = ReturnType<typeof createStore>

function object(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

function hash(value: unknown): value is string {
  return typeof value === 'string' && /^[a-f0-9]{64}$/.test(value)
}

function timestamp(value: unknown): value is string {
  return typeof value === 'string' && Number.isFinite(Date.parse(value))
}

function runtimeRegistration(value: unknown): value is LegacyRuntimeRegistration {
  if (!object(value) || typeof value.id !== 'string' || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(value.id)
    || !Number.isSafeInteger(value.revision) || Number(value.revision) < 1 || Number(value.revision) > 2147483647
    || !['draft', 'registered', 'removed'].includes(String(value.state)) || !hash(value.bindingDigest)
    || !['pending', 'enabled', 'disabled'].includes(String(value.entryState)) || !timestamp(value.updatedAt)) return false
  const { verification, activation } = value
  return (verification === undefined || object(verification) && typeof verification.ok === 'boolean'
    && hash(verification.bindingDigest) && timestamp(verification.observedAt) && typeof verification.adapterVersion === 'string'
    && (verification.observedVersion === undefined || typeof verification.observedVersion === 'string')
    && Array.isArray(verification.checks) && verification.checks.every(check => object(check)
      && typeof check.name === 'string' && typeof check.ok === 'boolean' && typeof check.detail === 'string'))
    && (activation === undefined || object(activation) && hash(activation.bindingDigest) && hash(activation.policyDigest) && timestamp(activation.activatedAt))
}

export function externalRuntimeRegistration(value: LegacyRuntimeRegistration): ExternalRuntimeRegistration {
  const { id, revision, updatedAt, entryState, bindingDigest, verification, activation } = value
  return { id, revision, updatedAt, entryState, bindingDigest, removed: value.state === 'removed',
    ...(verification === undefined ? {} : { verification }), ...(activation === undefined ? {} : { activation }) }
}

export function readLegacyExternalManagement(root: string) {
  const path = workspaceConfigPath(root, 'external-instances.json')
  let bytes: Buffer
  try {
    if (!lstatSync(path).isFile()) throw new Error('外接管理迁移来源必须是普通文件')
    bytes = readFileSync(path)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    return { digest: undefined, registrations: [], receipts: [] }
  }
  const state: unknown = JSON.parse(bytes.toString('utf8'))
  if (!object(state) || state.schemaVersion !== 1 || !Array.isArray(state.agents)
    || !Array.isArray(state.instances) || !state.instances.every(runtimeRegistration) || !Array.isArray(state.requests)) {
    throw new Error('旧外接管理登记格式无效')
  }
  const registrations = state.instances.map(externalRuntimeRegistration)
  const instances = new Set(registrations.map(row => row.id)), ids = new Set<string>()
  if (instances.size !== registrations.length) throw new Error('旧外接管理登记标识重复')
  const receipts: ManagementReceipt[] = state.requests.map((row: unknown) => {
    if (!object(row) || typeof row.id !== 'string' || !row.id.trim() || row.id.length > 2000 || ids.has(row.id)
      || !hash(row.digest) || typeof row.instanceId !== 'string' || !instances.has(row.instanceId)) {
      throw new Error('旧外接管理回执缺少唯一标识、原摘要或关联登记')
    }
    ids.add(row.id)
    return { id: row.id, digest: row.digest, instanceId: row.instanceId }
  })
  return { digest: createHash('sha256').update(bytes).digest('hex'), registrations, receipts }
}

export async function insertExternalManagement(db: Store, workspaceId: string, source: ReturnType<typeof readLegacyExternalManagement>) {
  for (const row of source.registrations) {
    await sql`insert into hep.external_registrations (workspace_id, instance_id, revision, payload)
      values (${workspaceId}, ${row.id}, ${row.revision}, ${JSON.stringify(row)}::jsonb)`.execute(db)
  }
  for (const row of source.receipts) {
    await sql`insert into hep.external_management_receipts (workspace_id, request_id, input_digest, instance_id)
      values (${workspaceId}, ${row.id}, ${row.digest}, ${row.instanceId})`.execute(db)
  }
}
