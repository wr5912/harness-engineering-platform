/// <reference lib="es2024.string" />
import { createHash } from 'node:crypto'

export type InstanceIdentity = { workspaceId: string; instanceId: string; agentId: string; runtimeGeneration: string; sourceDigest: string }
export type ManagedBinding = { protocolVersion: 1; runtimeKind: 'managed-dsh'; identity: InstanceIdentity; providerBindingRevision: string; services: Record<string, string | null>; toolControl: boolean; maxPendingChecks: number; requestTimeoutMs: number; bindingDigest: string }
export type TrustedAction = { bindingDigest: string; subject: string; scope: string; tool: string; inputDigest: string; restrictionVersion: number; expiresAt: number }

function string(value: string) {
  if (!value.isWellFormed()) throw new Error('control_invalid_unicode')
  return JSON.stringify(value)
}
/** 原生执行器已将 JSON 输入解析并冻结，此处核对无损值并按 UTF-16 键次序散列。 */
function canonical(value: unknown): string {
  if (value === null || typeof value === 'boolean') return JSON.stringify(value)
  if (typeof value === 'string') return string(value)
  if (typeof value === 'number' && Number.isFinite(value) && (!Number.isInteger(value) || Number.isSafeInteger(value))) return JSON.stringify(value)
  if (Array.isArray(value)) {
    const keys = Object.keys(value)
    if (keys.length !== value.length || keys.some((key, index) => key !== String(index))) throw new Error('control_invalid_array')
    return '[' + value.map(canonical).join(',') + ']'
  }
  if (value && typeof value === 'object' && [Object.prototype, null].includes(Object.getPrototypeOf(value))) {
    const json = Object.getOwnPropertyDescriptors(value)
    return '{' + Object.keys(json).sort().map(key => {
      const item = json[key]!
      if (!('value' in item) || !item.enumerable) throw new Error('control_invalid_json')
      return string(key) + ':' + canonical(item.value)
    }).join(',') + '}'
  }
  throw new Error('control_invalid_json')
}
export function digest(value: unknown) { return 'sha256:' + createHash('sha256').update(canonical(value)).digest('hex') }
export function managedBinding(identity: InstanceIdentity, revision: string, services: Record<string, string | null>, toolControl: boolean): ManagedBinding {
  const fields = { workspaceId: identity.workspaceId, instanceId: identity.instanceId, agentId: identity.agentId, runtimeGeneration: identity.runtimeGeneration, sourceDigest: identity.sourceDigest }
  if (Object.values(fields).some(value => typeof value !== 'string' || !value.length) || !/^sha256:[a-f0-9]{64}$/.test(fields.sourceDigest) || !revision) throw new Error('control_invalid_identity')
  if (Object.entries(services).some(([key, value]) => !['authentication','identityTrust','riskAssessment','accessAuthorization'].includes(key) || value !== null && (typeof value !== 'string' || !value))) throw new Error('control_invalid_services')
  const specification = { protocolVersion: 1 as const, runtimeKind: 'managed-dsh' as const, identity: Object.freeze(fields), providerBindingRevision: revision, services: Object.freeze({...services}), toolControl, maxPendingChecks: 128, requestTimeoutMs: 2000 }
  return Object.freeze({ ...specification, bindingDigest: digest(specification) })
}
export function readBinding(candidate: ManagedBinding) {
  const binding = managedBinding(candidate.identity, candidate.providerBindingRevision, candidate.services, candidate.toolControl)
  if (typeof candidate.toolControl !== 'boolean' || digest(candidate) !== digest(binding)) throw new Error('control_binding_mismatch')
  return binding
}
