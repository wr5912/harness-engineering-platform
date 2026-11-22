import { Client, StreamableHTTPClientTransport, type ClientOptions } from '@modelcontextprotocol/client'
import { assertConnectionReady } from '../../../../plugins/mcp-manager/connection.ts'
import { DiscoveryBudget, MAX_CATALOG_ITEMS } from '../../../../plugins/mcp-manager/limits.ts'

export function validateUrl(value: string): string {
  const url = new URL(value)
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
    throw new Error('MCP 地址须为不含凭据、查询参数和片段的 HTTP(S) URL')
  }
  return url.href
}

export async function listCatalog(client: any, kind: 'tools' | 'resources' | 'resourceTemplates', signal?: AbortSignal): Promise<any[]> {
  const capability = kind === 'tools' ? 'tools' : 'resources'
  if (typeof client.getServerCapabilities === 'function' && !client.getServerCapabilities()?.[capability]) return []
  const method = kind === 'tools' ? 'listTools' : kind === 'resources' ? 'listResources' : 'listResourceTemplates'
  const items: any[] = [], cursors = new Set<string>()
  const budget = new DiscoveryBudget(`MCP ${kind}`)
  let cursor: string | undefined
  do {
    if (cursors.size >= MAX_CATALOG_ITEMS) budget.fail('分页次数', MAX_CATALOG_ITEMS, kind)
    const page = await client[method](cursor ? { cursor } : undefined, { signal })
    for (const item of page[kind]) {
      if (items.length >= MAX_CATALOG_ITEMS) budget.fail('目录条目', MAX_CATALOG_ITEMS, kind)
      budget.value(item, String(item.name ?? item.uri ?? item.uriTemplate ?? kind)); items.push(item)
    }
    cursor = page.nextCursor
    if (cursor && cursors.has(cursor)) throw new Error('MCP 发现分页游标重复')
    if (cursor) cursors.add(cursor)
  } while (cursor)
  return items
}

export async function withClient<T>(server: any, run: (client: Pick<Client, 'listTools' | 'callTool' | 'listResources' | 'listResourceTemplates' | 'readResource'>) => Promise<T>): Promise<T> {
  if (server.platformComposition === true) {
    server.platformSignal?.throwIfAborted()
    if (!server.platformClient) throw new Error('已发布编排服务未装载')
    return run(server.platformClient)
  }
  return withHttpClient(server, run)
}

export async function withHttpClient<T>(server: any, run: (client: Client, transport: StreamableHTTPClientTransport) => Promise<T>, options?: ClientOptions): Promise<T> {
  assertConnectionReady(server)
  const url = server.url ? validateUrl(server.url) : undefined
  if (!url) throw new Error(`${server.id}: MCP URL 未配置`)
  const client = new Client({ name: 'dsh-web-mcp-manager', version: '0.1.0' }, options)
  const transport = new StreamableHTTPClientTransport(new URL(url), {
    ...(server.platformFetch ? { fetch: server.platformFetch } : {}),
    requestInit: { signal: server.platformSignal, headers: { ...Object.fromEntries((server.headers ?? []).map(({ name, value }: any) => [name, value])),
      ...server.platformRequestHeaders?.(url) } },
  })
  try {
    await client.connect(transport, { signal: server.platformSignal })
    return await run(client, transport)
  } finally {
    await client.close()
  }
}
