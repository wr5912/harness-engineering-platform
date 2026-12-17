import { AsyncLocalStorage } from 'node:async_hooks'
import type { SdkPublishedCompositionAccess } from '@harness-engineering-platform/hep-business-control/contract'
import type { PublishedCompositionReadBinding } from '../contracts/connections.ts'

export { currentSignedReadGuard, withSignedReadDispatch } from '@harness-engineering-platform/hep-business-control/runtime-control'

const selectedBindings = new AsyncLocalStorage<ReadonlyMap<string, PublishedCompositionReadBinding>>()
export type SdkSignedReadDispatch = {
  binding: PublishedCompositionReadBinding
  recheck(): Promise<void>
  authorizeLeaf: SdkPublishedCompositionAccess['authorizeLeaf']
}
type SdkSignedRead = {
  scope: SdkPublishedCompositionAccess['scope']
  dispatch?: SdkSignedReadDispatch
}
const sdkSignedRead = new AsyncLocalStorage<SdkSignedRead | undefined>()

export function currentSignedReadSelection() { return selectedBindings.getStore() }

export function withSignedReadSelection<T>(bindings: ReadonlyMap<string, PublishedCompositionReadBinding>, run: () => T): T {
  return selectedBindings.run(bindings, run)
}

export function currentSdkSignedRead() { return sdkSignedRead.getStore() }

export function withSdkSignedRead<T>(access: SdkSignedRead | undefined, run: () => T): T {
  return sdkSignedRead.run(access, run)
}
