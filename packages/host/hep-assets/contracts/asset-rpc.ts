import { realpathSync } from 'node:fs'
import { relative, resolve, sep } from 'node:path'
import type { ConnectionRpcHandler, ConnectionRpcResult } from '@deepseek-ai/dsh-client-connection'
import { AssetOperationError } from './asset-error.ts'
import { failure as rpcFailure } from '@harness-engineering-platform/hep-context/rpc-result'

export type JsonMap = Record<string, unknown>
type RpcValue = JsonMap | JsonMap[] | string | number | boolean | null

const AGENT_ID = /^[a-z0-9][a-z0-9-]*$/
export class RpcError extends Error {
  readonly code: string
  readonly details: JsonMap

  constructor(code: string, message: string, details: JsonMap = {}) {
    super(message)
    this.code = code
    this.details = details
  }
}

export function ok<T extends RpcValue>(value: T): ConnectionRpcResult<T> {
  return { ok: true, value }
}

export function failure(error: unknown): ConnectionRpcResult<never> {
  if (error instanceof RpcError || error instanceof AssetOperationError) {
    return rpcFailure(error.code, error.message, error.details)
  }
  const code = (error as NodeJS.ErrnoException).code ?? 'unknown'
  return rpcFailure('asset_operation_failed', '智能体资产操作失败', { filesystem_code: code })
}

type Peer = Parameters<ConnectionRpcHandler>[3]
type AgentDispatch = (endpoint: string, body: JsonMap, signal: AbortSignal, peer: Peer) => Promise<Awaited<ReturnType<ConnectionRpcHandler>>>

export function createAgentRpc(dispatch: AgentDispatch): ConnectionRpcHandler {
  return async (endpoint, payload, signal, peer) => {
    if (signal.aborted) return rpcFailure('aborted', '智能体操作已取消')
    try {
      return await dispatch(endpoint, payload === undefined ? {} : requireObject(payload), signal, peer)
    } catch (error) {
      return failure(error)
    }
  }
}

export function requireObject(payload: unknown): JsonMap {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) throw new RpcError('invalid_request', '请求参数必须是对象')
  return payload as JsonMap
}

export function stringField(payload: JsonMap, name: string): string {
  const value = payload[name]
  if (typeof value !== 'string' || !value.trim()) throw new RpcError('invalid_request', `缺少 ${name}`)
  return value.trim()
}

export function agentIdField(payload: JsonMap, name = 'agent_id'): string {
  const value = stringField(payload, name)
  if (!AGENT_ID.test(value)) throw new RpcError('invalid_request', `${name} 格式无效`, { [name]: value })
  return value
}

export function optionalString(payload: JsonMap, name: string): string | undefined {
  const value = payload[name]
  if (value === undefined || value === null || value === '') return undefined
  if (typeof value !== 'string') throw new RpcError('invalid_request', `${name} 必须是字符串`)
  return value
}

export function rootOf(assetRoot: string): string {
  return realpathSync(resolve(assetRoot))
}

export function repoRelative(root: string, file: string): string {
  const rel = relative(root, file)
  if (rel.startsWith('..') || rel === '' || rel.split(sep).includes('..')) throw new RpcError('path_rejected', '拒绝仓库外路径')
  return rel.split(sep).join('/')
}

export function redact(text: string, limit = 4000): string {
  return text
    .replace(/Bearer\s+[^\s"'&]+/gi, 'Bearer [REDACTED]')
    .replace(/("(?:api[_-]?key|token|password|secret)"\s*:\s*")[^"]*("|$)/gi, '$1[REDACTED]$2')
    .replace(/((?:api[_-]?key|token|password|secret)=)[^\s"'&]+/gi, '$1[REDACTED]')
    .slice(0, limit)
}
