import { readFileSync } from 'node:fs'
import type { ExternalManagementOperation, ExternalSaveGuard } from '@harness-engineering-platform/hep-persistence-postgres/external-management'
import type { ExternalRuntimeRegistration, ManagementReceipt } from '@harness-engineering-platform/hep-persistence-postgres/external-management-archive'
import { programRoot, workspaceConfigPath } from '@harness-engineering-platform/hep-context/workspace'
import { externalPostgresOperation } from './access-state.ts'
import { loadExternalPostgresAuthority, type ExternalPostgresAuthority } from './postgres-authority.ts'
import { appendExternalRecord, applyExternalManagement, digest, ExternalAccessError, externalDetail, externalInstances, getExternalInstance,
  mutateExternal, prepareExternalSave, projectExternalDetail, projectExternalList, readExternalRecords, readExternalRegistry, text, writeExternalSave, type ExternalSavePlan } from './registry.ts'
import type { ExternalInstance, ExternalRecord, ExternalVerification } from '../../contracts/external-contract.ts'

type ManagementAuthority = ExternalPostgresAuthority<'external-management'>
type Operation = 'save' | ExternalManagementOperation

function authority() {
  return externalPostgresOperation(() => loadExternalPostgresAuthority(programRoot(), 'external-management'))
}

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

function guardInstance(instance: ExternalInstance, pending?: ExternalSaveGuard): ExternalInstance | undefined {
  if (pending?.guard === 'new') return undefined
  if (!pending || pending.guard === 'metadata' || instance.state === 'removed') return instance
  if (instance.entryState !== 'disabled') instance.entryState = 'pending'
  delete instance.activation
  if (pending.guard === 'binding') delete instance.verification
  return instance
}

function projectedRegistry(root: string, runtime: ExternalRuntimeRegistration[], pending: ExternalSaveGuard[]) {
  const { registry, revision } = readExternalRegistry(root, true)
  const rows = new Map(runtime.map(row => [row.id, row]))
  const guarding = new Map(pending.map(row => [row.instanceId, row]))
  registry.instances = registry.instances.flatMap(instance => {
    const projected = guardInstance(projectInstance(instance, rows.get(instance.id)), guarding.get(instance.id))
    return projected ? [projected] : []
  })
  const newAgents = new Set(pending.filter(row => row.guard === 'new').map(row => row.agentId))
  registry.agents = registry.agents.filter(agent => !newAgents.has(agent.id) || registry.instances.some(instance => instance.agentId === agent.id))
  const path = workspaceConfigPath(root, 'business-access.json')
  let policy = ''
  try { policy = readFileSync(path, 'utf8') } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error }
  return { registry, revision: digest([revision, policy, runtime.map(row => [row.id, row.revision]), registry.instances.map(row => row.bindingDigest), pending]) }
}

function readManagement<T>(root: string, pg: ManagementAuthority, project: (rows: ExternalRuntimeRegistration[], pending: ExternalSaveGuard[]) => T, id?: string) {
  return externalPostgresOperation(() => pg.store.readExternalManagement(root, pg.url, project, id))
}

export async function currentExternalInstance(root: string, id: string) {
  const pg = await authority()
  if (!pg) return getExternalInstance(root, id)
  return readManagement(root, pg, ([runtime], [pending]) => {
    const declared = readExternalRegistry(root, true).registry.instances.find(instance => instance.id === id)
    return declared && guardInstance(projectInstance(declared, runtime), pending)
  }, id)
}

export async function currentExternalList(root: string) {
  const pg = await authority()
  if (!pg) return externalInstances(root)
  return readManagement(root, pg, (rows, pending) => {
    const { registry, revision } = projectedRegistry(root, rows, pending)
    return projectExternalList(root, registry, revision)
  })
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
  return readManagement(root, pg, (rows, pending) => {
    const { registry, revision } = projectedRegistry(root, rows, pending)
    return projectExternalDetail(root, registry, revision, id, entries, includeRemoved)
  })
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
  if (!receipt) {
    if (operation === 'verify') {
      const id = text(payload.id, '实例标识')
      await readManagement(root, pg, (_, pending) => assertSaveSettled(id, pending), id)
    }
    return
  }
  if (receipt.digest !== request.digest) throw new ExternalAccessError('conflict', '请求标识已用于不同操作', 409)
  return detail(root, pg, receipt.instanceId, true)
}

