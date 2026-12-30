import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { instanceStateRoot, workspaceIdentity, workspaceOwnsInstance } from '../workspace.ts'
import type { InstanceBinding } from './contracts.ts'

import { businessInstancePath, isBusinessAccessProtocol, type BusinessAccessProtocol } from './access-protocol.ts'
export interface BusinessGatewayInstance { agentId: string; instanceId: string; sourceId?: string; sourceDigest?: string; accessMode?: 'authenticated' | 'anonymous'; identityMode?: 'development' | 'published'; accessProtocol?: BusinessAccessProtocol }
export interface RegisteredBusinessInstance { binding: InstanceBinding; origin: string; basePath: string }

export function pendingInstanceDelete(assetRoot: string, name: string): string {
  return join(instanceStateRoot(assetRoot), `.deleting-${name}.json`)
}

/** 本机实例保存创建时的访问选择；同步部署配置不能撤销这些实例的网关入口。 */
export function effectiveGatewayInstances(assetRoot: string, configured: BusinessGatewayInstance[]): BusinessGatewayInstance[] {
  const instances = configured.filter(instance => !existsSync(pendingInstanceDelete(assetRoot, instance.instanceId)))
  const root = instanceStateRoot(assetRoot)
  let directories
  try { directories = readdirSync(root, { withFileTypes: true }) }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return instances; throw error }
  for (const directory of directories) {
    if (!directory.isDirectory() || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(directory.name)
      || instances.some(instance => instance.instanceId === directory.name)) continue
    try {
      const manifest = JSON.parse(readFileSync(join(root, directory.name, 'instance.json'), 'utf8'))
      const control = manifest.business_control
      // 不猜测历史实例的访问模式，也不接管其他工作区或没有业务入口的实例。
      if (!['anonymous', 'authenticated'].includes(control?.access_mode)
        || !['development', 'published'].includes(control?.identity_mode)
        || control.access_protocol !== undefined && !isBusinessAccessProtocol(control.access_protocol)) continue
      const registration: BusinessGatewayInstance = { agentId: manifest.agent_id, instanceId: directory.name,
        sourceId: manifest.source_id, sourceDigest: control.source_digest,
        accessMode: control.access_mode, identityMode: control.identity_mode,
        ...(control.access_protocol ? { accessProtocol: control.access_protocol } : {}) }
      resolveBusinessInstance(assetRoot, registration)
      instances.push(registration)
    } catch { /* 不完整的实例仍由实例详情报告，不作为有效网关来源。 */ }
  }
  return instances
}

/** 平台链接与网关代理共用同一份实例来源核对。 */
export function resolveBusinessInstance(assetRoot: string, selected: BusinessGatewayInstance): RegisteredBusinessInstance {
  if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(selected.instanceId)) throw new Error('业务实例名称无效')
  if (existsSync(pendingInstanceDelete(assetRoot, selected.instanceId))) throw new Error('业务实例正在清理')
  const manifest = JSON.parse(readFileSync(join(instanceStateRoot(assetRoot), selected.instanceId, 'instance.json'), 'utf8'))
  if (!workspaceOwnsInstance(assetRoot, manifest) || manifest.agent_id !== selected.agentId) throw new Error('业务实例归属不匹配')
  const registration = manifest.business_control
  if (!registration || typeof registration.runtime_generation !== 'string' || !registration.runtime_generation || typeof registration.source_digest !== 'string' || !registration.source_digest) throw new Error('实例没有已核对的业务接入登记')
  if (selected.sourceId && manifest.source_id !== selected.sourceId || selected.sourceDigest && registration.source_digest !== selected.sourceDigest) throw new Error('业务实例来源与网关登记不一致')
  if ((selected.accessProtocol ?? 'http') !== (registration.access_protocol ?? 'http')) throw new Error('业务实例访问协议与网关登记不一致')
  const url = new URL(registration.origin)
  if (url.protocol !== 'http:' || url.username || url.password || url.pathname !== '/' || url.search || url.hash) throw new Error('业务实例接入地址无效')
  if (!['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname) && !/^(?:10\.|192\.168\.|172\.(?:1[6-9]|2\d|3[01])\.)/.test(url.hostname)) throw new Error('业务 Runtime 必须使用本机或私网地址')
  const expectedBase = businessInstancePath(selected.agentId, selected.instanceId)
  if (manifest.web_base_path !== expectedBase) throw new Error('业务实例 Web 基址与实例入口不一致')
  return { origin: url.origin, basePath: expectedBase.replace(/\/$/, ''), binding: { workspaceId: workspaceIdentity(assetRoot).id, agentId: selected.agentId, instanceId: selected.instanceId, runtimeGeneration: registration.runtime_generation, sourceDigest: registration.source_digest } }
}
