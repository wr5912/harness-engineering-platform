import type { Context } from '@deepseek-ai/cordis'
import type { BusinessControlProviderService } from '@harness-engineering-platform/hep-business-control'
import { HttpAccessAuthorizationProvider } from '@harness-engineering-platform/hep-policy-provider/http-policy'
import { localPolicy } from '@harness-engineering-platform/hep-policy-provider/local-policy'

export function applyLocal(ctx: Context) {
  const control: BusinessControlProviderService = ctx.platformBusinessControl
  const { builtinProviderIds, providerFactories: { localControlProvider } } = control
  control.registerPolicyProvider(ctx,
    localControlProvider(builtinProviderIds.accessAuthorization.local, 'accessAuthorization', ['operation', 'publish'], localPolicy))
}

export function applyHttp(ctx: Context) {
  const control: BusinessControlProviderService = ctx.platformBusinessControl
  const { builtinProviderIds, providerFactories: { httpControlProvider } } = control
  control.registerPolicyProvider(ctx,
    httpControlProvider(builtinProviderIds.accessAuthorization.http, 'accessAuthorization', ['operation', 'publish'], config => new HttpAccessAuthorizationProvider(config)))
}