function assertSaveSettled(id: string, pending: ExternalSaveGuard[]) {
  if (pending.some(item => item.instanceId === id)) throw new ExternalAccessError('external_save_in_progress', '请先核对该实例原保存请求', 409)
}

function savedRegistration(plan: ExternalSavePlan, previous: ExternalRuntimeRegistration | undefined, guard: ExternalSaveGuard['guard']): ExternalRuntimeRegistration {
  const current = previous?.bindingDigest === plan.bindingDigest
  const verification = current && guard !== 'binding' && guard !== 'new' ? previous?.verification : undefined
  const activation = current && guard === 'metadata' ? previous?.activation : undefined
  const entryState = previous?.entryState === 'disabled' ? 'disabled' : activation ? previous!.entryState : 'pending'
  return { id: plan.instance.after.id, revision: (previous?.revision ?? 0) + 1, updatedAt: new Date().toISOString(),
    bindingDigest: plan.bindingDigest, entryState, removed: false,
    ...(verification ? { verification } : {}), ...(activation ? { activation } : {}) }
}

async function settleSave(root: string, pg: ManagementAuthority, requestId: string) {
  const result = await externalPostgresOperation(() => pg.store.settleExternalSave<ExternalSavePlan>(root, pg.url, requestId, (plan, previous, guard) => {
    try { writeExternalSave(root, plan) }
    catch (error) {
      if (error instanceof ExternalAccessError && error.code === 'external_save_conflict') throw error
      throw new ExternalAccessError('external_save_pending', '外接声明暂不能完成写入，请保留原请求继续核对', 503)
    }
    return savedRegistration(plan, previous, guard)
  }))
  if (result.conflict) throw new ExternalAccessError('external_save_conflict', '外接声明或停用状态已变化，已保留现场，请刷新后重新核对', 409)
  return result.id
}

export async function currentExternalRequest(root: string, requestId: string) {
  const pg = await authority()
  if (pg) {
    const saved = await settleSave(root, pg, requestId)
    if (saved) return detail(root, pg, saved, true)
    const entries = await records(root, pg, { requestId, invocationOnly: true })
    const instance = await readManagement(root, pg, (rows, pending) => projectedRegistry(root, rows, pending).registry.instances
      .find(instance => instance.state !== 'removed' && entries.some(row => row.instanceId === instance.id)))
    return instance && detail(root, pg, instance.id)
  }
  const instance = externalInstances(root).instances.find(instance => readExternalRecords(root, instance.id).some(record => record.requestId === requestId))
  return instance && externalDetail(root, instance.id)
}

export async function changeExternalManagement(root: string, operation: Operation, payload: Record<string, unknown>, verification?: ExternalVerification) {
  const pg = await authority()
  if (!pg) return mutateExternal(root, operation, payload, verification)
  const request = requestFor(operation, payload)
  if (operation === 'save') {
    await externalPostgresOperation(() => pg.store.reserveExternalSave(root, pg.url, request, (rows, pending) =>
      prepareExternalSave(root, payload, () => {
        const { registry, revision } = projectedRegistry(root, rows, pending)
        if (payload.revision !== revision) throw new ExternalAccessError('conflict', '登记已在其他位置更新，草稿已保留，请刷新后重试', 409)
        return registry
      })))
    const saved = await settleSave(root, pg, request.id)
    if (!saved) throw new ExternalAccessError('external_save_pending', '请保留请求并核对保存结果', 503)
    return detail(root, pg, saved, true)
  }
  const id = await externalPostgresOperation(() => pg.store.persistExternalManagement(root, pg.url, operation, request, (rows, pending) => {
    const { registry, revision } = projectedRegistry(root, rows, pending)
    if (payload.revision !== revision) throw new ExternalAccessError('conflict', '登记已在其他位置更新，草稿已保留，请刷新后重试', 409)
    const instance = registry.instances.find(candidate => candidate.id === payload.id && candidate.state !== 'removed')
    if (!instance) throw new ExternalAccessError('not_found', '接入实例不存在或已移除', 404)
    if (operation === 'verify' || operation === 'enable') assertSaveSettled(instance.id, pending)
    applyExternalManagement(root, instance, operation, verification)
    const { id, revision: next, updatedAt, entryState, bindingDigest, verification: verified, activation } = instance
    return { id, revision: next, updatedAt, entryState, bindingDigest, removed: instance.state === 'removed',
      ...(verified ? { verification: verified } : {}), ...(activation ? { activation } : {}) }
  }))
  return detail(root, pg, id, true)
}
