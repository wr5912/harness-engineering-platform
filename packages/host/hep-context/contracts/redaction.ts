const secretKey = /^(?:.*(?:api[_-]?key|password|passwd|secret|authorization|cookie|credential)|(?:access[_-]?|refresh[_-]?)?token)$/i
function redactValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(redactValue)
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([key, entry]) =>
    [key, secretKey.test(key) && !/(?:_configured|_ref)$/.test(key) ? '[REDACTED]' : redactValue(entry)]))
  return typeof value === 'string' ? redactPatterns(value) : value
}
function redactPatterns(text: string): string {
  return text
    .replace(/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/gu, '[REDACTED]')
    .replace(/Bearer\s+[^\s"'&\\]+/gi, 'Bearer [REDACTED]')
    .replace(/\b(sk-[A-Za-z0-9_-]{12,})\b/g, '[REDACTED]')
    .replace(/((?:api[_-]?key|password|passwd|secret|authorization|cookie|(?:access[_-]?|refresh[_-]?)?token)["']?\s*[:=]\s*)("(?:\\.|[^"\\])*"|'[^']*'|[^\s,"'&}]+)/gi, '$1"[REDACTED]"')
    .replace(/(https?:\/\/)[^\s/@]+:[^\s/@]+@/gi, '$1[REDACTED]@')
}

export function redactText(text: string): string {
  try { return JSON.stringify(redactValue(JSON.parse(text)), null, 2) + (text.endsWith('\n') ? '\n' : '') }
  catch {
    return text.split('\n').map(line => {
      if (/^\s*\{/.test(line)) {
        try { return JSON.stringify(redactValue(JSON.parse(line))) } catch {   }
      }
      return redactPatterns(line)
    }).join('\n')
  }
}

export function redactJsonLines(text: string): string {
  try {
    return text.split('\n').map(line => line.trim() ? JSON.stringify(redactValue(JSON.parse(line))) : line).join('\n')
  } catch {
    throw new Error('JSONL 证据包含无效记录，请核对封存原件')
  }
}

export function redactInstanceText(text: string): string {
  const secrets = /(Bearer\s+)[^\s,)"']+|(token=)[^\s&)"']+|("(?:api[_-]?key|token|password|secret)"\s*:\s*")[^"]+(")|((?:api[_-]?key|token|password|secret)\s*[:=]\s*)[^\s,)"']+/gi
  return text.replace(secrets, (_value, bearerPrefix, tokenPrefix, jsonPrefix, jsonSuffix, secretPrefix) =>
    `${bearerPrefix || tokenPrefix || jsonPrefix || secretPrefix}<redacted>${jsonSuffix || ''}`)
}
