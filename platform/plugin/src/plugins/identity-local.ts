import type { Context } from '@deepseek-ai/cordis'
import type { CredentialRef } from '@deepseek-ai/dsh-credentials/types'
import type {} from '../modules/business.ts'
import { localAuthentication, localIdentityTrust, localControlProvider } from '../business-control/local-providers.ts'

export const name = 'hep-identity-local'
export const inject = ['platformBusinessControl', 'credentials']
export function apply(ctx: Context) {
  const read = async (ref: string) => (await ctx.credentials.resolve(ref as CredentialRef))?.value
  ctx.platformBusinessControl.registerIdentityProvider(ctx, 'authentication',
    localControlProvider(name, 'authentication', ['login'], config => localAuthentication(config, read)))
  ctx.platformBusinessControl.registerIdentityProvider(ctx, 'identityTrust',
    localControlProvider(name, 'identityTrust', ['login', 'operation'], config => localIdentityTrust(config, read)))
}
