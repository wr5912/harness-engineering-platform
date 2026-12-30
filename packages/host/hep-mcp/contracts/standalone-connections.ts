import { COMPOSITION_SERVICE_ID, isPlatformGroupReference } from './connections.ts'
import { harnessMcpConnections, mcpConnectionsFromPatches } from './harness-connections.ts'

type StandaloneServer = { id: string; url?: string; enabled?: boolean }
type StandaloneGroup = { id: string; members?: { serverId: string }[] }
type StandaloneConnectionInput = {
  profilePatch: string
  mcp: { servers?: StandaloneServer[]; groups?: StandaloneGroup[]; mountServerIds?: string[] }
  compositions?: unknown
  extensions?: unknown
  fixedBindings?: unknown
}

export function unshadowedStandaloneMcpServers<T extends StandaloneServer>(servers: T[], groups: StandaloneGroup[]) {
  return servers.filter(server => !isPlatformGroupReference(server) || !groups.some(group => group.id === server.id))
}

export function missingStandaloneMcpServers(declared: StandaloneServer[], current: StandaloneServer[], readPackaged: () => StandaloneServer[]) {
  const missing = declared.filter(server => !current.some(existing => existing.id === server.id))
  const packaged = missing.some(isPlatformGroupReference) ? readPackaged() : []
  return missing.map(server => {
    if (!isPlatformGroupReference(server)) return server
    const bound = packaged.find(row => row.id === server.id && typeof row.url === 'string' && /^https?:\/\//i.test(row.url))
    return bound ?? { ...server, enabled: false, url: undefined }
  })
}

export function migrateStandaloneConnections<T extends StandaloneConnectionInput>(value: T, managed: string | readonly string[], readPackaged: () => StandaloneServer[] = () => []) {
  if (!['compositions', 'extensions', 'fixedBindings'].some(key => key in value)) return value
  const { compositions: _compositions, extensions: _extensions, fixedBindings: _fixedBindings, ...client } = value
  const native = typeof managed === 'string' ? harnessMcpConnections(managed, value.profilePatch) : mcpConnectionsFromPatches(managed)
  const servers = (value.mcp.servers || []).filter(server => server.id !== COMPOSITION_SERVICE_ID)
  servers.push(...missingStandaloneMcpServers(native.servers, servers, readPackaged))
  const groups = (value.mcp.groups || []).filter(group => !group.members?.some(member => member.serverId === COMPOSITION_SERVICE_ID))
  for (const group of native.groups) if (!groups.some(current => current.id === group.id)) groups.push(group)
  const ids = new Set([...servers, ...groups].map(item => item.id))
  return { ...client, mcp: { ...value.mcp, servers, groups,
    ...(value.mcp.mountServerIds ? { mountServerIds: value.mcp.mountServerIds.filter(id => ids.has(id)) } : {}) } }
}
