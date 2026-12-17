import { redactText } from '@harness-engineering-platform/hep-context/redaction'

type NativeFailure = { name?: unknown; message?: unknown; exceptions?: unknown }

export function lfxFailureSummary(failure: unknown, depth = 0): string {
  if (depth > 3) return '……'
  if (!failure || typeof failure !== 'object') return 'Error'
  const { name, message, exceptions } = failure as NativeFailure
  if (Array.isArray(exceptions)) {
    return 'ExceptionGroup: ' + exceptions.slice(0, 3).map(child => lfxFailureSummary(child, depth + 1)).join(' | ')
  }
  const type = typeof name === 'string' && /^[\p{L}\p{N}_]{1,128}$/u.test(name) ? name : 'Error'
  if (typeof message !== 'string') return type
  const normalized = message.slice(0, 16_384).replace(/\s+/gu, ' ').trim()
  // 旧节点有时省略键值分隔符，保留这类消息的脱敏。
  const safe = redactText(normalized).replace(/\b(authorization|token|password|passwd|api[_-]?key|secret)\s+(?![:=])[^\s,;]+/gi, '$1=[已脱敏]')
  const summary = [...safe].slice(0, 300).join('')
  return summary ? `${type}: ${summary}` : type
}

export function lfxBatchFailureReceipt(item: unknown, failure: unknown) {
  const fields = item !== null && typeof item === 'object' && !Array.isArray(item) ? item : { item }
  return { ...fields, status: 'failed', complete: false, error: lfxFailureSummary(failure) }
}
