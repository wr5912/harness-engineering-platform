import type { ConnectionRpcResult } from '@deepseek-ai/dsh-client-connection'

export function ok<T>(value: T): ConnectionRpcResult<T> {
  return { ok: true, value }
}

export function failure(code: string, message: string, details: Record<string, unknown> = {}): ConnectionRpcResult<never> {
  return { ok: false, error: { code, message, details } }
}

export function instanceError(error: unknown, code: string) {
  const failed = error as Error & { diagnostic?: { code: string; message: string; stage?: string; path?: string; reason?: string; next_action?: string } }
  return { code: failed.diagnostic?.code ?? code, message: failed.diagnostic?.message ?? failed.message,
    ...(failed.diagnostic ? { details: failed.diagnostic } : {}) }
}
