export function isPlatformGroupReference(server: { id?: string; url?: string }): boolean {
  return typeof server.id === 'string' && /^[A-Za-z0-9_-]{1,32}$/.test(server.id)
    && server.url === `/mcp/groups/${server.id}/v2`
}
