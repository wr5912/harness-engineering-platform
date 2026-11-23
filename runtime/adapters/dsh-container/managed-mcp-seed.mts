type Row = { id?: unknown; name?: unknown; config?: unknown; insert?: Row[] }

const legacyManager = /(?:^|\/)mcp-manager\/index\.(?:mjs|js|ts)$/
const platformManager = 'file:///opt/harness-native-mcp/index.mjs'
const managerSlot = 'mcp-session-manager'

export function managedMcpDeclarations(rows: Row[]) {
  return rows.flatMap(row => [row, ...(Array.isArray(row?.insert) ? row.insert : [])])
    .filter(row => row?.id === managerSlot || row?.name === platformManager || typeof row?.name === 'string' && legacyManager.test(row.name))
}

export function isReplaceableMcpDeclaration(row: Row) {
  return typeof row?.id === 'string' && Boolean(row.id) && typeof row.name === 'string'
    && (row.name === platformManager ? row.id === managerSlot : legacyManager.test(row.name))
    && Boolean(row.config && typeof row.config === 'object' && !Array.isArray(row.config))
}
