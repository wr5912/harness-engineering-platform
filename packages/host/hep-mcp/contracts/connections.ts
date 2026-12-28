export const COMPOSITION_SERVICE_ID = 'platform-compositions'
export const MCP_STREAMABLE_HTTP_VERSION = '2025-06-18'

export type PublishedCompositionReadBinding = {
  compositionId: string
  versionId: string
  expectedImplementationDigest: string
  readProofDigest: string
}

const reservedCompositionTools = new Set([
  'list_mcp_resources', 'list_mcp_resource_templates', 'read_mcp_resource', 'list_compositions',
  'compositionTools', 'compositionRun', 'compositionArtifact', 'compositionDetails',
  'publishComposition', 'withdrawComposition', 'deleteComposition', 'saveCompositionDraft',
  'executeComposition', 'dryRunComposition', 'callPublishedComposition', 'callBoundDraftComposition',
])

export function isReservedCompositionToolName(name: unknown): boolean {
  return typeof name === 'string' && name.split('__').some(part => reservedCompositionTools.has(part) || part.startsWith('get_composition_'))
}

type GroupMembership = { members?: readonly { serverId: string }[] }

export function hasGroupCompositionMember(group: GroupMembership | undefined): boolean {
  return group?.members?.some(member => member.serverId === COMPOSITION_SERVICE_ID) ?? false
}

export function isPublishedCompositionGroup(group: GroupMembership | undefined): boolean {
  return !!group?.members?.length && group.members.every(member => member.serverId === COMPOSITION_SERVICE_ID)
}

export { isPlatformGroupReference } from '../../hep-context/contracts/mcp-group-reference.ts'

export type PublishedMcpKind = 'groups' | 'servers'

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
