import type { IncomingMessage, ServerResponse } from 'node:http'
import type { Context } from '@deepseek-ai/cordis'
import type { ConnectionRpcHandler } from '@deepseek-ai/dsh-client-connection'
import { inspectDraftBinding } from '@harness-engineering-platform/hep-mcp/draft-bindings'
import { readBoundedUpstreamText, readMcpGatewayBody } from '@harness-engineering-platform/hep-mcp/http'
import { managementRequest } from '@harness-engineering-platform/hep-business-control/management-request'
import { withSignedReadDispatch } from '@harness-engineering-platform/hep-business-control/runtime-control'
import { authenticatedManagementUser } from '@harness-engineering-platform/hep-context/authenticated-peer'
import type { SdkPublishedCompositionAccess } from '@harness-engineering-platform/hep-business-control/contract'
import { withSdkSignedRead, withSignedReadSelection } from '@harness-engineering-platform/hep-mcp/signed-read'
import { isReservedCompositionToolName, MCP_STREAMABLE_HTTP_VERSION, type PublishedCompositionReadBinding } from '../contracts/connections.ts'
import { compositionQueries } from '../contracts/composition-queries.ts'

const SERVER_INFO = { name: 'harness-platform-mcp-composition', version: '0.1.0' }

function rpcResult(id: unknown, result: unknown) {
  return { jsonrpc: '2.0', id, result }
}

function rpcError(id: unknown, code: number, message: string) {
  return { jsonrpc: '2.0', id, error: { code, message } }
}

const fixedMetadataFields = ['compositionId', 'versionId', 'expectedImplementationDigest', 'contractDigest', 'readProofDigest', 'draft', 'execution']

function validFixedMetadata(meta: unknown) {
  if (meta === undefined) return true
  if (!meta || typeof meta !== 'object' || Array.isArray(meta)) return false
  const draft = (meta as { draft?: unknown }).draft
  return (draft === undefined || draft === true) && Object.keys(meta).every(key => fixedMetadataFields.includes(key))
}

function useBoundDraft(assetRoot: string, name: string, meta: Record<string, unknown> | undefined) {
  if (meta?.draft === true) return true
  return [meta?.compositionId, meta?.versionId, meta?.expectedImplementationDigest, meta?.contractDigest].every(value => value === undefined)
    && inspectDraftBinding(assetRoot).compositions.some(item => item.config.toolName === name)
}

function queryEndpoint(name: string) {
  if (name === 'get_composition_run') return 'compositionRun'
  if (name === 'get_composition_details') return 'compositionDetails'
  return 'compositionArtifact'
}

async function callCompositionTool(handler: ConnectionRpcHandler, assetRoot: string, message: any, signal: AbortSignal, includePlatformTools: boolean) {
  const meta = message.params?._meta?.harness
  const name = message.params?.name
  if (!validFixedMetadata(meta)) return rpcError(message.id, -32602, 'Invalid fixed composition metadata')
  if (!includePlatformTools && (isReservedCompositionToolName(name) || meta?.draft === true)) return rpcError(message.id, -32602, 'Unknown tool')
  const query = compositionQueries.find(item => item.toolName === name)
  const useDraft = includePlatformTools && useBoundDraft(assetRoot, name, meta)
  const input = message.params?.arguments ?? {}
  const result = query
    ? await handler(queryEndpoint(query.toolName), input, signal, undefined as never)
    : await handler(useDraft ? 'callBoundDraftComposition' : 'callPublishedComposition',
      { ...meta, toolName: name, input }, signal, undefined as never)
  if (!result.ok && result.error.code === 'not_found') return rpcError(message.id, -32602, 'Unknown tool')
  if (!result.ok) return rpcResult(message.id, { content: [{ type: 'text', text: result.error.message }], isError: true,
    structuredContent: { ok: false, error: result.error } })
  const value = (query ? { ok: true, result: result.value } : result.value) as { ok: boolean } & Record<string, unknown>
  const text = JSON.stringify(value)
  return rpcResult(message.id, { content: [{ type: 'text', text }], isError: !value.ok, structuredContent: JSON.parse(text) })
}

async function handleMcpMessage(handler: ConnectionRpcHandler, assetRoot: string, message: any, signal?: AbortSignal, includePlatformTools = false) {
  if (!message || typeof message.method !== 'string') return rpcError(message?.id ?? null, -32600, 'Invalid Request')
  if (message.id === undefined || message.id === null) return null
  if (message.method === 'initialize') {
    return rpcResult(message.id, { protocolVersion: MCP_STREAMABLE_HTTP_VERSION, capabilities: { tools: { listChanged: false } }, serverInfo: SERVER_INFO })
  }
  if (message.method === 'tools/list') {
    const listed = await handler('compositionTools', { publishedOnly: !includePlatformTools }, signal ?? new AbortController().signal, undefined as never)
    if (!listed.ok) return rpcError(message.id, -32603, listed.error.message)
    return rpcResult(message.id, listed.value)
  }
  if (message.method === 'tools/call') return callCompositionTool(handler, assetRoot, message, signal ?? new AbortController().signal, includePlatformTools)
  return rpcError(message.id, -32601, `Method not found: ${message.method}`)
}

