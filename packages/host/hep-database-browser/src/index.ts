import type { Context } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import type {} from '@harness-engineering-platform/hep-context'
import { DATABASE_BROWSER_NAMESPACE } from '@harness-engineering-platform/hep-context/platform-rpc'
import type {} from '@harness-engineering-platform/hep-web/host-services'
import { databaseRpc } from './rpc.ts'

export const name = DATABASE_BROWSER_NAMESPACE
export const Config = z.object({ databaseBrowserEnabled: z.boolean().default(false).volatile() })
export interface Config { databaseBrowserEnabled: { get(): boolean } }

declare module '@deepseek-ai/cordis' {
  interface Context { platformDatabaseBrowserEnabled: () => boolean }
}

export function apply(ctx: Context, config: Config) {
  const enabled = () => config.databaseBrowserEnabled.get()
  ctx.provide('platformDatabaseBrowserEnabled', enabled)
  ctx.inject(['platformWeb', 'connection', 'platformContext'], child => {
    child.platformWeb.register(child, 'database', databaseRpc(child, enabled))
  })
  ctx.inject(['settings'], child => {
    const settings = child.get('settings') as { configure(patch: { auto: boolean }, owner: typeof ctx.fiber): () => void }
    child.effect(() => settings.configure({ auto: false }, ctx.fiber))
  })
}
