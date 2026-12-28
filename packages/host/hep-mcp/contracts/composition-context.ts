import { AsyncLocalStorage } from 'node:async_hooks'

export type DraftInstance = { instanceId: string; sourceDigest: string }
const draft = new AsyncLocalStorage<DraftInstance>()
export const withDraftInstance = <T>(binding: DraftInstance, run: () => T): T => draft.run(binding, run)
export const currentDraftInstance = () => draft.getStore()
export const compositionGroup = new AsyncLocalStorage<string>()
