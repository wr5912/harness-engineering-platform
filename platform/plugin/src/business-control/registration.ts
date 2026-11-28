import { randomBytes } from 'node:crypto'
import { execFile as execFileCallback } from 'node:child_process'
import { closeSync } from 'node:fs'
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { openWorkspaceConfigLock, tryConfigLock } from '../../../env/file-lock.mts'
import { instanceStateRoot, programRoot, workspaceConfigPath } from '../workspace.ts'
import { postgresInstanceRegistry, readInstanceRegistration, savePostgresInstanceRegistration } from '../../../store/registration.mts'
import { prepareBusinessRuntimeFile } from './secret-file.ts'
import { validateBusinessGateway, validateBusinessProviderBindings } from './configuration.ts'
import { effectiveBusinessAccess } from './runtime-address.ts'
import { registeredGatewayRoute } from './instance.ts'
import type { GatewayProviderRegistration, InstanceProviderBindings } from './contracts.ts'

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
  const path = businessAccessPath(assetRoot), temporary = `${path}.${process.pid}.${randomBytes(8).toString('hex')}.tmp`
  const descriptor = await acquireGatewayLock(assetRoot, signal)
  try {
    // 写入事务比较落盘登记，不能把只读视图恢复的本机实例误认为已经保存。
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
    const changed = JSON.stringify(instances) !== JSON.stringify(next)
    if (changed) {
      // 登记只保存实例清单。平台入口和网关缺省值在运行视图中补齐。
      stored.gateway ??= {}
      stored.gateway.instances = next
      await writeFile(temporary, JSON.stringify(stored, null, 2) + '\n', { mode: 0o600, flag: 'wx' })
      prepareBusinessRuntimeFile(temporary)
    }
    signal?.throwIfAborted()
    await beforeCommit?.()
    if (changed) await rename(temporary, path)
  } finally { closeSync(descriptor); await rm(temporary, { force: true }) }
}

export async function deleteBusinessInstance(assetRoot: string, name: string, signal?: AbortSignal, expectedInstanceId?: string): Promise<{ stdout: string; stderr: string }> {
  if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(name)) throw new Error('实例名必须是小写 kebab-case')
  const directory = join(instanceStateRoot(assetRoot), name), path = join(directory, 'instance.json')
  const program = programRoot()
  const before = await readInstanceRegistration(program, assetRoot, name)
  const digest = before?.business_control?.source_digest
  if (!before || typeof before.agent_id !== 'string' || typeof before.source_id !== 'string' || typeof digest !== 'string') {
    throw new Error('受控实例来源登记不完整，拒绝删除；请先核对实例与网关配置')
  }
  let result: { stdout: string; stderr: string } | undefined
  try {
    await updateGatewayRegistration(assetRoot, { agentId: before.agent_id, instanceId: name,
      sourceId: before.source_id, sourceDigest: digest }, true, undefined, async () => {
      signal?.throwIfAborted()
      // 与 CLI 共用底层容器删除；调用后不再取消，避免中止已开始的 Docker 操作。
      try {
        result = await promisify(execFileCallback)(process.env.HEP_PYTHON || process.env.HARNESS_PYTHON || '/usr/bin/python3.10', ['-c',
          'import json,runpy,sys; m=runpy.run_path(sys.argv[1]); manifest,_=m["load_delete_registration"](sys.argv[2],sys.argv[3]); print(json.dumps(m["delete_instance"](sys.argv[2],manifest),ensure_ascii=False))',
          join(programRoot(), 'runtime/adapters/dsh-container/dsh-dev'), name, expectedInstanceId ?? ''], {
          cwd: assetRoot, env: { ...process.env, HARNESS_ASSET_ROOT: assetRoot, HARNESS_PROGRAM_ROOT: programRoot() },
          encoding: 'utf8', maxBuffer: 1024 * 1024,
        })
      } catch (error) {
        const failed = error as Error & { stderr?: string; stdout?: string }
        throw new Error(failed.stderr || failed.stdout || failed.message)
      }
    }, signal)
  } catch (error) {
    if (!result) throw error
    // 容器已删除时恢复登记，保留 HOME 并允许同名重试网关清理。
    try {
      if (postgresInstanceRegistry(program)) {
        await savePostgresInstanceRegistration(program, assetRoot, before)
      } else {
        await mkdir(directory, { recursive: true })
        await writeFile(path, JSON.stringify(before, null, 2) + '\n', { mode: 0o600, flag: 'wx' })
      }
    } catch (recoveryError) {
      throw new Error(`DSH 容器已删除，但网关清理与实例登记恢复未完成；请核对两处登记。${(error as Error).message}；${(recoveryError as Error).message}`)
    }
    throw new Error(`DSH 容器已删除，HOME 与实例登记已保留，可修复网关配置后重试删除。${(error as Error).message}`)
  }
  return result!
}

