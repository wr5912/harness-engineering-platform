import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { createHash } from 'node:crypto'
import type { BusinessGatewayConfig } from './gateway.ts'
import { prepareBusinessRuntimeFile } from './secret-file.ts'
import { validateLocalControl } from './local-providers.ts'
import { httpProviderIds } from './provider-registry.ts'
import type { BusinessProviderKind, GatewayProviderRegistration, InstanceProviderBindings } from './contracts.ts'

const providerKinds: BusinessProviderKind[] = ['authentication', 'identityTrust', 'riskAssessment', 'accessAuthorization']
export function validateProviderRegistrations(value: unknown): asserts value is GatewayProviderRegistration[] | undefined {
  if (value === undefined) return
  if (!Array.isArray(value) || value.length > 64) throw new Error('业务网关提供方登记无效')
  const ids = new Set<string>()
  for (const item of value) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) throw new Error('业务网关提供方登记无效')
    const row = item as Record<string, unknown>
    if (typeof row.id !== 'string' || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(row.id) || ids.has(row.id)
      || !providerKinds.includes(row.kind as BusinessProviderKind)) throw new Error('业务网关提供方登记无效')
    ids.add(row.id)
    const kind = row.kind as BusinessProviderKind
    if ((row.providerPluginId === undefined) !== (row.implementationVersion === undefined)
      || row.providerPluginId !== undefined && (typeof row.providerPluginId !== 'string' || !/^hep-[a-z][a-z0-9-]*$/.test(row.providerPluginId)
        || typeof row.implementationVersion !== 'string' || !/^\d+\.\d+\.\d+$/.test(row.implementationVersion))) throw new Error('业务网关提供方实现版本无效')
    const reserved = Object.values(httpProviderIds).flatMap(id => [id, id.replace('-http', '-local')])
    if (typeof row.providerPluginId === 'string' && reserved.includes(row.providerPluginId) && row.providerPluginId !== httpProviderIds[kind]
      && row.providerPluginId !== httpProviderIds[kind].replace('-http', '-local')) throw new Error('控制提供方与业务类型不匹配')
    if (row.providerPluginId === httpProviderIds[kind].replace('-http', '-local')) {
      validateLocalControl(kind, item)
    } else {
      if (typeof row.endpoint !== 'string' || !row.endpoint || row.settings !== undefined) throw new Error('业务网关提供方登记无效')
      try {
        const endpoint = new URL(row.endpoint)
        if (!['http:', 'https:'].includes(endpoint.protocol) || endpoint.username || endpoint.password || endpoint.search || endpoint.hash) throw new Error()
      } catch { throw new Error('业务网关提供方地址必须是无凭据的 HTTP(S) 地址') }
    }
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
    return [kind, id, provider && { providerPluginId: provider.providerPluginId, implementationVersion: provider.implementationVersion, settings: provider.settings, endpoint: provider.endpoint, timeoutMs: provider.timeoutMs, scope: provider.scope, testRunId: provider.testRunId }]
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

export function defaultBusinessAccess() {
  return { schemaVersion: 1, enabled: true, agents: [], gateway: { publicOriginMode: 'auto' } }
}

/** 安装时准备版本化业务配置，只有显式网关端口会覆盖已有设置。 */
export function initializeBusinessAccess(assetRoot: string, gatewayPort?: number): boolean {
  const path = join(assetRoot, 'config/business-access.json')
  const before = existsSync(path) ? readFileSync(path, 'utf8') : undefined
  if (before !== undefined && gatewayPort === undefined) return false
  const access = before === undefined ? defaultBusinessAccess() : JSON.parse(before)
  if (access?.schemaVersion !== 1 || typeof access.enabled !== 'boolean' || !Array.isArray(access.agents)) {
    throw new Error('业务接入配置无效，请核对 config/business-access.json')
  }
  if (gatewayPort !== undefined) {
    access.gateway ??= {}
    if (typeof access.gateway !== 'object' || Array.isArray(access.gateway)) throw new Error('业务网关配置必须是对象')
    access.gateway.port = gatewayPort
  }
  const saved = JSON.stringify(access, null, 2) + '\n'
  if (saved === before) return false
  mkdirSync(join(assetRoot, 'config'), { recursive: true })
  const temporary = `${path}.${process.pid}.tmp`
  writeFileSync(temporary, saved, { mode: 0o600, flag: 'wx' })
  prepareBusinessRuntimeFile(temporary)
  renameSync(temporary, path)
  return true
}
