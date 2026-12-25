import { createHash, createHmac, timingSafeEqual } from 'node:crypto'
import { readFileSync } from 'node:fs'
import type { IncomingMessage } from 'node:http'
import type { AccessRequest, AuthorizationRequest, BusinessContext, ExternalAccessDecision, IdentityEvidence, RiskFact, TrustResult,
  ControlSnapshot, InstanceBinding, ReplicaBatch, ReplicaObservation, ReplicaSynchronization, Subject } from './contract.ts'

const CONTEXT_HEADER = 'x-harness-business-context'
const SIGNATURE_HEADER = 'x-harness-business-signature'
const SIGNATURE_TTL_MS = 2_000
type ScheduleRevision = { taskId: string; revision: string; ruleDigest: string }
export type ScheduleOccurrence = ScheduleRevision & { occurrenceAt: string; deliveredAt: string; nextAt: string | null }
export type ScheduleAdmission =
  | { kind: 'check' }
  | (ScheduleRevision & { kind: 'register'; nextAt: string; mutationId?: string })
  | (ScheduleRevision & { kind: 'lookup' } & ({ nextAt: string } | { current: true }))
  | (ScheduleRevision & { kind: 'fence' | 'restore'; mutationId: string })
  | (ScheduleRevision & { kind: 'occurrence'; messageId: string; occurrenceAt: string })
  | (ScheduleOccurrence & { kind: 'admit'; messageId: string })
  | { kind: 'admit-batch'; messageId: string; occurrences: ScheduleOccurrence[] }
export type NativeMcpBinding = { groupId: string; serverName: string; credential: string; expiresAt: number }
export type CompositionResultRequest = { groupId: string; runId: string } & (
  { kind: 'run' } | { kind: 'details'; nodeId: string; offset?: number; limit?: number } | { kind: 'artifact'; artifactId: string; offset?: number; limit?: number }
)
export type CompositionResultReply = {
  content: { type: 'text'; text: string }[]
  structuredContent: { ok: true; result: unknown }
}
export function nativeMcpGroupIds(value: unknown): string[] | undefined {
  if (!Array.isArray(value) || value.length > 64 || value.some(id => typeof id !== 'string' || !/^[A-Za-z0-9_-]{1,32}$/.test(id))
    || new Set(value).size !== value.length) return
  return value
}
export const sdkMachineFixtureRead = Object.freeze({
  serverId: 'dsh-native', operationId: 'mock_fixture_read', kind: 'read',
  target: 'dsh-tool:mock_fixture_read', method: 'TOOLS/CALL',
} as const)
export interface SdkMachineFixtureCheck {
  kind: 'sdkMachineFixtureIdentity'
  credential: string
  operation: typeof sdkMachineFixtureRead
}
export interface SdkMachineFixtureIdentity {
  subject: Subject & { kind: 'service' }
  binding: InstanceBinding
  operation: typeof sdkMachineFixtureRead
  verifiedAt: string
  expiresAt: string
}
export type ProviderCheck = { kind: 'identityTrust'; evidence: IdentityEvidence }
  | { kind: 'riskAssessment'; input: Omit<AccessRequest, 'context'> }
  | { kind: 'accessAuthorization'; input: Omit<AuthorizationRequest, 'context'> }
  | SdkMachineFixtureCheck
export type ProviderCheckResult = { kind: 'identityTrust'; value: TrustResult }
  | { kind: 'riskAssessment'; value: RiskFact }
  | { kind: 'accessAuthorization'; value: ExternalAccessDecision }
  | { kind: 'sdkMachineFixtureIdentity'; value: SdkMachineFixtureIdentity }
export interface RuntimeAssertion { context?: BusinessContext; binding: InstanceBinding; snapshot?: ControlSnapshot; snapshotVersion?: number; acknowledgement?: Pick<ControlSnapshot, 'restrictionVersion' | 'leaseId'>; observation?: ReplicaObservation; batch?: ReplicaBatch; synchronization?: ReplicaSynchronization; requestDigest?: string; issuedAt?: number; nonce?: string; scheduleAdmission?: ScheduleAdmission; scheduleAdmitted?: boolean; providerCheck?: ProviderCheck; providerRevision?: string; providerResult?: ProviderCheckResult;
  mcpAdmission?: { kind: 'bind'; groupIds: string[] }; mcpBindings?: NativeMcpBinding[];
  compositionResultRequest?: CompositionResultRequest; compositionResult?: CompositionResultReply }

