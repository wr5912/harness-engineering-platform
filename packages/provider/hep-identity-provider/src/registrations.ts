import type { Context } from '@deepseek-ai/cordis'
import type { CredentialRef } from '@deepseek-ai/dsh-credentials'
import type { BusinessControlProviderService } from '@harness-engineering-platform/hep-business-control'
import { HttpAuthenticationProvider, HttpIdentityTrustProvider } from '@harness-engineering-platform/hep-identity-provider/http-identity'
import { localAuthentication, localIdentityTrust } from '@harness-engineering-platform/hep-identity-provider/local-identity'

export function applyLocal(ctx: Context) {
  const control: BusinessControlProviderService = ctx.platformBusinessControl
  const { builtinProviderIds, providerFactories: { localControlProvider } } = control
  const read = async (ref: string) => {
    const credentials = ctx.get('credentials')
    if (!credentials) throw new Error('内置身份服务要求原生凭据服务已装载')
    return (await credentials.resolve(ref as CredentialRef))?.value
  }
  control.registerIdentityProvider(ctx, 'authentication',
    localControlProvider(builtinProviderIds.authentication.local, 'authentication', ['login'], config => localAuthentication(config, read)))
  control.registerIdentityProvider(ctx, 'identityTrust',
    localControlProvider(builtinProviderIds.identityTrust.local, 'identityTrust', ['login', 'operation'], config => localIdentityTrust(config, read)))
}

export function applyHttp(ctx: Context) {
  const control: BusinessControlProviderService = ctx.platformBusinessControl
  const { builtinProviderIds, providerFactories: { httpControlProvider } } = control
  control.registerIdentityProvider(ctx, 'authentication',
    httpControlProvider(builtinProviderIds.authentication.http, 'authentication', ['login'], config => new HttpAuthenticationProvider(config)))
  control.registerIdentityProvider(ctx, 'identityTrust',
    httpControlProvider(builtinProviderIds.identityTrust.http, 'identityTrust', ['login', 'operation'], config => new HttpIdentityTrustProvider(config)))
}
