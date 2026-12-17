import type { Context } from '@deepseek-ai/cordis'
import { applyHttp, applyLocal } from './registrations.ts'

export const name = 'hep-identity-provider'
export const inject = ['platformBusinessControl']
export function apply(ctx: Context) {
  applyLocal(ctx)
  applyHttp(ctx)
}
