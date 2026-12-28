import { readBusinessIdentity } from '@harness-engineering-platform/hep-assets/business-identity'
import type { SdkMachineRegistration } from '@harness-engineering-platform/hep-business-control/contract'
import { nativeMcpGroupIds } from '@harness-engineering-platform/hep-business-control/runtime-transport'
import { programRoot, workspaceIdentity } from '@harness-engineering-platform/hep-context/workspace'
import { readInstanceRegistration } from '@harness-engineering-platform/hep-persistence-postgres/instance-registration'
import { workspaceOwnsInstance } from '../contracts/registration-identity.ts'

const instanceName = /^[a-z0-9]+(?:-[a-z0-9]+)*$/
const runtimeId = /^[a-zA-Z0-9][a-zA-Z0-9-]{0,99}$/
const sha256 = /^sha256:[a-f0-9]{64}$/

async function readCurrentSdkOperation(assetRoot: string, instanceId: string, operationId: string): Promise<{
  registration: SdkMachineRegistration; imageId: unknown
} | undefined> {
  if (typeof instanceId !== 'string' || instanceId.length > 100 || !instanceName.test(instanceId)
    || typeof operationId !== 'string' || !runtimeId.test(operationId)) return
  const instance = await readInstanceRegistration(programRoot(), assetRoot, instanceId)
  if (!instance || instance.profile !== 'sdk' || instance.name !== instanceId || instance.sdk_operation_id !== operationId
    || !['starting', 'running'].includes(instance.status) || !workspaceOwnsInstance(assetRoot, instance)) return
  const workspace = workspaceIdentity(assetRoot)
  const source = readBusinessIdentity(instance.source_id)
  if (instance.workspace_id !== workspace.id || !source || instance.agent_id !== source.id
    || typeof instance.instance_id !== 'string' || !runtimeId.test(instance.instance_id)
    || typeof instance.source_ref !== 'string' || !/^git:[a-f0-9]{40}$/.test(instance.source_ref)) return
  const control = instance.business_control
  const providers = control?.provider_bindings
  const revision = control?.sdk_provider_binding_revision
  if (control?.access_mode !== 'authenticated' || control.identity_mode !== 'published' || control.runtime_generation !== operationId
    || typeof control.source_digest !== 'string' || !sha256.test(control.source_digest)
    || typeof control.sdk_machine_subject_id !== 'string' || !control.sdk_machine_subject_id
    || !providers || typeof providers !== 'object' || Array.isArray(providers)
    || revision !== undefined && (typeof revision !== 'string' || !sha256.test(revision))) return
  const groups = nativeMcpGroupIds(control.native_mcp_group_ids)
  if (control.native_mcp_group_ids !== undefined && groups === undefined) return
  return {
    imageId: instance.image_id,
    registration: {
      scope: { workspaceId: workspace.id, agentId: source.id, instanceId, runtimeInstanceId: instance.instance_id,
        runtimeGeneration: operationId, operationId, sourceRef: instance.source_ref, sourceDigest: control.source_digest },
      providers, subjectId: control.sdk_machine_subject_id,
      ...(revision !== undefined ? { expectedProviderBindingRevision: revision } : {}),
      ...(groups !== undefined ? { nativeMcpGroupIds: groups } : {}),
    },
  }
}

export async function readSdkMachineRegistration(assetRoot: string, instanceId: string, operationId: string): Promise<SdkMachineRegistration | undefined> {
  return (await readCurrentSdkOperation(assetRoot, instanceId, operationId))?.registration
}

export async function readSdkRuntimeImage(assetRoot: string, instanceId: string, operationId: string): Promise<string | undefined> {
  const imageId = (await readCurrentSdkOperation(assetRoot, instanceId, operationId))?.imageId
  if (typeof imageId === 'string' && sha256.test(imageId)) return imageId
}
