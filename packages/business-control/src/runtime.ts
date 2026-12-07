import { createControlClient, type BusinessControlClient } from './core.ts'
import type { ManagedBinding } from './contracts.ts'

export const name = 'hep-business-control-client'
type Scope = { provide(name: 'businessControlClient', value: BusinessControlClient): unknown; effect(register: () => () => void): unknown }
export function apply(ctx: Scope, config: ManagedBinding) {
  const client = createControlClient(config)
  ctx.effect(() => () => client.dispose())
  ctx.provide('businessControlClient', client)
}
