import { AsyncLocalStorage } from 'node:async_hooks'

export type DraftInstance = { instanceId: string; sourceDigest: string }
const symbol = Symbol.for('harness.platform.mcp-composition-context.v1')
const globals = globalThis as typeof globalThis & {
  [symbol]?: { draft: AsyncLocalStorage<DraftInstance>; group: AsyncLocalStorage<string> }
}
// The gateway and executor can be loaded from separate bundles in the same process.
const { draft, group } = globals[symbol] ??= { draft: new AsyncLocalStorage<DraftInstance>(), group: new AsyncLocalStorage<string>() }
export const withDraftInstance = <T>(binding: DraftInstance, run: () => T): T => draft.run(binding, run)
export const currentDraftInstance = () => draft.getStore()
export const compositionGroup = group
