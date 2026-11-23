type Row = { id?: unknown; name?: unknown; config?: unknown; insert?: Row[] }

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
