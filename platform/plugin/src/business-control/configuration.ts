import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { isIP } from 'node:net'
import { createHash } from 'node:crypto'
import type { BusinessGatewayConfig } from './gateway.ts'
import { ensureBusinessSecret, prepareBusinessRuntimeFile } from './secret-file.ts'
import { addressRequiresMigration, automaticAddress, rebasePlatformOperations } from './runtime-address.ts'
import { programRoot } from '../workspace.ts'
import { postgresInstanceRegistry } from '../../../store/registration.mts'
import type { BusinessProviderKind, GatewayProviderRegistration, InstanceProviderBindings } from './contracts.ts'

const providerKinds: BusinessProviderKind[] = ['authentication', 'identityTrust', 'riskAssessment', 'accessAuthorization']
function validateProviderRegistrations(value: unknown): asserts value is GatewayProviderRegistration[] | undefined {
  if (value === undefined) return
  if (!Array.isArray(value) || value.length > 64) throw new Error('业务网关提供方登记无效')
  const ids = new Set<string>()
  for (const item of value) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) throw new Error('业务网关提供方登记无效')
    const row = item as Record<string, unknown>
    if (typeof row.id !== 'string' || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(row.id) || ids.has(row.id)
      || !providerKinds.includes(row.kind as BusinessProviderKind) || typeof row.endpoint !== 'string' || !row.endpoint) throw new Error('业务网关提供方登记无效')
    ids.add(row.id)
    try {
      const endpoint = new URL(row.endpoint)
      if (!['http:', 'https:'].includes(endpoint.protocol) || endpoint.username || endpoint.password || endpoint.search || endpoint.hash) throw new Error()
    } catch { throw new Error('业务网关提供方地址必须是无凭据的 HTTP(S) 地址') }
    if (row.timeoutMs !== undefined && (!Number.isSafeInteger(row.timeoutMs) || (row.timeoutMs as number) < 1 || (row.timeoutMs as number) > 60000)) throw new Error('业务网关提供方超时无效')
    if (row.scope !== undefined && (!Array.isArray(row.scope) || row.scope.some(scope => typeof scope !== 'string' || !scope.trim()))) throw new Error('业务网关提供方适用范围无效')
  }
}
export function validateBusinessProviderBindings(value: unknown, registrations: GatewayProviderRegistration[] | undefined): asserts value is InstanceProviderBindings | undefined {
  if (value === undefined) return
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('业务实例提供方绑定无效')
  const byId = new Map((registrations ?? []).map(item => [item.id, item]))
  for (const [kind, id] of Object.entries(value)) {
    if (!providerKinds.includes(kind as BusinessProviderKind) || id !== null && (typeof id !== 'string' || !byId.has(id) || byId.get(id)!.kind !== kind)) throw new Error('业务实例提供方绑定无效')
  }
}

/** 只冻结此次实例引用的配置，其他登记变化无需重做创建预览。 */
export function businessProviderBindingDigest(bindings: InstanceProviderBindings, registrations?: GatewayProviderRegistration[]): string | undefined {
  validateBusinessProviderBindings(bindings, registrations)
  if (!Object.values(bindings).some(Boolean)) return undefined
  const entries = providerKinds.map(kind => {
    const id = bindings[kind]
    const provider = id && registrations?.find(item => item.id === id)
    return [kind, id, provider && { endpoint: provider.endpoint, timeoutMs: provider.timeoutMs, scope: provider.scope, testRunId: provider.testRunId }]
  })
  return 'sha256:' + createHash('sha256').update(JSON.stringify(entries)).digest('hex')
}

export function validateBusinessGateway(value: unknown): asserts value is BusinessGatewayConfig {
  const gateway = value as BusinessGatewayConfig | undefined
  if (!gateway || typeof gateway !== 'object' || Array.isArray(gateway) || typeof gateway.host !== 'string' || !gateway.host || !Number.isSafeInteger(gateway.port)
    || gateway.port < 1 || gateway.port > 65535 || typeof gateway.publicOrigin !== 'string'
    || gateway.sharedSecretFile !== undefined && (typeof gateway.sharedSecretFile !== 'string' || !gateway.sharedSecretFile) || !Array.isArray(gateway.instances)) {
    throw new Error('业务网关配置不完整，请核对 config/business-access.json 后重新启动平台')
  }
  if (gateway.instances.some(item => item.identityMode !== undefined && !['development', 'published'].includes(item.identityMode))) throw new Error('业务实例身份模式无效')
  validateProviderRegistrations((gateway as unknown as Record<string, unknown>).providerRegistrations)
  for (const item of gateway.instances) validateBusinessProviderBindings(item.providerBindings, (gateway as unknown as Record<string, unknown>).providerRegistrations as GatewayProviderRegistration[] | undefined)
  const origin = new URL(gateway.publicOrigin)
  if (!['http:', 'https:'].includes(origin.protocol) || origin.username || origin.password || origin.href !== `${origin.origin}/`) {
    throw new Error('业务网关 publicOrigin 必须是无路径和凭据的 HTTP(S) 地址')
  }
}

