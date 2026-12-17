import type { Context } from '@deepseek-ai/cordis'
import type {} from '@harness-engineering-platform/hep-context'
import { createPlatformPersistence, type PlatformPersistence } from './persistence.ts'

export const name = 'hep-persistence-postgres'
export const inject = ['platformContext']

declare module '@deepseek-ai/cordis' {
  interface Context { platformPersistence: PlatformPersistence }
}

export async function apply(ctx: Context) {
  const context = ctx.platformContext
  const persistence = await createPlatformPersistence(() => context.describe())
  ctx.effect(() => persistence.close)
  ctx.provide('platformPersistence', persistence.service)
}
