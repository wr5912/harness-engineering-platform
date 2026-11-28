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

const upstreamTimeouts = new Set(['ETIMEDOUT', 'ESOCKETTIMEDOUT', 'ERR_SOCKET_TIMEOUT', 'ERR_HTTP_REQUEST_TIMEOUT'])
const upstreamConnectionErrors = new Set([
  'ECONNREFUSED', 'ECONNRESET', 'ECONNABORTED', 'EPIPE', 'EHOSTUNREACH', 'ENETUNREACH', 'ENOTFOUND', 'EAI_AGAIN',
])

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
