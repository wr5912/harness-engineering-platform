import { AsyncLocalStorage } from 'node:async_hooks'
import { randomUUID } from 'node:crypto'
import type { ServerResponse } from 'node:http'
import { performance } from 'node:perf_hooks'
import { Client, StreamableHTTPClientTransport, type ClientOptions, type FetchLike } from '@modelcontextprotocol/client'
import { assertConnectionReady } from '../contracts/connection-readiness.ts'
import { DiscoveryBudget, MAX_CATALOG_ITEMS } from '../contracts/limits.ts'

export const mcpRequestIdHeader = 'x-hep-mcp-request-id'

type DiagnosticPhase = 'discovery' | 'shared' | 'prepare' | 'connect' | 'tools/list' | 'http' | 'response'
type DiagnosticResult = 'ok' | 'timeout' | 'cancelled' | 'http_error' | 'network_error' | 'failed'
type DiagnosticLocation = 'runtime' | 'publication' | 'upstream'
type DiagnosticMethod = 'GET' | 'POST' | 'DELETE'

export type McpHttpDiagnostic = { requestId: string; location: DiagnosticLocation; phase: DiagnosticPhase;
  elapsedMs: number; result: DiagnosticResult; method?: DiagnosticMethod; status?: number; relatedRequestId?: string }
export type McpHttpObserver = (diagnostic: McpHttpDiagnostic) => void
export type McpLocalTransport = { ownsAddress(host: string): boolean | Promise<boolean>; fetch: FetchLike }

const publishedRequest = new AsyncLocalStorage<string>()
const catalogTrace = Symbol('mcp-catalog-trace')
const validRequestId = (value: unknown): value is string => typeof value === 'string'
  && /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(value)
const diagnosticMethod = (method: unknown): DiagnosticMethod | undefined =>
  method === 'GET' || method === 'POST' || method === 'DELETE' ? method : undefined
const diagnosticStatus = (status: unknown): number | undefined =>
  typeof status === 'number' && Number.isInteger(status) && status >= 100 && status <= 599 ? status : undefined

type Trace = { requestId: string; location: DiagnosticLocation; observe: McpHttpObserver }
type Failure = { name?: unknown; code?: unknown; status?: unknown; statusCode?: unknown; cause?: unknown }
type DiagnosticOutcome = { result: DiagnosticResult; status?: number }

function record(trace: Trace, phase: DiagnosticPhase, started: number, result: DiagnosticResult,
  details: Pick<McpHttpDiagnostic, 'method' | 'status' | 'relatedRequestId'> = {}) {
  try { trace.observe({ requestId: trace.requestId, location: trace.location, phase, elapsedMs: Math.round(performance.now() - started), result, ...details }) }
  catch {   }
}

function observedFailure(failure: Failure): DiagnosticOutcome | undefined {
  const status = diagnosticStatus(failure.status ?? failure.statusCode)
  if (status !== undefined) return { result: status === 408 || status === 504 ? 'timeout' : 'http_error', status }
  const code = typeof failure.code === 'string' ? failure.code : ''
  if (failure.name === 'TimeoutError' || /^(?:TIMEOUT|ETIMEDOUT|UND_ERR_(?:CONNECT|HEADERS|BODY)_TIMEOUT)$/.test(code)) return { result: 'timeout' }
  if (failure.name === 'AbortError') return { result: 'cancelled' }
  if (/^(?:ECONN|ENET|EHOST|ENOTFOUND|EAI_|EPIPE|UND_ERR_SOCKET)/.test(code)) return { result: 'network_error' }
}

function diagnosticFailure(error: unknown, signal: AbortSignal | null | undefined): DiagnosticOutcome {
  if (signal?.aborted) return { result: signal.reason?.name === 'TimeoutError' ? 'timeout' : 'cancelled' }
  for (let depth = 0; depth < 5 && error && typeof error === 'object'; depth++) {
    const failure = error as Failure
    const result = observedFailure(failure)
    if (result) return result
    error = failure.cause
  }
  return { result: 'failed' }
}

