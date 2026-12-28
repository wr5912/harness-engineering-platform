import { constants } from 'node:fs'
import { open, realpath } from 'node:fs/promises'
import { isAbsolute, join, resolve } from 'node:path'
import { instanceStateRoot } from '../../packages/host/hep-context/contracts/paths.ts'
import { workspaceIdentity } from '../../packages/host/hep-context/contracts/workspace.ts'
import { workspaceOwnsInstance } from '@harness-engineering-platform/hep-instances/registration-identity'
import {
  BUSINESS_RUNTIME_STATE_DIRECTORY, isPermissionAuditEvent, isUnrestrictedBusinessAccess,
  type ControlEvent, type InstanceBinding, type InstanceProviderBindings,
} from '@harness-engineering-platform/hep-business-control/contract'
import { verifyReplicaPermissionAudit } from '@harness-engineering-platform/hep-persistence-postgres/business-permission-audit'
import { listInstanceRegistrations, postgresInstanceRegistry } from '../../packages/host/hep-persistence-postgres/contracts/instance-registration.ts'
import { databaseUrlFile } from '@harness-engineering-platform/hep-persistence-postgres/postgres-store'

const namePattern = /^[a-z0-9]+(?:-[a-z0-9]+)*$/
type RecordValue = Record<string, unknown>
type Count = { retained: number; pending: number }
type History = Count & { runtime_generation: string; source_digest: string }
type Coverage = {
  current: Count
  historical: History[]
  unattributed: Count
}
type Entry = {
  instance: string
  agent?: string
  runtime_generation?: string
  source_digest?: string
  transport?: 'signed' | 'unsigned' | 'unknown'
  status: 'current_window_drained' | 'pending' | 'unverified' | 'unreadable'
  reason?: string
  retained?: Coverage
  postgres_matches?: number
}

function record(value: unknown): RecordValue | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as RecordValue : undefined
}

async function readState(path: string): Promise<RecordValue> {
  // 只打开物理登记目录的预期普通文件。Runtime 用 rename 提交完整快照。
  if (await realpath(path) !== path) throw new Error('runtime_state_link')
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    if (!(await file.stat()).isFile()) throw new Error('runtime_state_invalid')
    const parsed = record(JSON.parse(await file.readFile('utf8')))
    if (!parsed || parsed.schemaVersion !== 1 || !record(parsed.instances) || !Array.isArray(parsed.events)) {
      throw new Error('runtime_state_invalid')
    }
    return parsed
  } finally { await file.close() }
}

function sameInstance(scope: RecordValue | undefined, binding: InstanceBinding) {
  return scope?.workspaceId === binding.workspaceId
    && scope.agentId === binding.agentId && scope.instanceId === binding.instanceId
}

function retainedCoverage(state: RecordValue, binding: InstanceBinding, pending: Set<string>) {
  const current = { retained: 0, pending: 0 }
  const events: ControlEvent[] = []
  const history = new Map<string, History>()
  const unattributed = { retained: 0, pending: 0 }
  const seen = new Set<string>()
  for (const event of state.events as unknown[]) {
    const row = record(event)
    if (!row || typeof row.id !== 'string' || !row.id || seen.has(row.id)) throw new Error('runtime_events_invalid')
    seen.add(row.id)
    if (!isPermissionAuditEvent(row as unknown as ControlEvent)) continue
    const scope = record(row.scope)
    const generation = scope?.runtimeGeneration, sourceDigest = row.sourceDigest
    let target = unattributed
    if (sameInstance(scope, binding) && typeof generation === 'string' && generation
      && typeof sourceDigest === 'string' && sourceDigest && typeof row.sessionId === 'string' && row.sessionId) {
      const key = JSON.stringify([generation, sourceDigest])
      if (generation === binding.runtimeGeneration && sourceDigest === binding.sourceDigest) {
        target = current
        events.push(row as unknown as ControlEvent)
      } else {
        const historical = history.get(key) ?? { runtime_generation: generation, source_digest: sourceDigest, retained: 0, pending: 0 }
        history.set(key, historical)
        target = historical
      }
    }
    target.retained++
    if (pending.delete(row.id)) target.pending++
  }
  // 无法同留存事件对账或指向非审计事件的标记也必须继续复核。
  unattributed.pending += pending.size
  return { retained: { current, historical: [...history.values()], unattributed }, events }
}

function transport(access: unknown, identity: unknown, providers: unknown): NonNullable<Entry['transport']> {
  if ((access !== 'anonymous' && access !== 'authenticated') || (identity !== 'development' && identity !== 'published')) return 'unknown'
  const providerBindings = record(providers) as InstanceProviderBindings | undefined
  return isUnrestrictedBusinessAccess({ accessMode: access, identityMode: identity, providerBindings }) ? 'unsigned' : 'signed'
}

