import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { DEFAULT_SCHEMA, Type, load } from 'js-yaml'

const schema = DEFAULT_SCHEMA.extend(new Type('tag:yaml.org,2002:js', { kind: 'scalar', construct: value => value }))
export const COMPOSITION_SERVICE_ID = 'platform-compositions'

/** MCP 连接及工具选择来自所选 Harness 的原生 Profile，不从平台执行配置复制。 */
export function harnessMcpConnections(managed: string, profilePatch: string) {
  return mcpConnectionsFromPatches([join(managed, 'web-profile.seed.patch.yml'), join(managed, profilePatch)])
}

export function mcpConnectionsFromPatches(patches: string[]) {
  const config: any = { servers: [], groups: [] }
  function collect(rows: any[]) {
    for (const row of rows) {
      if (Array.isArray(row?.insert)) collect(row.insert)
      if (row?.id === 'mcp-session-manager' || /mcp-manager\.(?:m?js|ts)$/.test(row?.name || '')) Object.assign(config, row.config)
    }
  }
  for (const path of new Set(patches)) {
    if (!existsSync(path)) continue
    const rows = load(readFileSync(path, 'utf8'), { schema })
    if (Array.isArray(rows)) collect(rows)
  }
  config.servers = config.servers.map((server: any) => ({ enabled: true, tools: { mode: 'all', names: [] }, ...server }))
  return config as { servers: any[]; groups: any[]; sharedToken?: string }
}

/** 当前 Harness 使用无宿主地址的 v2 分组引用。 */
export function isPlatformGroupReference(server: { id?: string; url?: string }): boolean {
  return typeof server.id === 'string' && /^[A-Za-z0-9_-]{1,32}$/.test(server.id)
    && server.url === `/mcp/groups/${server.id}/v2`
}

export type PublishedMcpKind = 'groups' | 'servers'

/** 发布连接以声明 ID 和路由识别，分组兼容原有绝对地址和协议版本。 */
export function bindPublishedMcpConnection(server: any, kind: PublishedMcpKind, endpoint: (id: string) => string) {
  if (typeof server.url !== 'string' || typeof server.id !== 'string' || !/^[A-Za-z0-9_-]{1,32}$/.test(server.id)) return undefined
  const base = `/mcp/${kind}/${server.id}`, reference = server.url === `${base}/v2`
  if (server.url.startsWith('/') && !reference) return undefined
  const path = reference ? server.url : new URL(server.url).pathname
  const legacy = kind === 'groups' && path.endsWith(base)
  if (!legacy && !path.endsWith(`${base}/v2`)) return undefined
  const url = new URL(endpoint(server.id))
  if (legacy) url.pathname = url.pathname.replace(/\/v2$/, '')
  return { ...server, url: url.href }
}

export function bindPlatformGroupConnection(server: any, groupUrl: (id: string) => string) {
  return bindPublishedMcpConnection(server, 'groups', groupUrl)
}

/** 两种运行方式使用相同的直接连接和本地分组装配规则。 */
export function mountMcpServers(servers: any[], groups: any[], ids: string[] | undefined,
  overrides: Record<string, any> | undefined, groupConnection?: (id: string) => { url: string; headers?: any[] }): any[] {
  if (!ids) return servers
  return ids.flatMap(id => {
    const direct = servers.find(server => server.id === id)
    if (direct) return [{ ...direct, ...overrides?.[id] }]
    if (!groups.some(group => group.id === id)) return []
    return [{ id, enabled: true, ...(groupConnection ? groupConnection(id) : { localGroup: true }), tools: { mode: 'all', names: [] },
      platformConnection: 'group', platformGroup: true, ...overrides?.[id] }]
  })
}
