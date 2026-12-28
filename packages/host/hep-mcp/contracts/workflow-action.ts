import type { CompositionConfig } from './composition-config.ts'
import type { Soc, WorkflowContext } from './composition-runtime.ts'

export type { Soc } from './composition-runtime.ts'

const transientReadFailure = /ECONNRESET|ETIMEDOUT|fetch failed|\b50[234]\b|\b429\b/

export function api(soc: Soc, config: Pick<CompositionConfig, 'connections'>,
  context: Pick<WorkflowContext, 'call' | 'signal' | 'shared'>) {
  return async (alias: string, operation: string, args: Record<string, any>, read = false) => {
    const connection = config.connections![alias]
    if (!connection) throw new Error(`缺少连接：${alias}`)
    const request = () => context.call(() => soc(connection, operation, args, context.signal,
      context.shared?.connection_fingerprints?.[connection]))
    let retries = read ? 2 : 0
    for (;;) {
      try {
        return await request()
      } catch (error: any) {
        if (retries === 0 || context.signal.aborted || !transientReadFailure.test(error.message)) throw error
        retries--
      }
    }
  }
}

export function prepare(soc: Soc, _input: unknown, config: Pick<CompositionConfig, 'connections'>) {
  const connections = Object.values(config.connections!)
  return { connection_fingerprints: Object.fromEntries(connections.map(id => [id, soc.fingerprint?.(id)])) }
}
