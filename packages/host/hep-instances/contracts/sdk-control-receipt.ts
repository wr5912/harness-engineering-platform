import { closeSync, constants, fstatSync, openSync, readSync, realpathSync } from 'node:fs'
import { join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import type { InstanceProviderBindings, SdkMachineScope } from '@harness-engineering-platform/hep-business-control/contract'
import { parseStrictJson } from '@harness-engineering-platform/hep-context/strict-json'
import { sdkOperationId, sdkOperationPath } from './sdk-operation-paths.ts'

export interface SdkControlReceipt {
  scope: SdkMachineScope
  bindingDigest: string
  acknowledged: true
  promptAllowed: false
}

export const sdkControlReceiptFilename = 'control-ack.json'
export const sdkRebindTerminalStates = new Set(['stopped', 'failed', 'completed'])
const digest = /^sha256:[a-f0-9]{64}$/
const providers = ['authentication', 'identityTrust', 'riskAssessment', 'accessAuthorization'] as const
const providerId = /^[a-z0-9]+(?:-[a-z0-9]+)*$/
const receiptLimit = 8 * 1024
const textSession = /^session-[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/

function readPrivateSdkJson(directory: string, name: string, limit: number) {
  if (realpathSync(directory) !== directory) throw new Error('SDK 操作目录归属无法确认')
  const fd = openSync(join(directory, name), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const stat = fstatSync(fd)
    if (!stat.isFile() || stat.nlink !== 1 || stat.uid !== process.geteuid?.() || (stat.mode & 0o177) !== 0 || stat.size > limit) {
      throw new Error('SDK 回执文件归属无法确认')
    }
    const bytes = Buffer.alloc(stat.size + 1)
    const length = readSync(fd, bytes)
    if (!length || length !== stat.size) throw new Error('SDK 回执文件已变化')
    return parseStrictJson(bytes.toString('utf8', 0, length), name)
  } finally { closeSync(fd) }
}

export function readSdkOperationRecord(root: string, id: string) {
  return readPrivateSdkJson(sdkOperationPath(root, id), 'operation.json', 1024 * 1024)
}

export function readSdkControlReceipt(directory: string, workspaceId: string, instanceId: string, operationId: string): SdkControlReceipt | undefined {
  try {
    if (!sdkOperationId.test(operationId)) return
    const { scope, bindingDigest, acknowledged, promptAllowed } = readPrivateSdkJson(directory, sdkControlReceiptFilename, receiptLimit)
    if (!scope || scope.workspaceId !== workspaceId || scope.instanceId !== instanceId || scope.operationId !== operationId
      || scope.runtimeGeneration !== operationId || (scope.runtimeKind !== undefined && scope.runtimeKind !== 'standalone-dsh')
      || typeof bindingDigest !== 'string' || !digest.test(bindingDigest)
      || acknowledged !== true || promptAllowed !== false) return
    if (![scope.agentId, scope.runtimeInstanceId].every(value => typeof value === 'string' && value.length)) return
    if (typeof scope.sourceRef !== 'string' || !/^git:[a-f0-9]{40}$/.test(scope.sourceRef)
      || typeof scope.sourceDigest !== 'string' || !digest.test(scope.sourceDigest)
      || typeof scope.providerBindingRevision !== 'string' || !digest.test(scope.providerBindingRevision)) return
    return { scope: { workspaceId, instanceId, operationId, runtimeGeneration: operationId, agentId: scope.agentId,
      runtimeInstanceId: scope.runtimeInstanceId, sourceRef: scope.sourceRef, sourceDigest: scope.sourceDigest,
      providerBindingRevision: scope.providerBindingRevision, ...(scope.runtimeKind ? { runtimeKind: scope.runtimeKind } : {}) },
      bindingDigest, acknowledged, promptAllowed }
  } catch { return }
}

export function readSdkReleasedText(directory: string, expected: SdkMachineScope, bindingDigest: string) {
  try {
    if (!digest.test(bindingDigest)) return
    const { version, scope, bindingDigest: recorded, sessionId, finalResponse } = readPrivateSdkJson(directory, 'control-result.json', 200 * 1024)
    if (version !== 1 || recorded !== bindingDigest || !isDeepStrictEqual(scope, expected)
      || typeof sessionId !== 'string' || !textSession.test(sessionId) || typeof finalResponse !== 'string'
      || !finalResponse.trim() || Buffer.byteLength(finalResponse) > 32 * 1024) return
    return { status: 'completed' as const, session_id: sessionId, final_response: finalResponse }
  } catch { return }
}

type Registration = {
  profile?: string; name?: string; workspace_id?: string; agent_id?: string; instance_id?: string; source_id?: string; source_ref?: string; sdk_operation_id?: string
  business_control?: { access_mode?: string; identity_mode?: string; sdk_machine_subject_id?: string; runtime_generation?: string;
    source_digest?: string; sdk_provider_binding_revision?: string; provider_bindings?: InstanceProviderBindings }
}

export function sdkOperationSettled(root: string, registration: Registration) {
  const id = registration.sdk_operation_id
  if (id === undefined) return true
  if (typeof id !== 'string' || !sdkOperationId.test(id)) return false
  try {
    const value = readSdkOperationRecord(root, id)
    return value.id === id && value.workspace_id === registration.workspace_id && value.instance_id === registration.name
      && value.source === registration.source_id && sdkRebindTerminalStates.has(value.status)
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ENOENT'
  }
}

export function sdkProviderBindingStatus(root: string, registration: Registration) {
  const control = registration.business_control
  if (registration.profile !== 'sdk' || control?.access_mode !== 'authenticated' || control.identity_mode !== 'published'
    || !control.sdk_machine_subject_id || !control.provider_bindings) return
  const revision = typeof control.sdk_provider_binding_revision === 'string' && digest.test(control.sdk_provider_binding_revision)
    ? control.sdk_provider_binding_revision : null
  const bindings: InstanceProviderBindings = {}
  for (const kind of providers) {
    const id = control.provider_bindings[kind]
    if (typeof id === 'string' && id.length <= 100 && providerId.test(id)) bindings[kind] = id
  }
  const summary = { bindings, configuration_revision: revision }
  const { sdk_operation_id: id, workspace_id: workspace, name } = registration
  if (!revision || !id || !sdkOperationId.test(id) || !workspace || !name || control.runtime_generation !== id) return { ...summary, status: 'pending' as const }
  const receipt = readSdkControlReceipt(sdkOperationPath(root, id), workspace, name, id)
  const scope = receipt?.scope
  if (!scope || scope.runtimeKind !== undefined || scope.agentId !== registration.agent_id || scope.runtimeInstanceId !== registration.instance_id
    || scope.sourceRef !== registration.source_ref || scope.sourceDigest !== control.source_digest
    || scope.providerBindingRevision !== revision) return { ...summary, status: 'pending' as const }
  return { ...summary, status: 'acknowledged' as const, operation_id: id }
}
