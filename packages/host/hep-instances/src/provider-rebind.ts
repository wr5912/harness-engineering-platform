import type { ConnectionRpcHandler } from '@deepseek-ai/dsh-client-connection'
import type { InstanceProviderBindings } from '@harness-engineering-platform/hep-business-control/contract'
import { currentBusinessContext, getBusinessControl } from '@harness-engineering-platform/hep-business-control/runtime-control'
import { programRoot } from '@harness-engineering-platform/hep-context/workspace'
import { checkInstanceRegistrationAvailable, readInstanceRegistration, type InstanceRegistrationReader } from '@harness-engineering-platform/hep-persistence-postgres/instance-registration'
import { runDsh } from './commands.ts'
import { NAME_RE, assertName, payloadObject } from './request.ts'
import { failure, ok } from './replies.ts'
import { validateInstalledBindings, type ProviderDirectorySource } from './sources.ts'
import { sdkProviderSelection } from './sdk-enrollment.ts'

export const providerRebindEndpoints = new Set(['provider-rebind/preview', 'provider-rebind/apply', 'provider-rebind/recover'])

function rebindInput(endpoint: string, payload: unknown) {
  const input = payloadObject(payload)
  const name = assertName(input.name)
  const preview = endpoint === 'provider-rebind/preview'
  const recover = endpoint === 'provider-rebind/recover'
  if (!recover && !preview && (typeof input.digest !== 'string' || !/^sha256:[a-f0-9]{64}$/.test(input.digest))) throw new Error('提供方绑定预览无效，请重新预览')
  const bindings = recover ? undefined : payloadObject(input.providerBindings)
  if (bindings && (Object.keys(bindings).length > 4 || Object.entries(bindings).some(([kind, id]) =>
    !['authentication', 'identityTrust', 'riskAssessment', 'accessAuthorization'].includes(kind)
    || id !== null && (typeof id !== 'string' || id.length > 100 || !NAME_RE.test(id))))) throw new Error('业务实例提供方绑定无效')
  return { input, name, preview, recover, bindings }
}

async function sdkRevision(assetRoot: string, name: string, bindings: InstanceProviderBindings,
  directory: ProviderDirectorySource | undefined) {
  const instance = await readInstanceRegistration(programRoot(), assetRoot, name)
  if (instance?.profile !== 'sdk') {
    validateInstalledBindings(directory, bindings)
    return []
  }
  const control = instance.business_control
  if (typeof instance.agent_id !== 'string' || typeof control?.sdk_machine_subject_id !== 'string') throw new Error('SDK 实例未登记受控绑定')
  const service = directory?.()
  if (!service?.prepareSdkMachineBinding) throw new Error('受控 SDK 登记服务未装载')
  const revision = await service.prepareSdkMachineBinding({ agentId: instance.agent_id, instanceId: name,
    subjectId: control.sdk_machine_subject_id, providers: sdkProviderSelection(bindings) })
  return ['--sdk-revision', revision]
}

export async function providerRebind(assetRoot: string, endpoint: string, payload: unknown, signal: AbortSignal, peer: Parameters<ConnectionRpcHandler>[3],
  reader: InstanceRegistrationReader | undefined, directory: ProviderDirectorySource | undefined) {
  const context = currentBusinessContext()
  if (context ? !getBusinessControl(assetRoot).isManagement(context) : peer?.principal.kind !== 'owner') return failure('forbidden', '提供方改绑要求管理身份')
  await checkInstanceRegistrationAvailable(programRoot(), assetRoot, reader)
  const { input, name, preview, recover, bindings } = rebindInput(endpoint, payload)
  const revision = bindings ? await sdkRevision(assetRoot, name, bindings as InstanceProviderBindings, directory) : []
  const args = recover ? ['--recover'] : ['--bindings', JSON.stringify(bindings), ...revision,
    ...(preview ? ['--preview'] : ['--expected', input.digest as string])]
  const result = await runDsh(assetRoot, ['provider-rebind', name, ...args], preview ? signal : undefined)
  return ok(JSON.parse(result.stdout))
}
