/** 只接受 JSON 值，递归排序对象键，数组顺序保留。 */
export function canonical(value: unknown, ancestors = new Set<object>()): string {
  if (value === null || typeof value === 'string' || typeof value === 'boolean' || typeof value === 'number' && Number.isFinite(value)) return JSON.stringify(value)
  if (typeof value !== 'object' || ancestors.has(value)) throw new Error('参数须为无循环的JSON值')
  const prototype = Object.getPrototypeOf(value)
  if (!Array.isArray(value) && prototype !== Object.prototype && prototype !== null) throw new Error('参数须为普通JSON对象')
  ancestors.add(value)
  try {
    if (Array.isArray(value)) return '[' + Array.from(value, entry => canonical(entry, ancestors)).join(',') + ']'
    return '{' + Object.keys(value).sort().map(key => JSON.stringify(key) + ':' + canonical((value as Record<string, unknown>)[key], ancestors)).join(',') + '}'
  } finally { ancestors.delete(value) }
}
