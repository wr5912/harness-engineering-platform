import { readFileSync } from 'node:fs'
import type { ExternalManagementOperation } from '../../../../store/external-management.mts'
import type { ExternalRuntimeRegistration, ManagementReceipt } from '../../../../store/external-management-legacy.mts'
import { externalManagementAuthorityStore } from '../../business-control/authority.ts'
import { workspaceConfigPath } from '../../workspace.ts'
import { externalPostgresOperation } from './access-state.ts'
import { appendExternalRecord, applyExternalManagement, digest, ExternalAccessError, externalDetail, externalInstances, getExternalInstance,
  mutateExternal, projectExternalDetail, projectExternalList, readExternalRecords, readExternalRegistry, text } from './registry.ts'
import type { ExternalInstance, ExternalRecord, ExternalVerification } from './types.ts'

type ManagementAuthority = NonNullable<Awaited<ReturnType<typeof externalManagementAuthorityStore>>>
type Operation = 'save' | ExternalManagementOperation

function authority() { return externalPostgresOperation(externalManagementAuthorityStore) }

function projectInstance(declared: ExternalInstance, runtime?: ExternalRuntimeRegistration): ExternalInstance {
  const instance = { ...declared, revision: declared.revision ?? 0,
    state: declared.endpoint ? 'registered' as const : 'draft' as const, entryState: 'pending' as const }
  delete instance.verification
  delete instance.activation
  if (!runtime) return instance
  const current = declared.bindingDigest === runtime.bindingDigest
  return { ...instance, state: runtime.removed ? 'removed' : instance.state,
    revision: Math.max(instance.revision ?? 0, runtime.revision), updatedAt: runtime.updatedAt,
    entryState: runtime.removed || runtime.entryState === 'disabled' ? 'disabled' : current ? runtime.entryState : 'pending',
    ...(runtime.verification ? { verification: runtime.verification } : {}),
    ...(current && runtime.activation ? { activation: runtime.activation } : {}) }
}

function projectedRegistry(root: string, runtime: ExternalRuntimeRegistration[]) {
  const { registry, revision } = readExternalRegistry(root, true)
  const rows = new Map(runtime.map(row => [row.id, row]))
  registry.instances = registry.instances.map(instance => projectInstance(instance, rows.get(instance.id)))
  const path = workspaceConfigPath(root, 'business-access.json')
  let policy = ''
  try { policy = readFileSync(path, 'utf8') } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error }
  return { registry, revision: digest([revision, policy, runtime.map(row => [row.id, row.revision]), registry.instances.map(row => row.bindingDigest)]) }
}

function registrationRows(root: string, pg: ManagementAuthority, id?: string) {
  return externalPostgresOperation(() => pg.store.readExternalRegistrations(root, pg.url, id))
}

export async function currentExternalInstance(root: string, id: string) {
  const pg = await authority()
  if (!pg) return getExternalInstance(root, id)
  const rows = await registrationRows(root, pg, id)
  const declared = readExternalRegistry(root, true).registry.instances.find(instance => instance.id === id)
  return declared && projectInstance(declared, rows[0])
}

export async function currentExternalList(root: string) {
  const pg = await authority()
  if (!pg) return externalInstances(root)
  const { registry, revision } = projectedRegistry(root, await registrationRows(root, pg))
  return projectExternalList(root, registry, revision)
}

function records(root: string, pg: ManagementAuthority, query: Parameters<ManagementAuthority['store']['readExternalAuditRecords']>[2]) {
  return externalPostgresOperation(() => pg.store.readExternalAuditRecords(root, pg.url, query))
}

export async function currentExternalRecords(root: string, id: string) {
  const pg = await authority()
  return pg ? records(root, pg, { instanceId: id }) : readExternalRecords(root, id)
}

export async function recordExternalAccess(root: string, record: Omit<ExternalRecord, 'id' | 'at'>, mode: 'postgres' | 'filesystem') {
  if (mode === 'filesystem') { appendExternalRecord(root, record); return }
  const pg = await authority()
  if (!pg) throw new ExternalAccessError('configuration_changed', '外接审计权威在请求期间发生变化', 409)
  await externalPostgresOperation(() => pg.store.writeExternalAuditRecord(root, pg.url, record))
}

