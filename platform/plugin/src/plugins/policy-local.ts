import type { Context } from '@deepseek-ai/cordis'
import type {} from '../modules/business.ts'
import { localPolicy, localControlProvider } from '../business-control/local-providers.ts'

export const name = 'hep-policy-local'
export const inject = ['platformBusinessControl']
export function apply(ctx: Context) {
  ctx.platformBusinessControl.registerPolicyProvider(ctx, localControlProvider(name, 'accessAuthorization', ['operation', 'publish'], localPolicy))
}