function pendingAuditIds(state: RecordValue): Set<string> | undefined {
  const pending = state.pendingPermissionAudit
  if (pending === undefined) return undefined
  if (!Array.isArray(pending) || pending.some(id => typeof id !== 'string' || !id)
    || new Set(pending).size !== pending.length) throw new Error('runtime_pending_invalid')
  return new Set(pending)
}

async function inspectInstance(data: string, urlFile: string, workspaceId: string, row: RecordValue): Promise<Entry> {
  const name = row.name, agent = row.agent_id, control = record(row.business_control)
  const entry = { instance: typeof name === 'string' && namePattern.test(name) ? name : '(invalid)' }
  if (typeof name !== 'string' || !namePattern.test(name) || typeof agent !== 'string' || !namePattern.test(agent)
    || !workspaceOwnsInstance(data, row)) return { ...entry, status: 'unverified', reason: 'registration_identity_unverified' }
  const generation = control?.runtime_generation, source = control?.source_digest
  if (typeof generation !== 'string' || !generation || typeof source !== 'string' || !source) {
    return { ...entry, agent, status: 'unverified', reason: 'registration_binding_missing' }
  }
  const identity = { ...entry, agent, runtime_generation: generation, source_digest: source,
    transport: transport(control?.access_mode, control?.identity_mode, control?.provider_bindings) }
  if (!row.home_directory) return { ...identity, status: 'unverified', reason: 'home_not_registered' }
  const home = join(instanceStateRoot(data), name, 'dsh-home')
  if (typeof row.home_directory !== 'string' || !isAbsolute(row.home_directory) || resolve(row.home_directory) !== home) {
    return { ...identity, status: 'unverified', reason: 'home_registration_mismatch' }
  }
  const binding = { workspaceId, instanceId: name, agentId: agent, runtimeGeneration: generation, sourceDigest: source }
  try {
    const state = await readState(join(home, BUSINESS_RUNTIME_STATE_DIRECTORY, 'state.json'))
    const observed = record(record(state.instances)?.[name])
    if (!sameInstance(observed, binding)) return { ...identity, status: 'unverified', reason: 'runtime_owner_mismatch' }
    const pending = pendingAuditIds(state)
    const { retained, events } = retainedCoverage(state, binding, pending ?? new Set())
    const report = { ...identity, retained }
    if (observed?.runtimeGeneration !== generation || observed.sourceDigest !== source) {
      return { ...report, status: 'unverified', reason: 'runtime_binding_not_current' }
    }
    if (identity.transport !== 'signed') return { ...report, status: 'unverified', reason: 'signed_receipt_unavailable' }
    if (pending === undefined) return { ...report, status: 'unverified', reason: 'runtime_pending_marker_missing' }
    if (retained.current.pending) return { ...report, status: 'pending' }
    if (retained.historical.length || retained.unattributed.retained || retained.unattributed.pending) {
      return { ...report, status: 'unverified', reason: 'prior_or_unbound_events' }
    }
    return verifyCurrentWindow(report, data, urlFile, binding, events)
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    return { ...identity, status: 'unreadable', reason: code === 'ENOENT' ? 'runtime_state_missing' : 'runtime_state_unreadable' }
  }
}

async function verifyCurrentWindow(report: Omit<Entry, 'status'>, data: string, urlFile: string,
  binding: InstanceBinding, events: ControlEvent[]): Promise<Entry> {
  try {
    const matches = await verifyReplicaPermissionAudit(data, urlFile, binding, events)
    if (matches === null) return { ...report, status: 'unverified', reason: 'audit_authority_not_activated' }
    if (matches !== events.length) {
      return { ...report, postgres_matches: matches, status: 'unverified', reason: 'current_events_not_confirmed_in_postgres' }
    }
    return { ...report, postgres_matches: matches, status: 'current_window_drained' }
  } catch {
    return { ...report, status: 'unverified', reason: 'postgres_audit_unavailable' }
  }
}

/** 观察已登记的本机队列。历史裁剪和已移除登记不属于此快照。 */
export async function runtimeAuditBacklog(program: string, data: string) {
  const workspace = workspaceIdentity(data)
  const report = { workspace_id: workspace.id, coverage: 'registered_local_retained_state' }
  if (!postgresInstanceRegistry(program)) return { ...report, status: 'instance_authority_pending', instances: [] }
  const urlFile = databaseUrlFile(program)
  if (!urlFile) throw new Error('instance_authority_unavailable')
  const registrations = await listInstanceRegistrations(program, data)
  const instances: Entry[] = []
  for (const row of registrations) {
    if (row.business_control != null) instances.push(await inspectInstance(workspace.root, urlFile, workspace.id, row))
  }
  const status = !instances.length ? 'no_registered_runtime'
    : instances.every(row => row.status === 'current_window_drained') ? 'observed_drained' : 'attention_required'
  return { ...report, status, authority: 'postgres', instances }
}
