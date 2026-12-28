type LocalAssessmentSettings = {
  stages?: string[]
  highRiskOperations?: string[]
  lowRiskOperations?: string[]
  contentSignals?: { stage: 'input' | 'report'; contains: string; level: 'low' | 'high' }[]
}

const id = (value: unknown) => typeof value === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/.test(value)
const stringList = (value: unknown) => Array.isArray(value) && value.length <= 128 && value.every(id) && new Set(value).size === value.length
const only = (obj: object, keys: string[]) => Object.keys(obj).every(key => keys.includes(key))

export function validLocalAssessmentSettings(settings: LocalAssessmentSettings): boolean {
  if (!only(settings, ['stages', 'highRiskOperations', 'lowRiskOperations', 'contentSignals'])
    || !stringList(settings.stages) || !settings.stages?.length
    || !settings.stages.every(stage => ['input', 'operation', 'report'].includes(stage)) || !stringList(settings.highRiskOperations)
    || !stringList(settings.lowRiskOperations ?? [])
    || settings.lowRiskOperations?.some(operation => settings.highRiskOperations!.includes(operation))) return false
  const signals = settings.contentSignals
  return signals === undefined || Array.isArray(signals) && signals.length <= 64 && !signals.some(rule =>
    !rule || !only(rule, ['stage', 'contains', 'level']) || !['input', 'report'].includes(rule.stage) || !['low', 'high'].includes(rule.level)
    || typeof rule.contains !== 'string' || !rule.contains.trim() || rule.contains.length > 128)
}
