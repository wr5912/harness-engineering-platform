import { lstatSync, realpathSync } from 'node:fs'
import { basename, dirname, isAbsolute, join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { workspaceLocalPath } from '../../../host/hep-context/contracts/paths.ts'
import { readStrictJson } from '../../../host/hep-context/contracts/strict-json.ts'
import { nativeMcpGroupIds } from '../../../host/hep-business-control/contracts/runtime-transport.ts'
import { readSdkReleasedText } from '../../../host/hep-instances/contracts/sdk-control-receipt.ts'

type Descriptor = { version: 1; instanceId: string; operationId: string; socketPath: string; capabilityFile: string }
export type ManagedSdkControl = Descriptor & { controlRoot: string }
const operationKey = /^[a-zA-Z0-9][a-zA-Z0-9-]{0,99}$/
const capabilityBytes = 43

export function assertSdkControlFiles(value: unknown, instanceId: string, operationId: string): asserts value is Descriptor {
  const descriptor = value as Descriptor | undefined
  if (descriptor?.version !== 1 || descriptor.instanceId !== instanceId || descriptor.operationId !== operationId
    || !operationKey.test(operationId) || typeof descriptor.socketPath !== 'string' || !isAbsolute(descriptor.socketPath)
    || typeof descriptor.capabilityFile !== 'string' || !isAbsolute(descriptor.capabilityFile)) throw new Error('SDK 控制通道与当前实例或执行代次不一致')
  const { socketPath, capabilityFile } = descriptor, directory = dirname(socketPath)
  if (basename(socketPath) !== 'control.sock' || capabilityFile !== join(directory, 'capability') || realpathSync(directory) !== directory) {
    throw new Error('SDK 控制通道文件不在同一个私有目录')
  }
  const parent = lstatSync(directory), socket = lstatSync(socketPath), capability = lstatSync(capabilityFile)
  const runtimeUid = 1000
  if (!parent.isDirectory() || !socket.isSocket() || !capability.isFile() || capability.size !== capabilityBytes
    || capability.nlink !== 1 || [parent, socket, capability].some(entry => entry.uid !== runtimeUid || (entry.mode & 0o077) !== 0)) {
    throw new Error('SDK 控制通道缺少当前运行用户可用的私有套接字和凭证文件')
  }
}

export function readManagedSdkControl(root: string, instanceId: string, operationId: string, file?: string): Descriptor | undefined {
  if (!file) return
  const target = join(workspaceLocalPath(root, 'sdk-operations'), operationId, 'control.json')
  if (!operationKey.test(operationId) || file !== target || realpathSync(file) !== file) throw new Error('SDK 控制通道描述文件不属于当前操作')
  const stat = lstatSync(file)
  if (!stat.isFile() || stat.nlink !== 1 || stat.uid !== process.geteuid?.() || (stat.mode & 0o077) !== 0) {
    throw new Error('SDK 控制通道描述文件须由宿主私有保存')
  }
  const value = readStrictJson(file, 8192)
  assertSdkControlFiles(value, instanceId, operationId)
  return { version: 1, instanceId, operationId, socketPath: value.socketPath, capabilityFile: value.capabilityFile }
}

export async function prepareManagedSdkControl(root: string, program: string, source: Record<string, any>, prior: Record<string, any> | undefined,
  channel: Descriptor) {
  const control = prior?.business_control
  if (!prior || control?.access_mode !== 'authenticated' || control.identity_mode !== 'published'
    || typeof control.sdk_machine_subject_id !== 'string' || !control.sdk_machine_subject_id || !control.provider_bindings) {
    throw new Error('当前实例没有已登记的 SDK 机器主体和控制服务')
  }
  if (source.source_id !== prior.source_id || source.source_path !== prior.source_path || source.variant_id !== prior.variant_id
    || !/^git:[a-f0-9]{40}$/.test(source.source_ref ?? '') || source.source_ref !== prior.source_ref || source.agent_id !== prior.agent_id) {
    throw new Error('受控 SDK 须使用已登记的同一份冻结业务来源')
  }
  const { businessSourceDigest, sdkNativeMcpGroupIds } = await import('./business.ts')
  if (businessSourceDigest({ workspace: source.workspace, presets: source.presets, managed: source.managed }) !== control.source_digest) {
    throw new Error('受控 SDK 的装载资产摘要与已登记来源不一致')
  }
  const groups = nativeMcpGroupIds(control.native_mcp_group_ids)
  if (control.native_mcp_group_ids !== undefined && (!groups || !isDeepStrictEqual(sdkNativeMcpGroupIds(root, source.managed), groups))) {
    throw new Error('受控 SDK 的 MCP 发布组与已登记来源不一致')
  }
  const { bindSdkControlBundle } = await import('./runtime-bundle.mts')
  const bundle = bindSdkControlBundle(root, join(program, 'packages/tooling/hep-deploy/platform-support/plugin'), control.sdk_control_bundle)
  return {
    projection: { ...channel, controlRoot: bundle.root } satisfies ManagedSdkControl,
    registration: { access_mode: control.access_mode, identity_mode: control.identity_mode, runtime_generation: channel.operationId,
      source_digest: control.source_digest, provider_bindings: control.provider_bindings, sdk_machine_subject_id: control.sdk_machine_subject_id,
      sdk_control_bundle: bundle.sha256,
      ...(groups ? { native_mcp_group_ids: groups } : {}),
      ...(control.sdk_provider_binding_revision !== undefined ? { sdk_provider_binding_revision: control.sdk_provider_binding_revision } : {}) },
  }
}

export async function verifySdkControlProjection(value: unknown, assetRoot: string, instanceId: string, operationId: string, digest: unknown) {
  assertSdkControlFiles(value, instanceId, operationId)
  const projected = value as ManagedSdkControl
  if (typeof digest !== 'string' || !/^[a-f0-9]{64}$/.test(digest)) throw new Error('SDK 控制包缺少冻结摘要')
  const { bindSdkControlBundle } = await import('./runtime-bundle.mts')
  const bundle = bindSdkControlBundle(assetRoot, '', digest)
  if (bundle.root !== projected.controlRoot) throw new Error('SDK 控制包与已核对的投影不一致')
  return projected
}

export function readManagedSdkTextRelease(assetRoot: string, manifest: Record<string, any>, operationId: string, bindingDigest: string) {
  const control = manifest.business_control
  if (!control) return
  return readSdkReleasedText(join(workspaceLocalPath(assetRoot, 'sdk-operations'), operationId), {
    workspaceId: manifest.workspace_id, agentId: manifest.agent_id, instanceId: manifest.name, runtimeInstanceId: manifest.instance_id,
    sourceRef: manifest.source_ref, sourceDigest: control.source_digest, providerBindingRevision: control.sdk_provider_binding_revision,
    operationId, runtimeGeneration: operationId,
  }, bindingDigest)
}
