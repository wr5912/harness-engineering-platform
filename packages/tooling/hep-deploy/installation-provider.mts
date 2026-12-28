import type { InstallationLocation } from './installation-files.mts'

export interface InstallationStateProvider<State = unknown, Receipt = unknown> {
  id: string
  discover(location: InstallationLocation): State | undefined | Promise<State | undefined>
  stop(location: InstallationLocation, state: State): void | Promise<void>
  backup(location: InstallationLocation, state: State, directory: string): Receipt | Promise<Receipt>
  verify?(location: InstallationLocation, state: State, receipt: Receipt, directory: string): void | Promise<void>
  purge(location: InstallationLocation, state: State): void | Promise<void>
  restore(location: InstallationLocation, state: State, receipt: Receipt, directory: string): void | Promise<void>
  start(location: InstallationLocation, state: State): void | Promise<void>
}
