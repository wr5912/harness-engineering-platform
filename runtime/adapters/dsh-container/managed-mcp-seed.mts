import { nativeMcpGroupIds } from '../../../packages/host/hep-business-control/contracts/runtime-transport.ts'
import { isPlatformGroupReference } from '../../../packages/host/hep-context/contracts/mcp-group-reference.ts'
import { isRecord } from '../../../packages/host/hep-mcp/contracts/configuration-shape.ts'

type Row = { id?: unknown; name?: unknown; config?: unknown; insert?: Row[]; disabled?: unknown }

const legacyManager = /(?:^|\/)mcp-manager\/index\.(?:mjs|js|ts)$/
const platformManager = 'file:///opt/harness-native-mcp/index.mjs'
const managerSlot = 'mcp-session-manager'

export function isLegacyMcpDeclaration(row: Row): row is Row & { name: string } {
  return typeof row?.name === 'string' && legacyManager.test(row.name)
}

export function managedMcpDeclarations(rows: Row[]) {
  return rows.flatMap(row => [row, ...(Array.isArray(row?.insert) ? row.insert : [])])
    .filter(row => row?.id === managerSlot || row?.name === platformManager || isLegacyMcpDeclaration(row))
}

export function isReplaceableMcpDeclaration(row: Row) {
  return typeof row?.id === 'string' && Boolean(row.id) && typeof row.name === 'string'
    && (row.name === platformManager ? row.id === managerSlot : isLegacyMcpDeclaration(row))
    && Boolean(row.config && typeof row.config === 'object' && !Array.isArray(row.config))
}

export function sdkNativeMcpGroupDeclarations(config: { servers?: unknown; groups?: unknown }): string[] {
  if (!Array.isArray(config.servers) || !Array.isArray(config.groups ?? [])) throw new Error('SDK 来源的 MCP 发布组声明无效')
  const servers = config.servers
  const declared = servers.filter(server => server?.nativeBusiness === true && server.enabled !== false)
  const ids = nativeMcpGroupIds(declared.map(server => server.id))
  if (!ids) throw new Error('SDK 来源的 MCP 发布组 ID 无效或重复')
  for (const server of declared) {
    const tools = server.tools
    const allTools = tools === undefined || (isRecord(tools) && Object.keys(tools).every(key => key === 'mode' || key === 'names')
      && (tools.mode ?? 'all') === 'all')
    const wholeGroup = isPlatformGroupReference(server) && (server.enabled === undefined || server.enabled === true) && allTools
      && (server.serverName === undefined || server.serverName === server.id)
    if (!wholeGroup || servers.filter(entry => entry?.id === server.id).length !== 1) {
      throw new Error('SDK 来源的 MCP 发布组未声明为完整原生组：' + server.id)
    }
  }
  return ids.sort()
}
