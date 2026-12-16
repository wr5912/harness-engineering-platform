import { validLocalIdentitySettings } from './local-identity-settings.ts'
import { validLocalAssessmentSettings } from './local-assessment-settings.ts'
import { validLocalPolicySettings } from './local-policy-settings.ts'
import type { BusinessProviderKind, ProviderConfig } from './contract.ts'

const reject = () => { throw new Error('内置控制服务的规则、身份配置或凭据引用无效') }

export function validateLocalControl(kind: BusinessProviderKind, config: ProviderConfig): void {
  const s = config.settings
  if (config.endpoint !== undefined || config.timeoutMs !== undefined || config.testRunId !== undefined || !s || typeof s !== 'object' || Array.isArray(s)) return reject()
  if (kind === 'authentication' || kind === 'identityTrust') {
    if (!validLocalIdentitySettings(s)) reject()
  } else if (kind === 'riskAssessment') {
    if (!validLocalAssessmentSettings(s)) reject()
  } else if (!validLocalPolicySettings(s)) reject()
}
