export const BUSINESS_AGENT_ID = /^[a-z0-9]+(?:-[a-z0-9]+)*$/

export function businessIdentity(selector: string) {
  const value = selector.replace(/^business:/, ''), separator = value.indexOf('@')
  const id = separator < 0 ? value : value.slice(0, separator)
  if (!BUSINESS_AGENT_ID.test(id)) throw new Error('业务智能体 ID 无效')
  return { id, tag: separator < 0 ? undefined : decodeURIComponent(value.slice(separator + 1)) }
}
