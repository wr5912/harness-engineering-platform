import type { Context } from '@deepseek-ai/cordis'
import type {} from '../modules/business.ts'
import { localAssessment, localControlProvider } from '../business-control/local-providers.ts'

export const name = 'hep-assessment-local'
export const inject = ['platformBusinessControl']
export function apply(ctx: Context) {
  ctx.platformBusinessControl.registerAssessmentProvider(ctx, localControlProvider(name, 'riskAssessment', ['input', 'operation', 'publish'], localAssessment))
}
