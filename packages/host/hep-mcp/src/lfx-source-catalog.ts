import type { CompositionConfig } from '../contracts/composition-config.ts'
import type { Soc } from '../contracts/composition-runtime.ts'
import { assertLfxFingerprint, boundLfxFingerprint, type LfxMcpContext } from './lfx-callback-server.ts'
import { LfxInvocationError } from './lfx-invocation-error.ts'

const operationPattern = /^[A-Za-z0-9_][A-Za-z0-9_.:-]{0,159}$/

function isOperation(value: unknown): value is string {
  return typeof value === 'string' && operationPattern.test(value)
}

function operationNames(value: unknown): string[] {
  if (!Array.isArray(value) || !value.length || value.length > 64 || !value.every(isOperation) || new Set(value).size !== value.length) {
    throw new Error('LFX 来源目录需要本次使用的 1–64 个不重复操作名')
  }
  return value
}

async function describe(invoke: Soc, connection: string, fingerprint: string, operation: unknown, signal: AbortSignal) {
  if (!isOperation(operation) || !invoke.describe) throw new Error('LFX 来源未绑定可核验的只读操作')
  const result = await invoke.describe(connection, operation, signal)
  if (result?.readonly !== true || result.operation !== operation || result.connection !== connection
    || result.fingerprint !== fingerprint || !result.inputSchema || typeof result.inputSchema !== 'object') {
    throw new Error('LFX 来源未证明对应 GET 操作的合同')
  }
  return { inputSchema: result.inputSchema, readonly: true, operation, connection, fingerprint }
}

function contractFields(value: any, name: string) {
  const method = value?.httpOperation?.method, path = value?.httpOperation?.path
  if (!value || !value.inputSchema || typeof value.inputSchema !== 'object' || typeof method !== 'string' || typeof path !== 'string') {
    throw new Error(`LFX 来源未暴露可核验的操作合同：${name}`)
  }
  const { inputSchema, uri, uriTemplate } = value
  return { name, inputSchema, httpOperation: { method, path }, ...(uri && { uri: true }), ...(uriTemplate && { uriTemplate: true }) }
}

async function sourceCatalog(invoke: Soc, connection: string, fingerprint: string, operations: unknown, signal: AbortSignal) {
  const expected = operationNames(operations)
  if (!invoke.catalog) throw new Error('LFX 来源未绑定可核验的操作目录')
  const contracts = await invoke.catalog(connection, expected, signal, fingerprint)
  if (!Array.isArray(contracts)) throw new Error('LFX 来源操作目录无效')
  return expected.flatMap(name => {
    const matches = contracts.filter(value => value?.name === name)
    if (!matches.length || matches.length > 3) throw new Error(`LFX 来源操作缺失或投影超限：${name}`)
    return matches.map(match => contractFields(match, name))
  })
}

export async function callLfxSourceMetadata(config: CompositionConfig, context: LfxMcpContext, invoke: Soc,
  value: { action: 'describe-operation' | 'source-catalog'; connection: string; operation?: unknown; operations?: unknown }) {
  try {
    const expected = boundLfxFingerprint(config, context, value.connection)
    if (!expected) throw new Error('LFX 来源缺少受理时冻结的连接指纹')
    return await context.call(async () => {
      context.signal.throwIfAborted()
      assertLfxFingerprint(invoke, value.connection, expected)
      try {
        return value.action === 'describe-operation'
          ? await describe(invoke, value.connection, expected, value.operation, context.signal)
          : await sourceCatalog(invoke, value.connection, expected, value.operations, context.signal)
      } finally {
        context.signal.throwIfAborted()
        assertLfxFingerprint(invoke, value.connection, expected)
      }
    })
  } catch (error) {
    throw new LfxInvocationError(error, false)
  }
}
