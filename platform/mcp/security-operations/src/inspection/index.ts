import { createInspectionPreparation, inputSchema } from '@hep-extension/inspection-operations'
import { artifacts } from '@hep-extension/inspection-report'
import { publicErrorText } from '@hep-extension/report-document'
import type { CompositionWorkflow, WorkflowContext } from '@harness-platform/mcp/extension'

export type Soc = ((connection: string, operation: string, args: Record<string, any>, signal: AbortSignal, expected?: string) => Promise<any>) & { fingerprint?(connection: string): string }
const requestsByRun = new WeakMap<Function, Map<string, Promise<any>>>()
type RequestContext = Pick<WorkflowContext, 'call'> & Partial<Pick<WorkflowContext, 'shared'>>
export function decode(value: any): any {
  if (value?.isError) {
    const content = value.content ?? value.contents
    const detail = Array.isArray(content)
      ? content.filter((item: any) => typeof item?.text === 'string').map((item: any) => item.text).join('\n')
      : value.error ?? value.message
    const message = publicErrorText(detail, 'MCP 工具返回错误，但没有提供错误详情')
    throw new Error(`上游 MCP 工具执行失败：${message}`)
  }
  if (value?.structuredContent) value = value.structuredContent
  else if (Array.isArray(value?.content) || Array.isArray(value?.contents)) {
    const text = (value.content ?? value.contents).filter((item: any) => typeof item.text === 'string').map((item: any) => item.text).join('\n')
    try { value = JSON.parse(text) } catch { throw new Error('上游返回了文本，但无法解析为结构化数据；请核对工具回执格式') }
  }
  if (!value || typeof value !== 'object' || value.code !== undefined && ![0, 200].includes(value.code)) throw new Error(`上游业务响应未通过：业务码=${value?.code ?? 'invalid-response'}；上游HTTP状态未提供`)
  return value
}
function publicReceiptError(error: any): string {
  return error?.receipt ? publicErrorText(error.receipt.error, '') : ''
}
export function tools(soc: Soc) {
  async function request(connection: string, operation: string, args: Record<string, any>, signal: AbortSignal, context?: RequestContext) {
    const invoke = async () => {
      signal.throwIfAborted()
      try { return decode(await soc(connection, operation, args, AbortSignal.any([signal, AbortSignal.timeout(30_000)]), context?.shared?.connection_fingerprints?.[connection])) }
      catch (error: any) {
        signal.throwIfAborted()
        const asset = Number.isSafeInteger(args.assetId) ? ` assetId=${args.assetId}` : ''
        const type = typeof error.cause?.name === 'string' && error.cause.name !== 'Error' ? `；底层类型=${publicErrorText(error.cause.name)}` : ''
        const code = typeof error.cause?.code === 'string' ? `；cause=${publicErrorText(error.cause.code)}` : ''
        const status = Number.isInteger(error.status) ? `；MCP调度状态=${error.status}` : ''
        const message = publicErrorText(error.message, '运行时未提供错误详情，请查看平台日志')
        const receipt = publicReceiptError(error)
        const receiptText = receipt && receipt !== message ? `；调度回执错误=${receipt}` : ''
        throw new Error(`${connection}/${operation}${asset}：${message}${type}${code}${status}${receiptText}`, { cause: error })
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
  const preparation = createInspectionPreparation(request, connection => soc.fingerprint?.(connection))
  return { request, ...preparation }
}

export { inputSchema } from '@hep-extension/inspection-operations'

export {
  artifacts, buildInspectionOperations, renderInspectionChatMarkdown, renderInspectionMarkdown, renderInspectionMarkdownDetailed,
  renderInspectionOperationsParts, renderInspectionOperationsHtml, renderInspectionReport,
} from '@hep-extension/inspection-report'

export function base(soc: Soc, withRules = false): Pick<CompositionWorkflow, 'inputSchema' | 'connections' | 'prepare' | 'artifacts'> {
  return { inputSchema, connections: config => [...new Set(Object.values(config.connections ?? {}))], prepare: (input, config, signal, context) => tools(soc).prepare(input, config, signal, withRules, context), artifacts }
}

export function scopeComponent(soc: Soc, withRules = false) {
  return async (input: any, config: any, context: WorkflowContext) => {
    const frozen = await tools(soc).snapshot(input, config, context, withRules)
    return { ...input, items: frozen.assets }
  }
}
