import { getBusinessControl, currentBusinessContext, currentSignedReadGuard } from '@harness-engineering-platform/hep-business-control/runtime-control'
import type { BusinessOperation } from '../contracts/contract.ts'
import { registerBusinessReport } from '@harness-engineering-platform/hep-business-control/runtime-reports'
import { limitedText } from '@harness-engineering-platform/hep-context/http-response'

export type ManagedDispatch = {
  <T>(operation: BusinessOperation, dispatch: (signal: AbortSignal) => Promise<T>, signal?: AbortSignal): Promise<T>
  requestHeaders?(target: string): Record<string, string>
}

export function managedDispatch(assetRoot: string): ManagedDispatch {
  const control = getBusinessControl(assetRoot)
  const execute: ManagedDispatch = async (operation, dispatch, signal) => {
    const actual = { ...operation, kind: control.operationKind(operation.serverId, operation.operationId, operation.kind) }
    return control.execute(actual, async executionSignal => {
      const assertCurrent = currentSignedReadGuard()
      if (assertCurrent) {
        if (actual.kind !== 'read' || actual.method !== 'GET') throw new Error('业务组合只允许已发布的读取操作')
        await assertCurrent()
        executionSignal.throwIfAborted()
      }
      const result = await dispatch(executionSignal)
      const context = currentBusinessContext()
      if (actual.kind !== 'publish' || !context || control.isManagement(context) || !control.enabled()) return result
      const rewrite = (value: any): any => {
        if (Array.isArray(value)) return value.map(rewrite)
        if (!value || typeof value !== 'object') return value
        return Object.fromEntries(Object.entries(value).map(([key, item]) => {
          if (/^(download_?url|report_?url|report_?download_?url)$/i.test(key) && typeof item === 'string') {
            return [key, registerBusinessReport(assetRoot, context, new URL(item, actual.target).href,
              new URL(actual.target).origin, { serverId: actual.serverId, operation: actual })]
          }
          if (key === 'text' && typeof item === 'string') {
            let parsed: unknown
            try { parsed = JSON.parse(item) } catch { return [key, item] }
            return [key, JSON.stringify(rewrite(parsed))]
          }
          return [key, rewrite(item)]
        }))
      }
      if (result instanceof Response && result.ok && result.headers.get('content-type')?.includes('json')) {
        const text = await limitedText(result.clone(), 1024 * 1024)
        const headers = new Headers(result.headers); headers.delete('content-length')
        return new Response(JSON.stringify(rewrite(JSON.parse(text))), { status: result.status, headers }) as Awaited<typeof result>
      }
      return rewrite(result)
    }, signal)
  }
  execute.requestHeaders = (target): Record<string, string> => {
    const context = currentBusinessContext(), provider = control.config().riskAssessment
    if (!context || control.isManagement(context) || !provider?.testRunId
      || !provider.endpoint || new URL(target).origin !== new URL(provider.endpoint).origin) return {}
    return { 'X-Test-Run-Id': provider.testRunId, 'X-Control-Subject-Id': context.subject.id }
  }
  return execute
}

export function managedServer(assetRoot: string, server: any, current?: () => any): any {
  const execute = managedDispatch(assetRoot)
  const identity = (value: any) => JSON.stringify(value, (key, item) => key.startsWith('platform') ? undefined : item)
  const expected = identity(server)
  const assertCurrent = () => {
    if (!current) return
    const latest = current()
    if (!latest || latest.enabled === false || identity(latest) !== expected) throw new Error('MCP 当前连接或工具范围已变化')
  }
  return { ...server, platformRequestHeaders: execute.requestHeaders, platformAssertCurrent: assertCurrent,
    platformExecute: (operation: BusinessOperation, dispatch: (signal: AbortSignal) => Promise<any>, signal?: AbortSignal) =>
    execute(operation, controlledSignal => {
      assertCurrent()
      return dispatch(controlledSignal)
    }, signal) }
}
