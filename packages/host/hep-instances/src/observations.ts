import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { instanceStateRoot } from '@harness-engineering-platform/hep-context/paths'
import { programRoot, workspaceIdentity } from '@harness-engineering-platform/hep-context/workspace'
import { instanceAccessProtocol } from '@harness-engineering-platform/hep-business-control/gateway-https'
import { businessGatewayEntry } from '@harness-engineering-platform/hep-instances/business-access'
import { hasPostgresInstanceRegistrations, postgresInstanceRegistry, readInstanceRegistration, type InstanceRegistrationReader } from '@harness-engineering-platform/hep-persistence-postgres/instance-registration'
import { pendingInstanceDelete } from '../contracts/business-instance.ts'
import { businessAccess } from '../contracts/gateway-registration.ts'
import { instanceState as normalizeInstanceState } from '../contracts/state.ts'
import { workspaceOwnsInstance } from '../contracts/registration-identity.ts'
import { bounded, runDsh } from './commands.ts'
import { assertName, optionalPort, payloadObject } from './request.ts'
import { failure, ok } from './replies.ts'

type InstanceRecord = Record<string, unknown> & {
  name?: unknown
  state?: unknown
  source_id?: unknown
  home_volume?: unknown
  home_preserved?: unknown
}

function instanceListing(assetRoot: string, instances: InstanceRecord[], observedAt = new Date().toISOString()) {
  return {
    schema_version: '1.0' as const,
    workspace_id: workspaceIdentity(assetRoot).id,
    observed_at: observedAt,
    state_root: instanceStateRoot(assetRoot),
    instances,
  }
}

async function readJson(path: string): Promise<Record<string, unknown> | null> {
  try {
    const value = JSON.parse(await readFile(path, 'utf8'))
    return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null
  } catch {
    return null
  }
}

export async function manifestFor(assetRoot: string, name: string): Promise<Record<string, unknown> | null> {
  const program = programRoot()
  const manifest = postgresInstanceRegistry(program)
    ? await readInstanceRegistration(program, assetRoot, name)
    : await readJson(join(instanceStateRoot(assetRoot), name, 'instance.json'))
  if (manifest && !workspaceOwnsInstance(assetRoot, manifest)) throw new Error(`实例 ${name} 不属于当前工作区或缺少可确认的迁移来源`)
  return manifest
}

export async function deleteRegistration(assetRoot: string, name: string) {
  const pending = await readJson(pendingInstanceDelete(assetRoot, name))
  const authoritative = postgresInstanceRegistry(programRoot())
  const raw = pending || authoritative ? undefined : await readFile(join(instanceStateRoot(assetRoot), name, 'instance.json'))
  const manifest = pending ? pending.manifest : authoritative ? await manifestFor(assetRoot, name) : JSON.parse(raw!.toString('utf8'))
  if (!manifest) throw new Error('未找到实例登记')
  if (!workspaceOwnsInstance(assetRoot, manifest)) throw new Error(`实例 ${name} 不属于当前工作区`)
  const instanceId = pending ? pending.instance_id
    : manifest.instance_id || `legacy:${createHash('sha256').update(raw ?? JSON.stringify(manifest)).digest('hex')}`
  return { manifest, instanceId }
}

export async function listInstances(assetRoot: string, signal?: AbortSignal, target?: { name: string; lifecycleOnly?: boolean }): Promise<{
  schema_version: '1.0'
  workspace_id: string
  observed_at: string
  state_root: string
  instances: InstanceRecord[]
}> {
  const result = await runDsh(assetRoot, ['ps', '--all', ...(target ? ['--name', target.name] : []), ...(target?.lifecycleOnly ? ['--lifecycle-only'] : [])], signal)
  const parsed = JSON.parse(result.stdout || '{}') as { instances?: Record<string, unknown>[] }
  const observedAt = new Date().toISOString()
  const rows = parsed.instances ?? []
  const gatewayRows = rows.some(row => row.business_gateway)
    ? await businessAccess(assetRoot, false).then(value => value.gateway.instances as Record<string, unknown>[], () => [])
    : []
  const gatewayUrl = async (instance: Record<string, unknown>): Promise<string | undefined> => {
    if (!instance.business_gateway || typeof instance.agent_id !== 'string' || typeof instance.name !== 'string') return undefined
    try { return await businessGatewayEntry(assetRoot, instance.agent_id, instance.name) }
    catch { return undefined }
  }
  const instances = await Promise.all(rows.map(async instance => {
    const observed = { observed_at: observedAt, ...instance, state: normalizeInstanceState(instance.state) }
    if (!instance.business_gateway) return observed
    const gateway = gatewayRows.find(row => row.instanceId === instance.name && row.agentId === instance.agent_id)
    const modes = { ...observed, access_mode: gateway?.accessMode ?? instance.access_mode,
      identity_mode: gateway?.identityMode ?? instance.identity_mode }
    let protocol
    try { protocol = instanceAccessProtocol(gateway, instance) }
    catch (error) { return { ...modes, access_url: undefined, access_protocol_error: (error as Error).message } }
    return { ...modes, access_protocol: protocol, access_url: await gatewayUrl(instance) }
  }))
  return instanceListing(assetRoot, instances, observedAt)
}

export async function instanceState(assetRoot: string, name: string, signal?: AbortSignal): Promise<string | null> {
  const listing = await listInstances(assetRoot, signal, { name, lifecycleOnly: true })
  const item = listing.instances.find(instance => instance.name === name)
  return typeof item?.state === 'string' ? item.state : null
}