export function businessAssertionHeaders(assertion: RuntimeAssertion): Record<string, string> {
  return { [CONTEXT_HEADER]: Buffer.from(JSON.stringify(assertion)).toString('base64url') }
}
export function readBusinessAssertion(headers: IncomingMessage['headers'], binding: InstanceBinding): RuntimeAssertion {
  try {
    const encoded = headers[CONTEXT_HEADER]
    if (typeof encoded !== 'string' || encoded.length > 256_000) throw new Error()
    return readBusinessAssertionValue(JSON.parse(Buffer.from(encoded, 'base64url').toString()), binding)
  } catch { throw new BusinessTransportError('binding', '业务上下文或实例绑定无效') }
}
export function readBusinessAssertionValue(value: unknown, binding: InstanceBinding): RuntimeAssertion {
  try {
    const assertion = value as RuntimeAssertion
    if (!assertion?.binding || Object.entries(binding).some(([key, value]) => assertion.binding[key as keyof InstanceBinding] !== value)) throw new Error()
    if (assertion.context && (assertion.context.sourceDigest !== binding.sourceDigest
      || ['workspaceId', 'agentId', 'instanceId', 'runtimeGeneration'].some(key => assertion.context!.scope?.[key as keyof BusinessContext['scope']] !== binding[key as keyof InstanceBinding]))) throw new Error()
    return assertion
  } catch { throw new BusinessTransportError('binding', '业务上下文或实例绑定无效') }
}
export class BusinessTransportError extends Error {
  readonly stage: string
  constructor(stage: string, message: string) {
    super(`business_${stage}_invalid: ${message}`)
    this.stage = stage
  }
}
export function requireBusinessToken(authorization: unknown, readSharedToken: () => string): void {
  let expected: Buffer
  try { expected = Buffer.from(`Bearer ${readSharedToken()}`) }
  catch { throw new BusinessTransportError('token', '业务接入凭据不可用') }
  const actual = Buffer.from(typeof authorization === 'string' ? authorization : '')
  if (expected.length !== actual.length || !timingSafeEqual(expected, actual)) throw new BusinessTransportError('token', '业务接入凭据无效')
}

export function readBusinessSecret(path?: string): Buffer {
  if (!path) throw new Error('需要登录的发布实例缺少业务接入共享密钥')
  const value = readFileSync(path)
  if (value.length < 32) throw new Error('业务接入共享密钥必须至少为 32 字节')
  return value
}

export function businessRpcDigest(value: { method?: unknown; params?: unknown }): string {
  if (!value || typeof value.method !== 'string' || !value.method) throw new Error('业务 MCP 请求体无效')
  const payload = { method: value.method, ...(value.params === undefined ? {} : { params: value.params }) }
  const canonical = JSON.stringify(payload, (_key, item) => item && typeof item === 'object' && !Array.isArray(item)
    ? Object.fromEntries(Object.keys(item).sort().map(key => [key, item[key]])) : item)
  return createHash('sha256').update(canonical).digest('hex')
}

export function signBusinessAssertion(secret: Buffer, assertion: RuntimeAssertion, method: string, path: string): Record<string, string> {
  const encoded = Buffer.from(JSON.stringify(assertion)).toString('base64url')
  return { [CONTEXT_HEADER]: encoded, [SIGNATURE_HEADER]: createHmac('sha256', secret).update(`${method}\n${path}\n${encoded}`).digest('base64url') }
}
export function verifyBusinessAssertion(secret: Buffer, headers: IncomingMessage['headers'], method: string, path: string, binding: InstanceBinding, nonces: Map<string, number>, now = Date.now()): RuntimeAssertion {
  const encoded = headers[CONTEXT_HEADER]; const signature = headers[SIGNATURE_HEADER]
  if (typeof encoded !== 'string' || encoded.length > 256_000 || typeof signature !== 'string') throw new Error('缺少受信业务上下文')
  const expected = createHmac('sha256', secret).update(`${method}\n${path}\n${encoded}`).digest()
  const supplied = Buffer.from(signature, 'base64url')
  if (supplied.length !== expected.length || !timingSafeEqual(supplied, expected)) throw new Error('业务上下文签名无效')
  const assertion = readBusinessAssertion(headers, binding)
  verifyFreshAssertion(assertion, nonces, now)
  return assertion
}
function verifyFreshAssertion(assertion: RuntimeAssertion, nonces: Map<string, number>, now = Date.now()): void {
  if (typeof assertion.issuedAt !== 'number' || !Number.isSafeInteger(assertion.issuedAt) || Math.abs(now - assertion.issuedAt) > SIGNATURE_TTL_MS || typeof assertion.nonce !== 'string' || assertion.nonce.length < 16) throw new Error('业务上下文已失效')
  for (const [nonce, expiry] of nonces) if (expiry < now) nonces.delete(nonce)
  if (nonces.has(assertion.nonce)) throw new Error('业务上下文已使用')
  nonces.set(assertion.nonce, now + SIGNATURE_TTL_MS)
}

export function signBusinessControlAssertion(secret: Buffer, assertion: RuntimeAssertion, method: string, path: string): { assertion: RuntimeAssertion; signature: string } {
  return { assertion, signature: createHmac('sha256', secret).update(`${method}\n${path}\n${JSON.stringify(assertion)}`).digest('base64url') }
}
export function verifyBusinessControlAssertion(secret: Buffer, body: Record<string, any>, method: string, path: string, binding: InstanceBinding, nonces: Map<string, number>): RuntimeAssertion {
  if (body[CONTEXT_HEADER]) return verifyBusinessAssertion(secret, body, method, path, binding, nonces)
  if (typeof body.signature !== 'string') throw new Error('缺少受信控制签名')
  const expected = createHmac('sha256', secret).update(`${method}\n${path}\n${JSON.stringify(body.assertion)}`).digest()
  const supplied = Buffer.from(body.signature, 'base64url')
  if (supplied.length !== expected.length || !timingSafeEqual(supplied, expected)) throw new Error('控制正文签名无效')
  const assertion = readBusinessAssertionValue(body.assertion, binding)
  verifyFreshAssertion(assertion, nonces)
  return assertion
}
