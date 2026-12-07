import type { Context } from '@deepseek-ai/cordis'
import type {} from '../modules/business.ts'
import { httpControlProvider } from '../business-control/providers.ts'

export const name = 'hep-identity-http'
export const inject = ['platformBusinessControl']
export function apply(ctx: Context) {
  ctx.platformBusinessControl.registerIdentityProvider(ctx, 'authentication', httpControlProvider(name, 'authentication', ['login']))
  ctx.platformBusinessControl.registerIdentityProvider(ctx, 'identityTrust', httpControlProvider(name, 'identityTrust', ['login', 'operation']))
}