export function createPublishedCompositionClient(assetRoot: string, handler: ConnectionRpcHandler) {
  const request = async (method: string, params?: unknown, signal?: AbortSignal, platformTools = true) => {
    const reply = await handleMcpMessage(handler, assetRoot, { id: 1, method, params }, signal, platformTools) as any
    if (reply.error) throw new Error(reply.error.message)
    return reply.result
  }
  function listSignedReadTools(bindings: ReadonlyMap<string, PublishedCompositionReadBinding>, signal?: AbortSignal,
    scope?: SdkPublishedCompositionAccess['scope']) {
    return withSdkSignedRead(scope && { scope: { ...scope } }, () =>
      withSignedReadSelection(bindings, () => request('tools/list', undefined, signal, false)))
  }
  async function callSignedReadTool(name: string, args: Record<string, unknown>, binding: PublishedCompositionReadBinding,
    recheck: () => Promise<void>, signal?: AbortSignal, machine?: SdkPublishedCompositionAccess) {
    const fixed = { ...binding }
    const invoke = () => request('tools/call', { name, arguments: args, _meta: { harness: fixed } }, signal, false)
    if (!machine) return withSdkSignedRead(undefined, () => withSignedReadDispatch(recheck, invoke))
    const { scope, authorizeLeaf } = machine
    const result = await withSdkSignedRead({ scope: { ...scope }, dispatch: { binding: fixed, recheck, authorizeLeaf } }, invoke)
    if (!result || result.isError !== false) throw new Error('SDK 只读组合未完整通过执行检查')
    return result
  }
  return {
    supportsSdkSignedRead: true as const,
    listTools: (_params?: { cursor?: string }, options?: { signal?: AbortSignal }) =>
      withSdkSignedRead(undefined, () => request('tools/list', undefined, options?.signal)),
    callTool: (params: unknown, options?: { signal?: AbortSignal }) =>
      withSdkSignedRead(undefined, () => request('tools/call', params, options?.signal)),
    listSignedReadTools,
    callSignedReadTool,
    listResources: async () => ({ resources: [] }),
    listResourceTemplates: async () => ({ resourceTemplates: [] }),
    readResource: async () => { throw new Error('组合编排服务没有资源') },
  }
}

export function createMcpGatewayRequestHandler(assetRoot: string, handler: ConnectionRpcHandler) {
  return async (req: IncomingMessage, res: ServerResponse, signal?: AbortSignal, peer?: Parameters<ConnectionRpcHandler>[3]) => {
    try {
      if (req.method !== 'POST') {
        res.writeHead(405, { allow: 'POST' }).end()
        return
      }
      const parsed = await readMcpGatewayBody(req)
      signal?.throwIfAborted()
      if (Array.isArray(parsed)) throw new Error('JSON-RPC batch 不受支持')
      const call: ConnectionRpcHandler = (endpoint, input, active) => handler(endpoint, input, active, peer!)
      const reply = await handleMcpMessage(call, assetRoot, parsed, signal)
      if (signal?.aborted || res.destroyed) return
      if (!reply) {
        res.writeHead(202).end()
        return
      }
      res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' })
      res.end(JSON.stringify(reply))
    } catch (error) {
      if (signal?.aborted || res.destroyed) return
      res.writeHead(400, { 'content-type': 'application/json' })
      res.end(JSON.stringify(rpcError(null, -32603, error instanceof Error ? error.message : String(error))))
    }
  }
}

export function createMcpGatewayFetchHandler(assetRoot: string, handler: ConnectionRpcHandler) {
  return async (request: Request) => {
    if (request.method !== 'POST') return new Response(null, { status: 405, headers: { allow: 'POST' } })
    try {
      const parsed = JSON.parse(await readBoundedUpstreamText(new Response(request.body), 64 * 1024))
      if (Array.isArray(parsed)) throw new Error('JSON-RPC batch 不受支持')
      const replies = (await Promise.all([parsed].map(message => handleMcpMessage(handler, assetRoot, message, request.signal)))).filter(Boolean)
      if (!replies.length) return new Response(null, { status: 202 })
      return Response.json(replies[0], { headers: { 'cache-control': 'no-store' } })
    } catch (error) {
      return Response.json(rpcError(null, -32603, error instanceof Error ? error.message : String(error)), { status: 400 })
    }
  }
}

export function applyMcpGateway(ctx: Context, assetRoot: string, handler: ConnectionRpcHandler) {
  // 原生 Fetch 扩展点只向路由传递 Request。此入口通过 Node 请求取得同一个已认证 Peer。
  const call = createMcpGatewayRequestHandler(assetRoot, handler)
  ctx.effect(() => ctx.webServer.register({ path: '/api/harness-platform/mcp', kind: 'exact', async handler(req, res, peer) {
    if (!authenticatedManagementUser(peer)) { res.writeHead(403).end(); return }
    const connection = new AbortController()
    const cancel = () => connection.abort()
    res.once('close', cancel)
    try {
      await managementRequest(assetRoot, peer, async lifetime => {
        const signal = AbortSignal.any([connection.signal, lifetime])
        if (signal.aborted || res.destroyed) return
        await call(req, res, signal, peer)
      })
    } finally { res.removeListener('close', cancel) }
  } }))
}
