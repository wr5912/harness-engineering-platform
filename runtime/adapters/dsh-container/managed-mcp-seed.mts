type Row = { id?: unknown; name?: unknown; config?: unknown; insert?: Row[] }

const nativeManager = /(?:^|\/)mcp-manager\/index\.(?:mjs|js|ts)$/

export function managedMcpDeclarations(rows: Row[]) {
  return rows.flatMap(row => [row, ...(Array.isArray(row?.insert) ? row.insert : [])])
    .filter(row => row?.id === 'mcp-session-manager' || typeof row?.name === 'string' && nativeManager.test(row.name))
}

export function isReplaceableMcpDeclaration(row: Row) {
  return typeof row?.id === 'string' && Boolean(row.id) && typeof row?.name === 'string' && nativeManager.test(row.name)
    && Boolean(row.config && typeof row.config === 'object' && !Array.isArray(row.config))
}
