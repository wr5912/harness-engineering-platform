import { isPlatformGroupReference } from '@harness-engineering-platform/hep-context/mcp-group-reference'

export type McpFixture = { schema_version: 1; mode: 'mock'; connections: { server_id: string; original_url: string; url: string; enabled?: boolean }[] }
export function validateMcpFixture(input: unknown): McpFixture {
  const value = input as McpFixture
  if (!value || value.schema_version !== 1 || value.mode !== 'mock' || Object.keys(value).some(key => !['schema_version', 'mode', 'connections'].includes(key))
    || !Array.isArray(value.connections) || !value.connections.length) throw new Error('MCP fixture 必须明确 schema_version=1、mode=mock 和连接映射')
  const ids = new Set<string>()
  for (const row of value.connections) {
    if (!row || Object.keys(row).some(key => !['server_id', 'original_url', 'url', 'enabled'].includes(key))
      || typeof row.server_id !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/.test(row.server_id) || ids.has(row.server_id)
      || row.enabled !== undefined && typeof row.enabled !== 'boolean') throw new Error('MCP fixture 连接身份重复或字段无效')
    ids.add(row.server_id)
    const sourceReference = isPlatformGroupReference({ id: row.server_id, url: row.original_url })
    for (const text of sourceReference ? [row.url] : [row.original_url, row.url]) {
      let url: URL
      try { url = new URL(text) } catch { throw new Error('MCP fixture 地址无效') }
      if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.hash
        || [...url.searchParams.keys()].some(key => /token|secret|password|credential|auth|api.?key/i.test(key))) throw new Error('MCP fixture 地址不能包含凭据或非 HTTP 协议')
    }
  }
  return value
}