/** 初始化缺失字段；保留用户明确关闭的开关、现有登记和自定义网关地址。 */
export function initializeBusinessGateway(assetRoot: string, managementUrl: string, host?: string, port?: number, managementMode?: 'auto' | 'explicit'): void {
  const path = join(assetRoot, 'config/business-access.json')
  const before = existsSync(path) ? readFileSync(path, 'utf8') : undefined
  const access = before ? JSON.parse(before) : { schemaVersion: 1, enabled: true, agents: [] }
  if (access?.schemaVersion !== 1 || typeof access.enabled !== 'boolean' || !Array.isArray(access.agents)) {
    throw new Error('业务接入配置无效，请核对 config/business-access.json')
  }
  const entry = new URL(managementUrl)
  access.gateway ??= {}
  const gateway = access.gateway
  if (typeof gateway !== 'object' || Array.isArray(gateway)) throw new Error('业务网关配置必须是对象')
  gateway.host ??= host ?? entry.hostname.replace(/^\[|\]$/g, '')
  gateway.port = port ?? gateway.port ?? 53105
  // 兼容没有模式字段的旧配置：旧版本允许用户直接写入自定义域名/HTTPS
  // 入口，而自动生成的历史 IP 入口必须在启动时迁移到当前环境。
  const legacyOrigin = typeof gateway.publicOrigin === 'string' ? (() => {
    try { return new URL(gateway.publicOrigin) } catch { return undefined }
  })() : undefined
  if (gateway.publicOrigin !== undefined && (!legacyOrigin || !['http:', 'https:'].includes(legacyOrigin.protocol)
    || legacyOrigin.username || legacyOrigin.password || legacyOrigin.pathname !== '/' || legacyOrigin.search || legacyOrigin.hash)) {
    throw new Error('业务网关 publicOrigin 必须是无路径和凭据的 HTTP(S) 地址')
  }
  const staleExplicitOrigin = legacyOrigin !== undefined && addressRequiresMigration(legacyOrigin.href, gateway.publicOriginMode, host)
  const legacyExplicitOrigin = gateway.publicOriginMode === undefined && legacyOrigin !== undefined && !staleExplicitOrigin
    && (legacyOrigin.protocol === 'https:' || (isIP(legacyOrigin.hostname) === 0 && !['localhost'].includes(legacyOrigin.hostname)))
  const explicitOrigin = gateway.publicOriginMode === 'explicit' && !staleExplicitOrigin || legacyExplicitOrigin
  if (!explicitOrigin) gateway.publicOrigin = `http://${entry.hostname}:${gateway.port}`
  // 保留旧版自定义入口的文件形状，避免仅为补充模式字段产生无意义配置漂移。
  if (!legacyExplicitOrigin) {
    gateway.publicOriginMode = explicitOrigin ? 'explicit' : 'auto'
    gateway.managementUrlMode = automaticAddress(managementUrl, gateway.managementUrlMode) ? 'auto' : 'explicit'
  }
  gateway.sharedSecretFile ??= '.local/credentials/business-shared.key'
  const projectedInstances = postgresInstanceRegistry(programRoot())
  if (!projectedInstances) gateway.instances ??= []
  if (managementMode === 'auto' || automaticAddress(gateway.managementUrl, gateway.managementUrlMode)) {
    rebasePlatformOperations(access, gateway.managementUrl, managementUrl)
  }
  gateway.managementUrl = managementUrl
  if (managementMode) gateway.managementUrlMode = managementMode
  validateBusinessGateway(projectedInstances ? { ...gateway, instances: [] } : gateway)
  if (access.enabled === true) {
    try { ensureBusinessSecret(assetRoot, gateway.sharedSecretFile) }
    catch { /* 预备发布密钥失败只影响发布接入，不能阻塞开发实例和平台启动。 */ }
  }
  const saved = `${JSON.stringify(access, null, 2)}\n`
  if (saved === before) {
    prepareBusinessRuntimeFile(path)
    return
  }
  mkdirSync(join(assetRoot, 'config'), { recursive: true })
  const temporary = `${path}.${process.pid}.tmp`
  writeFileSync(temporary, saved, { mode: 0o600 })
  prepareBusinessRuntimeFile(temporary)
  renameSync(temporary, path)
}
