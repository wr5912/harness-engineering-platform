const names = new Set(['Error', 'AbortError', 'TimeoutError', 'McpHttpError', 'OpenApiError', 'McpError', 'UnauthorizedError', 'TypeError', 'NetworkError'])
const stages = new Set(['discovery', 'invocation', 'configuration', 'decode', 'specification', 'reference', 'conversion',
  'authentication', 'schema', 'operation', 'request', 'body', 'initialize', 'transport', 'tool'])
const beforeOperation = new Set(['discovery', 'configuration', 'specification', 'reference', 'conversion', 'authentication', 'schema', 'initialize'])
const httpRefusals = new Set([400, 401, 403, 404, 405, 409, 410, 412, 415, 422, 423])
const networkCodes = new Set(['connection_changed', 'ECONNREFUSED', 'ECONNRESET', 'ENETUNREACH', 'EHOSTUNREACH', 'ENOTFOUND', 'EAI_AGAIN', 'ETIMEDOUT',
  'ABORT_ERR', 'UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_HEADERS_TIMEOUT', 'UND_ERR_BODY_TIMEOUT', 'UND_ERR_SOCKET',
  'ERR_SSL_TLSV1_ALERT_PROTOCOL_VERSION', 'ERR_SSL_WRONG_VERSION_NUMBER', 'ERR_TLS_CERT_ALTNAME_INVALID'])

function field(value: unknown, allowed: ReadonlySet<string>) {
  return typeof value === 'string' && allowed.has(value) ? value : undefined
}

function code(value: unknown) {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= -32768 && value <= 599
    ? value : field(value, networkCodes)
}

function httpStatus(value: unknown) {
  return typeof value === 'number' && Number.isInteger(value) && value >= 100 && value <= 599 ? value : undefined
}

type Failure = {
  name?: unknown; stage?: unknown; status?: unknown; code?: unknown; dispatched?: unknown
  details?: { stage?: unknown; httpStatus?: unknown; code?: unknown }
}

export class LfxInvocationError extends Error {
  readonly failure: ReturnType<typeof invocationFailure>

  constructor(error: unknown, enteredAdapter: boolean) {
    const failure = invocationFailure(error, enteredAdapter)
    const text = { not_dispatched: 'MCP 操作未派发', rejected: '上游明确拒绝 MCP 操作', unknown: 'MCP 操作没有取得可核对的执行回执' }
    super(text[failure.outcome])
    this.failure = failure
  }
}

function invocationFailure(error: unknown, enteredAdapter: boolean) {
  const upstream = error as Failure & { receipt?: Pick<Failure, 'details'> } | undefined
  const details = upstream?.receipt?.details ?? upstream?.details
  const stage = field(upstream?.stage, stages)
  const transport_stage = field(details?.stage, stages)
  const http_status = httpStatus(details?.httpStatus)
  const stoppedBeforeOperation = (stage && beforeOperation.has(stage)) || (transport_stage && beforeOperation.has(transport_stage))
  const outcome = !enteredAdapter || (upstream?.dispatched !== true && stoppedBeforeOperation)
    ? 'not_dispatched' : http_status !== undefined && httpRefusals.has(http_status) ? 'rejected' : 'unknown'
  return { name: field(upstream?.name, names) ?? 'Error', stage: stage ?? (enteredAdapter ? 'invocation' : 'configuration'),
    status: httpStatus(upstream?.status), http_status, code: code(upstream?.code), transport_stage, transport_code: code(details?.code), outcome } as const
}
