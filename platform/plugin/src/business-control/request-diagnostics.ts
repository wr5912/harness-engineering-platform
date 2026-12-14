import { BusinessControlError } from './core.ts'
import { BusinessTransportError } from './transport.ts'

export const BUSINESS_REQUEST_ID_HEADER = 'x-harness-business-request-id'

export function businessRequestId(value: unknown): string | undefined {
  return typeof value === 'string' && /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(value) ? value : undefined
}

export function businessSessionAction(path: string | undefined): 'create' | 'rename' | undefined {
  if (path === '/api/session/create') return 'create'
  if (path === '/api/session/rename') return 'rename'
}

type BusinessSessionTrace = { id: string; action: 'create' | 'rename' }

const causes = new Set([
  'context_invalid', 'instance_binding_mismatch', 'identity_expired', 'resource_unavailable', 'session_invalid',
  'session_parent_mismatch', 'agent_source_mismatch', 'postgres_unavailable', 'business_disabled', 'authorization_unavailable',
  'identity_unavailable', 'identity_source_changed', 'instance_not_registered', 'gateway_registration_unavailable',
  'agent_closed', 'agent_authentication_unknown', 'agent_forbidden', 'action_forbidden', 'risk_restricted',
  'authentication_session_changed', 'authentication_unavailable', 'control_config_invalid',
])

const upstreamTimeouts = new Set(['ETIMEDOUT', 'ESOCKETTIMEDOUT', 'ERR_SOCKET_TIMEOUT', 'ERR_HTTP_REQUEST_TIMEOUT', 'UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_HEADERS_TIMEOUT', 'UND_ERR_BODY_TIMEOUT'])
const upstreamConnectionErrors = new Set([
  'ECONNREFUSED', 'ECONNRESET', 'ECONNABORTED', 'EPIPE', 'EHOSTUNREACH', 'ENETUNREACH', 'ENOTFOUND', 'EAI_AGAIN',
])

const storageCauses: Readonly<Record<string, string>> = Object.freeze(Object.assign(Object.create(null), {
  '57014': 'database_query_cancelled', '55P03': 'database_lock_unavailable', '40P01': 'database_deadlock',
  '40001': 'database_serialization_failure', '53300': 'database_connections_full', '42P01': 'database_table_missing',
  '42501': 'database_permission_denied', '23503': 'database_reference_conflict', '23505': 'database_unique_conflict',
  '57P01': 'database_shutdown', '08006': 'database_connection_failure',
}))

/** 日志只含固定阶段、状态及错误分类，不含会话数据、令牌或异常正文。 */
export function businessStageCause(error: unknown): string {
  if (error instanceof BusinessStageError) return error.diagnostic
  if (error instanceof BusinessControlError && (causes.has(error.code) || ['identity_invalid', 'replica_batch_invalid',
    'replica_batch_conflict', 'replica_binding_invalid', 'replica_audit_busy', 'replica_audit_conflict', 'replica_session_invalid',
    'replica_session_conflict', 'control_snapshot_expired'].includes(error.code))) return error.code
  if (error instanceof BusinessTransportError) return error.stage === 'binding' ? 'binding_invalid' : 'token_invalid'
  for (const value of [error, (error as { cause?: unknown } | null)?.cause]) {
    const code = (value as { code?: unknown } | null)?.code
    if (typeof code === 'string') {
      if (upstreamTimeouts.has(code)) return 'timeout'
      if (upstreamConnectionErrors.has(code)) return 'connection_failure'
      if (storageCauses[code]) return storageCauses[code]
    }
    if (value instanceof Error && value.name === 'AbortError') return 'cancelled'
    if (value instanceof Error && value.name === 'TimeoutError') return 'timeout'
  }
  return error instanceof SyntaxError ? 'invalid_json' : 'unexpected_error'
}

export class BusinessStageError extends Error {
  constructor(readonly diagnostic: 'http_rejected' | 'invalid_receipt' | 'context_invalid' | 'ownership_changed',
    readonly status?: number, message: string = diagnostic) {
    super(message)
  }
}

type BusinessStage = 'session-sync' | 'ownership-save' | 'ownership-confirm'
export type ScheduleDiagnostic = { id: string; kind: 'check' | 'register' | 'admit' | 'background' | 'invalid' }
export function logBusinessStage(trace: ScheduleDiagnostic, phase: 'runtime' | 'gateway', stage: BusinessStage,
  started: number, outcome: 'ok' | 'failed' | 'rejected' | 'cancelled', cause?: string, details?: { status?: number; step?: string; stages?: string }): void {
  const elapsed = Math.max(0, Math.round(performance.now() - started))
  const log = outcome === 'ok' ? console.info : console.warn
  log('[business-schedule] request=%s phase=%s kind=%s stage=%s outcome=%s cause=%s elapsed_ms=%d status=%s step=%s stages_ms=%s',
    trace.id, phase, trace.kind, stage, outcome, cause ?? '-', elapsed, details?.status ?? '-', details?.step ?? '-', details?.stages ?? '-')
}

function logSessionFailure(trace: BusinessSessionTrace, stage: string, status: number, cause: string): void {
  console.warn('[business-session] request=%s action=%s stage=%s status=%d cause=%s', trace.id, trace.action, stage, status, cause)
}

export function logBusinessSessionFailure(trace: BusinessSessionTrace | undefined,
  stage: string, status: number, error?: unknown): void {
  if (!trace) return
  const cause = error instanceof BusinessControlError && causes.has(error.code) ? error.code
    : error instanceof BusinessTransportError && ['binding', 'token'].includes(error.stage) ? error.stage
      : error instanceof SyntaxError ? 'invalid_json' : error instanceof TypeError ? 'type_error'
        : error === undefined ? 'rejected' : 'unclassified'
  logSessionFailure(trace, stage, status, cause)
}

/** 代理错误只记录固定网络错误码，不记录消息、地址、请求或响应内容。 */
export function logBusinessProxyFailure(trace: BusinessSessionTrace | undefined, error: unknown): 502 | 504 {
  const code = error instanceof Error ? (error as NodeJS.ErrnoException).code : undefined
  const timedOut = typeof code === 'string' && upstreamTimeouts.has(code)
  const status = timedOut ? 504 : 502
  const cause = typeof code === 'string' && (timedOut || upstreamConnectionErrors.has(code)) ? code : 'upstream_failure'
  if (trace) logSessionFailure(trace, 'gateway-proxy', status, cause)
  else console.warn('[business-gateway] stage=gateway-proxy status=%d cause=%s', status, cause)
  return status
}
