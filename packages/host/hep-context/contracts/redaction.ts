const secretKey = /^(?:.*(?:api[_-]?key|password|passwd|secret|authorization|cookie|credential)|(?:access[_-]?|refresh[_-]?)?token)$/i
const privateKeyHeader = /-----BEGIN ([A-Z0-9 ]*PRIVATE KEY)-----/gu

function privateKeyRedactor() {
  let closing: string | undefined
  return {
    get active() { return closing !== undefined },
    redact(text: string): string {
      let result = '', offset = 0
      while (offset < text.length) {
        if (closing) {
          const end = text.indexOf(closing, offset)
          if (end < 0) return result
          offset = end + closing.length
          closing = undefined
        }
        privateKeyHeader.lastIndex = offset
        const opening = privateKeyHeader.exec(text)
        if (!opening) return result + text.slice(offset)
        result += text.slice(offset, opening.index) + '[REDACTED]'
        closing = `-----END ${opening[1]}-----`
        offset = privateKeyHeader.lastIndex
      }
      return result
    },
  }
}

function redactValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(redactValue)
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([key, entry]) =>
    [key, secretKey.test(key) && !/(?:_configured|_ref)$/.test(key) ? '[REDACTED]' : redactValue(entry)]))
  return typeof value === 'string' ? redactPatterns(privateKeyRedactor().redact(value)) : value
}
function redactPatterns(text: string): string {
  return text
    .replace(/Bearer\s+[^\s"'&\\]+/gi, 'Bearer [REDACTED]')
    .replace(/\b(sk-[A-Za-z0-9_-]{12,})\b/g, '[REDACTED]')
    .replace(/((?:api[_-]?key|password|passwd|secret|authorization|cookie|(?:access[_-]?|refresh[_-]?)?token)["']?\s*[:=]\s*)("(?:\\.|[^"\\])*"|'[^']*'|[^\s,"'&}]+)/gi, '$1"[REDACTED]"')
    .replace(/(https?:\/\/)[^\s/@]+:[^\s/@]+@/gi, '$1[REDACTED]@')
}

/** 每个输入流独立保留多行凭据的边界，收到结束标记后继续处理同流后续文本。 */
export function createLogLineRedactor() {
  const blocks = privateKeyRedactor()
  return (line: string): string => {
    if (!blocks.active && /^\s*[\[{"]/u.test(line)) {
      try {
        return JSON.stringify(redactValue(JSON.parse(line))) + (line.match(/[\r\n]+$/u)?.[0] ?? '')
      } catch {   }
    }
    return redactPatterns(blocks.redact(line))
  }
}

export function redactText(text: string): string {
  try { return JSON.stringify(redactValue(JSON.parse(text)), null, 2) + (text.endsWith('\n') ? '\n' : '') }
  catch { return text.split(/(?<=\n)/u).map(createLogLineRedactor()).join('') }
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
