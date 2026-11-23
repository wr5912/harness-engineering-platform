import * as manager from 'harness-mcp-client-core'
import { registerGroupServer } from 'harness-mcp-group-server'

export const { Config, inject, name } = manager

export function apply(ctx: Parameters<typeof manager.apply>[0], config: Parameters<typeof manager.apply>[1]): void {
  manager.apply(ctx, config, registerGroupServer)
}
