import type { Context } from '@deepseek-ai/cordis'
import type { ConnectionRpcHandler } from '@deepseek-ai/dsh-client-connection'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { DATABASE_BROWSER_NAMESPACE } from '../protocol.ts'
import { failure } from '../rpc-failure.ts'
import { programRoot } from '../workspace.ts'

type DatabaseStore = typeof import('../../../store/database-browser.mts')
const databaseEndpoints = new Set(['catalog', 'columns', 'rows', 'query', 'execute'])

export function databaseRpc(ctx: Context, enabled: () => boolean): ConnectionRpcHandler {
  const active = new Set<AbortController>()
  const abortActive = () => { for (const controller of active) controller.abort() }
  ctx.on('settings/document-updated', namespace => {
    if (namespace === DATABASE_BROWSER_NAMESPACE && !enabled()) abortActive()
  })
  ctx.effect(() => abortActive)

  function inactive(signal: AbortSignal) {
    if (!enabled()) return failure('database_disabled', '数据库浏览功能已关闭，请在设置中开启。')
    if (signal.aborted) return failure('aborted', '数据库请求已取消。')
  }

  return async (endpoint, payload, signal, peer) => {
    if (peer !== ctx.connection.browserPeer) return failure('forbidden', '数据库浏览要求已登录的平台浏览器身份。')
    const denied = inactive(signal)
    if (denied) return denied
    if (!databaseEndpoints.has(endpoint)) return failure('not_found', '未知的数据库操作。')

    const controller = new AbortController()
    active.add(controller)
    const requestSignal = AbortSignal.any([signal, controller.signal])
    const writes = endpoint === 'execute'
    let store: DatabaseStore | undefined
    try {
      const root = programRoot()
      const url = pathToFileURL(join(root, 'platform/store/database-browser.mts')).href
      store = await import(url) as DatabaseStore
      const blocked = inactive(requestSignal)
      if (blocked) return blocked
      const value = await store.runDatabaseBrowser(root, endpoint, payload, requestSignal)
      // 写入接口只在提交确认后返回。状态变化不能覆盖已提交的回执。
      const success = { ok: true as const, value }
      return writes ? success : inactive(requestSignal) ?? success
    } catch (error) {
      const known = store && error instanceof store.DatabaseBrowserError ? failure(error.code, error.message) : undefined
      if (writes && known) return known
      return inactive(requestSignal) ?? known ?? failure('database_unavailable', '数据库浏览暂不可用，请检查平台部署后重试。')
    } finally {
      active.delete(controller)
    }
  }
}
