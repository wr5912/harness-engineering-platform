import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { instanceStateRoot, programRoot, workspaceIdentity, workspaceOwnsInstance } from '../workspace.ts'
import { postgresInstanceRegistry, readInstanceRegistration } from '../../../store/registration.mts'
import { readGatewayProjection } from './route-projection.ts'
import type { InstanceBinding, InstanceProviderBindings } from './contracts.ts'

export interface BusinessGatewayInstance { agentId: string; instanceId: string; sourceId?: string; sourceDigest?: string; runtimeGeneration?: string; accessMode?: 'authenticated' | 'anonymous'; identityMode?: 'development' | 'published'; providerBindings?: InstanceProviderBindings }
export interface RegisteredBusinessInstance { binding: InstanceBinding; origin: string; basePath: string; feedbackSourceId?: string }

export function pendingInstanceDelete(assetRoot: string, name: string): string {
  return join(instanceStateRoot(assetRoot), `.deleting-${name}.json`)
}

/** 本机实例保存创建时的访问选择；同步部署配置不能撤销这些实例的网关入口。 */
export function effectiveGatewayInstances(assetRoot: string, configured: BusinessGatewayInstance[]): BusinessGatewayInstance[] {
  if (postgresInstanceRegistry(programRoot())) return projectedGatewayInstances(assetRoot)
  const instances = configured.filter(instance => !existsSync(pendingInstanceDelete(assetRoot, instance.instanceId))), root = instanceStateRoot(assetRoot)
  let directories
  try { directories = readdirSync(root, { withFileTypes: true }) }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return instances; throw error }
  for (const directory of directories) {
    if (!directory.isDirectory() || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(directory.name)
      || instances.some(instance => instance.instanceId === directory.name)) continue
    try {
      const manifest = JSON.parse(readFileSync(join(root, directory.name, 'instance.json'), 'utf8'))
      // 不猜测历史实例的访问模式，也不接管其他工作区或没有业务入口的实例。
      const recovered = registeredGatewayRoute(assetRoot, { ...manifest, name: directory.name })
      if (recovered) instances.push(recovered)
    } catch { /* 不完整的实例仍由实例详情报告，不作为有效网关来源。 */ }
  }
  return instances
}

export function registeredGatewayRoute(assetRoot: string, manifest: Record<string, any>): BusinessGatewayInstance | undefined {
  const control = manifest.business_control
  if (!['anonymous', 'authenticated'].includes(control?.access_mode)
    || !['development', 'published'].includes(control?.identity_mode)) return
  const registration: BusinessGatewayInstance = { agentId: manifest.agent_id, instanceId: manifest.name,
    sourceId: manifest.source_id, sourceDigest: control.source_digest, runtimeGeneration: control.runtime_generation,
    accessMode: control.access_mode, identityMode: control.identity_mode,
    ...(control.provider_bindings && typeof control.provider_bindings === 'object' && !Array.isArray(control.provider_bindings) ? { providerBindings: control.provider_bindings } : {}) }
  validateBusinessInstance(assetRoot, registration, manifest)
  return registration
}

function projectedGatewayInstances(assetRoot: string): BusinessGatewayInstance[] {
  return readGatewayProjection(assetRoot).flatMap(manifest => {
    if (typeof manifest.name !== 'string' || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(manifest.name)) return []
    try {
      const recovered = registeredGatewayRoute(assetRoot, manifest)
      return recovered ? [recovered] : []
    } catch { return [] }
  })
}

/** 网关只消费已投影的实例绑定，管理查询继续直接读取登记权威。 */
export async function resolveGatewayInstance(assetRoot: string, selected: BusinessGatewayInstance): Promise<RegisteredBusinessInstance> {
  if (!postgresInstanceRegistry(programRoot())) return resolveBusinessInstance(assetRoot, selected)
  const manifest = readGatewayProjection(assetRoot).find(row => row.name === selected.instanceId)
  if (!manifest) throw new Error('实例未包含在业务网关路由投影')
  return validateBusinessInstance(assetRoot, selected, manifest)
}

/** 平台链接与网关代理共用同一份实例来源核对。 */
export async function resolveBusinessInstance(assetRoot: string, selected: BusinessGatewayInstance): Promise<RegisteredBusinessInstance> {
  if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(selected.instanceId)) throw new Error('业务实例名称无效')
  if (!postgresInstanceRegistry(programRoot()) && existsSync(pendingInstanceDelete(assetRoot, selected.instanceId))) throw new Error('业务实例正在清理')
  const manifest = await readInstanceRegistration(programRoot(), assetRoot, selected.instanceId)
  if (!manifest) throw new Error('未找到业务实例登记')
  return validateBusinessInstance(assetRoot, selected, manifest)
}

function validateBusinessInstance(assetRoot: string, selected: BusinessGatewayInstance, manifest: Record<string, any>): RegisteredBusinessInstance {
  if (!workspaceOwnsInstance(assetRoot, manifest) || manifest.agent_id !== selected.agentId) throw new Error('业务实例归属不匹配')
  const registration = manifest.business_control
  if (!registration || typeof registration.runtime_generation !== 'string' || !registration.runtime_generation || typeof registration.source_digest !== 'string' || !registration.source_digest) throw new Error('实例没有已核对的业务接入登记')
  if (selected.sourceId && manifest.source_id !== selected.sourceId || selected.sourceDigest && registration.source_digest !== selected.sourceDigest) throw new Error('业务实例来源与网关登记不一致')
  const url = new URL(registration.origin)
  if (url.protocol !== 'http:' || url.username || url.password || url.pathname !== '/' || url.search || url.hash) throw new Error('业务实例接入地址无效')
  if (!['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname) && !/^(?:10\.|192\.168\.|172\.(?:1[6-9]|2\d|3[01])\.)/.test(url.hostname)) throw new Error('业务 Runtime 必须使用本机或私网地址')
  const expectedBase = `/agents/${selected.agentId}/instances/${selected.instanceId}/`
  if (manifest.web_base_path !== expectedBase) throw new Error('业务实例 Web 基址与实例入口不一致')
  const businessSource = `business:${selected.agentId}`
  const feedback = registration.feedback_mode === true && registration.identity_mode === 'development'
    && typeof manifest.source_id === 'string' && (manifest.source_id === businessSource || manifest.source_id.startsWith(businessSource + '@'))
  return { origin: url.origin, basePath: expectedBase.replace(/\/$/, ''),
    ...(feedback ? { feedbackSourceId: manifest.source_id } : {}),
    binding: { workspaceId: workspaceIdentity(assetRoot).id, agentId: selected.agentId, instanceId: selected.instanceId, runtimeGeneration: registration.runtime_generation, sourceDigest: registration.source_digest } }
}
