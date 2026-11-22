import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { isIP } from 'node:net'
import type { BusinessGatewayConfig } from './gateway.ts'
import { ensureBusinessSecret, prepareBusinessRuntimeFile } from './secret-file.ts'
import { addressRequiresMigration, automaticAddress, rebasePlatformOperations } from './runtime-address.ts'
import { programRoot } from '../workspace.ts'
import { postgresInstanceRegistry } from '../../../store/registration.mts'

export function validateBusinessGateway(value: unknown): asserts value is BusinessGatewayConfig {
  const gateway = value as BusinessGatewayConfig | undefined
  if (!gateway || typeof gateway !== 'object' || Array.isArray(gateway) || typeof gateway.host !== 'string' || !gateway.host || !Number.isSafeInteger(gateway.port)
    || gateway.port < 1 || gateway.port > 65535 || typeof gateway.publicOrigin !== 'string'
    || gateway.sharedSecretFile !== undefined && (typeof gateway.sharedSecretFile !== 'string' || !gateway.sharedSecretFile) || !Array.isArray(gateway.instances)) {
    throw new Error('业务网关配置不完整，请核对 config/business-access.json 后重新启动平台')
  }
  if (gateway.instances.some(item => item.identityMode !== undefined && !['development', 'published'].includes(item.identityMode))) throw new Error('业务实例身份模式无效')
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