export async function assertKnownForMutation(assetRoot: string, name: string, signal?: AbortSignal): Promise<string | null> {
  const state = await instanceState(assetRoot, name, signal)
  if (state === 'unknown') throw new Error(`实例 ${name} 状态未知，拒绝执行生命周期操作`)
  return state
}

export async function detail(assetRoot: string, name: string, signal?: AbortSignal, expectedGeneration?: string) {
  const listing = await listInstances(assetRoot, signal, { name })
  const instance = listing.instances.find(item => item.name === name)
  if (!instance) throw new Error(`未找到实例 ${name}`)
  if (expectedGeneration !== undefined) {
    const manifest = await manifestFor(assetRoot, name)
    if (!manifest) throw new Error(`未找到实例 ${name}`)
    const control = manifest.business_control as { runtime_generation?: string } | undefined
    if (control?.runtime_generation !== expectedGeneration) {
      throw new Error('当前登记的运行代次与反馈记录不一致，请返回反馈查看原始证据。')
    }
  }
  return {
    instance,
    runs: [],
    session_scope: {
      home_volume: instance.home_volume,
      preserved: instance.home_preserved,
      note: '会话数据位于实例 HOME；平台不读取会话内容或凭据。',
    },
  }
}

async function emptyPostgresObservation<T>(assetRoot: string, signal: AbortSignal, empty: () => T, reader?: InstanceRegistrationReader) {
  const program = programRoot()
  if (!postgresInstanceRegistry(program)) return
  try {
    const hasInstances = await hasPostgresInstanceRegistrations(program, assetRoot, reader)
    if (signal.aborted) return failure('aborted', '实例操作已取消')
    if (!hasInstances) return ok(empty())
  } catch (error) {
    if (signal.aborted) return failure('aborted', '实例操作已取消')
    const problem = error as NodeJS.ErrnoException
    const reason = problem.message === 'Connection terminated due to connection timeout' ? 'connection_timeout' : problem.code ?? problem.name
    console.warn('[harness-platform] 实例登记读取失败（%s）', reason)
    return failure('postgres_unavailable', '暂时无法读取实例登记，请刷新重试。')
  }
}

export async function observedInstanceList(assetRoot: string, signal: AbortSignal, reader?: InstanceRegistrationReader) {
  return await emptyPostgresObservation(assetRoot, signal, () => instanceListing(assetRoot, []), reader)
    ?? ok(await listInstances(assetRoot, signal))
}

export async function observedRegistrations(assetRoot: string, endpoint: string, signal: AbortSignal, reader?: InstanceRegistrationReader) {
  const early = await emptyPostgresObservation(assetRoot, signal, () => endpoint === 'overview'
    ? { instances: [] }
    : { observed_at: new Date().toISOString(), instances: [] }, reader)
  if (early) return early
  const result = await runDsh(assetRoot, ['ps', '--all', '--lifecycle-only'], signal)
  const { instances } = JSON.parse(result.stdout) as { instances: Array<Record<string, unknown>> }
  if (endpoint === 'overview') return ok({ instances: instances.map(row => ({ state: normalizeInstanceState(row.state) })) })
  return ok({ observed_at: new Date().toISOString(), instances: instances.filter(row => row.business_gateway).map(row => ({
    name: row.name, agent_id: row.agent_id, state: normalizeInstanceState(row.state), provider_rebind_available: row.provider_rebind_available === true,
  })) })
}

export async function instanceUrl(assetRoot: string, payload: unknown, signal: AbortSignal) {
  const name = assertName(payloadObject(payload).name)
  const manifest = await manifestFor(assetRoot, name)
  if (!manifest) throw new Error(`未找到实例 ${name}`)
  if (manifest.profile === 'sdk') throw new Error('SDK 型实例通过本地 stdio 调用，没有 Web 地址；请查看 SDK 接入文档')
  const port = optionalPort(manifest.port)
  if (!port) throw new Error('实例未记录有效 Web 端口')
  const result = await runDsh(assetRoot, ['url', name, '--non-interactive'], signal)
  const url = new URL(result.stdout.trim())
  if (manifest.business_control) {
    if (typeof manifest.agent_id !== 'string') throw new Error('业务实例缺少 Agent 登记')
    const entry = await businessGatewayEntry(assetRoot, manifest.agent_id, name)
    if (url.href !== entry) throw new Error('实例返回的业务网关地址与登记入口不一致')
    return ok({ url: entry, access_url: entry, lan_access: false })
  }
  if (url.protocol !== 'http:' || url.hostname !== '127.0.0.1' || Number(url.port || 80) !== port || url.username || url.password) {
    throw new Error('实例返回的 Web 地址与登记端口不一致')
  }
  return ok({ url: url.href, access_url: url.href, lan_access: manifest.lan_access === true })
}

export async function instanceLogs(assetRoot: string, payload: unknown, signal: AbortSignal) {
  const object = payloadObject(payload)
  const name = assertName(object.name)
  const tail = object.tail === undefined ? 200 : object.tail
  if (typeof tail !== 'number' || !Number.isInteger(tail) || tail < 1 || tail > 500) {
    throw new Error('tail 必须是 1..500 的有限整数')
  }
  const result = await runDsh(assetRoot, ['logs', name, '--tail', String(tail)], signal)
  return ok({ name, logs: bounded(result.stdout), stderr: bounded(result.stderr) })
}

export async function instanceDetail(assetRoot: string, payload: unknown, signal: AbortSignal) {
  const object = payloadObject(payload)
  const generation = object.expected_runtime_generation
  if (generation !== undefined && (typeof generation !== 'string' || !/^[A-Za-z0-9_.:-]{1,200}$/.test(generation))) throw new Error('实例运行代次无效')
  return ok(await detail(assetRoot, assertName(object.name), signal, generation))
}
