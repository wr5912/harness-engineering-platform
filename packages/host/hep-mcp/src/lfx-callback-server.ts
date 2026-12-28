import { randomUUID } from 'node:crypto'
import { createServer, type IncomingMessage } from 'node:http'
import { background } from '@harness-engineering-platform/hep-context/background'
import type { CompositionConfig } from '../contracts/composition-config.ts'
import type { Soc, WorkflowContext } from '../contracts/composition-runtime.ts'
import { LfxInvocationError } from './lfx-invocation-error.ts'

export type LfxMcpContext = Pick<WorkflowContext, 'signal' | 'shared' | 'call'>
type InvokeRequest = { connection: string; operation: string; arguments: Record<string, unknown>; timeout_ms?: number }

export function boundLfxFingerprint(config: CompositionConfig, context: LfxMcpContext, connection: string): string | undefined {
  if (!Object.values(config.connections ?? {}).includes(connection)) throw new Error('LFX 使用了未绑定的连接')
  return context.shared?.connection_fingerprints?.[connection]
}

export function assertLfxFingerprint(invoke: Soc, connection: string, expected: string, dispatched = false) {
  try { if (invoke.fingerprint?.(connection) === expected) return } catch { /* 连接已无法核对。 */ }
  throw Object.assign(new Error('LFX 冻结连接已变化'), { stage: 'configuration', code: 'connection_changed', dispatched })
}

export function callLfxMcp(config: CompositionConfig, context: LfxMcpContext, invoke: Soc, value: InvokeRequest) {
  const expected = boundLfxFingerprint(config, context, value.connection)
  return context.call(() => invoke(value.connection, value.operation, value.arguments, context.signal, expected))
}

function invocationTimeout(value: unknown) {
  if (value === undefined) return
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1 || value > 125_000) throw new Error('MCP 调用超时须为 1–125000 毫秒')
  return value
}

export async function callLfxPythonMcp(config: CompositionConfig, context: LfxMcpContext, invoke: Soc, value: InvokeRequest) {
  let enteredAdapter = false
  try {
    if (typeof value.operation !== 'string' || !value.operation || !value.arguments || typeof value.arguments !== 'object' || Array.isArray(value.arguments)) {
      throw new Error('LFX MCP 操作或参数无效')
    }
    const timeout = invocationTimeout(value.timeout_ms)
    return await callLfxMcp(config, context, async (connection, operation, args, signal, expected) => {
      signal.throwIfAborted()
      if (expected) assertLfxFingerprint(invoke, connection, expected)
      const callSignal = timeout === undefined ? signal : AbortSignal.any([signal, AbortSignal.timeout(timeout)])
      enteredAdapter = true
      try { return await invoke(connection, operation, args, callSignal, expected, timeout) }
      finally {
        callSignal.throwIfAborted()
        if (expected) assertLfxFingerprint(invoke, connection, expected, true)
      }
    }, value)
  } catch (error) {
    throw new LfxInvocationError(error, enteredAdapter)
  }
}

async function readLfxCallback(request: IncomingMessage) {
  const chunks: Buffer[] = []
  let bytes = 0
  for await (const chunk of request) {
    bytes += chunk.length
    if (bytes > 16 * 1024 * 1024) throw new Error('LFX 回调过大')
    chunks.push(chunk)
  }
  return JSON.parse(Buffer.concat(chunks, bytes).toString('utf8'))
}

export async function openLfxCallbacks(callback: (request: any, signal: AbortSignal) => Promise<unknown>) {
  const token = randomUUID()
  let failure: string | undefined
  const server = createServer((request, response) => {
    background('处理 LFX Worker 回调', async () => {
      if (request.headers.authorization !== `Bearer ${token}`) { response.writeHead(401).end(); return }
      const connection = new AbortController()
      response.once('close', () => {
        if (!response.writableFinished) connection.abort(new Error('LFX 回调连接已关闭'))
      })
      try {
        const result = await callback(await readLfxCallback(request), connection.signal)
        response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ value: result ?? null }))
      } catch (error) {
        const message = error instanceof Error ? error.message : 'LFX 回调失败'
        failure ??= message
        const detail = error instanceof LfxInvocationError ? { failure: error.failure } : {}
        response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ error: message, ...detail }))
      }
    }, { onError(type) {
      failure ??= `LFX 回调处理异常（${type}）`
      response.destroy()
    } })
  })
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => { server.off('error', reject); resolve() })
  })
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('LFX 回调监听地址无效')
  return {
    token, url: `http://127.0.0.1:${address.port}`,
    get failure() { return failure },
    async close() {
      server.closeAllConnections()
      await new Promise<void>(resolve => server.close(() => resolve()))
    },
  }
}