export async function externalAccessWasDenied(root: string, id: string, requestId: string, subjectId: string, mode: 'postgres' | 'filesystem') {
  if (mode === 'filesystem') return readExternalRecords(root, id).some(row => row.requestId === requestId && row.stage === 'not_dispatched')
  const pg = await authority()
  if (!pg) throw new ExternalAccessError('configuration_changed', '外接审计权威在请求期间发生变化', 409)
  const entries = await records(root, pg, { instanceId: id, requestId, subjectId, invocationOnly: true })
  return entries.some(row => row.requestId === requestId && row.stage === 'not_dispatched')
}

async function detail(root: string, pg: ManagementAuthority, id: string, includeRemoved = false) {
  const entries = await records(root, pg, { instanceId: id })
  const { registry, revision } = projectedRegistry(root, await registrationRows(root, pg))
  return projectExternalDetail(root, registry, revision, id, entries, includeRemoved)
}

export async function currentExternalDetail(root: string, id: string) {
  const pg = await authority()
  return pg ? detail(root, pg, id) : externalDetail(root, id)
}

function requestFor(operation: Operation, payload: Record<string, unknown>): Omit<ManagementReceipt, 'instanceId'> {
  return { id: text(payload.requestId, '请求标识'), digest: digest([operation, payload]) }
}

function lookup(root: string, pg: ManagementAuthority, id: string) {
  return externalPostgresOperation(() => pg.store.readExternalManagementReceipt(root, pg.url, id))
}

export async function replayExternalManagement(root: string, operation: Operation, payload: Record<string, unknown>) {
  const pg = await authority()
  if (!pg) return
  const request = requestFor(operation, payload), receipt = await lookup(root, pg, request.id)
  if (!receipt) return
  if (receipt.digest !== request.digest) throw new ExternalAccessError('conflict', '请求标识已用于不同操作', 409)
  return detail(root, pg, receipt.instanceId, true)
}

export async function currentExternalRequest(root: string, requestId: string) {
  const pg = await authority(), receipt = pg && await lookup(root, pg, requestId)
  if (pg && receipt) return detail(root, pg, receipt.instanceId, true)
  if (pg) {
    const { registry } = projectedRegistry(root, await registrationRows(root, pg))
    const entries = await records(root, pg, { requestId, invocationOnly: true })
    const instance = registry.instances.find(instance => instance.state !== 'removed' && entries.some(row => row.instanceId === instance.id))
    return instance && detail(root, pg, instance.id)
  }
  const instance = externalInstances(root).instances.find(instance => readExternalRecords(root, instance.id).some(record => record.requestId === requestId))
  return instance && externalDetail(root, instance.id)
}

export async function changeExternalManagement(root: string, operation: Operation, payload: Record<string, unknown>, verification?: ExternalVerification) {
  const pg = await authority()
  if (!pg) return mutateExternal(root, operation, payload, verification)
  if (operation === 'save') {
    const previous = await replayExternalManagement(root, operation, payload)
    if (previous) return previous
    // 业务声明仍由 Git 保存，运行回执只写入已选 PostgreSQL 权威。
    throw new ExternalAccessError('external_declaration_update_required', '请先在登记与业务访问声明中保存目标和策略，再验证接入', 409)
  }
  const request = requestFor(operation, payload)
  const id = await externalPostgresOperation(() => pg.store.persistExternalManagement(root, pg.url, operation, request, rows => {
    const { registry, revision } = projectedRegistry(root, rows)
    if (payload.revision !== revision) throw new ExternalAccessError('conflict', '登记已在其他位置更新，草稿已保留，请刷新后重试', 409)
    const instance = registry.instances.find(candidate => candidate.id === payload.id && candidate.state !== 'removed')
    if (!instance) throw new ExternalAccessError('not_found', '接入实例不存在或已移除', 404)
    applyExternalManagement(root, instance, operation, verification)
    const { id, revision: next, updatedAt, entryState, bindingDigest, verification: verified, activation } = instance
    return { id, revision: next, updatedAt, entryState, bindingDigest, removed: instance.state === 'removed',
      ...(verified ? { verification: verified } : {}), ...(activation ? { activation } : {}) }
  }))
  return detail(root, pg, id, true)
}
