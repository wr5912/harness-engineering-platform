import { AsyncLocalStorage } from 'node:async_hooks'
import type { BusinessContext } from '../contracts/contract.ts'
import type { BusinessControl } from './runtime-control.ts'

interface Shared {
  contexts: AsyncLocalStorage<BusinessContext>; services: Map<string, BusinessControl>; managers: WeakSet<BusinessContext>
  signedRuntimeSessions: AsyncLocalStorage<boolean>
  signedReadDispatch: AsyncLocalStorage<() => Promise<void>>
  stateRoots: Map<string, string>
}
const symbol = Symbol.for('harness.platform.business-control.v1')
const globals = globalThis as typeof globalThis & { [symbol]?: Shared }
export const shared = globals[symbol] ??= { contexts: new AsyncLocalStorage<BusinessContext>(), services: new Map(), managers: new WeakSet(),
  signedRuntimeSessions: new AsyncLocalStorage<boolean>(), signedReadDispatch: new AsyncLocalStorage<() => Promise<void>>(), stateRoots: new Map() }
shared.signedRuntimeSessions ??= new AsyncLocalStorage<boolean>()
shared.signedReadDispatch ??= new AsyncLocalStorage<() => Promise<void>>()
export function currentBusinessContext(): BusinessContext | undefined { return shared.contexts.getStore() }
export function withBusinessContext<T>(context: BusinessContext, fn: () => T): T { return shared.contexts.run(context, fn) }

export function currentSignedReadGuard() { return shared.signedReadDispatch.getStore() }

export function withSignedReadDispatch<T>(assertCurrent: () => Promise<void>, dispatch: () => Promise<T>) {
  return shared.signedReadDispatch.run(assertCurrent, dispatch)
}

export function withSignedRuntimeSession<T>(fn: () => T): T { return shared.signedRuntimeSessions.run(true, fn) }
