import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { DEFAULT_SCHEMA, Type, load } from 'js-yaml'
import { harnessMcpConnections, isPlatformGroupReference } from '../mcp/connections.ts'

const modelSchema = DEFAULT_SCHEMA.extend(new Type('tag:yaml.org,2002:js', { kind: 'scalar', construct: value => ({ __dshExpression: value }) }))

export function harnessModelPatch(managed: string, profilePatch: string): any[] {
  const models = new Map<string, any>()
  function collect(rows: any[]) {
    for (const row of rows) {
      if (Array.isArray(row?.insert)) collect(row.insert)
      if (/^(?:agent-default-model|llm-deepseek|llm-deepseek-account|llm-pi-ai)$/.test(row?.id || '')) models.set(row.id, row)
    }
  }
  for (const file of new Set(['web-profile.seed.patch.yml', profilePatch])) {
    const path = join(managed, file)
    if (!existsSync(path)) continue
    const rows = load(readFileSync(path, 'utf8'), { schema: modelSchema })
    if (Array.isArray(rows)) collect(rows)
  }
  return [...models.values()]
}

/** 当前 HOME 优先；只为缺项读取包内已绑定的地址。 */
export function missingStandaloneMcpServers(declared: any[], current: any[], readPackaged: () => any[]) {
  const missing = declared.filter(server => !current.some(existing => existing.id === server.id))
  const packaged = missing.some(isPlatformGroupReference) ? readPackaged() : []
  return missing.map(server => {
    if (!isPlatformGroupReference(server)) return server
    const bound = packaged.find(row => row.id === server.id && typeof row.url === 'string' && /^https?:\/\//i.test(row.url))
    return bound ?? { ...server, enabled: false, url: undefined }
  })
}

/** 更新已有安装时移除内嵌执行配置，保留用户调整过的连接和凭据。 */
export function migrateStandaloneConnections(value: any, managed: string, readPackaged: () => any[] = () => []) {
  if (!['compositions', 'extensions', 'fixedBindings'].some(key => key in value)) return value
  const { compositions: _compositions, extensions: _extensions, fixedBindings: _fixedBindings, ...client } = value
  const native = harnessMcpConnections(managed, value.profilePatch)
  const servers = (value.mcp.servers || []).filter((server: any) => server.id !== 'platform-compositions')
  servers.push(...missingStandaloneMcpServers(native.servers, servers, readPackaged))
  const groups = (value.mcp.groups || []).filter((group: any) => !group.members?.some((member: any) => member.serverId === 'platform-compositions'))
  for (const group of native.groups) if (!groups.some((current: any) => current.id === group.id)) groups.push(group)
  const ids = new Set([...servers, ...groups].map(item => item.id))
  return { ...client, mcp: { ...value.mcp, servers, groups,
    ...(value.mcp.mountServerIds ? { mountServerIds: value.mcp.mountServerIds.filter((id: string) => ids.has(id)) } : {}) } }
}
