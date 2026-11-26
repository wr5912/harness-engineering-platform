import { createInspectionPreparation, inputSchema } from '@hep-extension/inspection-operations'
import { decodeInspectionReceipt, inspectionRequestErrorText } from '@hep-extension/inspection-receipt'
import { artifacts } from '@hep-extension/inspection-report'
import type { CompositionWorkflow, WorkflowContext } from '@harness-platform/mcp/extension'

export type Soc = ((connection: string, operation: string, args: Record<string, any>, signal: AbortSignal, expected?: string) => Promise<any>) & { fingerprint?(connection: string): string }
const requestsByRun = new WeakMap<Function, Map<string, Promise<any>>>()
type RequestContext = Pick<WorkflowContext, 'call'> & Partial<Pick<WorkflowContext, 'shared'>>
export function tools(soc: Soc) {
  async function request(connection: string, operation: string, args: Record<string, any>, signal: AbortSignal, context?: RequestContext) {
    const invoke = async () => {
      signal.throwIfAborted()
      try { return decodeInspectionReceipt(await soc(connection, operation, args, AbortSignal.any([signal, AbortSignal.timeout(30_000)]), context?.shared?.connection_fingerprints?.[connection])) }
      catch (error: any) {
        signal.throwIfAborted()
        throw new Error(inspectionRequestErrorText(connection, operation, args, error), { cause: error })
      }
    }
    // GET 仅对明确的瞬时网络失败重试一次，业务错误保留原结果。
    const attempt = () => context ? context.call(invoke) : invoke()
    const call = async () => { try { return await attempt() } catch (error: any) { if (!signal.aborted && /ECONNRESET|ETIMEDOUT|fetch failed/.test(error.message)) return attempt(); throw error } }
    if (!context) return call()
    let cache = requestsByRun.get(context.call)
    if (!cache) { cache = new Map(); requestsByRun.set(context.call, cache) }
    const key = JSON.stringify([connection, operation, args])
    if (!cache.has(key)) cache.set(key, call())
    return cache.get(key)!
  }
  const preparation = createInspectionPreparation(request, (connection: string) => soc.fingerprint?.(connection))
  return { request, ...preparation }
}

export { inputSchema } from '@hep-extension/inspection-operations'
export { decodeInspectionReceipt as decode }

export {
  artifacts, buildInspectionOperations, renderInspectionChatMarkdown, renderInspectionMarkdown, renderInspectionMarkdownDetailed,
  renderInspectionOperationsParts, renderInspectionOperationsHtml, renderInspectionReport,
} from '@hep-extension/inspection-report'

const outputSchema = {
  type: 'object', required: ['kind', 'status', 'complete'],
  properties: {
    kind: { type: 'string' }, status: { type: 'string', enum: ['completed', 'incomplete'] }, complete: { type: 'boolean' },
    run_id: { type: 'string' }, generated_at: { type: 'string' },
    items: { type: 'array', items: { type: 'object' } }, counts: { type: 'object' }, checks: { type: 'object' },
  },
}

export function base(soc: Soc, withRules = false): Pick<CompositionWorkflow, 'inputSchema' | 'outputSchema' | 'connections' | 'prepare' | 'artifacts'> {
  return { inputSchema, outputSchema, connections: config => [...new Set(Object.values(config.connections ?? {}))], prepare: (input, config, signal, context) => tools(soc).prepare(input, config, signal, withRules, context), artifacts }
}

export function scopeComponent(soc: Soc, withRules = false) {
  return (input: any, config: any, context: WorkflowContext) => tools(soc).scopeItems(input, config, context, withRules)
}
