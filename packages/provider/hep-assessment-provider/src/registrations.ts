import type { Context } from '@deepseek-ai/cordis'
import type { BusinessControlProviderService } from '@harness-engineering-platform/hep-business-control'
import { HttpRiskAssessmentProvider } from '@harness-engineering-platform/hep-assessment-provider/http-assessment'
import { localAssessment } from '@harness-engineering-platform/hep-assessment-provider/local-assessment'

export function applyLocal(ctx: Context) {
  const control: BusinessControlProviderService = ctx.platformBusinessControl
  const { builtinProviderIds, providerFactories: { localControlProvider } } = control
  control.registerAssessmentProvider(ctx,
    localControlProvider(builtinProviderIds.riskAssessment.local, 'riskAssessment', ['input', 'operation', 'publish'], localAssessment))
}

export function applyHttp(ctx: Context) {
  const control: BusinessControlProviderService = ctx.platformBusinessControl
  const { builtinProviderIds, providerFactories: { httpControlProvider } } = control
  control.registerAssessmentProvider(ctx,
    httpControlProvider(builtinProviderIds.riskAssessment.http, 'riskAssessment', ['input', 'operation', 'publish'], config => new HttpRiskAssessmentProvider(config)))
}
