import { existsSync, lstatSync, readFileSync, realpathSync, renameSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { createHash } from 'node:crypto'
import { isIP } from 'node:net'
import { withPhysicalDirectory } from '../../hep-context/contracts/directory-layout.ts'
import { allocatePublicationScratch, ensurePublicationParent } from '../../hep-context/contracts/migration-file.ts'
import { prepareBusinessRuntimeFile } from './secret-file.ts'
import { validateLocalControl } from './local-provider-settings.ts'
import { controlProviderSelection, type BusinessGatewayConfig, type BusinessProviderKind, type GatewayProviderRegistration, type InstanceProviderBindings } from './contract.ts'
import { gatewayHttps, validAccessProtocol } from './gateway-https.ts'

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
    if (controlProviderSelection(row, kind).mode === 'local') {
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

export function businessProviderBindingDigest(bindings: InstanceProviderBindings, registrations?: GatewayProviderRegistration[]): `sha256:${string}` | undefined {
  validateBusinessProviderBindings(bindings, registrations)
  if (!Object.values(bindings).some(Boolean)) return undefined
  const entries = providerKinds.map(kind => {
    const id = bindings[kind]
    const provider = id && registrations?.find(item => item.id === id)
    return [kind, id, provider && { providerPluginId: controlProviderSelection(provider, kind).id, implementationVersion: provider.implementationVersion, settings: provider.settings, endpoint: provider.endpoint, timeoutMs: provider.timeoutMs, scope: provider.scope, testRunId: provider.testRunId }]
  })
  return `sha256:${createHash('sha256').update(JSON.stringify(entries)).digest('hex')}`
}

export function validateCoordinatorOrigin(value: string) {
  const origin = new URL(value)
  if (!['http:', 'https:'].includes(origin.protocol) || origin.username || origin.password || origin.href !== origin.origin + '/') {
    throw new Error('协调器必须使用不含路径和凭据的 HTTP(S) 来源地址')
  }
  if (['127.0.0.1', 'localhost', '[::1]', '0.0.0.0', '[::]'].includes(origin.hostname)) {
    throw new Error('bridge 容器不能使用宿主回环地址或通配地址访问协调器；请配置可达宿主地址')
  }
}

export function validateBusinessGateway(value: unknown): asserts value is BusinessGatewayConfig {
  const gateway = value as BusinessGatewayConfig | undefined
  if (!gateway || typeof gateway !== 'object' || Array.isArray(gateway) || typeof gateway.host !== 'string' || !gateway.host || !Number.isSafeInteger(gateway.port)
    || gateway.port < 1 || gateway.port > 65535 || typeof gateway.publicOrigin !== 'string'
    || gateway.sharedSecretFile !== undefined && (typeof gateway.sharedSecretFile !== 'string' || !gateway.sharedSecretFile) || !Array.isArray(gateway.instances)) {
    throw new Error('业务网关配置不完整，请核对 config/business-access.json 后重新启动平台')
  }
  if (gateway.instances.some(item => item.identityMode !== undefined && !['development', 'published'].includes(item.identityMode))) throw new Error('业务实例身份模式无效')
  if (gateway.instances.some(item => item.accessProtocol !== undefined && !validAccessProtocol(item.accessProtocol))) throw new Error('业务实例访问协议无效')
  validateProviderRegistrations((gateway as unknown as Record<string, unknown>).providerRegistrations)
  for (const item of gateway.instances) validateBusinessProviderBindings(item.providerBindings, (gateway as unknown as Record<string, unknown>).providerRegistrations as GatewayProviderRegistration[] | undefined)
  const origin = new URL(gateway.publicOrigin)
  if (!['http:', 'https:'].includes(origin.protocol) || origin.username || origin.password || origin.href !== `${origin.origin}/`) {
    throw new Error('业务网关 publicOrigin 必须是无路径和凭据的 HTTP(S) 地址')
  }
  if (gateway.coordinatorOrigin !== undefined) validateCoordinatorOrigin(gateway.coordinatorOrigin)
  const https = gatewayHttps(gateway.https)
  if (https && (https.listenPort === gateway.port || origin.protocol !== 'http:')) {
    throw new Error('启用 IP HTTPS 时，业务网关须保留独立的 HTTP publicOrigin 和监听端口')
  }
  if (gateway.trustedProxy !== undefined) {
    const proxy = gateway.trustedProxy
    if (!proxy || !Array.isArray(proxy.addresses) || !proxy.addresses.length
      || proxy.addresses.some(address => typeof address !== 'string' || !isIP(address) || address.includes('%'))
      || typeof proxy.secretFile !== 'string' || !/^\.hep\/state\/credentials\/[a-z0-9][a-z0-9.-]*$/u.test(proxy.secretFile)
      || resolve(proxy.secretFile) === resolve(gateway.sharedSecretFile ?? '') || proxy.secretFile.endsWith('.')) {
      throw new Error('业务网关受信代理必须登记源 IP 和独立的本机凭据文件')
    }
  }
}

export function defaultBusinessAccess() {
  return { schemaVersion: 1, enabled: true, agents: [], gateway: { publicOriginMode: 'auto' } }
}

export function stageBusinessAccessFile(assetRoot: string, text: string) {
  const root = resolve(assetRoot), directory = join(root, 'config'), name = 'business-access.json'
  if (realpathSync(root) !== root) throw new Error('业务访问配置须使用实体数据仓目录')
  const path = join(directory, name)
  ensurePublicationParent(path, root)
  const current = lstatSync(path, { throwIfNoEntry: false })
  if (current && !current.isFile()) throw new Error('业务访问配置须为普通文件')
  const scratch = allocatePublicationScratch(root)
  try {
    if (lstatSync(scratch.path).dev !== lstatSync(directory).dev) throw new Error('发布目录与 .tmp 必须位于同一文件系统')
    const temporary = join(scratch.path, name)
    writeFileSync(temporary, text, { mode: 0o600, flag: 'wx' })
    prepareBusinessRuntimeFile(temporary)
    return {
      publish: () => withPhysicalDirectory(directory, output => withPhysicalDirectory(scratch.path, source =>
        renameSync(join(source, name), join(output, name)))),
      dispose: scratch.close,
    }
  } catch (error) {
    scratch.close()
    throw error
  }
}

export function writeBusinessAccessFile(assetRoot: string, text: string): void {
  const staged = stageBusinessAccessFile(assetRoot, text)
  try { staged.publish() }
  finally { staged.dispose() }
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
  writeBusinessAccessFile(assetRoot, saved)
  return true
}