async function observeStage<T>(trace: Trace | undefined, phase: DiagnosticPhase, signal: AbortSignal | undefined, run: () => T | Promise<T>): Promise<T> {
  if (!trace) return run()
  const started = performance.now()
  try {
    const result = await run()
    record(trace, phase, started, 'ok')
    return result
  } catch (error) {
    const { result, status } = diagnosticFailure(error, signal)
    record(trace, phase, started, result, status === undefined ? {} : { status })
    throw error
  }
}

async function ownsMcpHost(value: unknown, transport: McpLocalTransport | undefined): Promise<boolean> {
  if (typeof value !== 'string' || !transport) return false
  try {
    const { hostname } = new URL(value)
    const host = hostname.replace(/^\[|\]$/g, '')
    return host === 'localhost' || await transport.ownsAddress(host)
  } catch { return false }
}

export async function configuredMcpFetch(server: { platformFetch?: FetchLike; platformMcpLocalTransport?: McpLocalTransport },
  url: string): Promise<FetchLike | undefined> {
  if (server.platformFetch) return server.platformFetch
  const local = server.platformMcpLocalTransport
  if (!local || !await ownsMcpHost(url, local)) return
  const endpoint = validateUrl(url)
  return async (input, init) => {
    if (new URL(input instanceof Request ? input.url : String(input)).href !== endpoint) throw new Error('MCP 当前连接地址已变化')
    return local.fetch(input, { ...init, redirect: 'error' })
  }
}

export async function traceMcpCatalog<T>(server: any, run: (selected: any) => Promise<T>): Promise<T> {
  const observe = server.platformMcpObserver as McpHttpObserver | undefined
  const published = publishedRequest.getStore()
  const runtime = Boolean(server.platformGroup && server.platformFetch)
  if (!observe || !(runtime || published && !server.platformFetch && await ownsMcpHost(server.url, server.platformMcpLocalTransport))) return run(server)
  const trace: Trace = { requestId: published ?? randomUUID(), location: runtime ? 'runtime' : 'upstream', observe }
  const started = performance.now()
  return observeStage(trace, 'discovery', server.platformSignal, () => run({ ...server, [catalogTrace]: trace,
    platformMcpObserveReuse(active: any) {
      const relatedRequestId = (active[catalogTrace] as Trace | undefined)?.requestId
      record(trace, 'shared', started, 'ok', relatedRequestId ? { relatedRequestId } : {})
    },
  }))
}

export function traceMcpPublication<T>(observe: McpHttpObserver | undefined, requestId: unknown, method: unknown,
  response: ServerResponse, run: () => Promise<T>): Promise<T> {
  if (!observe || !validRequestId(requestId)) return run()
  const trace: Trace = { requestId, location: 'publication', observe }
  const started = performance.now()
  const finish = () => {
    response.off('finish', finish)
    response.off('close', finish)
    const status = response.headersSent ? diagnosticStatus(response.statusCode) : undefined
    const verb = diagnosticMethod(method)
    const result = !response.writableFinished ? 'cancelled' : status && status >= 400 ? 'http_error' : 'ok'
    record(trace, 'response', started, result, { ...(status === undefined ? {} : { status }), ...(verb ? { method: verb } : {}) })
  }
  response.once('finish', finish)
  response.once('close', finish)
  return publishedRequest.run(requestId, run)
}

function observedFetch(trace: Trace, url: string, dispatch: FetchLike): FetchLike {
  return async (input, init) => {
    if ((input instanceof Request ? input.url : String(input)) !== url) return dispatch(input, init)
    const headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined))
    headers.set(mcpRequestIdHeader, trace.requestId)
    const method = diagnosticMethod(init?.method ?? (input instanceof Request ? input.method : 'GET'))
    const started = performance.now()
    try {
      const response = await dispatch(input, { ...init, headers })
      record(trace, 'http', started, response.ok ? 'ok' : 'http_error', { method, status: response.status })
      return response
    } catch (error) {
      const { result, status } = diagnosticFailure(error, init?.signal)
      record(trace, 'http', started, result, { method, ...(status === undefined ? {} : { status }) })
      throw error
    }
  }
}

