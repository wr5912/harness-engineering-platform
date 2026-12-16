export type McpConfiguration = { servers: any[]; groups: any[]; sharedToken: string; sourceTokenDigests?: Record<string, string> }
export type McpConfigurationView = { revision: string; value: McpConfiguration; publicUrl?: string }
export type McpCredentialProjection = Pick<McpConfiguration, 'servers' | 'sharedToken' | 'sourceTokenDigests'> & { revision: string }

export const mcpServerFields = [
  'id', 'serverName', 'description', 'enabled', 'specUrl', 'insecureSkipVerify', 'url', 'headers', 'managementUrl', 'tools',
] as const

const groupFields = new Set(['id', 'members'])
const memberFields = new Set(['serverId', 'names', 'resourceUris', 'resourceTemplates'])
const toolFields = new Set(['mode', 'names'])

export function isRecord(value: unknown): value is Record<string, any> {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value))
}

export function onlyFields(value: Record<string, unknown>, fields: ReadonlySet<string>): boolean {
  return Object.keys(value).every(key => fields.has(key))
}

export function checkMcpServerShape(server: Record<string, any>) {
  if (typeof server.id !== 'string'
    || server.insecureSkipVerify !== undefined && typeof server.insecureSkipVerify !== 'boolean'
    || server.tools !== undefined && (!isRecord(server.tools) || !onlyFields(server.tools, toolFields))) {
    throw new Error('MCP 服务公开配置含无效字段或凭据')
  }
  for (const field of ['specUrl', 'loginUrl', 'url', 'managementUrl']) {
    if (!server[field]) continue
    let url: URL
    try { url = new URL(server[field]) } catch { throw new Error('MCP 服务地址无效') }
    if (url.username || url.password || [...url.searchParams.keys()].some(key => /token|secret|passw(?:or)?d|credential|auth|signature|api[-_]?key/i.test(key))) {
      throw new Error('MCP 服务地址包含凭据参数；请改用受控凭据字段')
    }
  }
}

export function checkMcpGroupShape(groups: unknown[]) {
  for (const group of groups) {
    if (!isRecord(group) || !onlyFields(group, groupFields) || typeof group.id !== 'string'
      || !Array.isArray(group.members) || group.members.some(member => !isRecord(member) || !onlyFields(member, memberFields))) {
      throw new Error('MCP 分组公开配置含无效字段')
    }
  }
}
