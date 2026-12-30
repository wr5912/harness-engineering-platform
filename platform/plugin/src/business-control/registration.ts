import { randomBytes } from 'node:crypto'
import { open, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { workspaceConfigPath } from '../workspace.ts'
import { prepareBusinessRuntimeFile } from './secret-file.ts'
import { validateBusinessGateway } from './configuration.ts'
import { businessInstanceUrl } from './access-protocol.ts'
import { effectiveBusinessAccess } from './runtime-address.ts'
import type { BusinessGatewayConfig } from './gateway.ts'
import type { BusinessGatewayInstance } from './instance.ts'

type GatewayRegistration = BusinessGatewayInstance & { sourceId: string; sourceDigest: string }

export function businessAccessPath(assetRoot: string): string { return workspaceConfigPath(assetRoot, 'business-access.json') }

export async function businessAccess(assetRoot: string, validate = true, options: { recoverInstances?: boolean } = {}): Promise<Record<string, unknown> & { gateway: BusinessGatewayConfig }> {
  const access = effectiveBusinessAccess(assetRoot, JSON.parse(await readFile(businessAccessPath(assetRoot), 'utf8')), options) as Record<string, unknown>
  const gateway = access.gateway
  if (access.schemaVersion !== 1 || typeof access.enabled !== 'boolean' || !gateway || typeof gateway !== 'object'
    || Array.isArray(gateway) || !Array.isArray((gateway as Record<string, unknown>).instances)) {
    throw new Error(validate ? '业务网关尚未配置，无法创建受控实例' : '业务网关登记配置无效，拒绝删除受控实例')
  }
  if (validate) validateBusinessGateway(gateway)
  return access as Record<string, unknown> & { gateway: BusinessGatewayConfig }
}

function assertMatchingRegistration(gateway: BusinessGatewayConfig, input: GatewayRegistration, remove: boolean, previousSourceDigest?: string): void {
  const instances = gateway.instances
  if (!remove && input.accessProtocol !== undefined) businessInstanceUrl(gateway, input)
  const existing = instances.find(row => row.instanceId === input.instanceId)
  const previousMatches = Boolean(previousSourceDigest && existing?.sourceDigest === previousSourceDigest)
  const sameAgentVersion = [existing?.sourceId, input.sourceId].every(source => typeof source === 'string'
    && /^business:([a-z0-9]+(?:-[a-z0-9]+)*)(?:@.+)?$/.exec(source)?.[1] === input.agentId)
  // 未固定版本的业务来源可以重载出新摘要，已落盘的网关登记可能仍是上一版。
  const sameUnpinnedSourceForDelete = remove && input.sourceId === `business:${input.agentId}` && existing?.sourceId === input.sourceId
    && (input.accessMode === 'anonymous' || input.accessMode === 'authenticated')
    && (input.identityMode === 'development' || input.identityMode === 'published')
    && typeof existing.sourceDigest === 'string' && /^sha256:[a-f0-9]{64}$/.test(existing.sourceDigest) && /^sha256:[a-f0-9]{64}$/.test(input.sourceDigest)
  if (existing && (existing.agentId !== input.agentId || existing.sourceId && existing.sourceId !== input.sourceId && !(previousMatches && sameAgentVersion)
    || existing.sourceDigest && existing.sourceDigest !== input.sourceDigest
      && !previousMatches && !sameUnpinnedSourceForDelete
    || input.accessMode && (existing.accessMode ?? 'authenticated') !== input.accessMode
    || input.identityMode && (existing.identityMode ?? 'published') !== input.identityMode
    || input.accessProtocol !== undefined && (existing.accessProtocol ?? 'http') !== input.accessProtocol)) throw new Error('业务网关中同名实例的来源、访问方式、协议或实例阶段不一致，拒绝覆盖')
}

export async function preflightGatewayRegistration(assetRoot: string, input: GatewayRegistration, remove = false, previousSourceDigest?: string): Promise<void> {
  const access = await businessAccess(assetRoot, !remove, { recoverInstances: !remove })
  assertMatchingRegistration(access.gateway, input, remove, previousSourceDigest)
  if (!remove && access.enabled !== true && input.accessMode !== 'anonymous') throw new Error('需要登录的实例尚未启用业务访问')
}

async function acquireGatewayLock(lock: string, signal?: AbortSignal): Promise<Awaited<ReturnType<typeof open>>> {
  for (let attempt = 0; ; attempt++) {
    signal?.throwIfAborted()
    try { return await open(lock, 'wx', 0o600) }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
      if (attempt === 600) throw new Error('业务网关配置持续被占用或保存锁未释放；请稍后重试并核对配置锁')
      await new Promise(resolve => setTimeout(resolve, 50))
    }
  }
}

export async function updateGatewayRegistration(assetRoot: string, input: GatewayRegistration, remove = false, previousSourceDigest?: string, signal?: AbortSignal): Promise<void> {
  const path = businessAccessPath(assetRoot), lock = `${path}.lock`, temporary = `${path}.${process.pid}.${randomBytes(8).toString('hex')}.tmp`
  const handle = await acquireGatewayLock(lock, signal)
  try {
    // 写入事务比较落盘登记，不能把只读视图恢复的本机实例误认为已经保存。
    const access = await businessAccess(assetRoot, !remove, { recoverInstances: false })
    const instances = access.gateway.instances
    assertMatchingRegistration(access.gateway, input, remove, previousSourceDigest)
    if (!remove && access.enabled !== true && input.accessMode !== 'anonymous') throw new Error('需要登录的实例尚未启用业务访问')
    const existing = instances.find(row => row.instanceId === input.instanceId)
    const next = remove ? instances.filter(row => row.instanceId !== input.instanceId)
      : [...instances.filter(row => row.instanceId !== input.instanceId), { ...input,
        ...(input.accessMode ? {} : existing?.accessMode ? { accessMode: existing.accessMode } : {}),
        ...(input.identityMode ? {} : existing?.identityMode ? { identityMode: existing.identityMode } : {}),
        ...(input.accessProtocol ? {} : existing?.accessProtocol ? { accessProtocol: existing.accessProtocol } : {}) }]
    const changed = JSON.stringify(instances) !== JSON.stringify(next)
    if (changed) {
      access.gateway.instances = next
      await writeFile(temporary, JSON.stringify(access, null, 2) + '\n', { mode: 0o600, flag: 'wx' })
      prepareBusinessRuntimeFile(temporary)
    }
    if (changed) await rename(temporary, path)
  } finally { await handle.close(); await rm(lock, { force: true }); await rm(temporary, { force: true }) }
}
