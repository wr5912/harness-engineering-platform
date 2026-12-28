import { BusinessControlError } from './runtime-error.ts'
import { BusinessTransportError, type ScheduleAdmission } from './runtime-transport.ts'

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

const upstreamTimeouts = new Set(['ETIMEDOUT', 'ESOCKETTIMEDOUT', 'ERR_SOCKET_TIMEOUT', 'ERR_HTTP_REQUEST_TIMEOUT',
  'UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_HEADERS_TIMEOUT', 'UND_ERR_BODY_TIMEOUT'])
const upstreamConnectionErrors = new Set([
  'ECONNREFUSED', 'ECONNRESET', 'ECONNABORTED', 'EPIPE', 'EHOSTUNREACH', 'ENETUNREACH', 'ENOTFOUND', 'EAI_AGAIN',
])

const postgresFailures = new Map([
  ['55P03', 'postgres_lock_unavailable'],
  ['57014', 'postgres_query_cancelled'],
  ['40001', 'postgres_serialization_failure'],
  ['40P01', 'postgres_deadlock'],
  ['57P01', 'postgres_connection_failure'],
])
const postgresFailureCauses = new Set([...postgresFailures.values(), 'postgres_connection_failure', 'postgres_connection_timeout'])

export function postgresAuthorityFailure(error: unknown): string | undefined {
  for (let depth = 0; depth < 4 && error instanceof Error; depth++, error = error.cause) {
    const code = (error as NodeJS.ErrnoException).code ?? ''
    const failure = postgresFailures.get(code)
    if (failure) return failure
    if (upstreamConnectionErrors.has(code)) return 'postgres_connection_failure'
    if (upstreamTimeouts.has(code)) return 'postgres_connection_timeout'
  }
}

export function scheduleConfirmationCause(error: unknown): string {
  if (error instanceof BusinessControlError && error.code === 'postgres_unavailable'
    && typeof error.cause === 'string' && postgresFailureCauses.has(error.cause)) return error.cause
  if (error instanceof BusinessControlError && causes.has(error.code)) return error.code
  if (error instanceof BusinessTransportError) return error.stage === 'binding' ? 'binding_invalid' : 'invalid_receipt'
  if (error instanceof SyntaxError) return 'invalid_receipt'
  const cause = error instanceof Error ? error.cause : undefined
  const code = (cause as NodeJS.ErrnoException | undefined)?.code ?? (error as NodeJS.ErrnoException | undefined)?.code
  if (upstreamTimeouts.has(code ?? '') || error instanceof Error && error.name === 'TimeoutError') return 'confirmation_timeout'
  return upstreamConnectionErrors.has(code ?? '') ? 'connection_failure' : 'confirmation_unavailable'
}

export function logScheduleConfirmation(requestId: string, phase: 'runtime' | 'gateway',
  kind: ScheduleAdmission['kind'], started: number, cause?: string, status?: number,
  timing?: { stage: string; stages: Readonly<Record<string, number>> }) {
  const log = cause ? console.warn : console.info
  log('[business-schedule] request=%s phase=%s kind=%s stage=%s cause=%s status=%s elapsed_ms=%d stages_ms=%j',
    requestId, phase, kind, timing?.stage ?? 'ownership-confirm', cause ?? '-', status ?? '-',
    Math.max(0, Math.round(performance.now() - started)), timing?.stages ?? {})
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

export function logBusinessProxyFailure(trace: BusinessSessionTrace | undefined, error: unknown): 502 | 504 {
  const code = error instanceof Error ? (error as NodeJS.ErrnoException).code : undefined
  const timedOut = typeof code === 'string' && upstreamTimeouts.has(code)
  const status = timedOut ? 504 : 502
  const cause = typeof code === 'string' && (timedOut || upstreamConnectionErrors.has(code)) ? code : 'upstream_failure'
  if (trace) logSessionFailure(trace, 'gateway-proxy', status, cause)
  else console.warn('[business-gateway] stage=gateway-proxy status=%d cause=%s', status, cause)
  return status
}
