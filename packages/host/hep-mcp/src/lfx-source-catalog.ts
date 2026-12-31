import type { CompositionConfig } from '../contracts/composition-config.ts'
import type { LfxBundle, Soc } from '../contracts/composition-runtime.ts'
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

// 只有宿主可以同时约束目录查询和实际调用时，才允许缩小发布依赖。
export function scopeLfxOperations(config: CompositionConfig, bundle: LfxBundle, call: Soc) {
  const declared = bundle.flow.metadata?.hep?.operations
  if (declared === undefined) return { invoke: call }
  if (bundle.schemaVersion !== 2 || bundle.typescript !== undefined || Object.keys(bundle.children).length ||
    !declared || typeof declared !== 'object' || Array.isArray(declared) || !Object.keys(declared).length) {
    throw new Error('操作声明仅支持独立 Python 编排，需按来源列出可调用操作')
  }
  const sources = config.connections ?? {}
  const operations = new Map(Object.values(sources).map(id => [id, new Set<string>()]))
  for (const [alias, names] of Object.entries(declared)) {
    if (!Object.hasOwn(sources, alias)) throw new Error('操作声明引用未绑定的来源')
    for (const name of operationNames(names)) operations.get(sources[alias])!.add(name)
  }
  function check(id: string, name: string) {
    if (!operations.get(id)?.has(name)) throw new Error('禁止访问编排未声明的上游操作')
  }
  const invoke: Soc = async (id, name, ...args) => {
    check(id, name)
    return call(id, name, ...args)
  }
  Object.assign(invoke, call)
  if (call.catalog) invoke.catalog = async (id, names, ...args) => {
    operationNames(names).forEach(name => check(id, name))
    return call.catalog!(id, names, ...args)
  }
  if (call.describe) invoke.describe = async (id, name, signal) => {
    check(id, name)
    return call.describe!(id, name, signal)
  }
  return { invoke, operations }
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
