import type { Context } from '@deepseek-ai/cordis'
import { runtimeModule } from '../../../../runtime/adapters/dsh-web/src/resolve-runtime.ts'
import { DATABASE_BROWSER_NAMESPACE } from '../protocol.ts'

const { default: z } = await runtimeModule('@deepseek-ai/schemastery')

export const name = DATABASE_BROWSER_NAMESPACE
export const Config = z.object({ databaseBrowserEnabled: z.boolean().default(false).volatile() })
export interface Config { databaseBrowserEnabled: { get(): boolean } }

declare module '@deepseek-ai/cordis' {
  interface Context { platformDatabaseBrowserEnabled: () => boolean }
}

export function apply(ctx: Context, config: Config) {
  ctx.provide('platformDatabaseBrowserEnabled', () => config.databaseBrowserEnabled.get())
  ctx.inject(['settings'], child => {
    const settings = child.get('settings') as { configure(patch: { auto: boolean }, owner: typeof ctx.fiber): () => void }
    child.effect(() => settings.configure({ auto: false }, ctx.fiber))
  })
}