export function validateUrl(value: string): string {
  const url = new URL(value)
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
    throw new Error('MCP 地址须为不含凭据、查询参数和片段的 HTTP(S) URL')
  }
  return url.href
}

function appendCatalogItems(items: any[], page: any[], budget: DiscoveryBudget, kind: string) {
  for (const item of page) {
    if (items.length >= MAX_CATALOG_ITEMS) budget.fail('目录条目', MAX_CATALOG_ITEMS, kind)
    budget.value(item, String(item.name ?? item.uri ?? item.uriTemplate ?? kind))
    items.push(item)
  }
}

function rememberCatalogCursor(cursors: Set<string>, cursor: string | undefined) {
  if (!cursor) return
  if (cursors.has(cursor)) throw new Error('MCP 发现分页游标重复')
  cursors.add(cursor)
}

export async function listCatalog(client: any, kind: 'tools' | 'resources' | 'resourceTemplates', signal?: AbortSignal,
  onMetadata?: (meta: Record<string, unknown>) => void): Promise<any[]> {
  const capability = kind === 'tools' ? 'tools' : 'resources'
  if (typeof client.getServerCapabilities === 'function' && !client.getServerCapabilities()?.[capability]) return []
  const method = kind === 'tools' ? 'listTools' : kind === 'resources' ? 'listResources' : 'listResourceTemplates'
  const items: any[] = [], cursors = new Set<string>()
  const budget = new DiscoveryBudget(`MCP ${kind}`)
  let cursor: string | undefined
  do {
    if (cursors.size >= MAX_CATALOG_ITEMS) budget.fail('分页次数', MAX_CATALOG_ITEMS, kind)
    const page = await client[method](cursor ? { cursor } : undefined, { signal, cacheMode: 'refresh' })
    if (page._meta) onMetadata?.(page._meta)
    appendCatalogItems(items, page[kind], budget, kind)
    cursor = page.nextCursor
    rememberCatalogCursor(cursors, cursor)
  } while (cursor)
  return items
}

export async function withClient<T>(server: any, run: (client: Pick<Client, 'getServerCapabilities' | 'listTools' | 'callTool' | 'listResources' | 'listResourceTemplates' | 'readResource'>) => Promise<T>): Promise<T> {
  if (server.platformComposition === true) {
    server.platformSignal?.throwIfAborted()
    if (!server.platformClient) throw new Error('已发布编排服务未装载')
    return run(server.platformClient)
  }
  return withHttpClient(server, run)
}

export async function withHttpClient<T>(server: any, run: (client: Client, transport: StreamableHTTPClientTransport) => Promise<T>, options?: ClientOptions): Promise<T> {
  const trace = server[catalogTrace] as Trace | undefined
  const { client, transport } = await observeStage(trace, 'prepare', server.platformSignal, async () => {
    assertConnectionReady(server)
    const url = server.url ? validateUrl(server.url) : undefined
    if (!url) throw new Error(`${server.id}: MCP URL 未配置`)
    const dispatch = trace ? observedFetch(trace, url, server.platformFetch ?? server.platformMcpLocalTransport.fetch)
      : await configuredMcpFetch(server, url)
    const client = new Client({ name: 'dsh-web-mcp-manager', version: '0.1.0' }, options)
    const transport = new StreamableHTTPClientTransport(new URL(url), {
      ...(dispatch ? { fetch: dispatch } : {}),
      requestInit: { signal: server.platformSignal, headers: { ...Object.fromEntries((server.headers ?? []).map(({ name, value }: any) => [name, value])),
        ...server.platformRequestHeaders?.(url) } },
    })
    return { client, transport }
  })
  try {
    await observeStage(trace, 'connect', server.platformSignal, () => client.connect(transport, { signal: server.platformSignal }))
    return await observeStage(trace, 'tools/list', server.platformSignal, () => run(client, transport))
  } finally {
    await client.close()
  }
}
