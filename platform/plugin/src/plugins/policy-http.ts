import type { Context } from '@deepseek-ai/cordis'
import type {} from '../modules/business.ts'
import { httpControlProvider } from '../business-control/providers.ts'

export const name = 'hep-policy-http'
export const inject = ['platformBusinessControl']
export function apply(ctx: Context) {
  ctx.platformBusinessControl.registerPolicyProvider(ctx, httpControlProvider(name, 'accessAuthorization', ['operation', 'publish']))
}
