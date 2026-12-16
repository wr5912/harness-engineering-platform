import { createHash, timingSafeEqual } from 'node:crypto'
import { businessProviderBindingDigest } from '../../../packages/host/hep-business-control/contracts/configuration.ts'
import { nativeMcpGroupIds } from '../../../packages/host/hep-business-control/contracts/runtime-transport.ts'
import { businessAccess } from '../../../packages/host/hep-instances/contracts/gateway-registration.ts'
import { sdkOperationSettled, sdkProviderBindingStatus, sdkRebindTerminalStates } from '../../../packages/host/hep-instances/contracts/sdk-control-receipt.ts'
import type { InstanceRegistry } from './evaluation-workspace.mts'
import { orderedConfirmationJson } from './managed-instance-confirmation-json.mts'
import { acquireExistingManagedSdkLock } from './managed-instance-host-lock.mts'
import type { RebindRequest } from './managed-instance-provider-rebind.mts'
import type { SwitchTarget } from './managed-instance-switch-runtime.mts'
import { managedContainerName } from './managed-instance-target.mts'
import { observeSdkContainer } from './sdk-instance-state.mts'

export async function runSdkProviderRebind(target: SwitchTarget, registry: InstanceRegistry, request: RebindRequest, signal: AbortSignal) {
  const { manifest, name, dataRoot, project, directory } = target
  const binding = sdkProviderBindingStatus(dataRoot, manifest)
  if (!binding || typeof manifest.instance_id !== 'string') throw new Error('SDK 实例未登记受控绑定')
  if (request.kind === 'recover') return { name, profile: 'sdk', ...binding }
  if (!request.sdkRevision || !request.bindings.authentication || !request.bindings.identityTrust) throw new Error('受控 SDK 改绑须通过管理入口核对提供方')
  const selected = manifest.business_control.native_mcp_group_ids
  const groups = selected === undefined ? [] : nativeMcpGroupIds(selected)
  if (!groups) throw new Error('SDK 已登记的 MCP 发布组无效')
  if (groups.length && !request.bindings.accessAuthorization) throw new Error('SDK 发布组需要绑定防护策略提供方')
  if (!sdkRebindTerminalStates.has(manifest.status)) throw new Error('须先确认 SDK 已停止，方可改绑')
  const release = acquireExistingManagedSdkLock(directory)
  try {
    if (!sdkOperationSettled(dataRoot, manifest)) throw new Error('SDK 执行回执尚未收尾，请先核对原操作再改绑')
    const observation = await observeSdkContainer(managedContainerName(name, project), project, directory, () => true)
    signal.throwIfAborted()
    if (observation.stopped !== true) throw new Error('须先确认 SDK 已停止，方可改绑')
    const access = await businessAccess(dataRoot, false, { recoverInstances: false })
    const bindings = Object.fromEntries(Object.entries(request.bindings).filter(([, item]) => item != null))
    const revision = businessProviderBindingDigest(bindings, access.gateway.providerRegistrations)
    if (access.enabled !== true || revision !== request.sdkRevision) throw new Error('SDK 提供方配置已变化，请重新预览')
    const digest = 'sha256:' + createHash('sha256').update(orderedConfirmationJson([manifest, bindings, revision], false)).digest('hex')
    const changed = revision !== binding.configuration_revision
    const receipt = { name, profile: 'sdk', instanceId: manifest.instance_id, previousBindings: binding.bindings,
      bindings, digest, changed, providerConfigSha256: revision, verification: binding.status }
    if (request.kind === 'preview') return { ...receipt, status: 'preview' }
    if (!timingSafeEqual(Buffer.from(request.expected), Buffer.from(digest))) throw new Error('SDK 提供方改绑预览已失效，请重新预览')
    if (!changed) return { ...receipt, status: 'unchanged' }
    const { sdk_operation_id: _operation, business_control, ...unchanged } = manifest
    const { runtime_generation: _generation, ...control } = business_control
    signal.throwIfAborted()
    registry.replaceSdk(directory, manifest, { ...unchanged, business_control: { ...control,
      provider_bindings: bindings, sdk_provider_binding_revision: revision } })
    return { ...receipt, status: 'pending', verification: 'pending' }
  } finally { release() }
}
