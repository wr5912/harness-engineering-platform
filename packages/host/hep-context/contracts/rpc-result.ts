import type { ConnectionRpcResult } from '@deepseek-ai/dsh-client-connection'

export function failure(code: string, message: string, details = {}): ConnectionRpcResult<never> {
  return { ok: false, error: { code, message, details } }
}
