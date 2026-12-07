import type { Context } from '@deepseek-ai/cordis'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import type {} from './context.ts'
import type { PlatformPersistence } from '../../../store/persistence.mts'

export const name = 'hep-persistence-postgres'
export const inject = ['platformContext']

declare module '@deepseek-ai/cordis' {
  interface Context { platformPersistence: PlatformPersistence }
}

export async function apply(ctx: Context) {
  const context = ctx.platformContext
  const endpoint = pathToFileURL(join(context.describe().programRoot, 'platform/store/persistence.mts')).href
  const { createPlatformPersistence }: typeof import('../../../store/persistence.mts') = await import(endpoint)
  const persistence = createPlatformPersistence(() => context.describe())
  ctx.effect(() => persistence.close)
  ctx.provide('platformPersistence', persistence.service)
}
