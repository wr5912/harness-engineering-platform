import { closeSync, mkdtempSync } from 'node:fs'
import { readFile, rename, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { openWorkspaceConfigLock, tryConfigLock } from '@harness-engineering-platform/hep-context/config-lock'
import { programRoot, workspaceConfigPath } from '@harness-engineering-platform/hep-context/workspace'
import { workspaceScratchDirectory } from '@harness-engineering-platform/hep-context/paths'
import { postgresInstanceRegistry, readInstanceRegistration } from '@harness-engineering-platform/hep-persistence-postgres/instance-registration'
import { prepareBusinessRuntimeFile } from '@harness-engineering-platform/hep-business-control/secret-file'
import { validateBusinessGateway, validateBusinessProviderBindings } from '@harness-engineering-platform/hep-business-control/configuration'
import { readBusinessIdentity } from '@harness-engineering-platform/hep-assets/business-identity'
import type { GatewayProviderRegistration, InstanceProviderBindings } from '@harness-engineering-platform/hep-business-control/contract'
import { effectiveBusinessAccess } from './business-access.ts'
import { registeredGatewayRoute } from './business-instance.ts'

export function businessAccessPath(assetRoot: string): string { return workspaceConfigPath(assetRoot, 'business-access.json') }

type GatewayRegistrationInput = { agentId: string; instanceId: string; sourceId: string; sourceDigest: string; accessMode?: 'authenticated' | 'anonymous'; identityMode?: 'development' | 'published'; providerBindings?: InstanceProviderBindings }

type BusinessAccessRegistration = Record<string, unknown> & { gateway: Record<string, unknown> & { providerRegistrations?: GatewayProviderRegistration[] } }

type ReadOptions = { recoverInstances?: boolean }

function accessView(assetRoot: string, stored: Parameters<typeof effectiveBusinessAccess>[1], validate: boolean, options: ReadOptions): BusinessAccessRegistration {
  const access = effectiveBusinessAccess(assetRoot, stored, options) as Record<string, unknown>
  const gateway = access.gateway
  if (access.schemaVersion !== 1 || typeof access.enabled !== 'boolean' || !gateway || typeof gateway !== 'object'
    || Array.isArray(gateway) || !Array.isArray((gateway as Record<string, unknown>).instances)) {
    throw new Error(validate ? '业务网关尚未配置，无法创建受控实例' : '业务网关登记配置无效，拒绝删除受控实例')
  }
  if (validate) validateBusinessGateway(gateway)
  return access as BusinessAccessRegistration
}

export async function businessAccess(assetRoot: string, validate = true, options: ReadOptions = {}): Promise<BusinessAccessRegistration> {
  return accessView(assetRoot, JSON.parse(await readFile(businessAccessPath(assetRoot), 'utf8')), validate, options)
}

function assertMatchingRegistration(instances: Record<string, unknown>[], input: GatewayRegistrationInput, previousSourceDigest?: string, remove = false): void {
  const existing = instances.find(row => row.instanceId === input.instanceId)
  const previousMatches = Boolean(previousSourceDigest && existing?.sourceDigest === previousSourceDigest)
  const sameAgentVersion = [existing?.sourceId, input.sourceId].every(source => readBusinessIdentity(source)?.id === input.agentId)
  const sameUnpinnedSourceForDelete = remove && input.sourceId === `business:${input.agentId}` && existing?.sourceId === input.sourceId
    && (input.accessMode === 'anonymous' || input.accessMode === 'authenticated')
    && (input.identityMode === 'development' || input.identityMode === 'published')
    && typeof existing.sourceDigest === 'string' && /^sha256:[a-f0-9]{64}$/.test(existing.sourceDigest) && /^sha256:[a-f0-9]{64}$/.test(input.sourceDigest)
  if (existing && (existing.agentId !== input.agentId || existing.sourceId && existing.sourceId !== input.sourceId && !(previousMatches && sameAgentVersion)
    || existing.sourceDigest && existing.sourceDigest !== input.sourceDigest
      && !previousMatches && !sameUnpinnedSourceForDelete
    || input.accessMode && (existing.accessMode ?? 'authenticated') !== input.accessMode
    || input.identityMode && (existing.identityMode ?? 'published') !== input.identityMode)) throw new Error('业务网关中同名实例的来源、访问方式或实例阶段不一致，拒绝覆盖')
}

export async function preflightGatewayRegistration(assetRoot: string, input: GatewayRegistrationInput, remove = false, previousSourceDigest?: string): Promise<void> {
  const access = await businessAccess(assetRoot, !remove)
  validateBusinessProviderBindings(input.providerBindings, access.gateway.providerRegistrations)
  assertMatchingRegistration(access.gateway.instances as Record<string, unknown>[], input, previousSourceDigest, remove)
  if (!remove && access.enabled !== true && input.accessMode !== 'anonymous') throw new Error('需要登录的实例尚未启用业务访问')
}

async function acquireGatewayLock(assetRoot: string, signal?: AbortSignal): Promise<number> {
  const descriptor = openWorkspaceConfigLock(assetRoot, 'business-access.json')
  try {
    for (let attempt = 0; ; attempt++) {
      signal?.throwIfAborted()
      if (tryConfigLock(descriptor)) return descriptor
      if (attempt === 600) throw new Error('业务网关配置持续被占用；请稍后重试并核对配置锁')
      await new Promise(resolve => setTimeout(resolve, 50))
    }
  } catch (error) {
    closeSync(descriptor)
    throw error
  }
}

export async function updateGatewayRegistration(assetRoot: string, input: GatewayRegistrationInput, remove = false, previousSourceDigest?: string, beforeCommit?: () => Promise<void>, signal?: AbortSignal): Promise<void> {
  const program = programRoot()
  if (postgresInstanceRegistry(program)) {
    const record = await readInstanceRegistration(program, assetRoot, input.instanceId)
    const selected = record && registeredGatewayRoute(assetRoot, record)
    if (!selected) throw new Error('PostgreSQL 实例登记缺少可核验的网关路由')
    assertMatchingRegistration([{ ...selected }], input, previousSourceDigest, remove)
    const access = await businessAccess(assetRoot, !remove)
    if (!remove && access.enabled !== true && selected.accessMode !== 'anonymous') throw new Error('需要登录的实例尚未启用业务访问')
    signal?.throwIfAborted()
    await beforeCommit?.()
    return
  }
  const path = businessAccessPath(assetRoot)
  const descriptor = await acquireGatewayLock(assetRoot, signal)
  let staging: string | undefined
  try {
    const stored = JSON.parse(await readFile(path, 'utf8'))
    const access = accessView(assetRoot, structuredClone(stored), !remove, { recoverInstances: false })
    validateBusinessProviderBindings(input.providerBindings, access.gateway.providerRegistrations)
    const instances = access.gateway.instances as Record<string, unknown>[]
    assertMatchingRegistration(instances, input, previousSourceDigest, remove)
    if (!remove && access.enabled !== true && input.accessMode !== 'anonymous') throw new Error('需要登录的实例尚未启用业务访问')
    const existing = instances.find(row => row.instanceId === input.instanceId)
    const next = remove ? instances.filter(row => row.instanceId !== input.instanceId)
      : [...instances.filter(row => row.instanceId !== input.instanceId), { ...input,
        ...(input.accessMode ? {} : existing?.accessMode ? { accessMode: existing.accessMode } : {}),
        ...(input.identityMode ? {} : existing?.identityMode ? { identityMode: existing.identityMode } : {}),
        ...(input.providerBindings === undefined && existing?.providerBindings ? { providerBindings: existing.providerBindings } : {}) }]
    let temporary: string | undefined
    if (JSON.stringify(instances) !== JSON.stringify(next)) {
      staging = mkdtempSync(join(workspaceScratchDirectory(assetRoot, 'work'), 'operation-gateway-registration-'))
      temporary = join(staging, 'business-access.json')
      stored.gateway ??= {}
      stored.gateway.instances = next
      await writeFile(temporary, JSON.stringify(stored, null, 2) + '\n', { mode: 0o600, flag: 'wx' })
      prepareBusinessRuntimeFile(temporary)
    }
    signal?.throwIfAborted()
    await beforeCommit?.()
    if (temporary) await rename(temporary, path)
  } finally {
    closeSync(descriptor)
    if (staging) await rm(staging, { recursive: true, force: true })
  }
}

export async function deleteBusinessInstance<T>(assetRoot: string, input: GatewayRegistrationInput, options: {
  apply: () => Promise<T>; restore: () => void; signal?: AbortSignal;
}): Promise<T> {
  if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(input.instanceId)) throw new Error('实例名必须是小写 kebab-case')
  const { signal } = options
  let completion: { value: T } | undefined
  try {
    await updateGatewayRegistration(assetRoot, input, true, undefined, async () => {
      signal?.throwIfAborted()
      completion = { value: await options.apply() }
    }, signal)
  } catch (error) {
    if (!completion) throw error
    try { options.restore() }
    catch (recoveryError) {
      throw new Error(`DSH 容器已删除，但网关清理与实例登记恢复未完成；请核对两处登记。${(error as Error).message}；${(recoveryError as Error).message}`)
    }
    throw new Error(`DSH 容器已删除，HOME 与实例登记已保留，可修复网关配置后重试删除。${(error as Error).message}`)
  }
  return completion!.value
}
