export function orderedConfirmationJson(value: unknown, spaced: boolean): string {
  const separator = spaced ? ', ' : ','
  if (Array.isArray(value)) return '[' + value.map(item => orderedConfirmationJson(item, spaced)).join(separator) + ']'
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null'
  const record = value as Record<string, unknown>
  const keys = Object.keys(record).filter(key => record[key] !== undefined).sort((a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b)))
  return '{' + keys.map(key => JSON.stringify(key) + (spaced ? ': ' : ':') + orderedConfirmationJson(record[key], spaced)).join(separator) + '}'
}

export function asciiConfirmationJson(value: unknown): string {
  return orderedConfirmationJson(value, true)
    .replace(/[\u007f-\uffff]/g, char => '\\u' + char.charCodeAt(0).toString(16).padStart(4, '0'))
}
